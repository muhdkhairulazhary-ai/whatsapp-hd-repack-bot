# WhatsApp HD Repack Bot

A Node.js WhatsApp Business Cloud API webhook that receives a video, securely downloads it from Meta, repacks it with FFmpeg, then sends the MP4 back to the same sender.

**Output:** MP4 container · H.264 video · AAC audio · yuv420p · aspect ratio preserved.

This project uses the official Meta WhatsApp Cloud API only. It does not automate WhatsApp Web, access private sessions, or publish WhatsApp Status updates.

## Features

- WhatsApp Cloud API webhook (GET verification and POST signature validation).
- Secure media download from Meta over HTTPS with host validation and an input-size cap.
- FFmpeg conversion to H.264/AAC MP4, yuv420p, fast-start metadata and aspect-ratio-preserving scale.
- Videos that are already H.264 + AAC (and within the size and resolution limits) are remuxed with `-c copy`: no quality loss and almost instant.
- Otherwise the video is re-encoded at the highest bitrate that still fits the output size limit (default 16 MiB), so short clips stay close to full HD.
- A shared job queue runs one FFmpeg job at a time and rejects extra work when the line is full, so small instances do not run out of memory.
- Optional allow-list (`ALLOWED_NUMBERS`) so only your own number can use the bot.
- Sends the processed video back to the original sender.
- HELP, PING and STATUS commands.
- Per-job temporary directory, restrictive file permissions and cleanup in a `finally` block.
- Docker image includes FFmpeg; suitable for a Render Web Service.

## Requirements

- A Meta developer account and a WhatsApp Business Platform / Cloud API app.
- A WhatsApp-enabled Meta phone number and a recipient phone for testing.
- GitHub repository and a Render account.
- Node.js 20+ and FFmpeg 5+ for local development, or Docker.

## Deploy from an iPhone (Safari)

You can do the setup from Safari; no computer is required for the normal GitHub + Render deployment.

### 1. Prepare Meta WhatsApp Cloud API

1. Open [Meta for Developers](https://developers.facebook.com/) and sign in.
2. Create an app, add the **WhatsApp** product, and open **WhatsApp > API Setup**.
3. Copy the **Phone number ID** and an access token. For production, create/use a long-lived System User token with the minimum required WhatsApp permissions. Do not paste the token into GitHub, source code, screenshots, or chat.
4. In the app's basic settings, copy the **App Secret**.
5. Add your own phone number as a test recipient if Meta's test setup requires it.

### 2. Deploy on Render

1. Open [Render](https://render.com/) in Safari and sign in with GitHub.
2. Choose **New + > Web Service**, then connect `muhdkhairulazhary-ai/whatsapp-hd-repack-bot`.
3. Choose the Docker runtime if Render offers the runtime selector; otherwise choose **Docker** as the environment.
4. Use the default branch `main`. Render detects the included `Dockerfile`.
5. Create the service. Wait for the first deployment and copy its public HTTPS URL, for example `https://your-service.onrender.com`.

### 3. Add environment variables in Render

In the service dashboard, open **Environment** and add these values. Use the actual secrets from Meta; never commit them.

| Key | Value |
| --- | --- |
| `WHATSAPP_TOKEN` | Meta WhatsApp access token |
| `PHONE_NUMBER_ID` | Phone number ID from WhatsApp API Setup |
| `GRAPH_API_VERSION` | A Graph API version currently supported by your Meta app (default in this project: `v23.0`) |
| `APP_SECRET` | Meta app secret |
| `VERIFY_TOKEN` | A long random string you create; this is not your Meta access token |
| `NODE_ENV` | `production` |
| `PORT` | `3000` (Render may inject its own PORT; the app respects it) |
| `ALLOWED_NUMBERS` | Recommended: your WhatsApp number(s) with country code, digits only, comma separated (for example `60123456789`). Messages from other numbers are ignored. Empty means anyone can use the bot. |

Optional limits (defaults shown): `MAX_INPUT_BYTES=16777216`, `MAX_OUTPUT_BYTES=16777216`, `MAX_VIDEO_SECONDS=300`, `FFMPEG_TIMEOUT_MS=180000`, `VIDEO_MAX_WIDTH=1920` (longer side in pixels), `VIDEO_CRF=23`, `VIDEO_MAXRATE=6000k`, `VIDEO_AUDIO_BITRATE=96k`, `MAX_CONCURRENT_JOBS=1`, `MAX_QUEUED_JOBS=5`.

If you set `VIDEO_MAX_WIDTH`, `VIDEO_CRF` or `VIDEO_MAXRATE` in Render earlier (for example the old defaults 1280 / 28 / 1800k), update or remove them, otherwise the old, lower quality stays in effect.

After saving environment variables, trigger a redeploy if Render does not do it automatically.

### 4. Configure the Meta webhook

1. In Meta for Developers, open your app's **WhatsApp > Configuration** (or Webhooks setup).
2. Set the callback URL to `https://YOUR-SERVICE.onrender.com/webhook`.
3. Enter the exact `VERIFY_TOKEN` you added in Render.
4. Verify and save the callback.
5. Subscribe the WhatsApp webhook to the **messages** field.
6. Send a message to the WhatsApp test/business number.

Health check: open `https://YOUR-SERVICE.onrender.com/health`. It should return JSON with `"ok":true`.

### 5. Try the bot

Send these messages from a WhatsApp recipient number allowed by your Meta setup:

- `HELP` — command guide.
- `PING` — quick response test.
- `STATUS` — service status.
- Send a video — bot returns a repacked MP4.

Meta's customer-service window and template rules apply. A reply to an incoming user message is normally within the 24-hour customer service window.

## Local setup

1. Clone the repository.
2. Run `npm install`.
3. Copy `.env.example` to `.env` and fill in the required values.
4. Ensure FFmpeg is installed and available as `ffmpeg` in PATH.
5. Run `npm start`.
6. Expose the local server using a trusted HTTPS tunnel, then configure the tunnel's `/webhook` URL in Meta.

Never commit `.env`.

## Commands

| Message | Behaviour |
| --- | --- |
| HELP / MENU | Shows instructions |
| PING | Confirms the bot responds |
| STATUS | Reports the service as online |
| USERS / STATS | Owner only: lists who used the bot (number, video count, size, last active) |
| Video message | Downloads, repacks and replies with the MP4 |

### Monitoring who uses the bot

Every successfully processed video is logged per WhatsApp number (count, total size, first and last seen) to `STATS_FILE` (default `data/usage.json`). Send **USERS** (or **STATS**) from an owner number to get the report in chat. Owner numbers come from `OWNER_NUMBERS`, or `ALLOWED_NUMBERS` if that is empty; if both are empty the report is disabled. For stats that survive restarts and redeploys, set `STATS_FILE` to a path on a persistent disk (for example `/var/data/usage.json` on Render); the default local path is ephemeral on Render.

## Processing and limits

- Input is capped at 16 MiB by default; output is capped at 16 MiB by default. Change the environment values only after checking the current WhatsApp Cloud API media limits for your account and message type.
- The bot accepts common video MIME types (MP4, MOV, 3GP, AVI and WebM); actual FFmpeg decoder support depends on the container image's FFmpeg build.
- Output is scaled down only when necessary (the longer side is limited by `VIDEO_MAX_WIDTH`), never upscaled, and the original aspect ratio is retained. A 1080x1920 portrait video stays 1080x1920. Even dimensions are used for yuv420p compatibility.
- Re-encoding uses CRF 23 and a bitrate cap that is calculated from the video length so the file fits `MAX_OUTPUT_BYTES`. Long videos get a lower cap (and 1280 px on the long side when the cap is below about 2.5 Mbit/s). A 10-30 second clip keeps much more detail than a 2-minute clip. This is not a guarantee of a particular quality.
- HDR / 10-bit sources (for example some iPhone HLG videos) are converted to standard 8-bit SDR without tone mapping, so colours can look flatter. Record in SDR/"Most Compatible" if that matters.
- Jobs run in the web process, one at a time (`MAX_CONCURRENT_JOBS`); up to `MAX_QUEUED_JOBS` more wait in line and the rest get a "busy" reply. Render free instances may sleep, restart, or have limited CPU/RAM and request-processing capacity; long videos can time out or be interrupted. Keep videos short and small. For reliable production workloads, use a paid always-on service and a durable job queue/worker.
- Temporary files are written under the operating system temp directory and removed after each job. Leftovers from a crash are cleared at startup and hourly. Render's local filesystem is ephemeral; do not use it as permanent storage.
- The web converter (`/api/convert`) stops FFmpeg if the browser tab is closed.

## Security

- Verifies Meta's `X-Hub-Signature-256` HMAC-SHA256 header against the exact raw request body using `APP_SECRET`.
- Uses HTTPS Meta media URLs and an allowlist of Meta media host domains.
- Uses generated filenames, private temporary directories and file mode `0600`.
- Does not log access tokens or media URLs.
- Keep all credentials in Render environment variables or a local untracked `.env` file. Rotate any token that has been accidentally exposed.
- Set `ALLOWED_NUMBERS` so strangers who find the number cannot use your server's CPU.
- The webhook responds quickly and processes messages asynchronously. The queue is in memory only; for high-volume deployments, add a durable queue and webhook deduplication.

## Tests

Run:

```sh
npm test
```

The tests cover webhook signature validation, the sender allow-list, allowed media URL hosts, command parsing, the job queue, the remux/re-encode planner and temp-file cleanup. When `ffmpeg` and `ffprobe` are installed they also run real conversions (skipped otherwise). They do not make live calls to Meta or test a deployed Render service.

## Troubleshooting

- **Webhook verification fails:** callback must end in `/webhook`; the Meta verify token must exactly match `VERIFY_TOKEN`.
- **Webhook returns 401:** check `APP_SECRET`; do not use the WhatsApp access token in this field.
- **Media download fails:** check token permissions, token expiry, media ID, and that the WhatsApp app is subscribed to `messages`.
- **Could not process video:** try a shorter MP4. Check Render logs for FFmpeg errors; do not share logs containing secrets.
- **Video too large / too long to fit:** send a shorter clip. The bitrate is already lowered automatically to fit `MAX_OUTPUT_BYTES`.
- **Bot says it is busy:** another video is being processed and the line is full; try again in a minute.
- **Processing times out:** free instances have very little CPU. Lower `VIDEO_MAX_WIDTH` (for example 1280) or upgrade the instance.
- **Bot stops responding:** a free Render instance may be waking from sleep or may have restarted. Check the service health endpoint and Render logs.

## License

MIT
