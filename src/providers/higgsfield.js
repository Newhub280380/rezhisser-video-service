'use strict';

// Higgsfield AI video generation (REST).
//
//   POST {base}/video/generate  -> { id, status }
//   GET  {base}/video/{id}      -> { status: processing | completed | failed, video_url }
//
// The API key comes only from server configuration and is never logged.

const { requestJson, assertHttpsBase, ExternalError } = require('../http-client.js');

const NAME = 'higgsfield';
const TASK_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const MODEL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const RUNNING = new Set(['queued', 'pending', 'processing', 'in_progress', 'running', 'submitted']);
const DONE = new Set(['completed', 'succeeded', 'success']);

// Higgsfield has native camera motion presets, so camera chips are sent as
// `camera_motion` instead of prompt text.
const CAPABILITIES = Object.freeze({ supportsI2V: true, supportsCameraControl: true, maxImages: 1 });

function httpsUrl(value) {
  if (typeof value !== 'string') return null;
  try {
    return new URL(value).protocol === 'https:' ? value : null;
  } catch {
    return null;
  }
}

// Converts the server-side camera control (Kling shape, see models.js
// CAMERA_CHIPS) into a Higgsfield `camera_motion` preset.
function cameraMotionFor(control, speed = 'medium') {
  if (!control || typeof control !== 'object') return null;
  const config = control.config || {};
  let motionType = null;
  if (control.type === 'right_turn_forward') motionType = 'orbit_right';
  else if (control.type === 'forward_up') motionType = 'crane_up';
  else if (config.zoom < 0) motionType = 'dolly_in';
  else if (config.zoom > 0) motionType = 'dolly_out';
  else if (config.tilt > 0) motionType = 'pan_right';
  else if (config.tilt < 0) motionType = 'pan_left';
  return motionType ? { motion_type: motionType, speed } : null;
}

function videoUrlFrom(data) {
  return (
    httpsUrl(data.video_url) ||
    httpsUrl(data.url) ||
    httpsUrl(data.video && data.video.url) ||
    httpsUrl(data.result && (data.result.video_url || data.result.url)) ||
    null
  );
}

function createHiggsfieldProvider({
  apiKey,
  model = '',
  apiBaseUrl = 'https://api.higgsfield.ai/v1',
  cameraSpeed = 'medium',
  requestTimeoutMs = 30000,
  maxConcurrent = 4,
  fetchImpl = globalThis.fetch,
} = {}) {
  if (!apiKey) return null;
  if (model && !MODEL_PATTERN.test(model)) throw new Error('HIGGSFIELD_MODEL is not a valid model id.');
  const base = assertHttpsBase(apiBaseUrl, 'HIGGSFIELD_API_BASE_URL');
  const authorization = ['Bearer', apiKey].join(' ');
  let active = 0;

  async function call(method, path, body) {
    const res = await requestJson(fetchImpl, `${base}${path}`, {
      method,
      headers: { Authorization: authorization, 'Content-Type': 'application/json', Accept: 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
      timeoutMs: requestTimeoutMs,
      service: 'higgsfield',
    });
    if (!res.ok || !res.json) {
      const code = res.json && (res.json.code || (res.json.error && res.json.error.code) || res.json.error);
      const detail = typeof code === 'string' ? `: ${code.slice(0, 80)}` : '';
      throw new ExternalError('higgsfield_error', `Higgsfield returned HTTP ${res.status}${detail}.`, res.status);
    }
    return res.json;
  }

  return {
    name: NAME,
    model: model || 'higgsfield',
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
    buildRequest({ prompt, image, aspect, duration, cameraControl }) {
      const body = { prompt, duration, aspect_ratio: aspect || '16:9' };
      if (model) body.model = model;
      if (image) body.image_url = image;
      const motion = cameraMotionFor(cameraControl, cameraSpeed);
      if (motion) body.camera_motion = motion;
      return body;
    },
    async submit(input) {
      const data = await call('POST', '/video/generate', this.buildRequest(input));
      const id = data.id || data.task_id || (data.data && data.data.id);
      if (typeof id !== 'string' || !TASK_ID_PATTERN.test(id)) throw new ExternalError('higgsfield_bad_response', 'Higgsfield did not return a task id.');
      return id;
    },
    async get(taskId) {
      if (!TASK_ID_PATTERN.test(taskId)) throw new ExternalError('higgsfield_bad_task', 'Invalid task id.');
      const data = await call('GET', `/video/${encodeURIComponent(taskId)}`);
      const status = String(data.status || '').toLowerCase();
      if (DONE.has(status)) {
        const videoUrl = videoUrlFrom(data);
        if (!videoUrl) return { status: 'failed', error: { code: 'no_output', message: 'Higgsfield finished without a video URL.' } };
        return { status: 'succeeded', videoUrl, duration: Number(data.duration) || null };
      }
      if (RUNNING.has(status)) return { status: 'processing' };
      const error = data.error && typeof data.error === 'object' ? data.error : {};
      const message = typeof error.message === 'string' ? error.message : typeof data.error === 'string' ? data.error : null;
      return {
        status: 'failed',
        error: {
          code: typeof error.code === 'string' ? error.code.slice(0, 80) : status || 'failed',
          message: message ? message.slice(0, 300) : 'Higgsfield generation failed.',
        },
      };
    },
    async cancel() {
      // Higgsfield has no documented cancel endpoint; the task simply expires.
    },
  };
}

module.exports = { createHiggsfieldProvider, cameraMotionFor, NAME, CAPABILITIES };
