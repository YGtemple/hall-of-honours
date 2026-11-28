/* =====================================================================
   storage-server.test.js
   用 Node 内置 test/assert/fs/vm/http 对 file-store.js 与 serve.js 做负向验证。
   运行：node --test storage-server.test.js
   —— 仅创建本次自有的应用内与临时目录 fixture，结束后按绝对路径核实清理。
   ===================================================================== */
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');
const vm = require('node:vm');
const { spawn } = require('node:child_process');

const APP_DIR = path.resolve(__dirname);
const NONCE = String(Date.now() % 100000000) + '_' + Math.random().toString(36).slice(2, 6);
const FIXTURE_DIR = path.join(APP_DIR, '.hh-test-fixtures-' + NONCE);

/* ---------------- 工具：授权目录内的 fixture 清理 ---------------- */
function safeRemoveFixture(dir) {
  const abs = path.resolve(dir);
  const rootAbs = path.resolve(APP_DIR);
  if (!(abs === rootAbs || abs.startsWith(rootAbs + path.sep))) {
    throw new Error('拒绝清理授权目录之外的路径: ' + abs);
  }
  if (!path.basename(abs).startsWith('.hh-test-fixtures-')) {
    throw new Error('拒绝清理非测试 fixture 目录: ' + abs);
  }
  fs.rmSync(abs, { recursive: true, force: true });
}

/* ---------------- 工具：HTTP 请求 ---------------- */
function request(port, pathname, opts) {
  opts = opts || {};
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port: port,
      path: pathname,
      method: opts.method || 'GET',
      headers: opts.headers || {}
    }, res => {
      let body = '';
      res.on('data', d => { body += d; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
    });
    req.on('error', reject);
    req.end();
  });
}

async function waitServer(port, timeoutMs) {
  const t0 = Date.now();
  while (Date.now() - t0 < (timeoutMs || 8000)) {
    try {
      const r = await request(port, '/');
      if (r.status) return r;
    } catch (e) {
      /* 未就绪，重试 */
    }
    await new Promise(r => setTimeout(r, 80));
  }
  throw new Error('服务未在 ' + (timeoutMs || 8000) + 'ms 内就绪');
}

/* =====================================================================
   一、file-store.js（vm + 最小 IndexedDB mock，不复制实现）
   ===================================================================== */

function makeFakeTimers() {
  let nextId = 1;
  let now = 0;
  const tasks = new Map();
  return {
    setTimeout(fn, delay) {
      const id = nextId++;
      tasks.set(id, { fn, at: now + (delay || 0) });
      return id;
    },
    clearTimeout(id) { tasks.delete(id); },
    advance(ms) {
      now += ms;
      const due = [];
      for (const [id, t] of tasks) if (t.at <= now) due.push([id, t]);
      due.sort((a, b) => a[1].at - b[1].at);
      for (const [id, t] of due) { tasks.delete(id); t.fn(); }
    },
    get pending() { return tasks.size; }
  };
}

/* 最小可运行 IDB mock：行为可编程，足够验证 file-store 的状态机边界。
   FakeDB 持有共享 data Map，跨事务可见，模拟真实数据库持久化。 */
function makeIDBMock(kind, message) {
  const dbList = [];
  let lastReq = null;
  let lastTx = null;
  const state = { kind: kind, message: message, getKeyError: null };

  class FakeRequest {
    constructor() {
      this.onsuccess = null; this.onerror = null; this.onblocked = null;
      this.result = null; this.error = null;
    }
    success(value) {
      this.result = value;
      if (this.onsuccess) this.onsuccess({ target: this });
    }
    fail(msg) {
      this.error = new Error(msg || 'mock error');
      if (this.onerror) this.onerror({ target: this });
    }
    blocked() {
      if (this.onblocked) this.onblocked({ target: this });
    }
  }

  class FakeStore {
    constructor(db) { this.db = db; }
    put(record) {
      this.db.data.set(record.id, record);
      const r = new FakeRequest();
      // 模拟真实浏览器：request 成功先于事务 complete
      queueMicrotask(() => r.success());
      return r;
    }
    get(id) {
      const r = new FakeRequest();
      queueMicrotask(() => r.success(this.db.data.get(id) || null));
      return r;
    }
    getKey(id) {
      const r = new FakeRequest();
      if (state.getKeyError) {
        queueMicrotask(() => r.fail(state.getKeyError));
      } else {
        queueMicrotask(() => r.success(this.db.data.has(id) ? id : null));
      }
      return r;
    }
    delete(id) {
      this.db.data.delete(id);
      const r = new FakeRequest();
      queueMicrotask(() => r.success());
      return r;
    }
    clear() {
      this.db.data.clear();
      const r = new FakeRequest();
      queueMicrotask(() => r.success());
      return r;
    }
    index() {
      const db = this.db;
      return {
        getAll: (honorId) => {
          const r = new FakeRequest();
          queueMicrotask(() => r.success(Array.from(db.data.values()).filter(v => v.honorId === honorId)));
          return r;
        }
      };
    }
    openCursor() {
      const db = this.db;
      const r = new FakeRequest();
      const values = Array.from(db.data.values());
      let i = 0;
      const emit = () => {
        if (i >= values.length) r.success(null);
        else {
          const v = values[i++];
          r.result = { value: v, continue() { queueMicrotask(emit); } };
          if (r.onsuccess) r.onsuccess({ target: r });
        }
      };
      queueMicrotask(emit);
      return r;
    }
  }

  class FakeTx {
    constructor(db, mode) {
      this.db = db; this.mode = mode; this.error = null;
      this.oncomplete = null; this.onerror = null; this.onabort = null;
      this._store = new FakeStore(db);
      this._aborted = false; this._completed = false;
      lastTx = this;
    }
    objectStore() { return this._store; }
    abort() {
      if (this._aborted || this._completed) return;
      this._aborted = true;
      this.error = new Error('mock abort');
      if (this.onabort) this.onabort({ target: this });
    }
    complete() {
      if (this._aborted || this._completed) return;
      this._completed = true;
      if (this.oncomplete) this.oncomplete({ target: this });
    }
  }

  class FakeDB {
    constructor() {
      this.closed = false;
      this.onversionchange = null;
      this.objectStoreNames = { contains: n => n === 'blobs' };
      this.data = new Map();
      dbList.push(this);
    }
    close() { this.closed = true; }
    transaction() { return new FakeTx(this, 'readwrite'); }
  }

  const factory = {
    open(name, version) {
      // 模拟某些浏览器（隐私模式/安全策略）下 indexedDB.open 同步抛异常
      if (state.kind === 'syncthrow') {
        throw new Error(state.message || 'mock sync open throw');
      }
      const req = new FakeRequest();
      lastReq = req;
      if (state.kind === 'hang') return req; // 永不 settle，用于超时测试
      queueMicrotask(() => {
        if (state.kind === 'error') { req.fail(state.message || 'mock open error'); return; }
        if (state.kind === 'blocked') { req.blocked(); return; }
        const db = new FakeDB();
        req.success(db);
      });
      return req;
    }
  };

  return {
    factory,
    setBehavior(k, msg) { state.kind = k; state.message = msg; },
    setGetKeyError(msg) { state.getKeyError = msg; },
    get lastTx() { return lastTx; },
    get lastReq() { return lastReq; },
    get dbs() { return dbList; }
  };
}

function loadFileStore(mock, timers) {
  const sandbox = {};
  sandbox.window = sandbox;
  sandbox.indexedDB = mock.factory;
  sandbox.navigator = { storage: undefined };
  // 注入宿主 realm 的 Promise/Error/URL，避免跨 realm 使断言与 then 链失真
  sandbox.Promise = Promise;
  sandbox.Error = Error;
  sandbox.URL = URL;
  sandbox.setTimeout = (fn, ms) => timers.setTimeout(fn, ms);
  sandbox.clearTimeout = (id) => timers.clearTimeout(id);
  vm.createContext(sandbox);
  const code = fs.readFileSync(path.join(APP_DIR, 'file-store.js'), 'utf8');
  vm.runInContext(code, sandbox, { filename: 'file-store.js' });
  return sandbox.HHFileStore;
}

const tick = () => new Promise(r => setTimeout(r, 0));

test('file-store: blocked 有界 reject，随后可重试成功', async () => {
  const timers = makeFakeTimers();
  const mock = makeIDBMock('blocked');
  const store = loadFileStore(mock, timers);

  await assert.rejects(() => store.open(), /被其他标签页占用/);

  // 第二次换成成功行为：验证“暂时不可用”没有被缓存成永久失败
  mock.setBehavior('success');
  const db = await store.open();
  assert.ok(db && db.closed === false, '重试后拿到可用连接');
  assert.ok(store.lastError.indexOf('占用') !== -1, 'lastError 保留最近失败信息');
  store._resetForTests();
});

test('file-store: indexedDB.open 同步 throw → 原错误上下文、无 TDZ ReferenceError、下次可重试', async () => {
  const timers = makeFakeTimers();
  const mock = makeIDBMock('syncthrow', '同步拒绝 SecurityError');
  const store = loadFileStore(mock, timers);

  await assert.rejects(
    () => store.open(),
    (err) => {
      assert.ok(err instanceof Error, '应 reject 为 Error');
      const msg = String((err && err.message) || err);
      assert.ok(msg.indexOf('IndexedDB 打开被拒绝') !== -1, '应保留原始错误上下文');
      assert.ok(msg.indexOf('同步拒绝 SecurityError') !== -1, '应包含原始错误信息');
      assert.ok(!/ReferenceError|Cannot access/.test(msg), '不得是 TDZ ReferenceError');
      return true;
    }
  );

  // 同步拒绝后缓存必须已清空，第二次能真正再次 open 并成功
  mock.setBehavior('success');
  const db = await store.open();
  assert.ok(db && db.closed === false, '同步拒绝后下次 open 能真正重试成功');
  store._resetForTests();
});

test('file-store: open 失败 reject 后可重试', async () => {
  const timers = makeFakeTimers();
  const mock = makeIDBMock('error', '模拟打开失败');
  const store = loadFileStore(mock, timers);

  await assert.rejects(() => store.open(), /IndexedDB 打开失败：模拟打开失败/);

  mock.setBehavior('success');
  const db = await store.open();
  assert.ok(db && db.closed === false, '失败后可重开成功');
  store._resetForTests();
});

test('file-store: open 超时有界 reject，迟到 onsuccess 关闭连接不泄漏', async () => {
  const timers = makeFakeTimers();
  const mock = makeIDBMock('hang');
  const store = loadFileStore(mock, timers);

  const p = store.open();
  timers.advance(6001); // 触发 OPEN_TIMEOUT_MS 超时
  await assert.rejects(() => p, /打开超时/);

  // 迟到 onsuccess：连接必须被关闭，不能泄漏
  const db = new (function FakeDB() {
    this.closed = false;
    this.onversionchange = null;
    this.objectStoreNames = { contains: () => true };
    this.close = () => { this.closed = true; };
    this.transaction = () => { throw new Error('不应被使用'); };
  })();
  mock.lastReq.result = db;
  if (mock.lastReq.onsuccess) mock.lastReq.onsuccess({ target: mock.lastReq });
  assert.strictEqual(db.closed, true, '迟到的 onsuccess 不应泄漏已超时连接');
  store._resetForTests();
});

test('file-store: versionchange 关闭连接并清缓存，随后可重开新连接', async () => {
  const timers = makeFakeTimers();
  const mock = makeIDBMock('success');
  const store = loadFileStore(mock, timers);

  const db1 = await store.open();
  assert.ok(db1 && !db1.closed);

  // 模拟其他标签页要求版本升级
  db1.onversionchange();
  assert.strictEqual(db1.closed, true, 'versionchange 后旧连接已关闭');

  const db2 = await store.open();
  assert.ok(db2 && !db2.closed, 'versionchange 后可重开');
  assert.notStrictEqual(db2, db1, '重开得到新连接');
  store._resetForTests();
});

test('file-store: put 只在事务 oncomplete 后 resolve，request 提前成功不算持久化', async () => {
  const timers = makeFakeTimers();
  const mock = makeIDBMock('success');
  const store = loadFileStore(mock, timers);

  await store.open();
  let settled = null;
  const p = store.put({ id: 'x1', honorId: 'h1', name: 'a.pdf', type: 'application/pdf', size: 10, blob: {} })
    .then(v => { settled = v; return v; });

  await tick(); await tick(); // 让 request.onsuccess 微任务跑完
  assert.strictEqual(settled, null, 'request 成功但事务未 complete，put 不得 resolve');

  mock.lastTx.complete();
  await tick();
  assert.strictEqual(settled, 'x1', '事务 complete 后 put resolve 记录 id');
  store._resetForTests();
});

test('file-store: 事务 abort → put reject（即使 request onsuccess 已触发）', async () => {
  const timers = makeFakeTimers();
  const mock = makeIDBMock('success');
  const store = loadFileStore(mock, timers);

  await store.open();
  const p = store.put({ id: 'x2', honorId: 'h1', name: 'b.pdf', type: 'application/pdf', size: 10, blob: {} });
  await tick(); await tick(); // request onsuccess 已触发
  mock.lastTx.abort();
  await assert.rejects(() => p, /写入附件失败/);
  store._resetForTests();
});

test('file-store: putMany 全事务失败回滚，不产生部分成功', async () => {
  const timers = makeFakeTimers();
  const mock = makeIDBMock('success');
  const store = loadFileStore(mock, timers);

  await store.open();
  const p = store.putMany([
    { id: 'b1', honorId: 'h1', name: '1.pdf', type: 'application/pdf', size: 1, blob: {} },
    { id: 'b2', honorId: 'h1', name: '2.pdf', type: 'application/pdf', size: 1, blob: {} }
  ]);
  await tick(); await tick();
  mock.lastTx.abort();
  await assert.rejects(() => p, /批量写入附件失败/);

  // 成功路径：整批 complete 后一次性返回 saved 数
  const db2 = await store.open();
  const p2 = store.putMany([
    { id: 'b3', honorId: 'h2', name: '3.pdf', type: 'application/pdf', size: 1, blob: {} }
  ]);
  await tick(); await tick();
  mock.lastTx.complete();
  const r = await p2;
  assert.strictEqual(r.saved, 1);
  assert.strictEqual(r.failed, 0);
  store._resetForTests();
});

test('file-store: get/has 读路径正常且 has 可辨存在性', async () => {
  const timers = makeFakeTimers();
  const mock = makeIDBMock('success');
  const store = loadFileStore(mock, timers);

  await store.open();
  const pPut = store.put({ id: 'g1', honorId: 'h9', name: 'g.pdf', type: 'application/pdf', size: 7, blob: { b: 1 } });
  await tick(); await tick();
  mock.lastTx.complete();
  await pPut;

  const rec = await store.get('g1');
  assert.ok(rec && rec.id === 'g1', 'get 读回已提交记录');
  assert.strictEqual(await store.has('g1'), true);
  assert.strictEqual(await store.has('missing'), false);
  store._resetForTests();
});

test('file-store: has 在 open 失败时 reject，且下次可重试', async () => {
  const timers = makeFakeTimers();
  const mock = makeIDBMock('error', '模拟打开失败');
  const store = loadFileStore(mock, timers);

  // open 失败不得被吞成 false：必须向调用方显式抛错
  await assert.rejects(() => store.has('h-open-fail'), /IndexedDB 打开失败：模拟打开失败/);

  // 临时失败不留缓存：换回成功后 has 能真正重试
  mock.setBehavior('success');
  assert.strictEqual(await store.has('h-open-fail'), false);
  store._resetForTests();
});

test('file-store: has 在 getKey 请求失败时 reject，不吞成 false', async () => {
  const timers = makeFakeTimers();
  const mock = makeIDBMock('success');
  const store = loadFileStore(mock, timers);

  await store.open();
  mock.setGetKeyError('模拟 getKey 读取失败');
  await assert.rejects(() => store.has('h-req-fail'), /读取附件失败：模拟 getKey 读取失败/);

  // 请求失败恢复后 has 可继续正常回答
  mock.setGetKeyError(null);
  assert.strictEqual(await store.has('h-req-fail'), false);
  store._resetForTests();
});

/* =====================================================================
   二、serve.js（真实子进程 + 真实 HTTP 请求）
   ===================================================================== */

test('serve.js: 首页 200 / 404 / 400 / 编码穿越 / 同名前缀越界 / 链接越界 / Host 检查 / 服务健在', async (t) => {
  fs.mkdirSync(FIXTURE_DIR); // 独占创建，不能复用或清理已有目录
  const junctionPath = path.join(FIXTURE_DIR, 'up');
  const outsidePrefix = '.hh-test-fixtures-outside-' + NONCE + '-';
  const outsideName = 'boundary-probe.txt';
  let outsideParent;
  let outsideTarget;
  t.after(() => {
    try {
      const fixtureStat = fs.lstatSync(FIXTURE_DIR);
      assert.ok(fixtureStat.isDirectory() && !fixtureStat.isSymbolicLink(), '拒绝清理被替换的 fixture 目录');
      const linkStat = fs.lstatSync(junctionPath, { throwIfNoEntry: false });
      if (linkStat) {
        assert.ok(linkStat.isSymbolicLink(), '拒绝将非链接路径作为 junction 清理');
        fs.unlinkSync(junctionPath); // 先移除链接本身，绝不递归进入目标
      }
      safeRemoveFixture(FIXTURE_DIR);
    } finally {
      if (outsideTarget) {
        const outsideAbs = path.resolve(outsideTarget);
        assert.strictEqual(path.dirname(outsideAbs), outsideParent, '拒绝清理非本次临时父目录下的路径');
        assert.ok(path.basename(outsideAbs).startsWith(outsidePrefix), '拒绝清理非本次外部 fixture');
        const outsideStat = fs.lstatSync(outsideAbs);
        assert.ok(outsideStat.isDirectory() && !outsideStat.isSymbolicLink(), '拒绝清理被替换的外部 fixture');
        const outsideFile = path.join(outsideAbs, outsideName);
        if (fs.lstatSync(outsideFile, { throwIfNoEntry: false })) fs.unlinkSync(outsideFile);
        fs.rmdirSync(outsideAbs); // 仅删除已清空的自有目录，不做递归删除
        t.diagnostic('外部 fixture 已清理: ' + outsideAbs);
      }
    }
  });
  fs.writeFileSync(path.join(FIXTURE_DIR, 'ok.txt'), 'OK ' + NONCE, 'utf8');
  // junction 只指向本次创建的隔离目录，目标文件确定存在，不依赖应用外的现有文件。
  try {
    outsideParent = fs.realpathSync(os.tmpdir());
    outsideTarget = fs.mkdtempSync(path.join(outsideParent, outsidePrefix));
    const rootReal = fs.realpathSync(APP_DIR);
    const outsideReal = fs.realpathSync(outsideTarget);
    const relative = path.relative(rootReal, outsideReal);
    assert.ok(relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative), '外部 fixture 必须位于 APP_DIR 外');
    fs.writeFileSync(path.join(outsideTarget, outsideName), 'OUTSIDE ' + NONCE, { encoding: 'utf8', flag: 'wx' });
    fs.symlinkSync(outsideTarget, junctionPath, 'junction');
  } catch (err) {
    if (['EACCES', 'EPERM', 'ENOTSUP'].includes(err.code)) {
      t.skip('无法创建外部目录或 junction fixture: ' + err.code);
      return;
    }
    throw err;
  }

  const port = 18000 + Math.floor(Math.random() * 20000);
  const child = spawn(process.execPath, ['serve.js', String(port)], {
    cwd: APP_DIR,
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let stderr = '';
  child.stderr.on('data', d => { stderr += d; });
  t.after(() => {
    try { child.kill(); } catch (e) { /* 已退出 */ }
  });

  await waitServer(port);

  // 1. 普通首页 200 + nosniff
  const home = await request(port, '/');
  assert.strictEqual(home.status, 200);
  assert.match(home.headers['content-type'] || '', /text\/html/);
  assert.strictEqual(home.headers['x-content-type-options'], 'nosniff');
  assert.ok(home.body.indexOf('荣誉资料库') !== -1 || home.body.toLowerCase().indexOf('<!doctype html>') !== -1);

  // 2. fixture 文件 200 + nosniff（真实读流）
  const ok = await request(port, '/.hh-test-fixtures-' + NONCE + '/ok.txt');
  assert.strictEqual(ok.status, 200);
  assert.strictEqual(ok.headers['x-content-type-options'], 'nosniff');
  assert.strictEqual(ok.body, 'OK ' + NONCE);

  // 3. 无文件 404
  const missing = await request(port, '/.hh-test-fixtures-' + NONCE + '/missing-' + NONCE + '.txt');
  assert.strictEqual(missing.status, 404);

  // 4. 坏编码 400
  const badEnc = await request(port, '/%E0%A4%A');
  assert.strictEqual(badEnc.status, 400);

  // 5. NUL（百分号编码）400
  const nul = await request(port, '/%00');
  assert.strictEqual(nul.status, 400);

  // 6. 编码穿越：%2e%2e 被 WHATWG URL 折叠后指向 ROOT 内不存在的文件 → 404，
  //    不得读取到任何 ROOT 外内容（旧实现 startsWith 会在此类请求上误判）
  const traverse = await request(port, '/%2e%2e/%2e%2e/Windows/win.ini');
  assert.notStrictEqual(traverse.status, 200, '编码穿越不得返回 200');
  assert.strictEqual(traverse.status, 404);

  // 7. 编码路径分隔符穿越（..%2F）→ 400，拒绝畸形/解码后引入分隔符的请求
  const encSep = await request(port, '/..%2F..%2FWindows/win.ini');
  assert.strictEqual(encSep.status, 400);

  // 8. 同名前缀兄弟目录越界：旧 startsWith 会把 07-荣誉资料库X 误判为 ROOT 内。
  //    此处路径被 URL 折叠为 /07-荣誉资料库X-...（不存在）→ 404 且绝无泄漏。
  const sibling = await request(port,
    '/%2e%2e/' + encodeURIComponent('07-荣誉资料库X-' + NONCE) + '/secret.txt');
  assert.notStrictEqual(sibling.status, 200, '同名前缀兄弟目录不得返回 200');
  assert.strictEqual(sibling.status, 404);

  // 9. junction 链接越界：请求本次自建且真实存在的 ROOT 外文件，必须被 realpath 边界拦截 → 403
  const linkedFile = path.join(junctionPath, outsideName);
  assert.strictEqual(fs.readFileSync(linkedFile, 'utf8'), 'OUTSIDE ' + NONCE);
  assert.strictEqual(fs.realpathSync(linkedFile), fs.realpathSync(path.join(outsideTarget, outsideName)));
  const linkOut = await request(port, '/.hh-test-fixtures-' + NONCE + '/up/' + outsideName);
  assert.strictEqual(linkOut.status, 403, '链接指向 ROOT 外必须 403');
  t.diagnostic('链接越界 fixture: ' + JSON.stringify({ target: fs.realpathSync(linkedFile), exists: true, status: linkOut.status }));

  // 10. Host 头检查：非回环 Host 403
  const badHost = await request(port, '/', { headers: { Host: 'evil.example' } });
  assert.strictEqual(badHost.status, 403);

  // 11. 服务仍健在
  const alive = await request(port, '/');
  assert.strictEqual(alive.status, 200);
});
