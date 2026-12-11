import { randomUUID } from 'node:crypto';
import { mkdir, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { isId, readRecord, safeError, VideoError, writeRecord } from './storage.mjs';

const active = new Set(['queued', 'running', 'approval']);
const finish = new Set(['done', 'failed', 'unknown', 'cancelled']);
const allowedRatio = new Set(['auto', '16:9', '9:16', '4:3', '3:4', '1:1', '21:9']);
const allowedResolution = new Set(['480p', '720p', '1080p']);
const types = new Set(['reference', 'split', 'replica', 'tail', 'merge', 'compose']);
const missingJob = () => new VideoError('job_missing', '找不到这个视频任务。', 404);
const invalid = () => new VideoError('invalid_input', '请检查视频任务的选项与素材。');
const ambiguous = () => new VideoError('submission_unknown', '上一笔是否受理还待核对。请先到原 Muse 渠道查看。', 409);
const channelChanged = (error) => error?.code === 'custom_channel_changed';
const isCanvasId = (id) => typeof id === 'string' && /^[\w.-]{1,128}$/.test(id);
const now = () => new Date().toISOString();

function text(value, required = true, limit = 12_000) {
  if (value === undefined && !required) return undefined;
  if (typeof value !== 'string' || !value.trim() || value.length > limit) throw invalid();
  return value.trim();
}

function seconds(value, fallback = 10) {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || value < 4 || value > 10) throw invalid();
  return value;
}

function ids(value, { minimum = 0, maximum = 4 } = {}) {
  if (!Array.isArray(value) || value.length < minimum || value.length > maximum || !value.every(isId)) throw invalid();
  return value;
}

function canvasSource(value) {
  if (value === undefined) return undefined;
  const { projectId, nodeId, workflowNodeId } = value ?? {};
  if (!isCanvasId(projectId) || !isCanvasId(nodeId) ||
    (workflowNodeId !== undefined && (!isCanvasId(workflowNodeId) || workflowNodeId === nodeId))) throw invalid();
  return { projectId, nodeId, workflowNodeId };
}

function number(value, minimum, maximum) {
  if (value === undefined) return undefined;
  if (!Number.isFinite(value) || value < minimum || value > maximum) throw invalid();
  return value;
}

function composeInput(input) {
  if (!Array.isArray(input.clips) || input.clips.length === 0 || input.clips.length > 60) throw invalid();
  const clips = input.clips.map((clip) => {
    if (!clip || !isId(clip.mediaId) || (clip.voiceId !== undefined && !isId(clip.voiceId)) ||
      (clip.fit !== undefined && !['voice', 'video'].includes(clip.fit))) throw invalid();
    return { mediaId: clip.mediaId, start: number(clip.start, 0, 7200), end: number(clip.end, 0, 7200), voiceId: clip.voiceId,
      fit: clip.fit, originalVolume: number(clip.originalVolume, 0, 1) };
  });
  let subtitles;
  if (input.subtitles !== undefined) {
    if (!input.subtitles || !['srt', 'chapters'].includes(input.subtitles.format)) throw invalid();
    subtitles = { format: input.subtitles.format, text: text(input.subtitles.text, true, 90_000) };
  }
  if (input.soundtrackId !== undefined && !isId(input.soundtrackId)) throw invalid();
  if (input.replaceSoundtrack !== undefined && typeof input.replaceSoundtrack !== 'boolean') throw invalid();
  return { type: 'compose', clips, soundtrackId: input.soundtrackId, soundtrackVolume: number(input.soundtrackVolume, 0, 1),
    replaceSoundtrack: input.replaceSoundtrack, subtitles };
}

function shape(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw invalid();
  const { type } = input;
  if (!types.has(type)) throw invalid();
  if (type === 'merge') return { type, mediaIds: ids(input.mediaIds, { minimum: 1, maximum: 60 }) };
  if (type === 'compose') return composeInput(input);
  if (type === 'split') {
    if (!isId(input.sourceId) || (input.precise !== undefined && typeof input.precise !== 'boolean')) throw invalid();
    return { type, sourceId: input.sourceId, segmentSeconds: seconds(input.segmentSeconds), precise: input.precise ?? false };
  }
  const { channel = 'muse', ratio, resolution, generateAudio } = input;
  if (!['muse', 'new', 'old', 'custom'].includes(channel) || (ratio !== undefined && !allowedRatio.has(ratio)) ||
    (resolution !== undefined && !allowedResolution.has(resolution)) || (generateAudio !== undefined && typeof generateAudio !== 'boolean')) throw invalid();
  const model = text(input.model, false, 120);
  const common = { type, channel: channel === 'custom' ? channel : 'muse', model, ratio, resolution, generateAudio };
  if (type === 'reference') {
    for (const id of [input.videoId, input.firstFrameId]) if (id !== undefined && !isId(id)) throw invalid();
    return { ...common, prompt: text(input.prompt), seconds: seconds(input.seconds), videoId: input.videoId,
      firstFrameId: input.firstFrameId, imageIds: ids(input.imageIds ?? []) };
  }
  if (!isId(input.sourceId)) throw invalid();
  const source = { sourceId: input.sourceId, canvasSource: canvasSource(input.canvasSource) };
  if (type === 'replica') {
    if (input.precise !== undefined && typeof input.precise !== 'boolean') throw invalid();
    const segmentPrompts = input.segmentPrompts ?? [];
    if (!Array.isArray(segmentPrompts) || segmentPrompts.length > 60 || segmentPrompts.some((prompt) => typeof prompt !== 'string' || prompt.length > 12_000)) throw invalid();
    return { ...common, ...source, prompt: text(input.prompt), segmentPrompts: segmentPrompts.map((prompt) => prompt.trim()),
      segmentSeconds: seconds(input.segmentSeconds), precise: input.precise ?? false };
  }
  const { prompts } = input;
  if (!Array.isArray(prompts) || !prompts.length || prompts.length > 10) throw invalid();
  return { ...common, ...source, prompts: prompts.map((prompt) => text(prompt)),
    seconds: seconds(input.seconds), imageIds: ids(input.imageIds ?? []) };
}

function aspect(record) {
  if (!record) return '16:9';
  const original = Math.log(record.width / record.height);
  const difference = (ratio) => {
    const [width, height] = ratio.split(':').map(Number);
    return Math.abs(original - Math.log(width / height));
  };
  return [...allowedRatio].filter((ratio) => ratio !== 'auto').reduce((best, ratio) => difference(ratio) < difference(best) ? ratio : best, '16:9');
}

function step(id, kind, extra) {
  return { id, kind, status: 'queued', message: '等待开始。', ...extra };
}

function initialSteps(input) {
  if (input.type === 'split' || input.type === 'replica') return [step('split', 'split')];
  if (input.type === 'merge' || input.type === 'compose') return [step(input.type, input.type)];
  if (input.type === 'tail') return input.prompts.map((_, index) => step(`tail-${index + 1}`, 'tail', { index }));
  return [step('reference', 'reference')];
}

export function createJobs({ root, media, provider, pollMs = 2800, maxWorkers = 2 }) {
  const directory = join(root, 'jobs');
  const jobs = new Map();
  const workers = new Map();
  const writes = new Map();
  let stopped = false;

  async function save(job) {
    job.updatedAt = now();
    const snapshot = structuredClone(job);
    const write = (writes.get(job.id) || Promise.resolve()).catch(() => {}).then(() => writeRecord(directory, job.id, snapshot));
    writes.set(job.id, write);
    try {
      await write;
    } finally {
      if (writes.get(job.id) === write) writes.delete(job.id);
    }
  }

  function view(job) {
    const { id, type, status, createdAt, updatedAt, input, error } = job;
    const steps = job.steps.map(({ id, kind, status, message, sourceId, output, taskId, error }) =>
      ({ id, kind, status, message, sourceId, output, taskId, error }));
    return { id, type, status, createdAt, updatedAt, input, steps, outputs: steps.flatMap((entry) => entry.output ? [entry.output] : []), error };
  }

  function find(id) {
    const job = jobs.get(id);
    if (!job) throw missingJob();
    return job;
  }

  function list({ projectId, workflowNodeId } = {}) {
    const recent = [...jobs.values()].reverse();
    if (projectId === undefined && workflowNodeId === undefined) return recent.slice(0, 100).map(view);
    if ((projectId !== undefined && !isCanvasId(projectId)) ||
      (workflowNodeId !== undefined && !isCanvasId(workflowNodeId))) throw invalid();
    return recent.filter(({ input }) => {
      const source = input?.canvasSource;
      return source && (projectId === undefined || source.projectId === projectId) &&
        (workflowNodeId === undefined || source.workflowNodeId === workflowNodeId);
    })
      .sort((left, right) => String(right.createdAt).localeCompare(String(left.createdAt)))
      .slice(0, 100).map(view);
  }

  function existingRequest(requestKey, input) {
    const existing = requestKey && [...jobs.values()].find((job) => job.requestKey === requestKey);
    if (existing && JSON.stringify(existing.input) !== JSON.stringify(input)) {
      throw new VideoError('idempotency_conflict', '这个请求编号已用于其他任务。', 409);
    }
    return existing;
  }

  function assertRetryable(job) {
    if (workers.has(job.id) || !finish.has(job.status) || job.status === 'done') {
      throw new VideoError('job_busy', '此任务无需重新开始或仍在处理。', 409);
    }
  }

  async function init() {
    await mkdir(directory, { recursive: true });
    for (const filename of await readdir(directory)) {
      const id = filename.slice(0, -5);
      if (!filename.endsWith('.json') || !isId(id)) continue;
      let record;
      try {
        record = await readRecord(directory, id);
        if (record.id !== id || !Array.isArray(record.steps) || !types.has(record.type)) continue;
      } catch {
        continue;
      }
      jobs.set(id, record);
      if (active.has(record.status)) {
        record.status = 'queued';
        for (const entry of record.steps) {
          if (entry.submissionPending && !entry.taskId) {
            entry.status = 'unknown';
            entry.error = safeError(ambiguous());
            entry.message = entry.error.message;
          }
        }
        await save(record);
      }
    }
    kick();
  }

  async function create(body, requestKey) {
    const input = shape(body);
    const targets = [input.sourceId, input.videoId, ...(input.mediaIds ?? [])].filter(Boolean);
    const images = [...(input.imageIds ?? []), input.firstFrameId].filter(Boolean);
    await Promise.all([...targets.map((id) => media.find(id, 'video')), ...images.map((id) => media.find(id, 'image'))]);
    if (input.type === 'compose') await prepareComposition(input);
    if (requestKey !== undefined && !/^[\w.-]{1,128}$/.test(requestKey)) throw invalid();
    let existing = existingRequest(requestKey, input);
    const channelBinding = existing || input.channel !== 'custom' ? undefined : await provider.captureBinding?.(input.channel);
    existing ??= existingRequest(requestKey, input);
    if (existing) {
      await writes.get(existing.id);
      return view(existing);
    }
    const job = { id: randomUUID(), input, type: input.type, status: 'queued', requestKey,
      channelBinding, steps: initialSteps(input), createdAt: now() };
    jobs.set(job.id, job);
    try {
      await save(job);
    } catch (error) {
      jobs.delete(job.id);
      throw error;
    }
    kick();
    return view(job);
  }

  async function prepareComposition(input) {
    const clips = await Promise.all(input.clips.map(async (clip) => {
      const [record, voice] = await Promise.all([media.find(clip.mediaId, 'video'), clip.voiceId && media.find(clip.voiceId, 'audio')]);
      const start = clip.start ?? 0;
      const end = clip.end ?? record.duration;
      if (start >= end || end > record.duration + 0.001) throw new VideoError('invalid_trim', '片段的裁切时间超出素材范围。');
      return { ...clip, record, voice, start, end: Math.min(end, record.duration) };
    }));
    const soundtrack = input.soundtrackId && await media.find(input.soundtrackId, 'audio');
    const duration = clips.reduce((sum, clip) => sum + (clip.voice && clip.fit !== 'video' ? clip.voice.duration : clip.end - clip.start), 0);
    if (duration > 7200) throw new VideoError('too_long', '合成时长超过两小时，请拆成较短的作品。');
    return { clips, soundtrack };
  }

  function kick() {
    if (stopped || workers.size >= maxWorkers) return;
    for (const job of jobs.values()) {
      if (job.status !== 'queued' || workers.has(job.id)) continue;
      const controller = new AbortController();
      const worker = { controller };
      workers.set(job.id, worker);
      worker.promise = execute(job, controller.signal).catch(() => {}).finally(() => {
        workers.delete(job.id);
        kick();
      });
      if (workers.size >= maxWorkers) break;
    }
  }

  async function note(job, entry, status, message) {
    if (entry.status === status && entry.message === message) return;
    entry.status = status;
    entry.message = message;
    if (job.status !== 'cancelled') job.status = job.steps.some((item) => item.status === 'approval') ? 'approval' : 'running';
    await save(job);
  }

  async function generation(job, entry, input, files, signal) {
    if (entry.output || (!entry.taskId && entry.submissionPending) || entry.providerFailed) return;
    try {
      signal.throwIfAborted();
      if (!entry.taskId) {
        await note(job, entry, 'running', '准备交给 Muse。');
        entry.submissionPending = true;
        await save(job);
        if (signal.aborted) {
          entry.submissionPending = false;
          await save(job);
          signal.throwIfAborted();
        }
        try {
          entry.taskId = await provider.submit(input, files, job.channelBinding, `${job.id}:${entry.id}:${entry.previousTaskIds?.length ?? 0}`);
          entry.submissionPending = false;
          entry.acceptedAt = now();
          await save(job);
        } catch (error) {
          if (error.code !== 'submission_unknown') entry.submissionPending = false;
          throw error;
        }
      }
      let connectionErrors = 0;
      for (;;) {
        signal.throwIfAborted();
        let receipt;
        try {
          receipt = await provider.status(input.channel, entry.taskId, signal, job.channelBinding);
          connectionErrors = 0;
        } catch (error) {
          signal.throwIfAborted();
          if (channelChanged(error)) throw error;
          if (++connectionErrors >= 4) throw new VideoError('readback_failed', '暂时无法查询原任务，可以稍后继续查询。', 502);
          await note(job, entry, 'running', '本机连接暂时中断，正在恢复查询。');
          await delay(pollMs * connectionErrors, undefined, { signal });
          continue;
        }
        if (receipt.state === 'done') {
          await note(job, entry, 'running', '正在取回原任务的成片。');
          const output = await provider.download(input.channel, entry.taskId, receipt.result, `成片-${entry.id}.mp4`, signal, job.channelBinding);
          entry.output = media.expose(output);
          entry.error = undefined;
          await note(job, entry, 'done', '成片已保存。');
          return;
        }
        if (receipt.state === 'failed' || receipt.state === 'unknown') {
          entry.providerFailed = receipt.state === 'failed';
          entry.error = { code: receipt.code, message: receipt.message };
          await note(job, entry, receipt.state, receipt.message);
          return;
        }
        await note(job, entry, receipt.state, receipt.message);
        await delay(receipt.state === 'approval' ? pollMs * 2 : pollMs, undefined, { signal });
      }
    } catch (error) {
      signal.throwIfAborted();
      if (channelChanged(error)) throw error;
      const unknown = entry.submissionPending || Boolean(entry.taskId && !entry.providerFailed);
      entry.error = error instanceof VideoError ? safeError(error) : unknown
        ? { code: 'readback_failed', message: '原任务结果尚未取回，可以继续查询。' } : safeError(error);
      await note(job, entry, unknown ? 'unknown' : 'failed', entry.error.message);
    }
  }

  async function prepareReplica(job, source, signal) {
    const prep = job.steps[0];
    if (prep.status === 'done') return job.steps.slice(1);
    await note(job, prep, 'running', '正在切分原片。');
    if (!job.plan) {
      job.plan = await media.keyframePlan(source, job.input.segmentSeconds, job.input.precise, signal);
      const kind = job.type === 'split' ? 'clip' : 'replica';
      job.steps.push(...job.plan.map((part, index) => step(`${kind}-${index + 1}`, kind, { index })));
      await save(job);
    }
    for (const entry of job.steps.slice(1)) {
      signal.throwIfAborted();
      if (!entry.sourceId) {
        const clip = await media.trim(source, job.plan[entry.index], `原片片段-${entry.index + 1}.mp4`, signal);
        entry.sourceId = clip.id;
        await save(job);
      }
    }
    await note(job, prep, 'done', '原片切分完成。');
    return job.steps.slice(1);
  }

  async function runReplica(job, source, signal) {
    const entries = await prepareReplica(job, source, signal);
    const { input } = job;
    let next = 0;
    async function lane() {
      while (next < entries.length) {
        signal.throwIfAborted();
        const entry = entries[next++];
        if (entry.output || entry.status === 'unknown' && !entry.taskId) continue;
        const video = await media.find(entry.sourceId, 'video');
        const requested = Math.round(job.plan[entry.index].end - job.plan[entry.index].start);
        await generation(job, entry, { ...input, prompt: input.segmentPrompts?.[entry.index] || input.prompt, seconds: Math.max(4, Math.min(10, requested)),
          ratio: input.ratio || aspect(source) }, { video, images: [] }, signal);
      }
    }
    const result = await Promise.allSettled([lane(), lane()]);
    const failure = result.find((item) => item.status === 'rejected');
    if (failure) throw failure.reason;
  }

  async function runTail(job, source, signal) {
    const { input } = job;
    const images = await Promise.all(input.imageIds.map((id) => media.find(id, 'image')));
    let prior = source;
    for (const entry of job.steps) {
      signal.throwIfAborted();
      if (!entry.output && !entry.providerFailed && !(entry.submissionPending && !entry.taskId)) {
        if (!entry.sourceId) {
          await note(job, entry, 'running', '正在提取上一段的尾帧。');
          entry.sourceId = (await media.lastFrame(prior, `上一段尾帧-${entry.index + 1}.png`, signal)).id;
          await save(job);
        }
        const firstFrame = await media.find(entry.sourceId, 'image');
        const continuation = '从提供的首帧自然接拍，延续上一段已发生的动作。';
        await generation(job, entry, { ...input, prompt: `${input.prompts[entry.index]}\n\n${continuation}`,
          ratio: input.ratio || aspect(source) }, { firstFrame, images }, signal);
      }
      if (!entry.output) return;
      prior = await media.find(entry.output.id, 'video');
    }
  }

  async function execute(job, signal) {
    const { input } = job;
    job.status = 'running';
    await save(job);
    try {
      if (input.channel === 'custom') await provider.assertBinding?.(input.channel, job.channelBinding);
      if (job.type === 'merge' || job.type === 'compose') {
        const entry = job.steps[0];
        if (!entry.output) {
          await note(job, entry, 'running', '正在按顺序合并视频。');
          if (job.type === 'compose') {
            const { clips, soundtrack } = await prepareComposition(input);
            entry.output = media.expose(await media.compose(clips, { ...input, soundtrack }, '后期合成.mp4', signal));
          } else {
            const records = await Promise.all(input.mediaIds.map((id) => media.find(id, 'video')));
            entry.output = media.expose(await media.merge(records, '合并成片.mp4', signal));
          }
          await note(job, entry, 'done', '合并成片已保存。');
        }
      } else if (job.type === 'reference') {
        const entry = job.steps[0];
        const video = input.videoId ? await media.find(input.videoId, 'video') : undefined;
        const firstFrame = input.firstFrameId ? await media.find(input.firstFrameId, 'image') : undefined;
        const images = await Promise.all(input.imageIds.map((id) => media.find(id, 'image')));
        await generation(job, entry, input, { video, firstFrame, images }, signal);
      } else {
        const source = await media.find(input.sourceId, 'video');
        if (job.type === 'split') {
          for (const entry of await prepareReplica(job, source, signal)) {
            if (!entry.output) {
              entry.output = media.expose(await media.find(entry.sourceId, 'video'));
              await note(job, entry, 'done', '原片片段已保存。');
            }
          }
        } else if (job.type === 'replica') await runReplica(job, source, signal);
        else await runTail(job, source, signal);
      }
      signal.throwIfAborted();
      const unsettled = job.steps.find((entry) => entry.status === 'unknown') || job.steps.find((entry) => entry.status === 'failed');
      job.status = unsettled?.status || 'done';
      job.error = unsettled?.error;
    } catch (error) {
      if (signal.aborted) {
        if (!stopped) job.status = 'cancelled';
      } else if (channelChanged(error)) {
        job.error = safeError(error);
        job.status = 'cancelled';
        for (const entry of job.steps) {
          if (entry.status === 'running' || entry.status === 'approval') {
            Object.assign(entry, { status: 'cancelled', error: job.error, message: job.error.message });
          }
        }
      } else {
        job.error = safeError(error);
        job.status = 'failed';
        const entry = job.steps.find((item) => item.status === 'running');
        if (entry) Object.assign(entry, { status: 'failed', error: job.error, message: job.error.message });
      }
    } finally {
      await save(job);
    }
  }

  async function cancel(id) {
    const job = find(id);
    if (!active.has(job.status)) return view(job);
    job.status = 'cancelled';
    job.error = { code: 'cancelled', message: '本地作业已暂停。Muse 已受理的任务可能继续，可重新查询。' };
    workers.get(id)?.controller.abort();
    return await save(job), view(job);
  }

  async function retry(id, options) {
    const job = find(id);
    assertRetryable(job);
    if (job.input.channel === 'custom') {
      await provider.assertBinding?.(job.input.channel, job.channelBinding);
      assertRetryable(job);
    }
    if (job.steps.some((entry) => entry.submissionPending && !entry.taskId)) throw ambiguous();
    if (job.steps.some((entry) => entry.providerFailed) && options?.resubmitFailed !== true) {
      throw new VideoError('resubmit_requires_intent', '原任务已结束。请确认是否为失败片段重新生成。', 409);
    }
    for (const entry of job.steps) {
      if (entry.status === 'done') continue;
      if (entry.providerFailed) {
        entry.previousTaskIds = [...(entry.previousTaskIds || []), entry.taskId];
        entry.taskId = undefined;
        entry.providerFailed = false;
      }
      entry.status = 'queued';
      entry.message = entry.taskId ? '等待查询原任务。' : '等待处理。';
      entry.error = undefined;
    }
    job.status = 'queued';
    job.error = undefined;
    await save(job);
    kick();
    return view(job);
  }

  async function close() {
    stopped = true;
    const running = [...workers.values()];
    for (const worker of running) worker.controller.abort();
    await Promise.allSettled(running.map((worker) => worker.promise));
  }

  return { init, create, cancel, retry, get: (id) => view(find(id)), list, close };
}
