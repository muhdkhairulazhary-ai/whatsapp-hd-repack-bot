import { Router } from 'express';
import multer from 'multer';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { mkdir, rm } from 'node:fs/promises';
import { repackVideo, VideoError } from './ffmpeg.js';
import { jobQueue } from './jobs.js';
import { QueueFullError } from './queue.js';
import { purgeStaleTemp } from './tempfiles.js';

const router = Router();
const MAX_UPLOAD = 100 * 1024 * 1024;
const TEMP_ROOT = path.join(os.tmpdir(), 'statushd-uploads');
const ONE_HOUR_MS = 60 * 60 * 1000;

// "hd" keeps up to 1080p (long edge 1920); "small" trades quality for file size.
const QUALITY = {
  hd: { crf: 23, maxLongEdge: 1920, allowCopy: true },
  small: { crf: 29, maxLongEdge: 1280, allowCopy: false }
};

const upload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => {
      cb(null, TEMP_ROOT);
    },
    filename: (_req, _file, cb) => {
      cb(null, crypto.randomUUID() + '.video');
    }
  }),
  limits: { fileSize: MAX_UPLOAD, files: 1 },
  fileFilter: (_req, file, cb) => {
    const allowed = [
      'video/mp4',
      'video/quicktime',
      'video/webm',
      'video/x-m4v'
    ];
    if (!allowed.includes(file.mimetype)) {
      return cb(new Error('Format video tidak disokong.'));
    }
    cb(null, true);
  }
});

await mkdir(TEMP_ROOT, { recursive: true });
// Nothing from a previous process is still in use at startup, so clear it all.
await purgeStaleTemp(TEMP_ROOT, { maxAgeMs: 0 });
setInterval(() => {
  purgeStaleTemp(TEMP_ROOT, { maxAgeMs: ONE_HOUR_MS }).catch(() => {});
}, ONE_HOUR_MS).unref();

router.post('/api/convert', (req, res) => {
  upload.single('video')(req, res, async error => {
    if (error) {
      return res.status(400).json({
        error: error.code === 'LIMIT_FILE_SIZE'
          ? 'Video melebihi 100 MB.'
          : error.message
      });
    }

    if (!req.file) {
      return res.status(400).json({
        error: 'Sila pilih video.'
      });
    }

    const input = req.file.path;
    const output = path.join(
      TEMP_ROOT, crypto.randomUUID() + '.mp4'
    );

    const cleanup = async () => {
      await Promise.allSettled([
        rm(input, { force: true }),
        rm(output, { force: true })
      ]);
    };

    // Stop FFmpeg (or leave the queue) if the browser tab is closed.
    const abort = new AbortController();
    res.on('close', () => {
      if (!res.writableFinished) abort.abort();
    });

    try {
      const quality = req.body.quality === 'small' ? 'small' : 'hd';

      await jobQueue.run(() => repackVideo(input, output, {
        ...QUALITY[quality],
        maxBytes: null,
        maxSeconds: null,
        maxrate: null,
        audioBitrate: '96k',
        preset: 'ultrafast',
        threads: 1,
        timeoutMs: 180000,
        signal: abort.signal
      }), { signal: abort.signal });

      res.download(output, 'statushd-converted.mp4',
        async err => {
          if (err) console.error('Download:', err.message);
          await cleanup();
        }
      );
    } catch (err) {
      await cleanup();
      if (abort.signal.aborted || res.headersSent) return;

      if (err instanceof QueueFullError) {
        res.set('Retry-After', '60');
        return res.status(503).json({ error: 'Server sibuk. Cuba lagi sebentar.' });
      }
      if (err instanceof VideoError) {
        if (err.detail) console.error('Conversion:', err.message, err.detail);
        return res.status(422).json({ error: err.message });
      }
      console.error('Conversion:', err);
      res.status(500).json({ error: 'Conversion gagal. Cuba video yang lebih pendek.' });
    }
  });
});

export default router;
