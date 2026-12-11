import { spawn } from 'node:child_process';
import { createWriteStream } from 'node:fs';
import { mkdtemp, rmdir, stat, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { dataDirectory } from './runtime.mjs';

const worker = fileURLToPath(new URL('./asr.py', import.meta.url));
const windows = process.platform === 'win32';
const venv = join(dataDirectory, 'asr-venv', windows ? 'Scripts/python.exe' : 'bin/python');
const modelDirectory = join(dataDirectory, 'models/faster-whisper-small');
// Match the existing local media-upload size limit.
const maxUpload = 512 * 1024 ** 2;
let checkedInterpreter;
let activeTranscription = false;

function reply(res, status, result) {
  if (res.destroyed || res.writableEnded) return;
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(result));
}

function failure(res, status, message) {
  return reply(res, status, { error: { message } });
}

async function isFile(path) {
  const entry = await stat(path).catch(() => null);
  return entry?.isFile() && entry.size > 0;
}

function execute(python, args, signal) {
  signal.throwIfAborted();
  return new Promise((resolveResult, reject) => {
    const child = spawn(python, ['-I', '-X', 'utf8', worker, ...args], {
      env: { ...process.env, HF_HUB_OFFLINE: '1', TRANSFORMERS_OFFLINE: '1' },
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
      signal,
    });
    const chunks = [];
    let processError;
    child.stdout.on('data', (part) => chunks.push(part));
    child.on('error', (error) => { processError = error; });
    child.on('close', (code) => {
      if (processError || code !== 0) { reject(processError ?? new Error('Whisper process failed')); return; }
      try { resolveResult(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
      catch (error) { reject(error); }
    });
  });
}

async function runtime() {
  const model = resolve(process.env.CHONGWU_ASR_MODEL_DIR || modelDirectory);
  const files = await Promise.all(['config.json', 'model.bin', 'tokenizer.json'].map((name) => isFile(join(model, name))));
  if (!files.every(Boolean)) return { ready: false, message: '未找到完整的本机 Whisper 模型。可运行 chongwu/setup-asr.ps1 -InstallModel 安装，或通过 CHONGWU_ASR_MODEL_DIR 指定现有模型。' };

  const python = process.env.CHONGWU_ASR_PYTHON || (await isFile(venv) ? venv : windows ? 'python.exe' : 'python3');
  if (checkedInterpreter?.python !== python) {
    checkedInterpreter = { python, ready: execute(python, ['--check'], AbortSignal.timeout(12_000)).then((value) => value.ready === true).catch(() => false) };
  }
  const probe = checkedInterpreter;
  if (await probe.ready) return { ready: true, model, python };
  if (checkedInterpreter === probe) checkedInterpreter = undefined;
  return { ready: false, message: '本机 Python 无法加载 faster-whisper。可在启动时指定 CHONGWU_ASR_PYTHON。' };
}

async function transcribe(req, res) {
  if (activeTranscription) return failure(res, 409, '已有转写正在运行，请完成后再提交。');
  if (Number(req.headers['content-length']) > maxUpload) return failure(res, 413, '音视频文件超过本机素材大小上限。');

  activeTranscription = true;
  const controller = new AbortController();
  const abort = () => controller.abort();
  res.once('close', abort);
  let directory;
  let source;
  let size = 0;
  try {
    const config = await runtime();
    if (!config.ready) return failure(res, 503, config.message);
    directory = await mkdtemp(join(tmpdir(), 'chongwu-asr-'));
    source = join(directory, 'source.media');
    const meter = new Transform({
      transform(chunk, _encoding, done) {
        size += chunk.length;
        if (size > maxUpload) { done(new Error('ASR_UPLOAD_SIZE')); return; }
        done(null, chunk);
      },
    });
    await pipeline(req, meter, createWriteStream(source, { flags: 'wx' }), { signal: controller.signal });
    if (!size) return failure(res, 422, '请选择有声音的音视频文件。');
    const result = await execute(config.python, ['--model', config.model, '--source', source], controller.signal);
    reply(res, 200, result);
  } catch (error) {
    if (controller.signal.aborted) return;
    if (error.message === 'ASR_UPLOAD_SIZE') failure(res, 413, '音视频文件超过本机素材大小上限。');
    else failure(res, 422, '本机 Whisper 未能转写这份文件，请检查文件是否可播放并含有音轨。');
  } finally {
    res.off('close', abort);
    if (source) await unlink(source).catch(() => {});
    if (directory) await rmdir(directory).catch(() => {});
    activeTranscription = false;
  }
}

export async function handleAsr(req, res, pathname) {
  if (!pathname.startsWith('/cw/asr/')) return false;
  if (pathname === '/cw/asr/health' && req.method === 'GET') {
    const config = await runtime();
    reply(res, 200, { ok: true, ready: config.ready, message: config.message });
  } else if (pathname === '/cw/asr/transcribe' && req.method === 'POST') {
    await transcribe(req, res);
  } else {
    failure(res, 405, '这个语音操作不可用。');
  }
  return true;
}
