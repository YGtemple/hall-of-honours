/* 极简 CDP 驱动（零依赖，Node 内置 http + WebSocket 手写最小帧）
 * 用途：用真实 Chrome 打开 selftest.html，等待自检结果并回传控制台输出。
 * 仅本地验收用。用法: node _cdp-check.js [url] [port]
 */
'use strict';
const http = require('http');
const net = require('net');
const crypto = require('crypto');
const { spawn } = require('child_process');
const path = require('path');
const os = require('os');
const fs = require('fs');

const URL_TARGET = process.argv[2] || 'http://127.0.0.1:5183/selftest.html';
const DEBUG_PORT = Number(process.argv[3]) || 9333;

const CHROME_CANDIDATES = [
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe'
];
const chromePath = CHROME_CANDIDATES.find(p => fs.existsSync(p));
if (!chromePath) { console.error('未找到 Chrome / Edge'); process.exit(2); }

const profileDir = path.join(os.tmpdir(), 'hh-cdp-profile-' + Date.now());

const child = spawn(chromePath, [
  '--headless=new',
  '--disable-gpu',
  '--no-first-run',
  '--no-default-browser-check',
  '--disable-extensions',
  '--hide-scrollbars',
  '--remote-debugging-port=' + DEBUG_PORT,
  '--user-data-dir=' + profileDir,
  'about:blank'
], { stdio: ['ignore', 'pipe', 'pipe'] });

let stderrBuf = '';
child.stderr.on('data', d => { stderrBuf += d.toString(); });

/* ---------- 最小 WebSocket 客户端 ---------- */
function wsConnect(wsUrl) {
  return new Promise((resolve, reject) => {
    const u = new URL(wsUrl);
    const key = crypto.randomBytes(16).toString('base64');
    const req = http.request({
      host: u.hostname, port: u.port, path: u.pathname + u.search,
      headers: {
        Connection: 'Upgrade', Upgrade: 'websocket',
        'Sec-WebSocket-Key': key, 'Sec-WebSocket-Version': '13'
      }
    });
    req.on('upgrade', (res, socket) => {
      const handlers = { message: [], close: [] };
      let buf = Buffer.alloc(0);

      function decodeFrames() {
        while (buf.length >= 2) {
          const b0 = buf[0], b1 = buf[1];
          const opcode = b0 & 0x0f;
          const masked = (b1 & 0x80) === 0x80;
          let len = b1 & 0x7f;
          let off = 2;
          if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); off = 4; }
          else if (len === 127) { if (buf.length < 10) return; len = Number(buf.readBigUInt64BE(2)); off = 10; }
          let mask = null;
          if (masked) { if (buf.length < off + 4) return; mask = buf.slice(off, off + 4); off += 4; }
          if (buf.length < off + len) return;
          const payload = Buffer.from(buf.slice(off, off + len));
          if (mask) for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i % 4];
          buf = buf.slice(off + len);
          if (opcode === 0x1) handlers.message.forEach(h => h(payload.toString('utf8')));
          else if (opcode === 0x8) { handlers.close.forEach(h => h()); return; }
          else if (opcode === 0x9) sendFrame(0xA, payload);
        }
      }

      socket.on('data', d => { buf = Buffer.concat([buf, d]); decodeFrames(); });
      socket.on('close', () => handlers.close.forEach(h => h()));
      socket.on('error', () => {});

      function sendFrame(opcode, payload) {
        const data = Buffer.from(payload);
        const len = data.length;
        let header;
        if (len < 126) { header = Buffer.from([0x80 | opcode, 0x80 | len]); }
        else if (len < 65536) { header = Buffer.alloc(4); header[0] = 0x80 | opcode; header[1] = 0x80 | 126; header.writeUInt16BE(len, 2); }
        else { header = Buffer.alloc(10); header[0] = 0x80 | opcode; header[1] = 0x80 | 127; header.writeBigUInt64BE(BigInt(len), 2); }
        const mask = crypto.randomBytes(4);
        const masked = Buffer.from(data);
        for (let i = 0; i < masked.length; i++) masked[i] ^= mask[i % 4];
        socket.write(Buffer.concat([header, mask, masked]));
      }

      resolve({
        send(obj) { sendFrame(0x1, JSON.stringify(obj)); },
        onMessage(fn) { handlers.message.push(fn); },
        onClose(fn) { handlers.close.push(fn); },
        close() { try { socket.destroy(); } catch (e) {} }
      });
    });
    req.on('error', reject);
    req.end();
  });
}

function httpJSON(pathname) {
  return new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port: DEBUG_PORT, path: pathname }, res => {
      let b = ''; res.on('data', d => { b += d; }); res.on('end', () => {
        try { resolve(JSON.parse(b)); } catch (e) { reject(e); }
      });
    }).on('error', reject);
  });
}

async function waitDevtools(retries) {
  for (let i = 0; i < (retries || 60); i++) {
    try { return await httpJSON('/json/version'); } catch (e) { await new Promise(r => setTimeout(r, 250)); }
  }
  throw new Error('DevTools 端口未就绪\n' + stderrBuf.slice(-500));
}

(async () => {
  let ws = null;
  try {
    await waitDevtools();
    const targets = await httpJSON('/json/list');
    let page = targets.find(t => t.type === 'page');
    if (!page) throw new Error('没有可用 page target');
    ws = await wsConnect(page.webSocketDebuggerUrl);

    let msgId = 0;
    const pending = new Map();
    const consoleLines = [];
    const exceptions = [];

    ws.onMessage(text => {
      let msg;
      try { msg = JSON.parse(text); } catch (e) { return; }
      if (msg.id && pending.has(msg.id)) {
        const p = pending.get(msg.id); pending.delete(msg.id);
        msg.error ? p.reject(new Error(JSON.stringify(msg.error))) : p.resolve(msg.result);
        return;
      }
      if (msg.method === 'Runtime.consoleAPICalled') {
        const txt = (msg.params.args || []).map(a => a.value !== undefined ? a.value : (a.description || a.type)).join(' ');
        consoleLines.push('[' + msg.params.type + '] ' + txt);
      }
      if (msg.method === 'Runtime.exceptionThrown') {
        const ex = msg.params.exceptionDetails;
        exceptions.push((ex.exception && ex.exception.description) || ex.text);
      }
      if (msg.method === 'Log.entryAdded') {
        const e = msg.params.entry;
        if (e.level === 'error') exceptions.push('[log] ' + e.text);
      }
    });

    function send(method, params) {
      const id = ++msgId;
      return new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject });
        ws.send({ id, method, params: params || {} });
        setTimeout(() => { if (pending.has(id)) { pending.delete(id); reject(new Error('CDP 超时: ' + method)); } }, 20000);
      });
    }

    await send('Runtime.enable');
    await send('Log.enable');
    await send('Page.enable');
    await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await send('Page.navigate', { url: URL_TARGET });

    // 轮询 window.__RESULT__
    const t0 = Date.now();
    let result = null;
    while (Date.now() - t0 < 45000) {
      await new Promise(r => setTimeout(r, 600));
      try {
        const r = await send('Runtime.evaluate', {
          expression: 'JSON.stringify(window.__RESULT__ || null)',
          returnByValue: true
        });
        const v = r.result && r.result.value;
        if (v && v !== 'null') { result = JSON.parse(v); break; }
      } catch (e) { /* 忽略导航期间的求值错误 */ }
    }

    console.log('=== Chrome 版本 ===');
    const ver = await httpJSON('/json/version');
    console.log(ver.Browser);

    console.log('\n=== 自检结果 ===');
    if (!result) {
      console.log('未取到自检结果（超时）');
    } else {
      result.results.forEach(r => {
        console.log((r.ok ? 'PASS  ' : 'FAIL  ') + r.name + (r.detail ? '  —  ' + r.detail : ''));
      });
      console.log('\n合计: ' + result.pass + '/' + result.total + (result.ok ? '  全部通过 ✓' : '  存在失败项 ✗'));
    }

    if (exceptions.length) {
      console.log('\n=== 页面异常 ===');
      exceptions.slice(0, 10).forEach(e => console.log('! ' + e));
    } else {
      console.log('\n=== 页面异常 ===\n无（0 条未捕获异常）');
    }

    if (consoleLines.length) {
      console.log('\n=== 控制台（后 5 条） ===');
      consoleLines.slice(-5).forEach(l => console.log(l.slice(0, 400)));
    }

    const okExit = result && result.ok && exceptions.length === 0;
    ws.close();
    child.kill();
    process.exit(okExit ? 0 : 1);
  } catch (err) {
    console.error('驱动失败:', err.message);
    if (ws) ws.close();
    child.kill();
    process.exit(3);
  }
})();
