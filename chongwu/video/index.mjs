import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { createJobs } from './jobs.mjs';
import { createMediaStore } from './media.mjs';
import { createMuseProvider } from './muse.mjs';
import { isId, safeError, VideoError } from './storage.mjs';
import { createCustomConfig } from '../custom-config.mjs';
import { findMediaExecutable } from '../media-tools.mjs';
import { museStandalone } from '../muse-standalone.mjs';

const prefix = '/cw/video';
const localHosts = new Set(['localhost', '127.0.0.1', '[::1]']);
const maxJson = 160 * 1024;

function json(res, status, value) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff' });
  res.end(JSON.stringify(value));
}

function fail(code, message, status) {
  throw new VideoError(code, message, status);
}

export function requireLocalRequest(req) {
  try {
    const host = new URL(`http://${req.headers.host}`).hostname;
    const origin = req.headers.origin && new URL(req.headers.origin);
    if (localHosts.has(host) && req.headers['sec-fetch-site'] !== 'cross-site' &&
      (!origin || (localHosts.has(origin.hostname) && origin.host === req.headers.host))) return;
  } catch {}
  fail('origin_denied', '请从本机画布发起视频操作。', 403);
}

function checkSize(req, maxBytes) {
  const size = Number(req.headers['content-length']);
  if (Number.isFinite(size) && size > maxBytes) fail('too_large', '本次请求超过本机处理上限。', 413);
}

async function bodyJson(req, optional = false) {
  checkSize(req, maxJson);
  let bytes = 0;
  const chunks = [];
  for await (const part of req) {
    bytes += part.length;
    if (bytes > maxJson) fail('too_large', '任务参数过长。', 413);
    chunks.push(part);
  }
  if (!bytes && optional) return {};
  if (!/^application\/json(?:;|$)/i.test(req.headers['content-type'] || '')) {
    fail('bad_request', '请用 JSON 提交任务参数。', 415);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    fail('bad_request', '任务参数不是有效 JSON。', 400);
  }
}

function readRange(value, size) {
  const matched = /^bytes=(\d*)-(\d*)$/.exec(value);
  if (!matched || (matched[1] === '' && matched[2] === '')) return null;
  const start = matched[1] === '' ? Math.max(0, size - Number(matched[2])) : Number(matched[1]);
  const end = matched[1] === '' || matched[2] === '' ? size - 1 : Math.min(size - 1, Number(matched[2]));
  return Number.isSafeInteger(start) && Number.isSafeInteger(end) && start >= 0 && end >= start && start < size ? { start, end } : null;
}

async function streamMedia(req, res, media, record, download) {
  const path = media.pathOf(record);
  const info = await stat(path).catch(() => null);
  if (!info?.isFile() || !info.size) fail('media_missing', '本机素材文件已丢失。', 404);
  const size = info.size;
  const headers = { 'Accept-Ranges': 'bytes', 'Content-Type': record.type,
    'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' };
  if (download) headers['Content-Disposition'] = `attachment; filename*=UTF-8''${encodeURIComponent(record.name).replace(/[!'()*]/g, (value) => `%${value.charCodeAt(0).toString(16)}`)}`;
  const range = req.headers.range;
  const selected = range ? readRange(range, size) : null;
  if (range && !selected) {
    res.writeHead(416, { ...headers, 'Content-Range': `bytes */${size}` });
    res.end();
    return;
  }
  if (selected) headers['Content-Range'] = `bytes ${selected.start}-${selected.end}/${size}`;
  headers['Content-Length'] = selected ? selected.end - selected.start + 1 : size;
  res.writeHead(selected ? 206 : 200, headers);
  if (req.method === 'HEAD') res.end();
  else await pipeline(createReadStream(path, selected || {}), res);
}

export function createVideoHandler(options = {}) {
  const root = resolve(options.root ?? process.env.CHONGWU_VIDEO_DATA_DIR ?? join(process.env.LOCALAPPDATA || homedir(), 'ChongwuCanvas', 'video'));
  const ffmpeg = options.ffmpeg ?? findMediaExecutable('ffmpeg');
  const ffprobe = options.ffprobe ?? findMediaExecutable('ffprobe');
  const maxUpload = options.maxUpload ?? 512 * 1024 ** 2;
  const media = createMediaStore({ root, ffmpeg, ffprobe, maxUpload });
  const customConfig = createCustomConfig(root, options.custom);
  const provider = options.provider ?? createMuseProvider({ media, standalone: options.standalone ?? museStandalone,
    fetchImpl: options.fetchImpl, getCustom: customConfig.get });
  const jobs = createJobs({ root, media, provider, pollMs: options.pollMs, maxWorkers: options.maxWorkers });
  let startup;
  function init() {
    return startup ??= media.init().then(jobs.init);
  }

  async function handle(req, res, pathname) {
    if (pathname !== prefix && !pathname?.startsWith(`${prefix}/`)) return false;
    try {
      requireLocalRequest(req);
      const url = new URL(req.url, 'http://localhost');
      const suffix = pathname.slice(prefix.length);
      const method = req.method;
      if (suffix === '/custom-config') {
        if (method === 'GET') json(res, 200, await customConfig.view());
        else if (method === 'PUT') json(res, 200, await customConfig.save(await bodyJson(req)));
        else fail('method_not_allowed', '这个渠道设置只支持读取和保存。', 405);
        return true;
      }
      await init();
      if (suffix === '/health' && method === 'GET') {
        const localConfigured = await provider.configured();
        const customConfigured = typeof provider.customConfigured === 'function'
          ? await provider.customConfigured() : Boolean(provider.customConfigured);
        json(res, 200, { ok: true, ffmpeg: Boolean(ffmpeg && ffprobe),
          provider: { configured: localConfigured || customConfigured, localConfigured, customConfigured,
            channels: customConfigured ? ['muse', 'custom'] : ['muse'] },
          limits: { uploadBytes: maxUpload, segments: 60, tailSegments: 10 } });
      } else if (suffix === '/media' && method === 'POST') {
        checkSize(req, maxUpload);
        const name = url.searchParams.get('name');
        const origin = url.searchParams.get('origin') === 'import' ? 'import' : undefined;
        json(res, 201, media.expose(await media.fromStream(req, name, undefined, undefined, origin)));
      } else if (suffix === '/media' && method === 'GET') {
        const kind = url.searchParams.get('kind');
        const origin = url.searchParams.get('origin');
        if (kind && !['video', 'image', 'audio'].includes(kind)) fail('invalid_input', '未知素材类型。', 400);
        json(res, 200, { media: await media.list(kind, origin) });
      } else if (/^\/media\/[^/]+$/.test(suffix) && (method === 'GET' || method === 'HEAD')) {
        const record = await media.find(suffix.slice(7));
        await streamMedia(req, res, media, record, url.searchParams.get('download') === '1');
      } else if (/^\/media\/[^/]+\/frames$/.test(suffix) && method === 'POST') {
        const record = await media.find(suffix.split('/')[2], 'video');
        const requested = await bodyJson(req, true);
        const count = requested?.count ?? 3;
        if (!Number.isInteger(count) || count < 1 || count > 12) fail('invalid_input', '请选择 1–12 帧。', 400);
        const abort = new AbortController();
        res.once('close', () => abort.abort());
        json(res, 201, { frames: await media.frames(record, count, abort.signal) });
      } else if (suffix === '/jobs' && method === 'GET') {
        json(res, 200, { jobs: jobs.list({ projectId: url.searchParams.get('projectId') ?? undefined,
          workflowNodeId: url.searchParams.get('workflowNodeId') ?? undefined }) });
      } else if (suffix === '/jobs' && method === 'POST') {
        json(res, 202, await jobs.create(await bodyJson(req), req.headers['idempotency-key']));
      } else {
        const match = /^\/jobs\/([^/]+)(?:\/(cancel|retry))?$/.exec(suffix);
        if (!match || !isId(match[1])) fail('not_found', '找不到这个视频操作。', 404);
        const [, id, action] = match;
        if (!action && method === 'GET') json(res, 200, jobs.get(id));
        else if (action === 'cancel' && method === 'POST') json(res, 200, await jobs.cancel(id));
        else if (action === 'retry' && method === 'POST') json(res, 202, await jobs.retry(id, await bodyJson(req, true)));
        else fail('method_not_allowed', '这个视频操作不支持当前请求方式。', 405);
      }
    } catch (error) {
      if (!res.headersSent && !res.destroyed) json(res, error instanceof VideoError ? error.httpStatus : 500, { error: safeError(error) });
      else if (!res.writableEnded) res.destroy();
    }
    return true;
  }

  const importMedia = async (stream, name, kind, signal) => {
    await init();
    return media.expose(await media.fromStream(stream, name, kind, signal, 'import'));
  };
  return Object.assign(handle, { init, close: jobs.close, importMedia });
}

let instance;
const defaultHandler = () => instance ??= createVideoHandler();
export const initializeVideo = () => defaultHandler().init();
export const handleVideo = (req, res, pathname) => defaultHandler()(req, res, pathname);
export const saveImportedMedia = (stream, name, kind, signal) => defaultHandler().importMedia(stream, name, kind, signal);
