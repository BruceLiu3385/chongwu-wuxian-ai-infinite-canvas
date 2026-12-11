import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { museStandalone } from './muse-standalone.mjs';
import { publisherConfig } from './publisher-config.mjs';

const publishReads = /^\/v1\/(accounts|platforms|accounts\/login\/[\w-]+|publish\/[\w-]+)$/;
const publishWrites = /^\/v1\/(files|publish|accounts\/login)$/;

function json(res, status, value) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(value));
}
const error = (res, status, message) => json(res, status, { error: { message } });

async function voice(req,res,list) {
  if (process.platform !== 'win32') return error(res, 503, '当前系统不提供 Windows 语音。');
  let input = '';
  if (!list) {
    let size = 0;
    const bytes = [];
    for await (const chunk of req) {
      size += chunk.length;
      if (size > 65536) return error(res, 413, '单次配音文本过长，请分段提交。');
      bytes.push(chunk);
    }
    let data;
    try { data = JSON.parse(Buffer.concat(bytes).toString('utf8')); }
    catch { return error(res, 400, '无效的配音参数。'); }
    if (typeof data.text !== 'string' || !data.text.trim() || data.text.length > 6000) return error(res, 400, '请输入 1 到 6000 个字的配音文案。');
    input = Buffer.from(JSON.stringify({ text: data.text, voice: typeof data.voice === 'string' ? data.voice : '' })).toString('base64');
  }
  const script = fileURLToPath(new URL('./windows-voice.ps1', import.meta.url));
  const child = spawn('powershell.exe', ['-NoLogo','-NoProfile','-NonInteractive','-File',script,...(list ? ['-List'] : [])],
    { windowsHide: true, stdio: ['pipe','pipe','ignore'] });
  const chunks = [];
  const stop = () => child.kill();
  res.once('close', stop);
  child.stdout.on('data', chunk => chunks.push(chunk));
  child.stdin.on('error', () => {});
  child.stdin.end(input);
  let code;
  try { code = await new Promise((ok, fail) => { child.once('error', fail); child.once('close', ok); }); }
  catch { code = -1; }
  res.off('close', stop);
  if (res.destroyed) return;
  if (code !== 0) return error(res, 503, 'Windows 语音引擎未能完成合成，请检查已安装的系统语音。');
  const body = Buffer.concat(chunks);
  res.writeHead(200, { 'Content-Type': list ? 'application/json; charset=utf-8' : 'audio/wav', 'Content-Length': body.length, 'Cache-Control': 'no-store' });
  res.end(body);
}

async function publisherStatus() {
  const publisher = publisherConfig();
  if (!publisher) return { online: false };
  try {
    const response = await fetch(new URL('/v1/health', publisher.origin), {
      redirect: 'error', signal: AbortSignal.timeout(3000), headers: { Authorization: 'Bearer ' + publisher.key },
    });
    const data = await response.json().catch(() => null);
    return { online: response.ok && data !== null && data.ok !== false };
  } catch {
    return { online: false };
  }
}

export async function handleServices(req, res, url) {
  const path = url.pathname;
  if (path === '/cw/services' && req.method === 'GET') {
    const [museAccounts, publisher] = await Promise.all([museStandalone.accountStatus(), publisherStatus()]);
    json(res, 200, { services: { muse: { online: museAccounts.online }, publisher },
      systemVoice: process.platform === 'win32', museAccounts });
    return true;
  }
  if (path === '/cw/voice/windows' && ['GET','POST'].includes(req.method)) {
    await voice(req, res, req.method === 'GET'); return true;
  }
  const endpoint = /^\/cw\/bridge\/publisher(\/v1\/[a-zA-Z0-9_./-]+)$/.exec(path)?.[1];
  if (!endpoint) return false;
  const read = req.method === 'GET' || req.method === 'HEAD';
  const write = req.method === 'POST';
  if (!(read && publishReads.test(endpoint) || write && publishWrites.test(endpoint))) {
    error(res, 405, '这项发布操作不可用。');
    return true;
  }
  const publisher = publisherConfig();
  if (!publisher) { error(res, 503, '未配置发布渠道。请使用各平台创作中心发布，或另行连接发布服务。'); return true; }
  const dest = new URL(endpoint, publisher.origin);
  for (const field of ['name','days']) if (url.searchParams.has(field)) dest.searchParams.set(field, url.searchParams.get(field));
  const headers = { Authorization: 'Bearer ' + publisher.key };
  for (const name of ['content-type','range','accept','idempotency-key','content-length']) if (req.headers[name]) headers[name] = req.headers[name];
  const controller = new AbortController();
  const close = () => controller.abort();
  res.once('close', close);
  try {
    const upstream = await fetch(dest, { method: req.method, headers, redirect: 'error', signal: controller.signal,
      ...(write ? { body: req, duplex: 'half' } : {}) });
    const responseHeaders = { 'Cache-Control': 'no-store' };
    for (const field of ['content-type','content-range','accept-ranges']) if (upstream.headers.has(field)) responseHeaders[field] = upstream.headers.get(field);
    res.writeHead(upstream.status, responseHeaders);
    if (upstream.body) await pipeline(Readable.fromWeb(upstream.body), res); else res.end();
  } catch {
    if (!res.headersSent && !res.destroyed) error(res, 503, '暂时无法连接所配置的发布服务。');
    else if (!res.destroyed) res.destroy();
  } finally { res.off('close', close); }
  return true;
}
