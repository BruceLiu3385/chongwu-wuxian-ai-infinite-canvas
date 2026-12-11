import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createCustomConfig } from '../custom-config.mjs';
import { createVideoHandler } from './index.mjs';

const first = { baseUrl: 'https://before.example.invalid/openai/v1', model: 'first-model', apiKey: 'old-test-key' };
const second = { baseUrl: 'https://after.example.invalid/v1', model: 'second-model', apiKey: 'new-test-key' };

async function temporary() {
  const parent = await realpath(tmpdir());
  const directory = await mkdtemp(join(parent, 'chongwu-custom-test-'));
  const remove = async () => {
    const actual = await realpath(directory);
    if (dirname(actual) === parent && basename(actual).startsWith('chongwu-custom-test-')) await rm(actual, { recursive: true, force: true });
  };
  return { root: directory, remove };
}

test('environment remains a fallback and the public settings never expose credentials', async (t) => {
  const { root, remove } = await temporary();
  t.after(remove);
  const environment = { baseUrl: first.baseUrl, model: first.model, key: first.apiKey };
  const store = createCustomConfig(root, environment);
  assert.deepEqual(await store.view(), { baseUrl: first.baseUrl, model: first.model, hasKey: true, source: 'environment' });
  const original = await store.get();
  assert.equal((await createCustomConfig(root, environment).get()).binding, original.binding);
  await assert.rejects(store.save({ baseUrl: first.baseUrl, model: 'another-model' }), { code: 'custom_key_required' });
  await store.save(second);
  assert.deepEqual(await createCustomConfig(root, environment).view(), { baseUrl: second.baseUrl, model: second.model, hasKey: true, source: 'local' });
  await store.save({ baseUrl: `${second.baseUrl}/`, model: 'edited-model' });
  assert.equal((await store.get()).key, second.apiKey);
  await assert.rejects(store.save({ ...first, apiKey: second.apiKey }), { code: 'custom_key_required' });
  await store.save(first);
  assert.equal((await store.get()).binding, original.binding);
});

test('channel rotation pauses the old job and restores polling only on its original channel', async (t) => {
  const { root, remove } = await temporary();
  const calls = [];
  const makeHandler = () => createVideoHandler({ root, custom: {}, getKey: async () => null, ffmpeg: null, ffprobe: null, pollMs: 15,
    fetchImpl: async (url, options) => {
      calls.push({ origin: url.origin, path: url.pathname, method: options.method, bearer: options.headers.Authorization });
      if (options.method === 'POST') {
        const old = url.hostname === 'before.example.invalid';
        assert.equal(options.body.get('model'), old ? first.model : second.model);
        return Response.json({ id: old ? 'old-task' : 'new-task' });
      }
      return Response.json({ status: 'processing' });
    },
  });
  let handler = makeHandler();
  const server = createServer((req, res) => void handler(req, res, new URL(req.url, 'http://localhost').pathname));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await handler.close();
    await new Promise((resolve) => server.close(resolve));
    await remove();
  });
  const address = `http://127.0.0.1:${server.address().port}`;

  async function request(path, method = 'GET', body, requestKey) {
    const response = await fetch(address + '/cw/video' + path, { method,
      headers: { ...(body === undefined ? {} : { 'Content-Type': 'application/json', Origin: address }),
        ...(requestKey ? { 'Idempotency-Key': requestKey } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const value = await response.json();
    assert.doesNotMatch(JSON.stringify(value), /old-test-key|new-test-key|channelBinding|"secret"/);
    return [response.status, value];
  }

  async function wait(jobId, predicate) {
    for (let index = 0; index < 150; index += 1) {
      const [, job] = await request('/jobs/' + jobId);
      if (predicate(job)) return job;
      await delay(15);
    }
    assert.fail('video job did not reach the expected state');
  }

  assert.equal((await request('/health'))[1].provider.customConfigured, false);
  assert.equal((await request('/custom-config', 'PUT', first))[0], 200);
  assert.equal((await request('/health'))[1].provider.customConfigured, true);
  const oldInput = { type: 'reference', channel: 'custom', prompt: 'first offline job' };
  const [, oldJob] = await request('/jobs', 'POST', oldInput, 'old-intent');
  await wait(oldJob.id, (job) => job.steps[0].taskId === 'old-task');
  assert.equal((await request('/custom-config', 'PUT', { ...second, apiKey: undefined }))[0], 400);
  assert.equal((await request('/custom-config', 'PUT', { ...second, apiKey: first.apiKey }))[0], 400);
  assert.equal((await request('/custom-config', 'PUT', second))[0], 200);
  const paused = await wait(oldJob.id, (job) => job.status === 'cancelled');
  assert.equal(paused.error.code, 'custom_channel_changed');
  assert.equal(paused.steps[0].taskId, 'old-task');
  assert.equal((await request('/jobs/' + oldJob.id + '/retry', 'POST', { resubmitFailed: true }))[0], 409);
  assert.equal((await request('/jobs', 'POST', oldInput, 'old-intent'))[1].id, oldJob.id);
  const newInput = { type: 'reference', channel: 'custom', prompt: 'new offline job' };
  const concurrent = await Promise.all([request('/jobs', 'POST', newInput, 'new-intent'), request('/jobs', 'POST', newInput, 'new-intent')]);
  assert.equal(concurrent[0][1].id, concurrent[1][1].id);
  await wait(concurrent[0][1].id, (job) => job.steps[0].taskId === 'new-task');
  assert.ok(!calls.some((call) => call.origin === 'https://after.example.invalid' && (call.path.endsWith('/old-task') || call.bearer === 'Bearer old-test-key')));
  await handler.close();
  handler = makeHandler();
  assert.equal((await request('/jobs/' + oldJob.id + '/retry', 'POST', {}))[0], 409);
  assert.equal((await request('/custom-config', 'PUT', first))[0], 200);
  assert.equal((await request('/jobs/' + oldJob.id + '/retry', 'POST', {}))[0], 202);
  await wait(oldJob.id, (job) => job.steps[0].status === 'running' && job.steps[0].taskId === 'old-task');
  assert.equal(calls.filter((call) => call.method === 'POST' && call.origin === 'https://before.example.invalid').length, 1);
});
