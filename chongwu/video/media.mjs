import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createWriteStream, openAsBlob } from 'node:fs';
import { mkdir, open, readdir, rename, rm, rmdir, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { isId, readRecord, VideoError, writeRecord } from './storage.mjs';
import { makeSubtitles } from './subtitles.mjs';

const mediaFailure = () => new VideoError('invalid_media', '无法识别素材，请检查文件格式。', 422);
const oversize = () => new VideoError('too_large', '文件超过本机视频素材大小上限。', 413);
const ffmpegFailure = () => new VideoError('ffmpeg_error', '本机视频处理失败，请检查素材编码或可用磁盘空间。', 422);

async function run(executable, args, { signal, cwd, timeout = 20 * 60_000, maxOutput = 2_000_000 } = {}) {
  if (!executable) throw new VideoError('ffmpeg_missing', '本机没有找到 FFmpeg 或 FFprobe。', 503);
  const stop = signal ? AbortSignal.any([signal, AbortSignal.timeout(timeout)]) : AbortSignal.timeout(timeout);
  stop.throwIfAborted();
  return new Promise((resolve, reject) => {
    const child = spawn(executable, args, { signal: stop, cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
    let output = '';
    child.stdout.setEncoding('utf8').on('data', (chunk) => {
      if (output.length + chunk.length > maxOutput) {
        child.kill();
        reject(ffmpegFailure());
      } else output += chunk;
    });
    child.on('error', () => reject(signal?.aborted ? signal.reason : ffmpegFailure()));
    child.on('close', (code) => code === 0 ? resolve(output) : reject(signal?.aborted ? signal.reason : ffmpegFailure()));
  });
}

function sniff(header) {
  if (header.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return ['image/png', 'png'];
  if (header[0] === 255 && header[1] === 216 && header[2] === 255) return ['image/jpeg', 'jpg'];
  if (header.toString('ascii', 0, 4) === 'RIFF' && header.toString('ascii', 8, 12) === 'WEBP') return ['image/webp', 'webp'];
  if (header.toString('ascii', 0, 4) === 'RIFF' && header.toString('ascii', 8, 12) === 'WAVE') return ['audio/wav', 'wav'];
  if (header.toString('ascii', 0, 4) === 'fLaC') return ['audio/flac', 'flac'];
  if (header.toString('ascii', 0, 4) === 'OggS') return ['audio/ogg', 'ogg'];
  if (header.toString('ascii', 0, 3) === 'ID3' || (header[0] === 255 && (header[1] & 0xe0) === 0xe0)) return ['audio/mpeg', 'mp3'];
  if (header.toString('ascii', 4, 8) === 'ftyp') {
    return header.toString('ascii', 8, 12) === 'qt  ' ? ['video/quicktime', 'mov'] : ['video/mp4', 'mp4'];
  }
  if (header.subarray(0, 4).equals(Buffer.from([26, 69, 223, 163]))) {
    return header.includes('webm') ? ['video/webm', 'webm'] : ['video/x-matroska', 'mkv'];
  }
  throw mediaFailure();
}

function publicName(value, extension) {
  const base = typeof value === 'string' ? value.replace(/[\p{Cc}<>:"/\\|?*]/gu, '_').trim().slice(0, 140) : '';
  return `${base.replace(/\.[a-z\d]{1,6}$/i, '') || '素材'}.${extension}`;
}

async function probe(ffprobe, path, signal) {
  const args = ['-v', 'error', '-protocol_whitelist', 'file,pipe', '-show_streams', '-show_format', '-of', 'json', path];
  try {
    return JSON.parse(await run(ffprobe, args, { signal, timeout: 30_000 }));
  } catch (error) {
    if (signal?.aborted || error.code === 'ffmpeg_missing') throw error;
    throw mediaFailure();
  }
}

export function createMediaStore({ root, ffmpeg, ffprobe, maxUpload }) {
  const directory = join(root, 'media');
  const work = join(root, 'work');
  const init = () => Promise.all([mkdir(directory, { recursive: true }), mkdir(work, { recursive: true })]);

  async function find(id, expected) {
    if (!isId(id)) throw new VideoError('media_missing', '找不到这个素材。', 404);
    let record;
    try {
      record = await readRecord(directory, id);
      if (record.id !== id || !/^(mp4|mov|mkv|webm|png|jpg|webp|wav|mp3|flac|ogg|m4a)$/.test(record.extension)) throw new Error();
    } catch {
      throw new VideoError('media_missing', '找不到这个素材。', 404);
    }
    if (expected && !record.type.startsWith(`${expected}/`)) {
      const kinds = { video: '视频', image: '图片', audio: '音频' };
      throw new VideoError('media_type', `此处需要${kinds[expected]}素材。`);
    }
    return record;
  }

  const pathOf = (record) => join(directory, `${record.id}.${record.extension}`);
  function expose(record) {
    const { id, name, type, size, width, height, duration, hasAudio, createdAt, origin } = record;
    return { id, name, type, size, width, height, duration, hasAudio, createdAt, origin, url: `/cw/video/media/${id}` };
  }

  async function list(kind, origin) {
    const files = await readdir(directory);
    const records = [];
    for (const file of files) {
      const id = file.slice(0, -5);
      if (!file.endsWith('.json') || !isId(id)) continue;
      const record = await find(id).catch(() => null);
      if (record && (!kind || record.type.startsWith(`${kind}/`)) && (!origin || origin === record.origin)) records.push(record);
    }
    return records.sort((left, right) => String(right.createdAt).localeCompare(String(left.createdAt))).slice(0, 120).map(expose);
  }

  async function ingest(path, name, expected, signal, origin) {
    const { size } = await stat(path);
    if (!size) throw mediaFailure();
    if (size > maxUpload) throw oversize();
    const handle = await open(path, 'r');
    const header = Buffer.alloc(1024);
    try {
      await handle.read(header);
    } finally {
      await handle.close();
    }
    let [type, extension] = sniff(header);
    const metadata = await probe(ffprobe, path, signal);
    const stream = metadata.streams?.find((entry) => entry.codec_type === 'video' && !entry.disposition?.attached_pic);
    const hasAudio = metadata.streams?.some((entry) => entry.codec_type === 'audio');
    if (!stream && hasAudio && extension === 'mp4') [type, extension] = ['audio/mp4', 'm4a'];
    if (expected && !type.startsWith(`${expected}/`)) throw mediaFailure();
    const audio = type.startsWith('audio/');
    if (audio ? !hasAudio : !stream?.width || !stream?.height) throw mediaFailure();
    const video = type.startsWith('video/');
    const duration = video || audio ? Number(metadata.format?.duration || stream?.duration) : undefined;
    if ((video || audio) && (!Number.isFinite(duration) || duration <= 0 || duration > 7200)) throw mediaFailure();
    const rotation = Number(stream?.side_data_list?.find((part) => Number.isFinite(part.rotation))?.rotation || 0);
    const sideways = Math.abs(rotation) % 180 === 90;
    const width = sideways ? stream?.height : stream?.width;
    const height = sideways ? stream?.width : stream?.height;
    const record = { id: randomUUID(), name: publicName(name, extension), type, extension, size, width, height,
      ...(video || audio ? { duration, hasAudio } : {}),
      createdAt: new Date().toISOString(), origin };
    signal?.throwIfAborted();
    const destination = pathOf(record);
    await rename(path, destination);
    try {
      await writeRecord(directory, record.id, record);
    } catch (error) {
      await rm(destination, { force: true });
      throw error;
    }
    return record;
  }

  async function fromStream(source, name, expected, signal, origin) {
    const target = join(work, `${randomUUID()}.incoming`);
    let received = 0;
    const limit = new Transform({ transform(chunk, encoding, callback) {
      received += chunk.length;
      callback(received > maxUpload ? oversize() : null, chunk);
    } });
    try {
      const input = typeof source.getReader === 'function' ? Readable.fromWeb(source) : source;
      await pipeline(input, limit, createWriteStream(target, { flags: 'wx' }), { signal });
      return await ingest(target, name, expected, signal, origin);
    } finally {
      await rm(target, { force: true }).catch(() => {});
    }
  }

  async function output(fn, extension, name, expected, signal) {
    const target = join(work, `${randomUUID()}.${extension}`);
    try {
      await fn(target);
      return await ingest(target, name, expected, signal);
    } finally {
      await rm(target, { force: true }).catch(() => {});
    }
  }

  const ff = (args, signal, cwd) => run(ffmpeg, ['-nostdin', '-hide_banner', '-loglevel', 'error', '-y', ...args], { signal, cwd });
  const fileInput = (record) => ['-protocol_whitelist', 'file,pipe', '-i', pathOf(record)];
  const blob = (record) => openAsBlob(pathOf(record), { type: record.type });

  async function keyframePlan(record, segmentSeconds, precise, signal) {
    const duration = record.duration;
    let keyframes = [];
    if (!precise && duration > segmentSeconds) {
      const args = ['-v', 'error', '-protocol_whitelist', 'file,pipe', '-select_streams', 'v:0', '-skip_frame', 'nokey',
        '-show_frames', '-show_entries', 'frame=best_effort_timestamp_time', '-of', 'csv=p=0', pathOf(record)];
      try {
        keyframes = (await run(ffprobe, args, { signal, timeout: 60_000 })).split(/\r?\n/)
          .map((line) => Number.parseFloat(line)).filter(Number.isFinite);
      } catch (error) {
        signal.throwIfAborted();
      }
    }
    const parts = [];
    for (let start = 0; start < duration - 0.04;) {
      const target = Math.min(start + segmentSeconds, duration);
      const final = target === duration || duration - target < 0.04;
      const near = !precise && !final && keyframes.findLast((time) => time <= target + 0.005 && time >= Math.max(target - 4, start + 1));
      const end = final ? duration : near || target;
      parts.push({ start, end, copy: !precise && (start === 0 || keyframes.includes(start)) && (final || Boolean(near)) });
      start = end;
      if (parts.length > 60) throw new VideoError('too_many_segments', '切分结果超过 60 段，请缩短原片。');
    }
    return parts;
  }

  async function trim(record, part, name, signal) {
    const duration = String(part.end - part.start);
    const common = ['-map', '0:v:0', '-map', '0:a:0?', '-map_metadata', '-1'];
    const precise = (target) => ff([...fileInput(record), '-ss', String(part.start), '-t', duration, ...common,
      '-c:v', 'libx264', '-preset', 'fast', '-crf', '20', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-movflags', '+faststart', target], signal);
    return output(async (target) => {
      if (part.copy) {
        try {
          await ff(['-ss', String(part.start), ...fileInput(record), '-t', duration, ...common,
            '-c', 'copy', '-avoid_negative_ts', 'make_zero', '-movflags', '+faststart', target], signal);
          if ((await stat(target)).size > 0) return;
        } catch (error) {
          signal.throwIfAborted();
        }
      }
      await precise(target);
    }, 'mp4', name, 'video', signal);
  }

  async function lastFrame(record, name, signal) {
    return output((target) => ff(['-ss', String(Math.max(0, record.duration - 1)), ...fileInput(record), '-an', '-update', '1', target], signal),
      'png', name, 'image', signal);
  }

  async function frames(record, count, signal) {
    const result = [];
    const end = Math.max(0, record.duration - 0.001);
    for (let index = 0; index < count; index += 1) {
      signal.throwIfAborted();
      const time = count === 1 ? end / 2 : end * index / (count - 1);
      const name = `视频帧-${index + 1}.png`;
      const frame = count > 1 && index === count - 1 ? await lastFrame(record, name, signal)
        : await output((target) => ff(['-ss', String(time), ...fileInput(record), '-frames:v', '1', '-an', target], signal),
          'png', name, 'image', signal);
      result.push({ time, media: expose(frame) });
    }
    return result;
  }

  async function compose(clips, { soundtrack, soundtrackVolume = 0.2, replaceSoundtrack, subtitles } = {}, name, signal) {
    const folder = join(work, `merge-${randomUUID()}`);
    await mkdir(folder);
    const first = clips[0].record;
    const cap = Math.min(1, 1920 / Math.max(first.width, first.height));
    const width = Math.max(2, Math.floor(first.width * cap / 2) * 2);
    const height = Math.max(2, Math.floor(first.height * cap / 2) * 2);
    const filter = `scale=${width}:${height}:force_original_aspect_ratio=decrease:force_divisible_by=2,pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=30`;
    const chunks = [];
    const temporary = [];
    const durations = [];
    try {
      for (const { record, voice, start = 0, end = record.duration, fit = 'voice', originalVolume = voice ? 0 : 1 } of clips) {
        signal.throwIfAborted();
        const selected = end - start;
        const duration = voice && fit === 'voice' ? voice.duration : selected;
        const freeze = Math.max(0, duration - selected);
        const selectedEnd = start + Math.min(selected, duration);
        durations.push(duration);
        const filename = `segment-${chunks.length}.mp4`;
        const target = join(folder, filename);
        temporary.push(target);
        const keepOriginal = record.hasAudio && originalVolume > 0;
        const audioFormat = 'aformat=sample_rates=48000:channel_layouts=stereo';
        const args = voice ? fileInput(voice) : keepOriginal ? [] : ['-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo'];
        const picture = `[0:v:0]trim=start=${start}:end=${selectedEnd},setpts=PTS-STARTPTS,${filter}${freeze ? `,tpad=stop_mode=clone:stop_duration=${freeze}` : ''}[picture]`;
        const audio = [];
        if (keepOriginal) audio.push(`[0:a:0]atrim=start=${start}:end=${selectedEnd},asetpts=PTS-STARTPTS,${audioFormat},volume=${originalVolume},apad[original]`);
        if (voice || !keepOriginal) audio.push(`[1:a:0]asetpts=PTS-STARTPTS,${audioFormat},apad[voice]`);
        if (keepOriginal && voice) audio.push('[original][voice]amix=inputs=2:normalize=0,alimiter=limit=0.95[mixed]');
        const label = keepOriginal && voice ? 'mixed' : keepOriginal ? 'original' : 'voice';
        await ff([...fileInput(record), ...args, '-filter_complex', [picture, ...audio].join(';'), '-map', '[picture]', '-map', `[${label}]`, '-t', String(duration),
          '-c:v', 'libx264', '-preset', 'fast', '-crf', '20', '-pix_fmt', 'yuv420p', '-c:a', 'aac', join(folder, filename)], signal);
        chunks.push(`file '${filename}'`);
      }
      const list = join(folder, 'clips.txt');
      temporary.push(list);
      await writeFile(list, `${chunks.join('\n')}\n`, { flag: 'wx' });
      const concat = ['-f', 'concat', '-safe', '1', '-protocol_whitelist', 'file,pipe', '-i', list];
      const captions = subtitles && makeSubtitles(subtitles, durations);
      let picture = ['-map', '0:v:0', '-c:v', 'copy'];
      if (captions) {
        const captionPath = join(folder, 'captions.srt');
        temporary.push(captionPath);
        await writeFile(captionPath, captions, { flag: 'wx' });
        const font = process.platform === 'win32' ? 'Microsoft YaHei' : 'sans-serif';
        picture = ['-map', '0:v:0', '-vf', `subtitles=captions.srt:force_style='FontName=${font},FontSize=20,Outline=2,MarginV=12'`,
          '-c:v', 'libx264', '-preset', 'fast', '-crf', '20', '-pix_fmt', 'yuv420p'];
      }
      const track = soundtrack ? fileInput(soundtrack) : [];
      let audio = ['-map', '0:a:0', '-c:a', 'copy'];
      if (soundtrack) {
        const effect = `[1:a:0]volume=${soundtrackVolume},apad[track]`;
        const mix = replaceSoundtrack ? effect : `${effect};[0:a:0][track]amix=inputs=2:duration=first:normalize=0,alimiter=limit=0.95[mixed]`;
        audio = ['-filter_complex', mix, '-map', replaceSoundtrack ? '[track]' : '[mixed]', '-c:a', 'aac', '-shortest'];
      }
      return await output((target) => ff([...concat, ...track, ...picture, ...audio, '-movflags', '+faststart', target], signal, folder), 'mp4', name, 'video', signal);
    } finally {
      await Promise.all(temporary.map((path) => rm(path, { force: true }).catch(() => {})));
      await rmdir(folder);
    }
  }

  const merge = (records, name, signal) => compose(records.map((record) => ({ record })), {}, name, signal);
  return { init, find, list, pathOf, expose, fromStream, blob, keyframePlan, trim, lastFrame, frames, merge, compose };
}
