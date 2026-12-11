import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import test from 'node:test';
import { createImportHandler } from '../import.mjs';
import { findMediaExecutable } from '../media-tools.mjs';
import { createVideoHandler } from './index.mjs';
import { VideoError } from './storage.mjs';

const exec = promisify(execFile);
const ffmpeg = findMediaExecutable('ffmpeg');
const ffprobe = findMediaExecutable('ffprobe');

const send = (res, code, value) => res.writeHead(code, { 'Content-Type': 'application/json' }).end(JSON.stringify(value));

async function listen(handler) {
  const server = createServer(handler);
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  return { origin: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((resolve) => server.close(resolve)) };
}

async function clip(path, duration, color, sound = false) {
  await exec(ffmpeg, ['-nostdin', '-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i',
    `color=${color}:s=160x90:r=12:d=${duration}`, ...(sound ? ['-f', 'lavfi', '-i', `sine=f=480:r=48000:d=${duration}`] : []),
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', ...(sound ? ['-c:a', 'aac'] : []), path], { windowsHide: true });
  return readFile(path);
}

test('local workflow APIs use FFmpeg and recover only original fake Muse tasks', { skip: !ffmpeg || !ffprobe, timeout: 120_000 }, async (t) => {
  const tempBase = tmpdir();
  const temp = await mkdtemp(join(tempBase, 'chongwu-video-test-'));
  let app;
  let fake;
  t.after(async () => {
    await app?.close();
    await fake?.close();
    assert.match(relative(tempBase, temp), /^chongwu-video-test-[\w-]+$/);
    await rm(temp, { recursive: true, force: true });
  });
  const source = await clip(join(temp, 'source.mp4'), 4.6, 'red', true);
  const renderedPath = join(temp, 'fake-render.mp4');
  const rendered = await clip(renderedPath, 0.65, 'blue');
  const voicePath = join(temp, 'voice.wav');
  await exec(ffmpeg, ['-nostdin', '-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'sine=f=840:r=48000:d=1.5', voicePath]);
  const voiceBytes = await readFile(voicePath);
  const tasks = new Map();
  const submissions = [];
  let sequence = 0;
  let approved = false;
  let continueTask = false;

  async function captureSubmission(body) {
    const id = `task_${(++sequence).toString(16).padStart(16, '0')}`;
    const prompt = body.get('prompt');
    const video = body.get('video[]');
    const frame = body.get('first_frame');
    const frameHash = frame && createHash('sha256').update(Buffer.from(await frame.arrayBuffer())).digest('hex');
    submissions.push({ id, prompt, mode: body.get('mode'), video: video?.size, frame: frame?.size, frameHash, model: body.get('model') });
    tasks.set(id, prompt);
    return { id, status: 'processing' };
  }

  const standalone = {
    accountStatus: async () => ({ online: true }),
    async submitVideo(body) {
      const prompt = body.get('prompt');
      if (prompt?.split(/\r?\n/, 1)[0] === 'lose receipt') {
        submissions.push({ prompt });
        throw new VideoError('submission_unknown', '未能核对提交回执。', 409);
      }
      return captureSubmission(body);
    },
    async videoStatus(id) {
      assert.ok(tasks.has(id), 'Only a previously submitted native task may be polled');
      const prompt = tasks.get(id);
      if (prompt === 'browser occupied') return { status: 'failed', user_error: '专用浏览器被占用，请检查授权窗口。' };
      if (prompt === 'wait for approval' && !approved) return { status: 'approval', approval_required: true };
      if (prompt === 'continue original' && !continueTask) return { status: 'processing', background_readback: true };
      return { status: 'completed' };
    },
    videoPath: () => renderedPath,
  };

  fake = await listen(async (req, res) => {
    try {
      assert.equal(req.headers.authorization, 'Bearer custom-stub-key');
      const route = req.url.replace(/^\/openai/, '');
      if (req.method === 'POST' && route === '/v1/videos') {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const body = await new Response(Buffer.concat(chunks), { headers: { 'Content-Type': req.headers['content-type'] } }).formData();
        return send(res, 201, await captureSubmission(body));
      }
      const match = /^\/v1\/videos\/(task_[\da-f]+)(\/content)?$/.exec(route);
      if (!match || !tasks.has(match[1])) return send(res, 404, {});
      const prompt = tasks.get(match[1]);
      if (prompt === 'unsafe custom redirect') {
        if (match[2]) return res.writeHead(302, { Location: 'https://untrusted.invalid/openai/v1/media/redirection' }).end();
        return send(res, 200, { status: 'completed', video_url: 'https://untrusted.invalid/openai/v1/media/initial' });
      }
      if (match[2]) return res.writeHead(200, { 'Content-Type': 'video/mp4' }).end(rendered);
      return send(res, 200, { status: 'completed' });
    } catch (error) {
      return send(res, 500, { error: 'test provider error' });
    }
  });

  const customRequests = [];
  const importCalls = [];
  const importId = '1'.repeat(32);
  const fileId = '2'.repeat(32);
  let publicImportAllowed = true;
  const options = { root: join(temp, 'store'), ffmpeg, ffprobe, pollMs: 25, standalone,
    custom: { baseUrl: 'https://video.example.invalid/openai/v1', key: 'custom-stub-key', model: 'test-video-custom' },
    fetchImpl: (url, init) => {
      assert.equal(url.origin, 'https://video.example.invalid');
      customRequests.push(url.pathname);
      return fetch(new URL(url.pathname, fake.origin), init);
    } };
  async function bridge() {
    const handler = createVideoHandler(options);
    const importing = createImportHandler({ getConfig: () => ({ origin: 'https://publisher.example.invalid', key: 'mocks-only' }), storeMedia: handler.importMedia,
      fetchImpl: async (url, init) => {
        assert.equal(url.origin, 'https://publisher.example.invalid');
        assert.equal(init.headers.Authorization, 'Bearer mocks-only');
        assert.equal(init.redirect, 'error');
        const data = init.body && JSON.parse(init.body);
        importCalls.push({ route: url.pathname, data });
        if (url.pathname === '/v1/health') return Response.json({ ok: true, public_import_only: publicImportAllowed });
        if (url.pathname === '/media/search') return Response.json({ available: true, results: [
          { url: 'https://www.bilibili.com/video/BV1test2/?token=tracking', title: '测试公开视频' },
          { url: 'https://www.bilibili.com.example.invalid/video/BV1test2/' },
          { url: 'https://x.com/example/status/1234567890' },
        ] });
        const fileRoute = `/media/import/files/${importId}/${fileId}`;
        if (url.pathname === '/media/import') return Response.json({ import_id: importId, files: [
          { file_id: fileId, kind: 'video', filename: 'helper.mp4', url: data.text.includes('BV1badfile') ? 'https://untrusted.invalid/v1/admin' : fileRoute },
        ] });
        if (url.pathname === fileRoute) return new Response(rendered, { headers: { 'Content-Type': 'video/mp4' } });
        assert.fail(`unexpected mocked helper path ${url.pathname}`);
      } });
    const host = await listen(async (req, res) => {
      const url = new URL(req.url, 'http://localhost');
      if (!await handler(req, res, url.pathname) && !await importing(req, res, url)) send(res, 404, {});
    });
    return { origin: host.origin, close: async () => { await handler.close(); await host.close(); } };
  }
  app = await bridge();
  const request = (path, init) => fetch(`${app.origin}/cw/video${path}`, init);
  const post = (path, value, headers = {}) => request(path, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(value) });
  const create = async (value, headers) => {
    const result = await post('/jobs', value, headers);
    assert.equal(result.status, 202, JSON.stringify(value));
    return result.json();
  };
  async function wait(id, state) {
    for (let count = 0; count < 800; count++) {
      const result = await (await request(`/jobs/${id}`)).json();
      if (result.status === state) return result;
      if (['failed', 'unknown', 'done'].includes(result.status) && state !== result.status) assert.fail(JSON.stringify(result));
      await delay(30);
    }
    assert.fail(`did not reach ${state}`);
  }

  const uploaded = await request('/media?name=synthetic.mp4', { method: 'POST', body: source, headers: { 'Content-Type': 'video/mp4' } });
  assert.equal(uploaded.status, 201);
  const media = await uploaded.json();
  assert.ok(media.duration > 4 && media.hasAudio);
  const range = await request(`/media/${media.id}`, { headers: { Range: 'bytes=2-11' } });
  assert.equal(range.status, 206);
  assert.deepEqual(Buffer.from(await range.arrayBuffer()), source.subarray(2, 12));
  assert.equal((await request(`/media/${media.id}`, { headers: { Range: 'bytes=99000000-' } })).status, 416);
  assert.equal((await request('/health', { headers: { Origin: 'https://external.invalid' } })).status, 403);
  const health = await (await request('/health')).json();
  assert.ok(health.ffmpeg && health.provider.configured);
  assert.ok(health.provider.localConfigured && health.provider.customConfigured);
  assert.deepEqual(health.provider.channels, ['muse', 'custom']);
  assert.doesNotMatch(JSON.stringify(health), /custom-stub-key/);
  const extraction = await post(`/media/${media.id}/frames`, { count: 3 });
  assert.equal(extraction.status, 201);
  const frames = (await extraction.json()).frames;
  assert.equal(frames.length, 3);
  assert.ok(frames.every((frame) => frame.media.type === 'image/png'));
  assert.ok(frames[2].time > frames[1].time);

  const referenceInput = { type: 'reference', prompt: 'wait for approval', videoId: media.id, channel: 'muse' };
  const reference = await create(referenceInput, { 'Idempotency-Key': 'approval-test' });
  assert.equal((await create(referenceInput, { 'Idempotency-Key': 'approval-test' })).id, reference.id);
  assert.equal((await post('/jobs', { ...referenceInput, prompt: 'changed' }, { 'Idempotency-Key': 'approval-test' })).status, 409);
  const pending = await wait(reference.id, 'approval');
  assert.equal(pending.outputs.length, 0);
  assert.ok(pending.steps[0].taskId);
  approved = true;
  assert.equal((await wait(reference.id, 'done')).outputs.length, 1);

  const busyBrowser = await create({ type: 'reference', channel: 'muse', prompt: 'browser occupied' });
  const busyReceipt = await wait(busyBrowser.id, 'failed');
  assert.equal(busyReceipt.steps[0].error.code, 'provider_failed');
  assert.match(busyReceipt.steps[0].message, /专用浏览器被占用/);

  const resumable = await create({ type: 'reference', prompt: 'continue original' });
  while (!submissions.some((entry) => entry.prompt === 'continue original')) await delay(20);
  await app.close();
  app = await bridge();
  const resumed = await wait(resumable.id, 'running');
  assert.equal(resumed.status, 'running');
  assert.equal((await post(`/jobs/${resumable.id}/cancel`, {})).status, 200);
  await wait(resumable.id, 'cancelled');
  await delay(55);
  continueTask = true;
  assert.equal((await post(`/jobs/${resumable.id}/retry`, {})).status, 202);
  await wait(resumable.id, 'done');
  assert.equal(submissions.filter((entry) => entry.prompt === 'continue original').length, 1);

  const canvasSource = { projectId: 'qa-canvas-project', nodeId: 'video-qa.source' };
  const unknownSource = { ...canvasSource, workflowNodeId: 'workflow-unconfirmed' };
  const unknownInput = { type: 'tail', sourceId: media.id, canvasSource: unknownSource, prompts: ['lose receipt'] };
  const unknownKey = { 'Idempotency-Key': 'tail-missing-receipt' };
  const unknown = await create(unknownInput, unknownKey);
  await wait(unknown.id, 'unknown');
  assert.equal((await post(`/jobs/${unknown.id}/retry`, { resubmitFailed: true })).status, 409);
  assert.equal((await create(unknownInput, unknownKey)).id, unknown.id);
  assert.equal(submissions.filter((entry) => entry.prompt.startsWith('lose receipt')).length, 1);

  const beforeSplit = submissions.length;
  const split = await create({ type: 'split', sourceId: media.id, precise: true, segmentSeconds: 4 });
  assert.equal((await wait(split.id, 'done')).outputs.length, 2);
  assert.equal(submissions.length, beforeSplit);

  const replicaSource = { ...canvasSource, workflowNodeId: 'workflow-replica' };
  const replicaInput = { type: 'replica', sourceId: media.id, canvasSource: replicaSource, prompt: 'replica', precise: true, segmentSeconds: 4,
    segmentPrompts: ['replica override'] };
  const replicaKey = { 'Idempotency-Key': 'replica-canvas-source' };
  const replica = await create(replicaInput, replicaKey);
  const reordered = { workflowNodeId: replicaSource.workflowNodeId, nodeId: replicaSource.nodeId, projectId: replicaSource.projectId };
  assert.equal((await create({ ...replicaInput, canvasSource: reordered }, replicaKey)).id, replica.id);
  assert.equal((await post('/jobs', { ...replicaInput, canvasSource: { ...replicaSource, workflowNodeId: 'another-workflow' } }, replicaKey)).status, 409);
  const pieces = await wait(replica.id, 'done');
  assert.deepEqual(pieces.input.canvasSource, replicaSource);
  assert.equal(pieces.outputs.length, 2);
  const replicaSubmissions = submissions.filter((entry) => entry.prompt.startsWith('replica'));
  assert.deepEqual(replicaSubmissions.map((entry) => entry.prompt).sort(), ['replica', 'replica override']);
  assert.ok(replicaSubmissions.every((entry) => entry.video > 0 && entry.mode === 'reference'));

  const tailSource = { ...canvasSource, workflowNodeId: 'workflow-tail' };
  const tailInput = { type: 'tail', sourceId: media.id, canvasSource: tailSource, prompts: ['tail first', 'tail second'] };
  assert.equal((await post('/jobs', { ...tailInput, canvasSource: { ...tailSource, workflowNodeId: '../another-workflow' } })).status, 400);
  assert.equal((await post('/jobs', { ...tailInput, canvasSource: { ...tailSource, workflowNodeId: tailSource.nodeId } })).status, 400);
  const tail = await create(tailInput);
  const continuation = await wait(tail.id, 'done');
  assert.equal(continuation.outputs.length, 2);
  assert.deepEqual(continuation.input.canvasSource, tailSource);
  const storedTail = JSON.parse(await readFile(join(options.root, 'jobs', `${tail.id}.json`), 'utf8'));
  assert.deepEqual(storedTail.input.canvasSource, tailSource);
  const tailSubmissions = submissions.filter((entry) => entry.prompt.startsWith('tail '));
  assert.deepEqual(tailSubmissions.map((entry) => [entry.prompt.split(/\r?\n/)[0], entry.mode, entry.frame > 0]),
    [['tail first', 'frames', true], ['tail second', 'frames', true]]);
  assert.notEqual(tailSubmissions[0].frameHash, tailSubmissions[1].frameHash);

  await app.close();
  app = await bridge();
  const projectJobs = await (await request('/jobs?projectId=qa-canvas-project')).json();
  assert.deepEqual(projectJobs.jobs.map((job) => job.id), [tail.id, replica.id, unknown.id]);
  const workflowJobs = await (await request('/jobs?projectId=qa-canvas-project&workflowNodeId=workflow-tail')).json();
  assert.deepEqual(workflowJobs.jobs.map((job) => job.id), [tail.id]);
  const otherProjectJobs = await (await request('/jobs?projectId=another-project&workflowNodeId=workflow-tail')).json();
  assert.deepEqual(otherProjectJobs.jobs, []);
  assert.equal((await request('/jobs?projectId=qa-canvas-project&workflowNodeId=../workflow-tail')).status, 400);
  const unfilteredJobs = await (await request('/jobs')).json();
  assert.ok(unfilteredJobs.jobs.some((job) => job.id === reference.id));
  const replayed = await create(unknownInput, unknownKey);
  assert.equal(replayed.id, unknown.id);
  assert.equal(replayed.status, 'unknown');
  assert.equal(submissions.filter((entry) => entry.prompt.startsWith('lose receipt')).length, 1);

  const merge = await create({ type: 'merge', mediaIds: [media.id, continuation.outputs[0].id] });
  const merged = (await wait(merge.id, 'done')).outputs[0];
  assert.ok(merged.duration > media.duration && merged.hasAudio);
  const download = await request(`/media/${merged.id}?download=1`, { method: 'HEAD' });
  assert.equal(download.status, 200);
  assert.match(download.headers.get('content-disposition'), /attachment/);
  assert.deepEqual(customRequests, []);

  const custom = await create({ type: 'reference', channel: 'custom', prompt: 'custom create' });
  assert.equal((await wait(custom.id, 'done')).outputs.length, 1);
  assert.equal(submissions.find((entry) => entry.prompt === 'custom create').model, 'test-video-custom');
  assert.ok(customRequests.includes('/openai/v1/videos'));
  const redirect = await create({ type: 'reference', channel: 'custom', prompt: 'unsafe custom redirect' });
  assert.equal((await wait(redirect.id, 'unknown')).error.code, 'readback_failed');
  assert.ok(!customRequests.some((route) => route.includes('/media/')));

  const voice = await request('/media?name=voice.wav', { method: 'POST', body: voiceBytes, headers: { 'Content-Type': 'audio/wav' } });
  assert.equal(voice.status, 201);
  const voiceMedia = await voice.json();
  assert.equal(voiceMedia.type, 'audio/wav');
  const compose = await create({ type: 'compose', clips: [
    { mediaId: media.id, start: 0.1, end: 0.6, voiceId: voiceMedia.id, fit: 'voice', originalVolume: 0.15 },
    { mediaId: continuation.outputs[0].id, end: 0.4 },
  ], soundtrackId: voiceMedia.id, soundtrackVolume: 0.05, subtitles: { format: 'chapters', text: 'Voice caption\n---\n第二章' } });
  const final = (await wait(compose.id, 'done')).outputs[0];
  assert.ok(final.hasAudio && final.duration >= 1.8 && final.duration <= 2.1, JSON.stringify(final));
  const srt = await create({ type: 'compose', clips: [{ mediaId: media.id, end: 0.65 }],
    soundtrackId: voiceMedia.id, replaceSoundtrack: true, soundtrackVolume: 1,
    subtitles: { format: 'srt', text: '1\n00:00:00,000 --> 00:00:00,650\ncaption' } });
  assert.ok((await wait(srt.id, 'done')).outputs[0].hasAudio);

  const importPost = (route, data) => fetch(`${app.origin}/cw/import/${route}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) });
  const publicLink = await (await importPost('search', { platform: 'bilibili', query: '夜景 视频' })).json();
  assert.match(publicLink.searchUrl, /^https:\/\/search\.bilibili\.com\/video\?keyword=/);
  assert.equal(importCalls.length, 0);
  const search = await (await importPost('search', { platform: 'bilibili', query: '夜景 视频', usePublisherSession: true })).json();
  assert.deepEqual(search.results.map((item) => item.url), ['https://www.bilibili.com/video/BV1test2/']);
  assert.equal(importCalls[0].route, '/media/search');
  assert.equal((await importPost('search', { platform: 'bilibili', query: 'Bearer sk-example1234', usePublisherSession: true })).status, 400);
  assert.equal((await importPost('link', { text: 'https://www.bilibili.com.example.invalid/video/BV1test2/' })).status, 400);
  publicImportAllowed = false;
  assert.equal((await importPost('link', { text: 'https://www.bilibili.com/video/BV1test2/' })).status, 503);
  assert.ok(!importCalls.some((item) => item.route === '/media/import'));
  publicImportAllowed = true;
  assert.equal((await importPost('link', { text: 'https://www.bilibili.com/video/BV1badfile/' })).status, 502);
  assert.ok(!importCalls.some((item) => item.route.startsWith('/media/import/files/')));
  const imported = await importPost('link', { text: '复制分享 https://www.bilibili.com/video/BV1test2/?token=tracking' });
  assert.equal(imported.status, 201);
  const importedMedia = (await imported.json()).media[0];
  assert.equal(importedMedia.origin, 'import');
  assert.deepEqual(importCalls.at(-2).data, { public_only: true, text: 'https://www.bilibili.com/video/BV1test2/' });
  assert.deepEqual((await (await request('/media?kind=video&origin=import')).json()).media.map((item) => item.id), [importedMedia.id]);
  assert.deepEqual(Buffer.from(await (await fetch(app.origin + importedMedia.url)).arrayBuffer()), rendered);
});
