import { createReadStream } from 'node:fs';
import { VideoError } from './storage.mjs';

const localNames = ['127.0.0.1', 'localhost', '[::1]'];
const taskPattern = /^[A-Za-z0-9_-]{1,120}$/;
const approvals = new Set(['approval_required', 'requires_approval', 'waiting_approval', 'awaiting_approval',
  'pending_approval', 'approval_pending', 'needs_approval', 'manual_approval_required']);
const complete = new Set(['completed', 'success', 'succeeded', 'done']);
const failed = new Set(['failed', 'error', 'cancelled', 'canceled', 'expired', 'rejected']);
const tag = (value) => typeof value === 'string' ? value.trim().toLowerCase().replace(/[ -]/g, '_') : '';

const offline = () => new VideoError('provider_unavailable', '暂时无法连接本机 Muse 服务，请检查对应的接口。', 503);
const unknown = () => new VideoError('submission_unknown', '提交结果待核对。请先到 Muse 原渠道查看，避免重复生成。', 409);
const noKey = () => new VideoError('provider_not_configured', '本机 Muse 连接尚未配置。', 503);
const customNoKey = () => new VideoError('custom_not_configured', '请先连接独立视频渠道。', 503);
const customChanged = (binding) => new VideoError('custom_channel_changed', binding
  ? '独立渠道的地址、密钥或模型已变更，原任务已暂停。恢复提交时的渠道后可继续查询。'
  : '原任务没有可验证的渠道绑定，已暂停。请到提交时的原渠道核对。', 409);

const parse = async (response) => response.json().catch(() => null);
const payload = (outer) => outer?.data && typeof outer.data === 'object' && !Array.isArray(outer.data) ? outer.data : outer;

function getTaskId(body) {
  return [body?.id, body?.task_id, body?.taskId].find((id) => typeof id === 'string' && taskPattern.test(id));
}

function mediaUrl(endpoint, value) {
  if (typeof value !== 'string') return null;
  try {
    const url = new URL(value, endpoint.origin);
    const target = new URL(endpoint.origin);
    const sameOrigin = url.origin === target.origin || (endpoint.local && url.protocol === target.protocol &&
      url.port === target.port && localNames.includes(url.hostname));
    const resource = url.pathname.slice(endpoint.prefix.length);
    if (sameOrigin && !url.username && !url.password && !url.hash && url.pathname.startsWith(`${endpoint.prefix}/`) &&
      /^\/media\/[A-Za-z0-9_.-]+$/.test(resource)) return new URL(url.pathname + url.search, target);
  } catch {}
  return null;
}

export function customEndpoint(settings) {
  if (!settings || ![settings.baseUrl, settings.key, settings.model].every((value) => typeof value === 'string' && value.trim())) return null;
  try {
    const url = new URL(settings.baseUrl.trim());
    if (url.protocol !== 'https:' && !(url.protocol === 'http:' && localNames.includes(url.hostname))) return null;
    if (url.username || url.password || url.hash || url.search) return null;
    return { origin: url.origin, prefix: url.pathname.replace(/\/+$/, '') || '/v1', key: settings.key.trim(), model: settings.model.trim() };
  } catch {
    return null;
  }
}

const retired = () => new VideoError('retired_muse_task', '这笔任务属于先前的线路，请在原 Muse 对话查看。新任务可选崇伍 Muse。', 409);

export function createMuseProvider({ media, standalone, fetchImpl = fetch, getCustom }) {
  async function readCustom() {
    const settings = await getCustom?.();
    return settings ? customEndpoint(settings) : null;
  }

  async function captureBinding(channel) {
    if (channel !== 'custom') return undefined;
    const settings = await getCustom?.();
    if (!settings?.binding || !customEndpoint(settings)) throw customNoKey();
    return settings.binding;
  }

  async function endpointFor(channel, binding) {
    if (channel !== 'custom') throw retired();
    const settings = await getCustom?.();
    const endpoint = customEndpoint(settings);
    if (!binding || !endpoint || settings.binding !== binding) throw customChanged(binding);
    return endpoint;
  }

  async function api(endpoint, route, { method = 'GET', body, signal, timeout = 20_000 } = {}) {
    const key = endpoint.key;
    if (!key) throw noKey();
    const url = typeof route === 'string' ? new URL(endpoint.prefix + route.slice(3), endpoint.origin) : route;
    if (url.origin !== endpoint.origin) throw offline();
    const deadline = AbortSignal.timeout(timeout);
    const abort = signal ? AbortSignal.any([signal, deadline]) : deadline;
    try {
      return await fetchImpl(url, {
        method, body, redirect: 'manual', signal: abort,
        headers: { Authorization: `Bearer ${key}` },
      });
    } catch (error) {
      signal?.throwIfAborted();
      throw method === 'POST' ? unknown() : offline();
    }
  }

  async function submit(input, files, binding, requestKey) {
    const local = input.channel === 'muse';
    const endpoint = local ? undefined : await endpointFor(input.channel, binding);
    const form = new FormData();
    const resolution = input.resolution || '720p';
    const ratio = input.ratio || '16:9';
    const [width, height] = (ratio === 'auto' ? '16:9' : ratio).split(':').map(Number);
    const factor = Number.parseInt(resolution, 10) / Math.min(width, height);
    const size = `${Math.round(width * factor / 2) * 2}x${Math.round(height * factor / 2) * 2}`;
    for (const [field, value] of Object.entries({ model: input.model || endpoint?.model || 'muse-video', prompt: input.prompt,
      ratio, size, resolution_name: resolution, seconds: input.seconds, generate_audio: input.generateAudio ?? true, watermark: false,
      mode: files.firstFrame ? (files.images.length ? 'first_ref' : 'frames') : 'reference' })) {
      form.append(field, String(value));
    }
    if (files.firstFrame) {
      const frame = await media.blob(files.firstFrame);
      form.append('first_frame', frame, files.firstFrame.name);
      if (!files.images.length) form.append('images', frame, files.firstFrame.name);
    }
    for (const image of files.images) form.append('image[]', await media.blob(image), image.name);
    if (files.video) form.append('video[]', await media.blob(files.video), files.video.name);
    if (local) return (await standalone.submitVideo(form, requestKey)).id;
    await endpointFor(input.channel, binding);
    const response = await api(endpoint, '/v1/videos', { method: 'POST', body: form, timeout: 180_000 });
    const body = payload(await parse(response));
    const id = getTaskId(body);
    if (id) return id;
    if (body?.not_submitted === true || [400, 401, 403, 404, 405, 413, 415, 422].includes(response.status)) {
      throw new VideoError('provider_rejected', '本机 Muse 接口拒绝了本次提交。请检查连接、模型和素材格式。', 422);
    }
    throw unknown();
  }

  async function status(channel, id, signal, binding) {
    if (!taskPattern.test(id)) throw new VideoError('task_invalid', '原任务号无法读取。', 409);
    let body;
    if (channel === 'muse') body = await standalone.videoStatus(id);
    else if (channel !== 'custom') return { state: 'unknown', code: 'retired_muse_task', message: retired().message };
    else {
      const response = await api(await endpointFor(channel, binding), `/v1/videos/${encodeURIComponent(id)}`, { signal });
      if (response.status === 404) return { state: 'unknown', code: 'task_not_found', message: 'Muse 接口暂未找到原任务。请到原渠道核对。' };
      if (response.status === 401 || response.status === 403) throw new VideoError('provider_auth', 'Muse 的任务查询授权不可用。', 503);
      if (!response.ok) throw offline();
      body = payload(await parse(response));
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw offline();
    const state = tag(body.status || body.state || body.task_status);
    if (complete.has(state)) return { state: 'done', result: body };
    if (failed.has(state)) {
      if (body.background_readback === true && body.background_timeout === true) {
        return { state: 'unknown', code: 'background_timeout', message: 'Muse 暂未交付，仍可核对原任务。' };
      }
      return { state: body.submission_unknown ? 'unknown' : 'failed', code: body.submission_unknown ? 'submission_unknown' : 'provider_failed',
        message: body.user_error || 'Muse 已报告这笔任务结束。请在原渠道核对详情。' };
    }
    if (body.approval_required === true || body.requires_approval === true ||
      [state, tag(body.submission_state), tag(body.approval_state), tag(body.required_action?.type)].some((value) => approvals.has(value))) {
      return { state: 'approval', message: 'Muse 等待你审批，请到原 Muse 页面处理。' };
    }
    return { state: 'running', message: body.message || (body.background_readback
      ? 'Muse 暂未交付，正在查询原任务。' : '等待 Muse 交付。') };
  }

  async function download(channel, id, body, name, signal, binding) {
    if (channel === 'muse') {
      const task = await standalone.videoStatus(id);
      if (task.status !== 'completed') throw new VideoError('readback_failed', 'Muse 成片尚未取回。', 409);
      return media.fromStream(createReadStream(standalone.videoPath(id)), name, 'video', signal);
    }
    const endpoint = await endpointFor(channel, binding);
    const resultUrl = [body?.video_url, body?.result_url, body?.url, body?.result?.url, body?.content?.video_url, body?.content?.url]
      .map((value) => mediaUrl(endpoint, value)).find(Boolean);
    const contentRoute = `/v1/videos/${encodeURIComponent(id)}/content`;
    const read = (route) => api(endpoint, route, { signal, timeout: 300_000 });
    let response = await read(resultUrl || contentRoute);
    if (resultUrl && !response.ok) {
      await response.body?.cancel();
      response = await read(contentRoute);
    }
    if (response.status >= 300 && response.status < 400) {
      const redirected = mediaUrl(endpoint, response.headers.get('location'));
      if (redirected) {
        await response.body?.cancel();
        response = await read(redirected);
      }
    }
    if (!response.ok || !response.body) throw new VideoError('readback_failed', '无法取回原任务的成片。请查询原任务，不要重复提交。', 502);
    const record = await media.fromStream(response.body, name, 'video', signal);
    return record;
  }

  return { configured: async () => (await standalone.accountStatus()).online, customConfigured: async () => Boolean(await readCustom()),
    captureBinding, assertBinding: endpointFor, submit, status, download };
}
