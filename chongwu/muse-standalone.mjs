import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { dataDirectory } from './runtime.mjs';
import { createMuseBrowser, parseMuseThreadUrl } from './muse-browser.mjs';
import { museImageType, readMuseImageFile } from './muse-image-file.mjs';
import { readRecord, VideoError, writeRecord } from './video/storage.mjs';

const models = [
  { id: 'muse-video', capability: 'video', owned_by: 'chongwu' },
  { id: 'muse-spark', capability: 'text', owned_by: 'chongwu' },
  { id: 'muse-image', capability: 'image', owned_by: 'chongwu' },
];
const idPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const extensions = new Map(Object.entries({
  'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'video/mp4': 'mp4', 'video/quicktime': 'mov',
  'video/webm': 'webm', 'audio/mpeg': 'mp3', 'audio/wav': 'wav', 'audio/mp4': 'm4a', 'audio/ogg': 'ogg',
}));
const maxUpload = 512 * 1024 ** 2;
const maxTextRequest = 768 * 1024;
const pollDelay = 4_000;
const stableTextReads = 3;
const mediaFields = [['first_frame', '首帧'], ['last_frame', '尾帧'], ['image[]', '参考图'], ['video[]', '参考视频'], ['audio[]', '参考音频']];
const finalStatus = new Set(['failed', 'completed', 'unknown']);
const accountStates = new Set(['ready', 'login_required', 'unverified', 'unavailable']);

function json(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}

async function readOptional(directory, id) {
  try { return await readRecord(directory, id); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
}

async function readBody(req, limit, limitMessage = '提交的 Muse 素材超过本机处理上限。') {
  const declared = Number(req.headers['content-length']);
  if (declared > limit) throw new VideoError('too_large', limitMessage, 413);
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw new VideoError('too_large', limitMessage, 413);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size);
}

function requestId(requestKey, prefix = '') {
  const key = typeof requestKey === 'string' && /^[\w:.-]{1,200}$/.test(requestKey) ? requestKey : undefined;
  if (!key) return randomUUID();
  const digest = createHash('sha256').update(prefix).update(key).digest('hex');
  return `${digest.slice(0, 8)}-${digest.slice(8, 12)}-${digest.slice(12, 16)}-${digest.slice(16, 20)}-${digest.slice(20, 32)}`;
}

function prepareVideoInput(form) {
  const prompt = form.get('prompt');
  const modelId = form.get('model');
  const duration = String(form.get('seconds') ?? '6');
  if (typeof prompt !== 'string' || !prompt.trim() || !Number.isInteger(Number(duration)) || Number(duration) < 1 ||
      !/^muse-video(?:$|[-_ ].*)/i.test(typeof modelId === 'string' ? modelId : '')) {
    throw new VideoError('invalid_video', '请选择 Muse 视频模型，填写提示词及有效时长。');
  }
  const assets = mediaFields.flatMap(([field, role]) => form.getAll(field).map(file => ({ file, role })));
  if (assets.length === 0) assets.push(...form.getAll('images').map(file => ({ file, role: '参考图' })));
  if (assets.some(({ file }) => !(file instanceof File) || !file.size || !extensions.has(file.type))) {
    throw new VideoError('invalid_media', '仅支持常用图片、MP4/MOV/WebM 视频和音频参考。', 415);
  }
  const ratio = String(form.get('ratio') ?? '16:9');
  const resolution = String(form.get('resolution_name') ?? '720p');
  const output = [
    `请使用 Muse 自带的视频生成功能，只生成一条 ${Number(duration)} 秒的 MP4，并在当前对话附上成片。`,
    /^\d{1,2}:\d{1,2}$/.test(ratio) ? `目标比例 ${ratio}。` : '',
    /^(?:480p|720p|1080p|2160p)$/i.test(resolution) ? `目标清晰度 ${resolution}。` : '',
    form.get('generate_audio') === 'false' ? '请生成无声视频。' : '',
    assets.length ? '请按上传顺序使用这些素材：' + assets.map(({ role }, index) => `${index + 1}. ${role}`).join('，') + '。' : '',
    '请完成实际生成并返回 MP4。', prompt.trim(),
  ].filter(Boolean).join('\n');
  return { prompt: output, assets };
}

async function prepareImageInput(form) {
  const prompt = form.get('prompt');
  if (form.get('model') !== 'muse-image' || typeof prompt !== 'string' || !prompt.trim() || String(form.get('count') ?? '1') !== '1') {
    throw new VideoError('invalid_image', '请选择 muse-image 和图片提示词，每次提交一张静态图片。');
  }
  const assets = [];
  for (const file of form.getAll('image[]')) {
    if (!(file instanceof File) || !file.size || !file.type.startsWith('image/') || !extensions.has(file.type) ||
        museImageType(Buffer.from(await file.slice(0, 24).arrayBuffer())) !== file.type) {
      throw new VideoError('invalid_media', 'Muse 图片参考只接受有效的 PNG、JPEG 或 WebP。', 415);
    }
    const digest = createHash('sha256');
    for await (const bytes of file.stream()) digest.update(bytes);
    assets.push({ file, signature: digest.digest('hex') });
  }
  const ratio = String(form.get('ratio') ?? '');
  const output = [
    '请使用 Muse 自带的图像生成功能，只生成一张静态图片，并以可下载的图片附件交付到本次对话。',
    '请按下方创作要求实际生图，勿只返回描述或提示词。不要重新发送输入附件，也不要生成视频、动图或预览拼贴。',
    /^\d{1,2}:\d{1,2}$/.test(ratio) ? `目标画面比例 ${ratio}。` : '',
    assets.length ? `这里依次上传了 ${assets.length} 张参考图片。按提示词和上传顺序使用参考，保留指定人物特征。` : '',
    prompt.trim(),
  ].filter(Boolean).join('\n');
  return { prompt: output, assets };
}

export function createMuseStandalone({ root, browser = createMuseBrowser({ dataDir: join(root, 'browser') }) }) {
  const records = join(root, 'receipts');
  const textRecords = join(root, 'text-receipts');
  const imageRecords = join(root, 'image-receipts');
  const live = new Map();
  const accountChecks = new Map();
  const running = new Map();
  const accountQueue = new Map();
  const textSubmissions = new Map();
  let settingsQueue = Promise.resolve();
  const getSettings = async () => await readOptional(root, 'accounts') ?? { accounts: [] };
  const taskPath = (id) => join(root, 'tasks', id);
  const videoPath = (id) => join(taskPath(id), 'result.mp4');
  const imagePath = (id) => join(taskPath(id), 'result.image');
  const jobRecords = (kind) => kind === 'text' ? textRecords : kind === 'image' ? imageRecords : records;
  const save = (job) => writeRecord(jobRecords(job.kind), job.id, job);
  const getJob = (id, kind) => readOptional(jobRecords(kind), id);
  const getTextJob = (id) => getJob(id, 'text');

  function changeSettings(change) {
    const next = settingsQueue.then(async () => {
      const settings = await getSettings();
      const result = change(settings);
      await writeRecord(root, 'accounts', settings);
      return result;
    });
    settingsQueue = next.catch(() => {});
    return next;
  }

  async function accountStatus() {
    const settings = await getSettings();
    const selected = settings.defaultId;
    if (selected && live.get(selected)?.state === 'ready' && !accountChecks.has(selected)) {
      const reported = await browser.accountStatus(selected).catch(() => ({ state: 'unavailable' }));
      if (reported.state !== 'ready') live.set(selected, { state: accountStates.has(reported.state) ? reported.state : 'unverified', message: reported.message });
    }
    const accounts = settings.accounts.map(account => ({ ...account, state: 'unverified', ...live.get(account.id) }));
    return { accounts, defaultId: settings.defaultId, online: accounts.some(account => account.id === settings.defaultId && account.state === 'ready') };
  }

  async function checkAccount(id, action) {
    if (accountChecks.has(id)) return accountChecks.get(id);
    const work = (async () => {
      try {
        const result = await (action === 'open' ? browser.openAccount(id) : browser.accountStatus(id));
        const state = typeof result === 'string' ? result : result?.state;
        live.set(id, { state: accountStates.has(state) ? state : 'unverified', message: result?.message });
      } catch {
        live.set(id, { state: 'unavailable', message: 'Muse 授权窗口暂不可用，请检查本机 Chrome 或 Edge。' });
      }
      return accountStatus();
    })().finally(() => accountChecks.delete(id));
    accountChecks.set(id, work);
    return work;
  }

  function receipt(job) {
    return { id: job.id, status: job.status === 'unknown' ? 'failed' : job.status,
      ...(job.status === 'unknown' && { submission_unknown: true }),
      ...(job.threadUrl && { thread_url: job.threadUrl }),
      ...(job.status === 'approval' && { approval_required: true }),
      ...(job.message && { user_error: job.message, message: job.message }) };
  }

  function textReceipt(job) {
    return { id: job.id, status: job.status === 'submitting' ? 'running' : job.status,
      ...(job.threadUrl && { thread_url: job.threadUrl }),
      ...(job.status === 'completed' && { text: job.text }),
      ...(job.message && { message: job.message }) };
  }

  function schedule(job, operation) {
    if (running.has(job.id)) return;
    const previous = accountQueue.get(job.accountId) ?? Promise.resolve();
    const work = previous.then(operation).catch(async (error) => {
      const text = job.kind === 'text';
      const current = await getJob(job.id, job.kind);
      if (!current || finalStatus.has(current.status)) return;
      if (text) delete current.textCandidate;
      if (current.threadUrl) {
        current.status = 'running';
        current.lastCheckedAt = Date.now();
        current.message = text ? '暂时无法取回完整文本，画布会继续查询原 Muse 对话。'
          : error?.code === 'readback_failed' ? error.message
            : job.kind === 'image' ? '暂时无法取回图片，画布会继续查询原 Muse 对话。' : '暂时无法取回成片，画布会继续查询原 Muse 对话。';
      } else {
        current.status = 'unknown';
        current.message = '提交状态待核对，请到崇伍的 Muse 授权窗口查看原对话。';
      }
      await save(current);
    }).catch(() => {}).finally(() => {
      running.delete(job.id);
      if (accountQueue.get(job.accountId) === work) accountQueue.delete(job.accountId);
    });
    running.set(job.id, work);
    accountQueue.set(job.accountId, work);
  }

  async function submitJob(job) {
    const text = job.kind === 'text';
    const image = job.kind === 'image';
    const { prompt } = job;
    job.status = 'submitting';
    // Keep the prompt only while queued. Persist the submitting status before the single remote send.
    if (text || image) delete job.prompt;
    await save(job);
    let result;
    try {
      const input = { accountId: job.accountId, jobId: job.id, prompt,
        onThread: async value => {
          const threadUrl = parseMuseThreadUrl(value);
          if (threadUrl) { job.threadUrl = threadUrl; await save(job); }
        } };
      result = text ? await browser.submitText(input)
        : await browser.submit({ ...input, image, files: job.files.map(filename => join(taskPath(job.id), filename)) });
    } catch (error) {
      if (error?.code !== 'muse_not_submitted') throw error;
      if (error.reason === 'muse_login_required') live.set(job.accountId, { state: 'login_required', message: error.message });
      result = { state: 'failed', message: error.message };
    }
    job.threadUrl = parseMuseThreadUrl(result?.threadUrl) || job.threadUrl;
    job.status = job.threadUrl ? 'running' : result?.state === 'failed' ? 'failed' : 'unknown';
    job.message = job.status === 'running' ? undefined : result?.message ||
      (text ? '未能确认 Muse 已收到文本请求，请在授权窗口核对。' : '未能确认 Muse 已收到任务，请在授权窗口核对。');
    await save(job);
  }

  async function submitMedia(form, requestKey, kind) {
    const { defaultId, online } = await accountStatus();
    const image = kind === 'image';
    const input = image ? await prepareImageInput(form) : prepareVideoInput(form);
    const id = requestId(requestKey, image ? 'image\0' : '');
    const signature = createHash('sha256').update(JSON.stringify([input.prompt,
      input.assets.map(({ file, role, signature }) => image ? [file.type, signature] : [role, file.name, file.type, file.size])])).digest('hex');
    const duplicateReceipt = (prior) => {
      if (prior.signature && prior.signature !== signature) throw new VideoError('muse_request_conflict', '该任务编号已用于不同的素材或提示词。', 409);
      return receipt(prior);
    };
    const existing = await getJob(id, kind);
    if (existing) return duplicateReceipt(existing);
    if (!online || !defaultId) throw new VideoError('muse_login_required', `请在崇伍的「设置 → 渠道 → Muse 账号」完成授权，再生成${image ? '图片' : '视频'}。`, 409);
    const directory = taskPath(id);
    await mkdir(join(root, 'tasks'), { recursive: true });
    try { await mkdir(directory); }
    catch (error) {
      if (error.code !== 'EEXIST') throw error;
      const duplicate = await getJob(id, kind);
      if (duplicate) return duplicateReceipt(duplicate);
      throw new VideoError('muse_submission_pending', '原请求已开始准备，请核对原任务。', 409);
    }
    const job = { id, ...(image && { kind, inputDigests: input.assets.map(asset => asset.signature) }), accountId: defaultId,
      prompt: input.prompt, signature, status: 'queued', files: [], createdAt: Date.now() };
    for (const [index, { file }] of input.assets.entries()) {
      const filename = `reference-${index + 1}.${extensions.get(file.type)}`;
      await pipeline(Readable.fromWeb(file.stream()), createWriteStream(join(directory, filename)));
      job.files.push(filename);
    }
    await save(job);
    schedule(job, () => submitJob(job));
    return receipt(job);
  }

  const submitVideo = (form, requestKey) => submitMedia(form, requestKey, 'video');
  const submitImage = (form, requestKey) => submitMedia(form, requestKey, 'image');

  async function collectJob(job) {
    const image = job.kind === 'image';
    const destination = image ? imagePath(job.id) : videoPath(job.id);
    const fileStatus = () => image ? readMuseImageFile(destination, job.inputDigests).catch(() => undefined) : stat(destination).catch(() => undefined);
    const existing = await fileStatus();
    const result = existing?.size ? { state: 'done' } : await browser.collect({ accountId: job.accountId, jobId: job.id,
      threadUrl: job.threadUrl, destination, prompt: job.prompt, image, inputDigests: job.inputDigests });
    job.lastCheckedAt = Date.now();
    if (['done', 'completed'].includes(result?.state)) {
      if (!(existing?.size || (await fileStatus())?.size)) throw new Error('Muse returned invalid media');
      job.status = 'completed';
    } else if (result?.state === 'approval') job.status = 'approval';
    else if (result?.state === 'failed') job.status = 'failed';
    else if (result?.state === 'unknown') job.status = 'unknown';
    else job.status = 'running';
    job.message = result?.message;
    await save(job);
  }

  async function mediaStatus(id, kind) {
    const job = idPattern.test(id) ? await getJob(id, kind) : undefined;
    if (!job) throw new VideoError('muse_task_missing', '崇伍未找到这笔 Muse 任务，旧任务请在原 Muse 对话核对。', 404);
    if (!finalStatus.has(job.status) && !running.has(id)) {
      if (job.threadUrl && Date.now() - (job.lastCheckedAt ?? 0) >= pollDelay) schedule(job, () => collectJob(job));
      else if (job.status === 'queued') schedule(job, () => submitJob(job));
      else if (!job.threadUrl) {
        job.status = 'unknown';
        job.message = '提交中途断开，请在崇伍的 Muse 授权窗口核对，避免重复生成。';
        await save(job);
      }
    }
    return receipt(job);
  }

  const videoStatus = (id) => mediaStatus(id, 'video');
  const imageStatus = (id) => mediaStatus(id, 'image');

  async function submitText(data, requestKey) {
    const prompt = typeof data?.prompt === 'string' && data.prompt.trim();
    if (!prompt) throw new VideoError('muse_text_prompt', '请填写 Muse 文本请求。');
    const id = requestId(requestKey, 'text\0');
    const signature = createHash('sha256').update(prompt).digest('hex');
    let submission = textSubmissions.get(id);
    if (!submission) {
      submission = (async () => {
        const existing = await getTextJob(id);
        if (existing) return existing;
        const { defaultId, online } = await accountStatus();
        if (!online || !defaultId) throw new VideoError('muse_login_required', '请在崇伍的「设置 → 渠道 → Muse 账号」完成授权，再使用 Muse 文本。', 409);
        const job = { id, kind: 'text', accountId: defaultId, prompt, signature, status: 'queued', createdAt: Date.now() };
        await save(job);
        schedule(job, () => submitJob(job));
        return job;
      })().finally(() => { textSubmissions.delete(id); });
      textSubmissions.set(id, submission);
    }
    const job = await submission;
    if (job.signature !== signature) throw new VideoError('muse_request_conflict', '该任务编号已用于不同的文本请求。', 409);
    return textReceipt(job);
  }

  async function collectTextJob(job) {
    const result = await browser.collectText({ accountId: job.accountId, jobId: job.id, threadUrl: job.threadUrl });
    job.lastCheckedAt = Date.now();
    const candidate = result?.state === 'candidate' && typeof result.text === 'string' && result.text.trim() && typeof result.messageId === 'string' && result.messageId;
    const prior = job.textCandidate;
    delete job.textCandidate;
    if (candidate) {
      const signature = createHash('sha256').update(JSON.stringify([result.messageId, result.text])).digest('hex');
      job.textCandidate = { signature, count: prior?.signature === signature ? prior.count + 1 : 1 };
    }
    const completed = result?.state === 'done' && typeof result.text === 'string' && result.text.trim();
    if (completed || (job.textCandidate?.count ?? 0) >= stableTextReads) {
      job.status = 'completed';
      job.text = result.text;
      delete job.textCandidate;
    } else if (['approval', 'failed', 'unknown'].includes(result?.state)) job.status = result.state;
    else job.status = 'running';
    job.message = job.textCandidate ? 'Muse 已返回文字，画布正在确认回复是否完整。' : result?.message;
    await save(job);
  }

  async function textStatus(id) {
    const job = idPattern.test(id) ? await getTextJob(id) : undefined;
    if (!job) throw new VideoError('muse_text_missing', '没有找到这笔 Muse 文本任务，请在授权窗口核对原对话。', 404);
    if (!finalStatus.has(job.status) && job.status !== 'approval' && !running.has(id)) {
      if (job.threadUrl) {
        if (Date.now() - (job.lastCheckedAt ?? 0) >= pollDelay) schedule(job, () => collectTextJob(job));
      } else if (job.status === 'queued') schedule(job, () => submitJob(job));
      else {
        job.status = 'unknown';
        job.message = 'Muse 文本提交中途断开，请在授权窗口核对，避免重复提交。';
        await save(job);
      }
    }
    return textReceipt(job);
  }

  async function handle(req, res, url) {
    if (!url.pathname.startsWith('/cw/muse/')) return false;
    const path = url.pathname.slice('/cw/muse'.length);
    try {
      if (path === '/accounts' && req.method === 'GET') json(res, 200, await accountStatus());
      else if (path === '/accounts' && req.method === 'POST') {
        const data = JSON.parse(await readBody(req, 32 * 1024));
        const label = typeof data?.label === 'string' ? data.label.trim() : '';
        if (!label || label.length > 80) throw new VideoError('muse_account_name', '请填写 1 到 80 字的账号备注。');
        const account = await changeSettings(settings => {
          const account = { id: randomUUID(), label };
          settings.accounts.push(account);
          settings.defaultId ||= account.id;
          return account;
        });
        json(res, 201, { account: { ...account, state: 'unverified' }, ...await accountStatus() });
      } else if (req.method === 'POST' && /^\/accounts\/[\w-]+\/(?:open|check|default)$/.test(path)) {
        const [, , id, action] = path.split('/');
        if (!(await getSettings()).accounts.some(account => account.id === id)) throw new VideoError('muse_account_missing', '该账号记录不存在。', 404);
        if (action === 'default') {
          await changeSettings(settings => { settings.defaultId = id; });
          json(res, 200, await accountStatus());
        } else json(res, 200, await checkAccount(id, action));
      } else if (path === '/v1/models' && req.method === 'GET') json(res, 200, { data: models });
      else if (path === '/v1/text' && req.method === 'POST') {
        if (!/^application\/json(?:\s*;.*)?$/i.test(req.headers['content-type'] ?? '')) throw new VideoError('muse_request_format', 'Muse 文本需要 JSON 请求。', 415);
        const data = JSON.parse(await readBody(req, maxTextRequest, 'Muse 文本请求超过崇伍本机处理上限。'));
        json(res, 202, await submitText(data, req.headers['idempotency-key']));
      } else if (req.method === 'GET' && /^\/v1\/text\/[\w-]+$/.test(path)) {
        json(res, 200, await textStatus(path.split('/')[3]));
      } else if (req.method === 'POST' && /^\/v1\/text\/[\w-]+\/open$/.test(path)) {
        const id = path.split('/')[3];
        const job = idPattern.test(id) ? await getTextJob(id) : undefined;
        if (!job?.threadUrl) throw new VideoError('muse_thread_pending', '这笔任务尚未取得 Muse 对话地址。', 409);
        await browser.openAccount(job.accountId, job.threadUrl);
        json(res, 200, textReceipt(job));
      } else if ((path === '/v1/videos' || path === '/v1/images') && req.method === 'POST') {
        const image = path === '/v1/images';
        const contentType = req.headers['content-type'];
        if (!contentType?.startsWith('multipart/form-data;')) {
          throw new VideoError('muse_request_format', `请使用画布传入${image ? '图片' : '视频'}素材。`, 415);
        }
        const form = await new Response(await readBody(req, maxUpload), { headers: { 'Content-Type': contentType } }).formData();
        json(res, 202, await (image ? submitImage : submitVideo)(form, req.headers['idempotency-key']));
      } else if (req.method === 'POST' && /^\/v1\/(?:videos|images)\/[\w-]+\/open$/.test(path)) {
        const [, , route, id] = path.split('/');
        const job = idPattern.test(id) ? await getJob(id, route === 'images' ? 'image' : 'video') : undefined;
        if (!job?.threadUrl) throw new VideoError('muse_thread_pending', '这笔任务尚未取得 Muse 对话地址。', 409);
        await browser.openAccount(job.accountId, job.threadUrl);
        json(res, 200, receipt(job));
      } else if (req.method === 'GET' && /^\/v1\/(?:videos|images)\/[\w-]+(?:\/content)?$/.test(path)) {
        const [, , route, id, content] = path.split('/');
        const image = route === 'images';
        const result = await (image ? imageStatus : videoStatus)(id);
        if (!content) json(res, 200, result);
        else {
          if (result.status !== 'completed') throw new VideoError('muse_result_pending', `Muse ${image ? '图片' : '成片'}尚未取回。`, 409);
          const file = image ? imagePath(id) : videoPath(id);
          const metadata = image ? await readMuseImageFile(file).catch(() => undefined) : { type: 'video/mp4', size: (await stat(file)).size };
          if (!metadata) throw new VideoError('muse_result_missing', '本机没有找到完整的 Muse 图片。请打开原对话查看。', 404);
          res.writeHead(200, { 'Content-Type': metadata.type, 'Content-Length': metadata.size, 'Cache-Control': 'private, no-store' });
          await pipeline(createReadStream(file), res);
        }
      } else throw new VideoError('muse_operation_missing', '本机 Muse 操作不存在。', 404);
    } catch (error) {
      if (res.headersSent || res.destroyed) res.destroy();
      else if (error instanceof VideoError) json(res, error.httpStatus, { error: { code: error.code, message: error.message }, not_submitted: true });
      else json(res, error instanceof SyntaxError ? 400 : 503, { error: { message: '本机 Muse 服务暂未完成操作，请打开账号窗口核对。' } });
    }
    return true;
  }

  return { accountStatus, handle, submitVideo, videoStatus, videoPath, submitText, textStatus, submitImage, imageStatus };
}

export const museStandalone = createMuseStandalone({ root: process.env.CHONGWU_MUSE_DATA_DIR || join(dataDirectory, 'muse') });
