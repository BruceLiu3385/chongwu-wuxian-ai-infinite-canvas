import { requireLocalRequest, saveImportedMedia } from './video/index.mjs';
import { publisherConfig } from './publisher-config.mjs';
import { safeError, VideoError } from './video/storage.mjs';

const path = '/cw/import';
const hexId = /^[0-9a-f]{32}$/;
const limit = 8192;

const platforms = {
  douyin: { name: '抖音', search: (term) => `https://www.douyin.com/search/${term}?type=video` },
  kuaishou: { name: '快手', search: (term) => `https://www.kuaishou.com/search/video?searchKey=${term}` },
  xhs: { name: '小红书', search: (term) => `https://www.xiaohongshu.com/search_result?keyword=${term}` },
  bilibili: { name: 'B站', search: (term) => `https://search.bilibili.com/video?keyword=${term}` },
  tiktok: { name: 'TikTok', search: (term) => `https://www.tiktok.com/search/video?q=${term}` },
  twitter: { name: 'X', search: (term) => `https://x.com/search?q=${term}%20filter%3Avideos&f=live` },
};

const sites = [
  { platform: 'douyin', hosts: ['www.douyin.com', 'douyin.com'], pattern: /^\/(?:share\/)?(?:video|note)\/\d{10,22}\/?$/ },
  { platform: 'douyin', hosts: ['v.douyin.com'], pattern: /^\/[\w-]{2,48}\/?$/ },
  { platform: 'kuaishou', hosts: ['www.kuaishou.com', 'kuaishou.com'], pattern: /^\/(?:short-video|photo)\/[\w-]{5,48}\/?$/ },
  { platform: 'kuaishou', hosts: ['v.kuaishou.com'], pattern: /^\/[\w-]{2,48}\/?$/ },
  { platform: 'xhs', hosts: ['www.xiaohongshu.com', 'xiaohongshu.com'], pattern: /^\/(?:explore|discovery\/item)\/[a-f0-9]{24}\/?$/i },
  { platform: 'xhs', hosts: ['xhslink.com', 'www.xhslink.com'], pattern: /^\/(?:a\/)?[\w-]{2,48}\/?$/ },
  { platform: 'bilibili', hosts: ['www.bilibili.com', 'm.bilibili.com', 'bilibili.com'], pattern: /^\/video\/(?:BV[\da-z]+|av\d+)\/?$/i },
  { platform: 'bilibili', hosts: ['b23.tv'], pattern: /^\/[\w-]{2,48}\/?$/ },
  { platform: 'tiktok', hosts: ['www.tiktok.com', 'tiktok.com'], pattern: /^\/@[\w.-]+\/(?:video|photo)\/\d{10,22}\/?$/ },
  { platform: 'tiktok', hosts: ['vm.tiktok.com', 'vt.tiktok.com'], pattern: /^\/[\w-]{2,48}\/?$/ },
  { platform: 'twitter', hosts: ['x.com', 'www.x.com', 'twitter.com', 'www.twitter.com'], pattern: /^\/(?:[\w]{1,15}\/status|i\/(?:web\/)?status)\/\d{5,25}(?:\/video\/1)?\/?$/ },
  { platform: 'youtube', hosts: ['www.youtube.com', 'm.youtube.com', 'youtube.com'], pattern: /^\/(?:shorts\/[\w-]{11}|watch)\/?$/ },
  { platform: 'youtube', hosts: ['youtu.be'], pattern: /^\/[\w-]{11}\/?$/ },
  { platform: 'instagram', hosts: ['instagram.com', 'www.instagram.com'], pattern: /^\/(?:reel|p|tv)\/[\w-]{4,48}\/?$/ },
];

const badLink = () => new VideoError('invalid_public_link', '请输入支持平台的公开作品链接。');
const unavailable = () => new VideoError('publisher_unavailable', '公开链接导入需要已配置且支持此功能的发布服务，也可以使用本地素材。', 503);
const safeText = (value, max) => typeof value === 'string' ? value.trim().slice(0, max) : '';

function canonicalPublicLink(value) {
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.port || url.username || url.password) return null;
    const site = sites.find(({ hosts, pattern }) => hosts.includes(url.hostname) && pattern.test(url.pathname));
    if (!site) return null;
    const watchId = url.searchParams.get('v');
    url.hash = '';
    url.search = '';
    if (site.platform === 'youtube' && url.pathname.replace(/\/$/, '') === '/watch') {
      if (!/^[\w-]{11}$/.test(watchId || '')) return null;
      url.searchParams.set('v', watchId);
    }
    return { platform: site.platform, url: url.toString() };
  } catch {
    return null;
  }
}

function linkFromShare(value) {
  if (typeof value !== 'string' || value.length > limit) throw badLink();
  for (const candidate of value.matchAll(/https:\/\/[^\s<>"'，。；】）]+/gi)) {
    const match = canonicalPublicLink(candidate[0].replace(/[),.;]+$/, ''));
    if (match) return match;
  }
  throw badLink();
}

function searchInput(body) {
  const { platform, page = 1 } = body ?? {};
  const query = typeof body?.query === 'string' ? body.query.normalize('NFKC').trim() : '';
  const privateQuery = /\b(?:authorization|cookie|bearer)\b|(?:api|access|refresh|secret|session)[ _-]?(?:key|token|secret)|\b(?:token|password)\b|\bsk-[\w-]{8,}|\d{11,19}/i;
  if (!Object.hasOwn(platforms, platform) || !Number.isInteger(page) || page < 1 || page > 20 ||
    !query || query.length > 72 || !/^[\p{L}\p{N}\p{M} .,\-]+$/u.test(query) || privateQuery.test(query)) {
    throw new VideoError('invalid_search', '请输入公开作品关键词，使用文字、数字或空格。');
  }
  return { platform, query, page };
}

function json(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
  res.end(JSON.stringify(body));
}

async function readBody(req) {
  if (!/^application\/json(?:;|$)/i.test(req.headers['content-type'] || '')) throw new VideoError('bad_request', '请求需使用 JSON。', 415);
  if (Number(req.headers['content-length']) > limit) throw new VideoError('too_large', '链接内容过长。', 413);
  let size = 0;
  const parts = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw new VideoError('too_large', '链接内容过长。', 413);
    parts.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(parts).toString('utf8')); }
  catch { throw new VideoError('bad_request', '请求内容无效。'); }
}

export function createImportHandler({ fetchImpl = fetch, getConfig = publisherConfig, storeMedia = saveImportedMedia } = {}) {
  async function helper(route, config, { data, signal, timeout = 30_000 } = {}) {
    const deadline = AbortSignal.timeout(timeout);
    const headers = { Authorization: `Bearer ${config.key}` };
    if (data) headers['Content-Type'] = 'application/json';
    try {
      return await fetchImpl(new URL(route, config.origin), { method: data ? 'POST' : 'GET', redirect: 'error',
        signal: signal ? AbortSignal.any([signal, deadline]) : deadline, headers, body: data && JSON.stringify(data) });
    } catch {
      signal?.throwIfAborted();
      throw unavailable();
    }
  }

  async function publisherHealth(config, signal) {
    if (!config) return { available: false, publicImport: false };
    try {
      const response = await helper('/v1/health', config, { signal, timeout: 5000 });
      const body = await response.json();
      const available = response.ok && body.ok !== false;
      return { available, publicImport: available && body.public_import_only === true };
    } catch {
      return { available: false, publicImport: false };
    }
  }

  async function imported(link, config, signal) {
    if (!(await publisherHealth(config, signal)).publicImport) throw unavailable();
    const response = await helper('/media/import', config, { data: { text: link.url, public_only: true }, signal, timeout: 15 * 60_000 });
    const result = await response.json().catch(() => null);
    if (!response.ok) throw new VideoError('public_import_failed', '发布器未能读取这条公开作品，请确认它可以公开播放或下载。', 422);
    if (!hexId.test(result?.import_id || '') || !Array.isArray(result.files) || result.files.length < 1 || result.files.length > 30) {
      throw new VideoError('bad_helper_receipt', '发布器未返回可导入的公开素材。', 502);
    }
    const expectedFiles = result.files.map((file) => {
      const route = `/media/import/files/${result.import_id}/${file?.file_id}`;
      if (!hexId.test(file?.file_id || '') || file.url !== route || !['video', 'image'].includes(file.kind)) {
        throw new VideoError('bad_helper_receipt', '发布器返回的文件清单无效。', 502);
      }
      const fallback = file.kind === 'video' ? '公开作品.mp4' : '公开作品.png';
      return { route, kind: file.kind, name: safeText(file.filename, 140) || safeText(result.title, 140) || fallback };
    });
    const media = [];
    let failed = 0;
    for (const file of expectedFiles) {
      try {
        const content = await helper(file.route, config, { signal, timeout: 300_000 });
        if (!content.ok || !content.body) throw unavailable();
        media.push(await storeMedia(content.body, file.name, file.kind, signal));
      } catch {
        signal.throwIfAborted();
        failed += 1;
      }
    }
    if (!media.length) throw new VideoError('media_unreadable', '发布器返回的文件无法读取或格式不受支持。', 422);
    return { media, failed, sourceUrl: link.url };
  }

  async function search(body, signal) {
    const input = searchInput(body);
    const searchUrl = platforms[input.platform].search(encodeURIComponent(input.query));
    if (body.usePublisherSession !== true) return { searchUrl, results: [] };
    const config = await getConfig();
    if (!config) throw unavailable();
    const response = await helper('/media/search', config, { data: input, signal });
    const result = await response.json().catch(() => null);
    if (!response.ok || result?.available === false || !Array.isArray(result?.results)) {
      throw new VideoError('search_unavailable', '发布器暂时无法搜索，请检查该平台账号的登录状态，或打开公开搜索页。', 503);
    }
    const seen = new Set();
    const results = [];
    for (const entry of result.results.slice(0, 50)) {
      const link = canonicalPublicLink(typeof entry === 'string' ? entry : entry?.url || entry?.source_url || entry?.link);
      if (!link || link.platform !== input.platform || seen.has(link.url)) continue;
      seen.add(link.url);
      results.push({ url: link.url, title: safeText(entry?.title, 160), author: safeText(entry?.author, 100) });
    }
    return { searchUrl, results, page: input.page };
  }

  return async function handle(req, res, url) {
    if (url.pathname !== path && !url.pathname.startsWith(`${path}/`)) return false;
    const abort = new AbortController();
    const stop = () => abort.abort();
    res.once('close', stop);
    try {
      requireLocalRequest(req);
      if (url.pathname === `${path}/health` && req.method === 'GET') {
        const health = await publisherHealth(await getConfig(), abort.signal);
        json(res, 200, { ...health, platforms: Object.entries(platforms).map(([id, item]) => ({ id, name: item.name })) });
      } else if (url.pathname === `${path}/link` && req.method === 'POST') {
        const body = await readBody(req);
        json(res, 201, await imported(linkFromShare(body?.text), await getConfig(), abort.signal));
      } else if (url.pathname === `${path}/search` && req.method === 'POST') {
        json(res, 200, await search(await readBody(req), abort.signal));
      } else {
        throw new VideoError('not_found', '找不到这项素材操作。', 404);
      }
    } catch (error) {
      if (!res.headersSent && !res.destroyed) json(res, error instanceof VideoError ? error.httpStatus : 500, { error: safeError(error) });
    } finally {
      res.off('close', stop);
    }
    return true;
  };
}

export const handleImport = createImportHandler();
