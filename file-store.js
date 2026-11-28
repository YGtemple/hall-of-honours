/* =====================================================================
   荣誉资料库 · file-store.js
   附件二进制持久化层：IndexedDB 保存原始 File/Blob
   —— 只存文件内容，元数据仍由 app.js 放在 localStorage（小体积、同步快）
   —— 失败时显式抛错，由调用方提示用户；不影响荣誉主数据
   ===================================================================== */
(function (global) {
  'use strict';

  const DB_NAME = 'hall-of-honours-files';
  const DB_VERSION = 1;
  const STORE = 'blobs';

  /* 打开连接的有界超时（毫秒）。超过此时长仍未成功则拒绝，
     但这是“本次”失败：缓存会被清掉，下次调用仍可重试。 */
  const OPEN_TIMEOUT_MS = 6000;

  /* current = {
   *   promise: Promise<IDBDatabase> | null,
   *   db: IDBDatabase | null,
   *   settled: boolean        // promise 是否已 settle（成功/失败）
   * }
   * 只有“成功且未关闭”的连接才会被复用；失败或已关闭都会清空重开。 */
  let current = null;

  let unavailableReason = '';

  function resetCache() {
    if (current && current.db) {
      try { current.db.close(); } catch (e) { /* 已关闭等，忽略 */ }
    }
    current = null;
  }

  function isClosedError(err) {
    const m = String((err && err.message) || err || '').toLowerCase();
    return /closed|invalidstate/i.test(m);
  }

  function openDB() {
    if (!global.indexedDB) {
      unavailableReason = '当前浏览器不支持 IndexedDB';
      return Promise.reject(new Error(unavailableReason));
    }

    // 有可复用连接：直接返回同一个 Promise（公共 API 的 open() 语义不变）
    if (current && current.db && !current.db.closed) {
      return current.promise;
    }
    // 正在进行中的 open：复用，避免并发打开多个连接
    if (current && current.settled === false) {
      return current.promise;
    }
    // 之前失败或连接已关闭：清掉，允许本次重新尝试
    resetCache();

    const self = { promise: null, db: null, settled: false };
    current = self;

    self.promise = new Promise((resolve, reject) => {
      let finished = false;
      let timer = null;

      function finishReject(err) {
        if (finished) return;
        finished = true;
        if (timer) clearTimeout(timer);
        unavailableReason = err.message;
        // 失败不留缓存：让下次 open 重新尝试，不把暂时问题变成永久不可用
        if (current === self) current = null;
        reject(err);
      }

      let req;
      try {
        req = global.indexedDB.open(DB_NAME, DB_VERSION);
      } catch (e) {
        unavailableReason = 'IndexedDB 打开被拒绝（可能是隐私模式）：' + e.message;
        finishReject(new Error(unavailableReason));
        return;
      }

      timer = setTimeout(() => {
        finishReject(new Error('IndexedDB 打开超时（可能被其他标签页占用，请关闭其他窗口后重试）'));
      }, OPEN_TIMEOUT_MS);

      function finishResolve(db) {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        self.db = db;
        self.settled = true;
        resolve(db);
      }

      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE)) {
          const os = db.createObjectStore(STORE, { keyPath: 'id' });
          os.createIndex('honorId', 'honorId', { unique: false });
        }
      };

      req.onsuccess = () => {
        const db = req.result;
        if (finished) {
          // 超时/onblocked/onerror 已拒绝：迟到的成功不能再 resolve 已 settle 的 Promise，
          // 立即关闭这个连接，避免泄漏。
          try { db.close(); } catch (e) { /* 忽略 */ }
          return;
        }
        db.onversionchange = () => {
          // 其他标签页要求升级：立即关闭并清缓存，允许下次 open 重新建立
          try { db.close(); } catch (e) { /* 忽略 */ }
          if (current && current.db === db) current = null;
        };
        finishResolve(db);
      };

      req.onerror = () => {
        finishReject(new Error('IndexedDB 打开失败：' + ((req.error && req.error.message) || '未知错误')));
      };

      req.onblocked = () => {
        finishReject(new Error('IndexedDB 被其他标签页占用（请关闭其他窗口后重试）'));
      };
    });

    return self.promise;
  }

  function tx(mode) {
    return openDB().then(db => {
      try {
        return db.transaction(STORE, mode).objectStore(STORE);
      } catch (e) {
        throw new Error((mode === 'readonly' ? '读取附件失败：' : '写入附件失败：') + e.message);
      }
    });
  }

  /* 读事务：request.onsuccess 即算读取完成（读无需“持久化”语义）。
     retry=true 时，遇到 closed/invalidstate 会重置缓存并重开一次（仅一次）。 */
  function readTxn(run, retry) {
    const attempt = (retried) => {
      return openDB().then(db => {
        let t;
        try {
          t = db.transaction(STORE, 'readonly');
        } catch (e) {
          if (!retried && retry && isClosedError(e)) {
            resetCache();
            return attempt(true);
          }
          throw new Error('读取附件失败：' + e.message);
        }
        const store = t.objectStore(STORE);
        return new Promise((resolve, reject) => {
          let req;
          try {
            req = run(store);
          } catch (e) {
            reject(new Error('读取附件失败：' + e.message));
            return;
          }
          req.onsuccess = () => resolve(req.result);
          req.onerror = () => reject(new Error('读取附件失败：' + ((req.error && req.error.message) || '未知错误')));
        });
      }).catch(err => {
        if (!retried && retry && isClosedError(err)) {
          resetCache();
          return attempt(true);
        }
        throw err;
      });
    };
    return attempt(false);
  }

  /* 写事务：只在事务 oncomplete 后 resolve，onabort/onerror 一律 reject。
     不监听 request.onsuccess——request 成功不代表事务已持久化。 */
  function writeTxn(run, errPrefix) {
    return openDB().then(db => new Promise((resolve, reject) => {
      let t;
      let store;
      try {
        t = db.transaction(STORE, 'readwrite');
        store = t.objectStore(STORE);
        run(store);
      } catch (e) {
        reject(new Error(errPrefix + e.message));
        return;
      }
      t.oncomplete = () => resolve();
      t.onerror = () => reject(new Error(errPrefix + ((t.error && t.error.message) || '配额可能已满')));
      t.onabort = () => reject(new Error(errPrefix + '存储配额可能不足'));
    }));
  }

  /* 保存一条文件记录：{ id, honorId, name, type, size, blob } */
  function put(record) {
    return writeTxn(store => store.put(record), '写入附件失败：').then(() => record.id);
  }

  /* 批量写入：整个事务要么全部成功、要么全部失败回滚，不产生部分成功。 */
  function putMany(records) {
    if (!records || !records.length) return Promise.resolve([]);
    return writeTxn(store => {
      records.forEach(rec => store.put(rec));
    }, '批量写入附件失败：').then(() => ({ saved: records.length, failed: 0 }));
  }

  /* 读取一条：返回 { id, honorId, name, type, size, blob } */
  function get(id) {
    return readTxn(store => store.get(id), true).then(result => result || null);
  }

  /* 列出某条荣誉的全部附件（原始记录，含 blob） */
  function listByHonor(honorId) {
    return readTxn(store => store.index('honorId').getAll(honorId), true).then(result => result || []);
  }

  /* 只取“是否存在”，不加载 blob（详情列表用，省内存）。
     与 get 一致：只有请求成功且 getKey 结果不存在才返回 false；
     打开/事务/请求失败一律 reject，避免把暂时读不出的附件当成永久缺失。
     复用 readTxn：closed/invalidstate 自动重置缓存并重开一次。 */
  function has(id) {
    return readTxn(store => store.getKey(id), true).then(result => result != null);
  }

  function remove(id) {
    return writeTxn(store => store.delete(id), '删除附件失败：').then(() => true);
  }

  function removeMany(ids) {
    if (!ids || !ids.length) return Promise.resolve(true);
    return writeTxn(store => {
      ids.forEach(id => store.delete(id));
    }, '批量删除附件失败：').then(() => true);
  }

  /* 统计：条数与总体积（浏览器配额估算） */
  function usage() {
    const info = { count: 0, bytes: 0, quota: null, quotaUsed: null };
    const countP = tx('readonly').then(store => new Promise(resolve => {
      const req = store.openCursor();
      req.onsuccess = () => {
        const cur = req.result;
        if (!cur) { resolve(true); return; }
        info.count++;
        info.bytes += (cur.value && cur.value.size) || 0;
        cur.continue();
      };
      req.onerror = () => resolve(false);
    })).catch(() => false);

    const quotaP = (global.navigator && navigator.storage && navigator.storage.estimate)
      ? navigator.storage.estimate().then(e => { info.quota = e.quota; info.quotaUsed = e.usage; }).catch(() => {})
      : Promise.resolve();

    return Promise.all([countP, quotaP]).then(() => info);
  }

  /* 清空全部附件 */
  function clearAll() {
    return writeTxn(store => store.clear(), '清空附件失败：').then(() => true);
  }

  /* 把 blob 变成可下载的临时 URL（调用方负责 revoke） */
  function toObjectURL(blob) {
    return URL.createObjectURL(blob);
  }

  global.HHFileStore = {
    get isSupported() { return !!global.indexedDB; },
    get lastError() { return unavailableReason; },
    open: openDB,
    put: put,
    putMany: putMany,
    get: get,
    has: has,
    listByHonor: listByHonor,
    remove: remove,
    removeMany: removeMany,
    usage: usage,
    clearAll: clearAll,
    toObjectURL: toObjectURL,
    /* 仅供本地自动化测试：重置内部连接缓存（不改变任何公共行为） */
    _resetForTests: resetCache
  };
})(window);
