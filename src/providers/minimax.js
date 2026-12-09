'use strict';

// MiniMax (Hailuo) video generation.
//
//   POST {base}/video_generation                        -> { task_id, base_resp: { status_code: 0 } }
//   GET  {base}/query/video_generation?task_id={id}     -> { status: Queueing | Processing | Success | Fail, file_id }
//   GET  {base}/files/retrieve?file_id={file_id}        -> { file: { download_url } }
//
// The API key comes only from server configuration and is never logged.

const { requestJson, assertHttpsBase, ExternalError } = require('../http-client.js');

const NAME = 'minimax';
const TASK_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const FILE_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const MODEL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const RUNNING = new Set(['queueing', 'preparing', 'processing', 'queued', 'pending']);

const CAPABILITIES = Object.freeze({ supportsI2V: true, supportsCameraControl: false, maxImages: 1 });

function httpsUrl(value) {
  if (typeof value !== 'string') return null;
  try {
    return new URL(value).protocol === 'https:' ? value : null;
  } catch {
    return null;
  }
}

function createMinimaxProvider({
  apiKey,
  model = 'video-01',
  apiBaseUrl = 'https://api.minimaxi.chat/v1',
  requestTimeoutMs = 30000,
  maxConcurrent = 4,
  fetchImpl = globalThis.fetch,
} = {}) {
  if (!apiKey) return null;
  if (!model || !MODEL_PATTERN.test(model)) throw new Error('MINIMAX_MODEL is not a valid model id.');
  const base = assertHttpsBase(apiBaseUrl, 'MINIMAX_API_BASE_URL');
  const authorization = ['Bearer', apiKey].join(' ');
  let active = 0;

  async function call(method, path, body) {
    const res = await requestJson(fetchImpl, `${base}${path}`, {
      method,
      headers: { Authorization: authorization, 'Content-Type': 'application/json', Accept: 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
      timeoutMs: requestTimeoutMs,
      service: 'minimax',
    });
    const baseResp = res.json && res.json.base_resp;
    if (!res.ok || !res.json || (baseResp && baseResp.status_code !== 0)) {
      const detail = baseResp && baseResp.status_code !== undefined ? `: ${String(baseResp.status_code).slice(0, 40)}` : '';
      throw new ExternalError('minimax_error', `MiniMax returned HTTP ${res.status}${detail}.`, res.status);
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
    // MiniMax video-01 makes fixed-length clips: duration/aspect are not sent.
    buildRequest({ prompt, image }) {
      const body = { model, prompt };
      if (image) body.first_frame_image = image;
      return body;
    },
    async submit(input) {
      const data = await call('POST', '/video_generation', this.buildRequest(input));
      const id = data.task_id;
      if (typeof id !== 'string' || !TASK_ID_PATTERN.test(id)) throw new ExternalError('minimax_bad_response', 'MiniMax did not return a task id.');
      return id;
    },
    async get(taskId) {
      if (!TASK_ID_PATTERN.test(taskId)) throw new ExternalError('minimax_bad_task', 'Invalid task id.');
      const data = await call('GET', `/query/video_generation?task_id=${encodeURIComponent(taskId)}`);
      const status = String(data.status || data.task_status || '').toLowerCase();
      if (status === 'success') {
        const fileId = data.file_id === undefined || data.file_id === null ? '' : String(data.file_id);
        if (!FILE_ID_PATTERN.test(fileId)) return { status: 'failed', error: { code: 'no_output', message: 'MiniMax finished without a file id.' } };
        const file = await call('GET', `/files/retrieve?file_id=${encodeURIComponent(fileId)}`);
        const videoUrl = httpsUrl(file.file && file.file.download_url);
        if (!videoUrl) return { status: 'failed', error: { code: 'no_output', message: 'MiniMax returned no download URL.' } };
        return { status: 'succeeded', videoUrl, duration: null };
      }
      if (RUNNING.has(status)) return { status: 'processing' };
      return { status: 'failed', error: { code: status || 'failed', message: 'MiniMax generation failed.' } };
    },
    async cancel() {
      // MiniMax has no cancel endpoint for video tasks.
    },
  };
}

module.exports = { createMinimaxProvider, NAME, CAPABILITIES };
