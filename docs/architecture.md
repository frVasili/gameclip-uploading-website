# How it's put together

## Layout
- `server/index.js`: the single HTTP server and routing: `/` → `/home`, app pages, `/static/*`, `/api/*`,
  public clip pages `/<12-char id>[.mp4|.jpg]`, `/healthz`. On SIGTERM it finishes requests that change something (8 s at most).
- `server/config.js`: every setting, from env vars (documented in `.env.example`). Add new settings here and there.
- `server/auth.js`: admin password (env, or generated into `data/admin-password.txt`), users created by the
  admin (password-only sign-in, so passwords are unique), scrypt hashes, sessions (hashed tokens), rate limiting.
  `auth.json` is written together with a copy (`auth.json.bak`); a damaged file is replaced by the copy and kept as
  `auth.json.damaged-<time>`. Without a usable copy the server refuses to start rather than forget everyone.
- `server/api.js`: signed-in API: chunked uploads, library, editor endpoints, exports, user management,
  the ffmpeg job queues (one export and one editor job at a time), housekeeping (stale uploads, optional retention).
- `server/queue.js`: who is next in a queue. `server/peaks.js`: waveforms.
- `server/uploads.js`: resumable upload in pieces (plus `writeWhole` for the one-request phone shortcut), several at once, any order (Cloudflare's 100 MB body limit;
  flaky connections; one request through the proxy is slower than the line).
- `server/media.js`: probe, editor previews (silent video, per-track audio, peaks, leveled previews), the size
  planner, the render (x264 two-pass / CRF, or VAAPI), audio graph (leveling, mix, normalization, limiter).
- `server/smartcut.js`: cuts an H.264 recording without encoding all of it (`LOSSLESS_CUT`, off by default).
- `server/device.js`: clips encoded by the visitor's device: checks the file against the recording, adds the sound.
- `server/pages.js`: anonymous watch pages with Open Graph video tags, access log (no IPs).
- `server/store.js`: files under `DATA_DIR`; ids; usage per owner.
- `web/`: `home.html` + `library.js` (sign-in, upload, library), `editor.html` + `editor.js`, `admin.html` +
  `admin.js`, `invite.html` + `invite.js`, shared `common.js` (API calls, header, icons, dialogs `ask`/`confirmDialog`/
  `promptDialog`, popover `menu`, storage `blocks`) and `app.css` (the design system: Aqua, glossy push buttons,
  switches, badges; page rules in `library.css`, `editor.css`, `admin.css`). One self-hosted font, Inter (`inter.woff2`, docs/font-licenses.md). No framework, no build, no external requests (CSP enforces it).
  The look is "Aqua" (old OS X / iTunes): grey gradient toolbar, source-list sidebar that becomes a bottom tab bar
  on phones, white content, glossy push buttons; light only. Motion (end of app.css) is short and physical: alerts pop, notices flip in,
  new items pop into place, deleted ones shrink away; all of it is off under `prefers-reduced-motion`. Installable: `/manifest.webmanifest` (index.js) + `icon-192/512.png`, `apple-touch-icon.png`.
  `device.js` + `device-worker.js` encode clips in the browser (below); `mediabunny.js` is the vendored Mediabunny 1.66.8
  (`dist/bundles/mediabunny.min.mjs` from npm, unchanged; MPL-2.0, docs/mediabunny-license.txt), loaded only by the worker.
  `leave.js`: the question before leaving a page with unfinished work, and the notice that says whether leaving is safe.
  `/enctest` (`enctest.*`) measures the visitor's browser video encoders.
  UI rules: no grey helper paragraphs (use structure, defaults, labels, `title` tooltips); no `confirm()`/`prompt()`
  (use the dialogs); numbers and timecodes in `.num`.
  Pages are served with `/static/v-<hash>/` asset URLs (index.js `VERSION`, a hash of web/) cached as immutable,
  because CDNs (Cloudflare's default Browser Cache TTL is 4 h) override "no-cache" on scripts. Keep links to
  assets in HTML as `/static/<file>`: the server rewrites them; JS modules import each other relatively.
  `/admin` and `/account` are the same page: the full admin view, or a friend's own account row.
- `docs/API.md` (API contract, keep it in sync), `docs/discord-embeds.md` (measured embed limits).
- `test/`: `npm test` (unit tests + an end-to-end test that starts the server; needs ffmpeg).
- `Dockerfile`, `compose.yml`, `examples/`, `.github/workflows/docker.yml` (tests, then multi-arch image to GHCR).

## Encoding on the visitor's device
Optional, chosen per device (`localStorage` `clips-encode`; asked on every load of a signed-in page until there is an answer, changed on the account page or
above the Export button). The browser reads the trimmed part of the recording (`/recording`, Range), decodes and encodes it with WebCodecs
in a worker, and uploads a silent MP4; the server makes the sound exactly as for its own encodes and joins the two. So no
browser needs an AAC encoder (Firefox has none, Chromium only on some systems), and leveling and loudness stay the same.
- The popup (`offerChoice`) recommends the device only with a hardware H.264 encoder, else the server. It is left out where the
  browser cannot encode at all. Closing it is no answer: exports use the server and it comes back on the next load. It is never
  on the sign-in, invite and public clip pages. WebCodecs needs https.
- Any failure, a stall of 45 s, or "Use the server" falls back to the normal export. HDR recordings always use the server.
- Frames take the cheapest way that keeps the colours right (`put` in device-worker.js): straight from decoder to encoder (Chromium, also
  when the clip is smaller than the recording: the encoder scales in YUV), pixels copied without a canvas (Firefox, full size), or a
  canvas (rotation, fades, Firefox when scaling). The last two are converted to BT.709 limited range by our own code. Given a canvas, Chromium 156 writes full range and Firefox 162 the BT.601 matrix labelled as BT.709.
- Chromium on AMD under Linux writes the SPS/PPS after the key frame's picture (Chromium issue 574768145), and then fails to make
  MP4 frames of it. `web/h264.js` takes the raw stream in Chromium and moves them to the MP4 header, whatever the order.
- Chromium on Linux (VA-API) reports at most 30 fps for every hardware encoder (a placeholder in `vaapi_wrapper.cc`; no frame rate
  counts as 30), so a 60 fps clip looked like "no hardware". `findEncoder` then asks again with 30; the encoder is told 30 fps and
  30/fps of the bitrate, because it spends bitrate / 30 on every frame. The frames keep their real times. The server corrects the
  frame rate and level written inside the H.264 stream when it adds the sound.
- A hardware encoder that fails early gets the clip again with frames from plain memory, then with a constant bitrate (`ways`).
- "Details" on the account page (and `clipsDebug()`) shows every setting that was tried and the last six exports (`localStorage`
  `clips-encode-log`, no names): where each ran, seconds per step, frames per second, and the step and error if one failed.
- What limits the speed on Linux with VA-API: Chromium reads every frame back from the graphics card and uploads it again for the
  encoder, one at a time. On an RX 6800 XT, 1080p60 HEVC to H.264 ran at 357 fps in ffmpeg on the card and at 214-234 fps through
  main memory (measured 2026-12); the browser cannot beat the second number.
- The server trusts nothing: codec, profile, size, length and bytes have to match the plan, and the picture is compared with
  the recording at 160 px width, every second frame (whole clip up to 90 s, else 30 windows of 2 s). Of the recording only the
  frames others depend on are decoded, of the clip all of them: 16-21% less work than decoding both whole. What is left is decoding. `LIMITS` in device.js come
  from real clips: undamaged ones scored 0.82 or more in the worst blocks, clips broken by a GPU decoder had dozens of
  frames below 0.7. Short, small damage between the compared places can still slip through.

## Copying instead of encoding (`LOSSLESS_CUT`)
For H.264 recordings where nothing but the length changes (`canCopy` in media.js) and the copy fits the size cap. `smartcut.js` encodes
the part up to the next keyframe and copies the rest unchanged; the sound is made as always.
- `verifyCut` checks every such clip: length, frame times, that the start and end decode, and every frame up to 2 s past the join
  against the recording. If the cut or the check fails, the clip is encoded as usual.
- The copy can only end on a complete group of B-frames, so it may be up to 3 frames longer than asked.
- Tried on ffmpeg 6.0 and 7.0 and played in Chromium. Not yet on iPhones, Safari or in Discord, so it is off by default.

## Queues, stopping, leaving
- Exports and the editor's jobs have a queue each. Measured on a 6-core CPU: a preview conversion beside an export took 4.9 s instead of
  3.7, the export 7.5 s instead of 7.1, with about 230 MB more memory. Preparing is a copy and goes before conversions.
- Stopping aborts the job's signal; `media.js` kills whatever ffmpeg runs under it (`stopSignal`). `job.saved` marks the moment a clip
  counts as finished: from then on it can't be stopped, only deleted. So a stop leaves a whole clip or nothing.
- Restart: an unfinished export keeps its settings, job id and number of starts with the recording (`exports[].job` in `meta.json`), and
  `goOn()` queues it again under the same id, so open pages just keep waiting. Stopping is written down before ffmpeg is killed, so a
  stopped export never comes back. After five starts that each ended in a restart it is given up. Half-written files are removed at start.
- An ffmpeg that was killed (short on memory) or did nothing at all for `JOB_STALL_SECONDS` (no processor time, no reading or writing)
  says nothing about the video: the job runs once more, then fails. Other errors are not retried.
- Never collect a long recording's sound in one buffer: 44 minutes froze the whole site for 12 s. `peaks.js` reads it as a stream.
- `holdPage` (leave.js) is held while leaving would lose something: an upload, an encode on this device, sending it. The site's own
  dialog covers links and Back; the browser's covers closing, reloading and other addresses. Safari on iPhone and iPad never
  fires `beforeunload` (WebKit bug 219102), so closing the tab there asks nothing; the notice on screen is the only warning.

## Measured facts the defaults rely on
- Discord embeds (tested 2026-11): files up to 273 MB embedded; 290-401 MB were hit or miss; 421 MB and up
  never. Discord's bot downloads the whole file, and its media proxy downloads it again, before the player shows.
  So the cap is 250 MB (`EMBED_CAP_MB`), and the encoder aims for quality, not for filling the cap. Details: docs/discord-embeds.md.
- Audio "Even out": `light`/`strong` in `LEVELING` (media.js). On a test conversation with one speaker 20 dB
  quieter they closed the gap to ~13 dB / ~1-2 dB. Normalization is one constant gain from a loudnorm
  measurement plus an alimiter at −1.5 dBTP. Don't use loudnorm's own second pass: it silently falls back to
  dynamic compression, which changed the balance between speakers in testing.

- HDR (HLG from phones, PQ): exports, editor previews and posters are tone mapped (`tonemap()` in media.js:
  SDR white at 203 nits, mobius roll-off at 0.7). On an HLG test clip this kept saturation ~99 of the SDR
  original's ~114, against ~40 when it was just squeezed to 8-bit. HDR exports skip the all-GPU path (the tone
  mapping is a CPU filter). Needs zscale (libzimg), which Alpine's ffmpeg has.
- Rotated videos (phones store upright video sideways + a rotation): ffmpeg only applies the rotation when the CPU
  decodes. With VAAPI decoding an upright phone clip came out squashed sideways (tested on an RX 580), so rotated
  sources are decoded on the CPU (exports still encode on the GPU; previews go all CPU).

