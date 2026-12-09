'use strict';

// Bridges a submit/get adapter (Seedance, Higgsfield, Kling, MiniMax) to the
// job store contract used by /api/jobs: start(job, update, spec) runs in the
// background and reports progress through `update`.

function sleep(ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    if (timer.unref) timer.unref();
  });
}

function createDirectJobRunner(adapter, { pollIntervalMs = 5000, maxWaitMs = 900000, logger = console, now = () => Date.now(), wait = sleep } = {}) {
  if (!adapter) return null;
  const active = new Set();
  let closed = false;

  function errorPayload(error) {
    return {
      code: typeof error.code === 'string' ? error.code : 'provider_error',
      message: typeof error.message === 'string' ? error.message.slice(0, 300) : `Unexpected error while calling ${adapter.name}.`,
    };
  }

  async function run(job, update, input) {
    const release = adapter.acquire();
    let taskId = null;
    let terminal = false;
    try {
      taskId = await adapter.submit(input);
      update({ status: 'processing', progress: 0, providerPredictionId: taskId });
      const deadline = now() + maxWaitMs;
      for (;;) {
        if (closed) throw Object.assign(new Error('Provider is shutting down.'), { code: 'provider_closed' });
        const state = await adapter.get(taskId);
        if (state.status === 'succeeded') {
          terminal = true;
          update({
            status: 'succeeded',
            progress: 100,
            completedAt: new Date(now()).toISOString(),
            result: { simulated: false, provider: adapter.name, videoUrl: state.videoUrl, providerPredictionId: taskId },
          });
          return;
        }
        if (state.status === 'failed') {
          terminal = true;
          update({ status: 'failed', completedAt: new Date(now()).toISOString(), error: state.error });
          return;
        }
        if (now() + pollIntervalMs > deadline) {
          throw Object.assign(new Error(`${adapter.name} did not finish within ${maxWaitMs} ms.`), { code: 'provider_timeout' });
        }
        await wait(pollIntervalMs);
      }
    } catch (error) {
      const payload = errorPayload(error);
      logger.error(`[${adapter.name}] job ${job.id} failed: ${payload.code}`);
      if (taskId && !terminal) await Promise.resolve(adapter.cancel(taskId)).catch(() => null);
      update({ status: 'failed', completedAt: new Date(now()).toISOString(), error: payload });
    } finally {
      release();
    }
  }

  return {
    name: adapter.name,
    model: adapter.model,
    realVideoGeneration: true,
    capabilities: adapter.capabilities,
    adapter,
    canAccept: () => !closed && adapter.canAccept(),
    start(job, update, spec = {}) {
      active.add(job.id);
      return run(job, update, spec.input || { prompt: job.prompt }).finally(() => active.delete(job.id));
    },
    // Interrupted jobs (e.g. after a restart) are not retried to avoid double spend.
    refresh(job, currentTime = now()) {
      if ((job.status === 'queued' || job.status === 'processing') && !active.has(job.id)) {
        return {
          status: 'failed',
          completedAt: new Date(currentTime).toISOString(),
          error: { code: 'provider_interrupted', message: 'The job was interrupted before the provider finished and was not retried.' },
        };
      }
      return null;
    },
    close() {
      closed = true;
    },
    activeCount: () => active.size,
  };
}

module.exports = { createDirectJobRunner };
