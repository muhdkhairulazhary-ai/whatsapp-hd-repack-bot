export class QueueFullError extends Error {
  constructor(message = 'The server is busy right now. Please try again in a minute.') {
    super(message);
    this.name = 'QueueFullError';
  }
}

function abortError() {
  const error = new Error('Cancelled');
  error.name = 'AbortError';
  return error;
}

/**
 * Small in-memory job queue. At most `concurrency` tasks run at once and at
 * most `maxPending` more can wait; anything beyond that is rejected with
 * QueueFullError so a free-tier instance is never flooded with FFmpeg jobs.
 */
export function createQueue({ concurrency = 1, maxPending = 5 } = {}) {
  let active = 0;
  const waiting = [];

  function pump() {
    while (active < concurrency && waiting.length > 0) {
      const job = waiting.shift();
      job.signal?.removeEventListener('abort', job.onAbort);
      active += 1;
      Promise.resolve()
        .then(job.task)
        .then(job.resolve, job.reject)
        .finally(() => {
          active -= 1;
          pump();
        });
    }
  }

  return {
    run(task, { signal } = {}) {
      return new Promise((resolve, reject) => {
        if (signal?.aborted) return reject(abortError());
        if (active >= concurrency && waiting.length >= maxPending) return reject(new QueueFullError());

        const job = { task, resolve, reject, signal };
        job.onAbort = () => {
          const index = waiting.indexOf(job);
          if (index !== -1) {
            waiting.splice(index, 1);
            reject(abortError());
          }
        };
        signal?.addEventListener('abort', job.onAbort, { once: true });
        waiting.push(job);
        pump();
      });
    },
    get active() { return active; },
    get pending() { return waiting.length; }
  };
}
