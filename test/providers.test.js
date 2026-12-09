'use strict';

// Mock tests for the direct video adapters (Higgsfield, Kling, MiniMax), the
// job runner that bridges them to /api/jobs, and the "missing key" 503.
// No real network call is made: fetch is always a local fake.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');

const { createHiggsfieldProvider, cameraMotionFor } = require('../src/providers/higgsfield.js');
const { createKlingProvider, signJwt } = require('../src/providers/kling.js');
const { createMinimaxProvider } = require('../src/providers/minimax.js');
const { createDirectJobRunner } = require('../src/providers/direct-runner.js');
const { buildDirectProfiles, selectProfile, buildProviderInput, cameraControlFor } = require('../src/models.js');
const beta = require('./helpers/beta.js');

const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

function jsonResponse(status, body) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

// Routes requests by "METHOD path" (path includes the query string).
function fakeFetch(routes) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const parsed = new URL(url);
    const key = `${init.method || 'GET'} ${parsed.pathname}${parsed.search}`;
    calls.push({ key, url, headers: init.headers, body: init.body ? JSON.parse(init.body) : undefined });
    const handler = routes[key];
    if (!handler) return jsonResponse(404, { error: 'no_route', key });
    const result = typeof handler === 'function' ? handler(calls[calls.length - 1]) : handler;
    return jsonResponse(result.status || 200, result.body);
  };
  return { fetchImpl, calls };
}

function decodeJwtPart(part) {
  return JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));
}

// ---------------------------------------------------------------- Higgsfield

test('higgsfield: no key -> provider is not created', () => {
  assert.equal(createHiggsfieldProvider({ apiKey: '' }), null);
});

test('higgsfield: I2V submit sends prompt, duration, aspect, image_url and camera_motion', async () => {
  const { fetchImpl, calls } = fakeFetch({
    'POST /v1/video/generate': { body: { id: 'hf_task_1', status: 'processing' } },
  });
  const provider = createHiggsfieldProvider({ apiKey: 'hf-key', apiBaseUrl: 'https://hf.test/v1', fetchImpl });
  const id = await provider.submit({ prompt: 'A cat', image: PNG, aspect: '9:16', duration: 5, cameraControl: cameraControlFor('push') });
  assert.equal(id, 'hf_task_1');
  assert.equal(calls[0].headers.Authorization, 'Bearer hf-key');
  assert.deepEqual(calls[0].body, {
    prompt: 'A cat',
    duration: 5,
    aspect_ratio: '9:16',
    image_url: PNG,
    camera_motion: { motion_type: 'dolly_in', speed: 'medium' },
  });
  assert.equal(provider.capabilities.supportsCameraControl, true);
});

test('higgsfield: T2V submit has no image_url / camera_motion', async () => {
  const { fetchImpl, calls } = fakeFetch({ 'POST /v1/video/generate': { body: { id: 'hf2' } } });
  const provider = createHiggsfieldProvider({ apiKey: 'k', apiBaseUrl: 'https://hf.test/v1', fetchImpl });
  await provider.submit({ prompt: 'Sunset', aspect: '16:9', duration: 5 });
  assert.equal('image_url' in calls[0].body, false);
  assert.equal('camera_motion' in calls[0].body, false);
});

test('higgsfield: status processing -> completed -> failed', async () => {
  let state = { status: 'processing' };
  const { fetchImpl } = fakeFetch({ 'GET /v1/video/hf_task_1': () => ({ body: state }) });
  const provider = createHiggsfieldProvider({ apiKey: 'k', apiBaseUrl: 'https://hf.test/v1', fetchImpl });
  assert.deepEqual(await provider.get('hf_task_1'), { status: 'processing' });
  state = { status: 'completed', video_url: 'https://cdn.hf.test/v.mp4' };
  const done = await provider.get('hf_task_1');
  assert.equal(done.status, 'succeeded');
  assert.equal(done.videoUrl, 'https://cdn.hf.test/v.mp4');
  state = { status: 'failed', error: { code: 'nsfw', message: 'Blocked' } };
  assert.deepEqual(await provider.get('hf_task_1'), { status: 'failed', error: { code: 'nsfw', message: 'Blocked' } });
});

test('higgsfield: HTTP error is an ExternalError without the key', async () => {
  const { fetchImpl } = fakeFetch({ 'POST /v1/video/generate': { status: 401, body: { error: 'unauthorized' } } });
  const provider = createHiggsfieldProvider({ apiKey: 'secret-hf-key', apiBaseUrl: 'https://hf.test/v1', fetchImpl });
  await assert.rejects(provider.submit({ prompt: 'x', duration: 5 }), (error) => {
    assert.equal(error.code, 'higgsfield_error');
    assert.equal(error.status, 401);
    assert.equal(error.message.includes('secret-hf-key'), false);
    return true;
  });
});

test('higgsfield: camera chips map to motion presets, prompt-only chips map to nothing', () => {
  assert.deepEqual(cameraMotionFor(cameraControlFor('pull')), { motion_type: 'dolly_out', speed: 'medium' });
  assert.deepEqual(cameraMotionFor(cameraControlFor('orbit')), { motion_type: 'orbit_right', speed: 'medium' });
  assert.equal(cameraMotionFor(cameraControlFor('handheld')), null);
});

// --------------------------------------------------------------------- Kling

test('kling: JWT is HS256, iss = access key, exp = now + 1800, valid signature', () => {
  const now = Date.UTC(2026, 11, 9, 12, 0, 0);
  const token = signJwt({ apiKey: 'ak_test', secretKey: 'sk_test', now });
  const [header, payload, signature] = token.split('.');
  assert.deepEqual(decodeJwtPart(header), { alg: 'HS256', typ: 'JWT' });
  const body = decodeJwtPart(payload);
  assert.equal(body.iss, 'ak_test');
  assert.equal(body.exp, Math.floor(now / 1000) + 1800);
  const expected = crypto.createHmac('sha256', 'sk_test').update(`${header}.${payload}`).digest('base64url');
  assert.equal(signature, expected);
});

test('kling: requires the secret key together with the access key', () => {
  assert.equal(createKlingProvider({ apiKey: '' }), null);
  assert.throws(() => createKlingProvider({ apiKey: 'ak' }), /KLING_SECRET_KEY/);
});

test('kling: I2V goes to /videos/image2video with raw base64 and a Bearer JWT', async () => {
  const { fetchImpl, calls } = fakeFetch({
    'POST /v1/videos/image2video': { body: { code: 0, data: { task_id: 'kt_1', task_status: 'submitted' } } },
  });
  const provider = createKlingProvider({ apiKey: 'ak', secretKey: 'sk', apiBaseUrl: 'https://kling.test/v1', fetchImpl });
  const id = await provider.submit({ prompt: 'Dance', image: PNG, aspect: '1:1', duration: 10 });
  assert.equal(id, 'image2video:kt_1');
  const body = calls[0].body;
  assert.equal(body.model_name, 'kling-v1-6');
  assert.equal(body.prompt, 'Dance');
  assert.equal(body.duration, '10');
  assert.equal(body.aspect_ratio, '1:1');
  assert.equal(body.image, PNG.split(',')[1]);
  const token = calls[0].headers.Authorization.replace(/^Bearer /, '');
  assert.equal(decodeJwtPart(token.split('.')[1]).iss, 'ak');
});

test('kling: T2V goes to /videos/text2video and polls the matching path', async () => {
  let status = { task_status: 'processing' };
  const { fetchImpl, calls } = fakeFetch({
    'POST /v1/videos/text2video': { body: { code: 0, data: { task_id: 'kt_2' } } },
    'GET /v1/videos/text2video/kt_2': () => ({ body: { code: 0, data: status } }),
  });
  const provider = createKlingProvider({ apiKey: 'ak', secretKey: 'sk', apiBaseUrl: 'https://kling.test/v1', fetchImpl });
  const id = await provider.submit({ prompt: 'City', aspect: '16:9', duration: 5 });
  assert.equal(id, 'text2video:kt_2');
  assert.equal('image' in calls[0].body, false);
  assert.deepEqual(await provider.get(id), { status: 'processing' });
  status = { task_status: 'succeed', task_result: { videos: [{ url: 'https://cdn.kling.test/v.mp4', duration: '5' }] } };
  assert.deepEqual(await provider.get(id), { status: 'succeeded', videoUrl: 'https://cdn.kling.test/v.mp4', duration: 5 });
  status = { task_status: 'failed', task_status_msg: 'Risk control' };
  assert.deepEqual(await provider.get(id), { status: 'failed', error: { code: 'failed', message: 'Risk control' } });
});

test('kling: non-zero API code is an error', async () => {
  const { fetchImpl } = fakeFetch({ 'POST /v1/videos/text2video': { body: { code: 1102, message: 'balance' } } });
  const provider = createKlingProvider({ apiKey: 'ak', secretKey: 'sk', apiBaseUrl: 'https://kling.test/v1', fetchImpl });
  await assert.rejects(provider.submit({ prompt: 'x', duration: 5 }), (error) => error.code === 'kling_error');
  await assert.rejects(provider.get('bogus'), (error) => error.code === 'kling_bad_task');
});

// ------------------------------------------------------------------- MiniMax

test('minimax: submit sends model video-01, prompt and first_frame_image', async () => {
  const { fetchImpl, calls } = fakeFetch({
    'POST /v1/video_generation': { body: { task_id: 'mm_1', base_resp: { status_code: 0, status_msg: 'success' } } },
  });
  const provider = createMinimaxProvider({ apiKey: 'mm-key', apiBaseUrl: 'https://mm.test/v1', fetchImpl });
  assert.equal(await provider.submit({ prompt: 'Rain', image: PNG, aspect: '16:9', duration: 6 }), 'mm_1');
  assert.equal(calls[0].headers.Authorization, 'Bearer mm-key');
  assert.deepEqual(calls[0].body, { model: 'video-01', prompt: 'Rain', first_frame_image: PNG });
});

test('minimax: status Processing -> Success retrieves the download URL', async () => {
  let state = { status: 'Processing' };
  const { fetchImpl, calls } = fakeFetch({
    'GET /v1/query/video_generation?task_id=mm_1': () => ({ body: { task_id: 'mm_1', ...state, base_resp: { status_code: 0 } } }),
    'GET /v1/files/retrieve?file_id=file_42': { body: { file: { file_id: 'file_42', download_url: 'https://cdn.mm.test/v.mp4' }, base_resp: { status_code: 0 } } },
  });
  const provider = createMinimaxProvider({ apiKey: 'k', apiBaseUrl: 'https://mm.test/v1', fetchImpl });
  assert.deepEqual(await provider.get('mm_1'), { status: 'processing' });
  state = { status: 'Success', file_id: 'file_42' };
  assert.deepEqual(await provider.get('mm_1'), { status: 'succeeded', videoUrl: 'https://cdn.mm.test/v.mp4', duration: null });
  assert.equal(calls[calls.length - 1].key, 'GET /v1/files/retrieve?file_id=file_42');
});

test('minimax: Fail status and base_resp errors', async () => {
  const { fetchImpl } = fakeFetch({
    'GET /v1/query/video_generation?task_id=mm_2': { body: { status: 'Fail', base_resp: { status_code: 0 } } },
    'POST /v1/video_generation': { body: { base_resp: { status_code: 1008, status_msg: 'insufficient balance' } } },
  });
  const provider = createMinimaxProvider({ apiKey: 'k', apiBaseUrl: 'https://mm.test/v1', fetchImpl });
  const failed = await provider.get('mm_2');
  assert.equal(failed.status, 'failed');
  await assert.rejects(provider.submit({ prompt: 'x' }), (error) => error.code === 'minimax_error');
});

// -------------------------------------------------------- runner + profiles

test('direct runner: submit, poll until done, report the video URL', async () => {
  const states = [{ status: 'processing' }, { status: 'succeeded', videoUrl: 'https://cdn.test/v.mp4' }];
  let released = 0;
  const adapter = {
    name: 'fake',
    model: 'm',
    capabilities: {},
    canAccept: () => true,
    acquire: () => () => {
      released += 1;
    },
    submit: async () => 'task_1',
    get: async () => states.shift(),
    cancel: async () => {},
  };
  const runner = createDirectJobRunner(adapter, { pollIntervalMs: 1, maxWaitMs: 1000, wait: async () => {} });
  const patches = [];
  await runner.start({ id: 'job1' }, (patch) => patches.push(patch), { input: { prompt: 'x' } });
  assert.equal(patches[0].providerPredictionId, 'task_1');
  assert.equal(patches.at(-1).status, 'succeeded');
  assert.equal(patches.at(-1).result.videoUrl, 'https://cdn.test/v.mp4');
  assert.equal(released, 1);
  assert.equal(runner.refresh({ id: 'job1', status: 'processing' }).error.code, 'provider_interrupted');
});

test('direct profiles: listed for every provider, only configured ones are auto-selected', () => {
  const profiles = buildDirectProfiles({ kling: { apiKey: 'ak', secretKey: 'sk', estimatedCostUsd: '0.5' } });
  const ids = profiles.map((profile) => profile.id);
  for (const id of ['higgsfield-i2v', 'higgsfield-t2v', 'kling-i2v', 'kling-t2v', 'minimax-i2v', 'minimax-t2v', 'seedance-i2v', 'seedance-t2v']) {
    assert.ok(ids.includes(id), id);
  }
  const higgs = profiles.find((profile) => profile.id === 'higgsfield-t2v');
  assert.equal(higgs.configured, false);
  assert.deepEqual(higgs.missingKeys, ['HIGGSFIELD_API_KEY']);
  assert.equal(profiles.find((profile) => profile.id === 'higgsfield-i2v').capabilities.supportsCameraControl, true);
  assert.equal(profiles.find((profile) => profile.id === 'seedance-i2v').capabilities.maxImages, 2);
  const plan = { brief: { aspect: '16:9', duration: 5 }, tags: [] };
  const auto = selectProfile({ profiles, plan, tier: 'paid' });
  assert.equal(auto.profile.provider, 'kling');
  const input = buildProviderInput(higgs, { ...plan, modelPrompt: 'Prompt', negativePrompt: '' }, { clipDuration: 5 });
  assert.deepEqual(Object.keys(input).sort(), ['aspect', 'duration', 'prompt']);
});

test('server: a paid direct profile without its key -> 503 "API key not configured"', async () => {
  await beta.withServer({ fetchImpl: async () => { throw new Error('network must not be used'); } }, async ({ base }) => {
    const browser = beta.client(base);
    const res = await browser.post('/api/jobs', { brief: beta.BRIEF, modelId: 'higgsfield-t2v' });
    assert.equal(res.status, 503);
    assert.equal(res.json.error, 'API key not configured: HIGGSFIELD_API_KEY');
    const kling = await browser.post('/api/jobs', { brief: beta.BRIEF, modelId: 'kling-t2v' });
    assert.equal(kling.json.error, 'API key not configured: KLING_API_KEY, KLING_SECRET_KEY');
    const config = await browser.get('/api/config');
    assert.equal(config.json.models.some((model) => model.provider === 'higgsfield'), false);
  });
});

test('server: configured Higgsfield runs a paid job end to end through the quote flow', async () => {
  const { fetchImpl, calls } = fakeFetch({
    'POST /v1/video/generate': { body: { id: 'hf_job', status: 'processing' } },
    'GET /v1/video/hf_job': { body: { status: 'completed', video_url: 'https://cdn.hf.test/out.mp4' } },
  });
  const options = beta.paidOptions({
    videoProvider: 'local-simulation',
    fetchImpl,
    higgsfield: { apiKey: 'hf-key', model: '', apiBaseUrl: 'https://hf.test/v1', estimatedCostUsd: '0.4' },
    seedance: { pollIntervalMs: 1, maxWaitMs: 5000 },
  });
  await beta.withServer(options, async ({ base }) => {
    const browser = beta.client(base);
    assert.equal((await browser.login()).status, 200);
    const config = await browser.get('/api/config');
    assert.equal(config.json.paid.available, true);
    const { quote, job } = await browser.quoteAndRun({ brief: beta.BRIEF, modelId: 'higgsfield-t2v' });
    assert.equal(quote.status, 201, JSON.stringify(quote.json));
    assert.equal(job.status, 201, JSON.stringify(job.json));
    const done = await browser.waitForTerminal(job.json.job.id);
    assert.equal(done.status, 'succeeded', JSON.stringify(done.error));
    assert.equal(done.result.videoUrl, 'https://cdn.hf.test/out.mp4');
    assert.equal(calls[0].body.duration, 5);
  });
});
