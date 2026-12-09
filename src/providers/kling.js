'use strict';

// Kling AI native API (JWT auth).
//
//   POST {base}/videos/image2video             -> { code: 0, data: { task_id } }
//   POST {base}/videos/text2video              -> { code: 0, data: { task_id } }
//   GET  {base}/videos/{endpoint}/{task_id}    -> { data: { task_status, task_result: { videos: [{ url }] } } }
//
// Every request carries a short-lived HS256 JWT signed with KLING_SECRET_KEY
// (iss = KLING_API_KEY). Neither key is ever logged or returned to clients.

const crypto = require('node:crypto');
const { requestJson, assertHttpsBase, ExternalError } = require('../http-client.js');

const NAME = 'kling';
const RAW_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const TASK_ID_PATTERN = /^(image2video|text2video):([A-Za-z0-9_-]{1,128})$/;
const MODEL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const RUNNING = new Set(['submitted', 'processing', 'queued', 'pending']);
const TOKEN_TTL_SECONDS = 1800;
const DURATIONS = [5, 10];

// The native API here is called without camera_control; camera moves travel
// in the prompt text.
const CAPABILITIES = Object.freeze({ supportsI2V: true, supportsCameraControl: false, maxImages: 1 });

function base64url(value) {
  return Buffer.from(typeof value === 'string' ? value : JSON.stringify(value)).toString('base64url');
}

function signJwt({ apiKey, secretKey, now = Date.now() }) {
  const seconds = Math.floor(now / 1000);
  const header = base64url({ alg: 'HS256', typ: 'JWT' });
  const payload = base64url({ iss: apiKey, exp: seconds + TOKEN_TTL_SECONDS, nbf: seconds - 5 });
  const signature = crypto.createHmac('sha256', secretKey).update(`${header}.${payload}`).digest('base64url');
  return `${header}.${payload}.${signature}`;
}

// Kling accepts raw base64 or an https URL — not a data: URL.
function imageValue(image) {
  if (typeof image !== 'string') return null;
  const match = image.match(/^data:image\/[a-z]+;base64,(.+)$/);
  return match ? match[1] : image;
}

function httpsUrl(value) {
  if (typeof value !== 'string') return null;
  try {
    return new URL(value).protocol === 'https:' ? value : null;
  } catch {
    return null;
  }
}

function createKlingProvider({
  apiKey,
  secretKey,
  model = 'kling-v1-6',
  mode = 'std',
  apiBaseUrl = 'https://api.klingai.com/v1',
  requestTimeoutMs = 30000,
  maxConcurrent = 4,
  fetchImpl = globalThis.fetch,
  now = () => Date.now(),
} = {}) {
  if (!apiKey) return null;
  if (!secretKey) throw new Error('KLING_SECRET_KEY must be set together with KLING_API_KEY.');
  if (!model || !MODEL_PATTERN.test(model)) throw new Error('KLING_MODEL is not a valid model id.');
  const base = assertHttpsBase(apiBaseUrl, 'KLING_API_BASE_URL');
  let active = 0;

  async function call(method, path, body) {
    const token = signJwt({ apiKey, secretKey, now: now() });
    const res = await requestJson(fetchImpl, `${base}${path}`, {
      method,
      headers: { Authorization: ['Bearer', token].join(' '), 'Content-Type': 'application/json', Accept: 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
      timeoutMs: requestTimeoutMs,
      service: 'kling',
    });
    if (!res.ok || !res.json || (res.json.code !== undefined && res.json.code !== 0)) {
      const code = res.json && res.json.code !== undefined ? `: ${String(res.json.code).slice(0, 40)}` : '';
      throw new ExternalError('kling_error', `Kling returned HTTP ${res.status}${code}.`, res.status);
    }
    return res.json;
  }

  return {
    name: NAME,
    model,
    realVideoGeneration: true,
    capabilities: CAPABILITIES,
    canAccept: () => active < maxConcurrent,
    acquire() {
      active += 1;
      let released = false;
      return () => {
        if (!released) active -= 1;
        released = true;
      };
    },
    activeCount: () => active,
    endpointFor(input) {
      return input && input.image ? 'image2video' : 'text2video';
    },
    buildRequest({ prompt, image, aspect, duration }) {
      const seconds = DURATIONS.includes(Number(duration)) ? Number(duration) : 5;
      const body = { model_name: model, model, prompt, mode, duration: String(seconds), aspect_ratio: aspect || '16:9' };
      if (image) body.image = imageValue(image);
      return body;
    },
    async submit(input) {
      const endpoint = this.endpointFor(input);
      const data = await call('POST', `/videos/${endpoint}`, this.buildRequest(input));
      const id = data.data && data.data.task_id;
      if (typeof id !== 'string' || !RAW_ID_PATTERN.test(id)) throw new ExternalError('kling_bad_response', 'Kling did not return a task id.');
      // The poll path depends on the endpoint, so it travels with the id.
      return `${endpoint}:${id}`;
    },
    async get(taskId) {
      const match = TASK_ID_PATTERN.exec(String(taskId));
      if (!match) throw new ExternalError('kling_bad_task', 'Invalid task id.');
      const data = await call('GET', `/videos/${match[1]}/${encodeURIComponent(match[2])}`);
      const task = data.data || {};
      const status = String(task.task_status || '').toLowerCase();
      if (status === 'succeed' || status === 'succeeded') {
        const videos = (task.task_result && task.task_result.videos) || [];
        const first = videos[0] || {};
        const videoUrl = httpsUrl(first.url);
        if (!videoUrl) return { status: 'failed', error: { code: 'no_output', message: 'Kling finished without a video URL.' } };
        return { status: 'succeeded', videoUrl, duration: Number(first.duration) || null };
      }
      if (RUNNING.has(status)) return { status: 'processing' };
      return {
        status: 'failed',
        error: {
          code: status || 'failed',
          message: typeof task.task_status_msg === 'string' && task.task_status_msg ? task.task_status_msg.slice(0, 300) : 'Kling generation failed.',
        },
      };
    },
    async cancel() {
      // Kling has no cancel endpoint for video tasks.
    },
  };
}

module.exports = { createKlingProvider, signJwt, NAME, CAPABILITIES, TOKEN_TTL_SECONDS };
