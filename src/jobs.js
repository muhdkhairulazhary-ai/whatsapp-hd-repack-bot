import { config } from './config.js';
import { createQueue } from './queue.js';

// One queue shared by the WhatsApp webhook and the web converter, so FFmpeg
// never runs more than `MAX_CONCURRENT_JOBS` jobs at once on a small instance.
export const jobQueue = createQueue({
  concurrency: config.maxConcurrentJobs,
  maxPending: config.maxQueuedJobs
});
