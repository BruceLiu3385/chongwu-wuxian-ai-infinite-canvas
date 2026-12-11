import { createHmac, randomBytes } from 'node:crypto';
import { customEndpoint } from './video/muse.mjs';
import { readRecord, VideoError, writeRecord } from './video/storage.mjs';

const configFile = 'custom-channel';
const bindingFile = 'custom-channel-binding';
const badConfig = () => new VideoError('custom_config_invalid', '请填写有效的服务地址、模型 ID 和 API 密钥。');
const newKeyRequired = () => new VideoError('custom_key_required', '请填写该渠道的 API 密钥。更换地址时需要使用新渠道的密钥。');

function normalize(settings) {
  const endpoint = customEndpoint(settings);
  if (!endpoint || endpoint.key.length > 4096 || /[\x00-\x20\x7f]/.test(endpoint.key) || endpoint.model.length > 120) return null;
  return { baseUrl: endpoint.origin + endpoint.prefix, model: endpoint.model, key: endpoint.key };
}

async function optionalRecord(root, id) {
  try { return await readRecord(root, id); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

export function createCustomConfig(root, environment = {
  baseUrl: process.env.CHONGWU_VIDEO_BASE_URL,
  key: process.env.CHONGWU_VIDEO_API_KEY,
  model: process.env.CHONGWU_VIDEO_MODEL,
}) {
  const configuredEnvironment = normalize(environment);
  let loading;
  let secretLoading;
  let saved;
  let writes = Promise.resolve();

  function load() {
    return loading ??= optionalRecord(root, configFile).then((record) => {
      saved = record === null ? null : normalize(record);
      if (record && !saved) throw new VideoError('custom_config_unreadable', '本机渠道配置无法读取，请检查配置文件。', 500);
    });
  }

  async function bindingSecret() {
    return secretLoading ??= (async () => {
      const record = await optionalRecord(root, bindingFile);
      if (typeof record?.secret === 'string' && /^[\w-]{43}$/.test(record.secret)) return record.secret;
      if (record) throw new VideoError('custom_config_unreadable', '本机渠道绑定无法读取，请检查配置目录。', 500);
      const secret = randomBytes(32).toString('base64url');
      await writeRecord(root, bindingFile, { secret });
      return secret;
    })();
  }

  async function get() {
    await load();
    const settings = saved ?? configuredEnvironment;
    if (!settings) return null;
    const binding = createHmac('sha256', await bindingSecret()).update(JSON.stringify(settings)).digest('base64url');
    return { ...settings, binding };
  }

  function view() {
    const settings = saved ?? configuredEnvironment;
    return { baseUrl: settings?.baseUrl ?? '', model: settings?.model ?? '', hasKey: Boolean(settings?.key),
      source: saved ? 'local' : configuredEnvironment ? 'environment' : 'none' };
  }

  async function update(body) {
    await load();
    if (!body || typeof body.baseUrl !== 'string' || typeof body.model !== 'string' ||
      (body.apiKey !== undefined && typeof body.apiKey !== 'string')) throw badConfig();
    const explicit = body.apiKey?.trim();
    const previous = saved ?? configuredEnvironment;
    const address = customEndpoint({ baseUrl: body.baseUrl, model: body.model, key: 'address-check' });
    if (!address) throw badConfig();
    const baseUrl = address.origin + address.prefix;
    const changedAddress = previous && previous.baseUrl !== baseUrl;
    if (changedAddress && (!explicit || explicit === previous.key)) throw newKeyRequired();
    const key = explicit || (saved?.baseUrl === baseUrl ? saved.key : null);
    if (!key) throw newKeyRequired();
    const next = normalize({ baseUrl, model: body.model, key });
    if (!next) throw badConfig();
    await writeRecord(root, configFile, next);
    saved = next;
    return view();
  }

  return {
    get,
    view: async () => { await load(); return view(); },
    save(body) {
      const pending = writes.then(() => update(body));
      writes = pending.catch(() => {});
      return pending;
    },
  };
}
