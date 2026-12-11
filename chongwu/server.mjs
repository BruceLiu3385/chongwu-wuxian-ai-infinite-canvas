import { createServer } from 'node:http';
import { createReadStream } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { extname, isAbsolute, join, relative, resolve } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { handleServices } from './services.mjs';
import { handleSkills } from './skills.mjs';
import { handleImport } from './import.mjs';
import { handleAsr } from './asr.mjs';
import { museStandalone } from './muse-standalone.mjs';
import { dataDirectory, gatewayInstance, projectRoot } from './runtime.mjs';

const dist = join(projectRoot, 'apps/web/dist');
const version = (await readFile(join(projectRoot, 'VERSION'), 'utf8')).trim().replace(/^v/, '');
process.env.CHONGWU_VIDEO_DATA_DIR ||= join(dataDirectory, 'video');
const { handleVideo, initializeVideo } = await import('./video/index.mjs');
const { handleAgent } = await import('./agent/server.mjs');
const port = Number(process.env.CHONGWU_PORT || 4317);
const types = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css', '.js': 'text/javascript',
  '.json': 'application/json', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.svg': 'image/svg+xml', '.webp': 'image/webp', '.gif': 'image/gif', '.woff2': 'font/woff2',
  '.ico': 'image/x-icon', '.wasm': 'application/wasm', '.mp3': 'audio/mpeg', '.mp4': 'video/mp4',
};

function problem(res, status, message) {
  if (res.headersSent) { res.destroy(); return; }
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify({ error: { message } }));
}

const server = createServer(async (req, res) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'same-origin');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  try {
    if (![ `127.0.0.1:${port}`, `localhost:${port}` ].includes(req.headers.host)) {
      return problem(res, 403, '请使用本机画布地址。');
    }
    const origin = 'http://' + req.headers.host;
    const url = new URL(req.url, origin);
    if (url.origin !== origin) return problem(res, 403, '地址无效。');
    if (url.pathname.startsWith('/cw/')) {
      if (req.headers['sec-fetch-site'] === 'cross-site' || (req.headers.origin && req.headers.origin !== origin)) {
        return problem(res, 403, '请从本机画布发起操作。');
      }
      if (url.pathname === '/cw/health' && req.method === 'GET') {
        res.setHeader('Content-Type', 'application/json');
        return res.end(JSON.stringify({ product: 'chongwu-canvas', name: '崇伍无限画布', version, instance: gatewayInstance }));
      }
      const previousMuse = /^(\/cw\/bridge\/(?:old|new))\/v1\/(models|videos(?:\/[\w-]+(?:\/content)?)?)$/.exec(url.pathname);
      if (previousMuse) url.pathname = '/cw/muse/v1/' + previousMuse[2];
      if (await museStandalone.handle(req, res, url)) return;
      if (await handleVideo(req, res, url.pathname)) return;
      if (await handleAgent(req, res, url.pathname)) return;
      if (await handleServices(req, res, url)) return;
      if (await handleSkills(req, res, url)) return;
      if (await handleImport(req, res, url)) return;
      if (await handleAsr(req, res, url.pathname)) return;
      return problem(res, 404, '接口不存在。');
    }
    if (!['GET', 'HEAD'].includes(req.method)) return problem(res, 405, '此地址只支持读取。');
    let file = resolve(dist, '.' + decodeURIComponent(url.pathname));
    const inside = relative(dist, file);
    if (inside.startsWith('..') || isAbsolute(inside)) return problem(res, 404, '文件不存在。');
    const info = await stat(file).catch(() => null);
    if (!info?.isFile()) {
      if (extname(url.pathname) || url.pathname.startsWith('/assets/')) return problem(res, 404, '文件不存在。');
      file = join(dist, 'index.html');
    }
    const size = (await stat(file)).size;
    res.writeHead(200, { 'Content-Type': types[extname(file)] || 'application/octet-stream', 'Content-Length': size,
      'Cache-Control': file.includes(join('dist', 'assets') + '/') || /[\\/]assets[\\/].+-[\w-]{8}\./.test(file) ? 'public, max-age=31536000, immutable' : 'no-cache' });
    if (req.method === 'HEAD') return res.end();
    await pipeline(createReadStream(file), res);
  } catch (err) {
    if (res.destroyed) return;
    problem(res, err.status || 500, err.publicMessage || '本机服务未能完成请求，请查看连接状态或运行日志。');
    if (!err.publicMessage) console.error('[崇伍]', req.method, err.code || err.name);
  }
});

server.on('error', (err) => {
  console.error(err.code === 'EADDRINUSE' ? `端口 ${port} 正在使用。请打开已有画布，或通过 CHONGWU_PORT 选择其他端口。` : err.message);
  process.exitCode = 1;
});
await stat(join(dist, 'index.html')).catch(() => { throw Error('尚未构建网页。请先运行 pnpm build:web。'); });
server.listen(port, '127.0.0.1', () => {
  console.log(`崇伍无限画布  http://127.0.0.1:${port}/`);
  initializeVideo().catch(() => console.error('视频队列暂时无法恢复，请检查数据目录。'));
});
