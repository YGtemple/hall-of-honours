/* 本地静态服务器（零依赖，仅用 Node 内置模块）
 * 以 http://127.0.0.1 方式打开本页，确保 IndexedDB 可用（附件才能保存原文件）。
 * 用法：
 *   node serve.js              默认端口 5173
 *   node serve.js 5183         指定端口
 *   node serve.js 5183 --open  启动后自动打开浏览器
 * 仅监听 127.0.0.1（回环地址），不对外网开放。
 */
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const { exec } = require('child_process');

const ROOT = path.resolve(__dirname);
const argv = process.argv.slice(2);
const PORT = Number(argv.find(a => /^\d+$/.test(a))) || 5173;
const AUTO_OPEN = argv.indexOf('--open') !== -1;

/* ROOT 的真实路径（解析 junction / symlink），用于阻止链接越界读取授权目录外文件 */
let rootReal = ROOT;
try {
  rootReal = fs.realpathSync(ROOT);
} catch (e) {
  rootReal = ROOT;
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.md': 'text/markdown; charset=utf-8'
};

/* path 是否位于 base 之内（含 base 本身）。
   用 path.relative 结果做“路径分隔符边界”判断，避免 startsWith 把
   C:\...\07-荣誉资料库-backup 这类同名前缀兄弟目录误认为在 ROOT 内。 */
function inside(base, target) {
  const rel = path.relative(base, target);
  if (rel === '') return true;                              // 就是 base 本身
  if (path.isAbsolute(rel)) return false;                   // 跨盘符
  if (rel === '..') return false;
  if (rel.startsWith('..' + path.sep)) return false;        // 逃逸到 base 之外
  return true;
}

/* 只允许本机回环 Host，防 DNS rebinding / 跨站经由 Host 头访问本服务 */
function allowedHost(hostHeader) {
  if (hostHeader === undefined) return true; // 极老客户端可能不带 Host，本地工具场景放行
  let h = String(hostHeader).trim().toLowerCase();
  if (!h) return false;
  if (h.startsWith('[')) {
    const end = h.indexOf(']');
    if (end === -1) return false;
    h = h.slice(1, end);
  } else {
    const idx = h.lastIndexOf(':');
    if (idx !== -1) h = h.slice(0, idx);
  }
  return h === 'localhost' || h === '127.0.0.1' || h === '::1';
}

function send(res, code, body, headers) {
  res.writeHead(code, Object.assign({
    'Content-Type': 'text/plain; charset=utf-8',
    'X-Content-Type-Options': 'nosniff'
  }, headers || {}));
  res.end(body);
}

const server = http.createServer((req, res) => {
  /* 1. Host 合理性检查 */
  if (!allowedHost(req.headers.host)) {
    send(res, 403, 'Forbidden');
    return;
  }

  /* 2. 原始请求行：NUL / 畸形编码直接拒绝 */
  const rawUrl = req.url || '';
  if (rawUrl.indexOf('\0') !== -1 || /%00/i.test(rawUrl)) {
    send(res, 400, 'Bad Request');
    return;
  }

  let pathname;
  try {
    pathname = new URL(rawUrl, 'http://localhost').pathname;
  } catch (e) {
    send(res, 400, 'Bad Request');
    return;
  }

  /* 3. 拒绝“编码后的路径分隔符/编码 NUL”——它们会在 decode 后变成穿越分隔符 */
  if (/%(2f|5c|00)/i.test(pathname)) {
    send(res, 400, 'Bad Request');
    return;
  }

  let urlPath;
  try {
    urlPath = decodeURIComponent(pathname);
  } catch (e) {
    send(res, 400, 'Bad Request');
    return;
  }
  if (urlPath.indexOf('\0') !== -1) {
    send(res, 400, 'Bad Request');
    return;
  }

  if (urlPath === '/' || urlPath === '') urlPath = '/index.html';

  // 浏览器默认会请求 /favicon.ico：直接回一个 SVG 印章图标，避免 404 噪音
  if (urlPath === '/favicon.ico') {
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 48 48">' +
      '<rect width="48" height="48" rx="9" fill="#1C3A30"/>' +
      '<circle cx="24" cy="24" r="15" fill="none" stroke="#C69A55" stroke-width="1.4"/>' +
      '<path d="M24 12.5 26.8 19.5 34.4 20.1 28.7 25 30.4 32.3 24 28.4 17.6 32.3 19.3 25 13.6 20.1 21.2 19.5Z" fill="#C69A55"/></svg>';
    res.writeHead(200, {
      'Content-Type': 'image/svg+xml',
      'Cache-Control': 'max-age=3600',
      'X-Content-Type-Options': 'nosniff'
    });
    res.end(svg);
    return;
  }

  /* 4. 词法边界：路径必须仍在 ROOT 内（拦截 ..、同名前缀兄弟目录、跨盘） */
  const filePath = path.resolve(ROOT, '.' + urlPath);
  if (!inside(ROOT, filePath)) {
    send(res, 403, 'Forbidden');
    return;
  }

  /* 5. 真实路径边界：拦截指向 ROOT 外的 junction / symlink。
         realpath 对不存在文件报 ENOENT，正好一并处理为 404。 */
  fs.realpath(filePath, (err, resolvedPath) => {
    if (err) {
      send(res, 404, '404 Not Found: ' + urlPath);
      return;
    }
    if (!inside(rootReal, resolvedPath)) {
      send(res, 403, 'Forbidden');
      return;
    }

    fs.stat(resolvedPath, (statErr, st) => {
      if (statErr || !st.isFile()) {
        send(res, 404, '404 Not Found: ' + urlPath);
        return;
      }

      res.writeHead(200, {
        'Content-Type': MIME[path.extname(resolvedPath).toLowerCase()] || 'application/octet-stream',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff'
      });

      const stream = fs.createReadStream(resolvedPath);
      stream.on('error', streamErr => {
        // 已开始写响应头后读取失败：销毁连接，避免 uncaught 崩溃进程
        console.error('读取文件失败：' + (streamErr && streamErr.message));
        res.destroy(streamErr);
      });
      stream.pipe(res);
    });
  });
});

server.on('error', err => {
  if (err.code === 'EADDRINUSE') {
    console.error('端口 ' + PORT + ' 已被占用，请换一个：node serve.js 5184');
  } else {
    console.error('启动失败：' + err.message);
  }
  process.exit(1);
});

server.listen(PORT, '127.0.0.1', () => {
  const url = 'http://127.0.0.1:' + PORT + '/';
  console.log('荣誉资料库 已启动: ' + url);
  console.log('根目录: ' + ROOT);
  console.log('监听: 127.0.0.1:' + PORT + '（仅本机，不对外网开放）');
  console.log('按 Ctrl+C 停止');

  if (AUTO_OPEN) {
    // Windows / macOS / Linux 通用打开方式
    const cmd = process.platform === 'win32'
      ? 'start "" "' + url + '"'
      : (process.platform === 'darwin' ? 'open "' + url + '"' : 'xdg-open "' + url + '"');
    exec(cmd, err => {
      if (err) console.log('（自动打开浏览器失败，请手动访问上面的地址）');
    });
  }
});
