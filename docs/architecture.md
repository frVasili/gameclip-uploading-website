# How it's put together

## Layout
- `server/index.js`: the single HTTP server and routing: `/` → `/home`, app pages, `/static/*`, `/api/*`,
  public clip pages `/<12-char id>[.mp4|.jpg]`, `/healthz`.
- `server/config.js`: every setting, from env vars (documented in `.env.example`). Add new settings here and there.
- `server/auth.js`: admin password (env, or generated into `data/admin-password.txt`), users created by the
  admin (password-only sign-in, so passwords are unique), scrypt hashes, sessions (hashed tokens), rate limiting.
- `server/api.js`: signed-in API: chunked uploads, library, editor endpoints, exports, user management,
  the one-at-a-time ffmpeg job queue, housekeeping (stale uploads, optional retention).
- `server/uploads.js`: resumable upload in pieces (plus `writeWhole` for the one-request phone shortcut), several at once, any order (Cloudflare's 100 MB body limit;
  flaky connections; one request through the proxy is slower than the line).
- `server/media.js`: probe, editor previews (silent video, per-track audio, peaks, leveled previews), the size
  planner, the render (x264 two-pass / CRF, or VAAPI), audio graph (leveling, mix, normalization, limiter).
- `server/pages.js`: anonymous watch pages with Open Graph video tags, access log (no IPs).
- `server/store.js`: files under `DATA_DIR`; ids; usage per owner.
- `web/`: `home.html` + `library.js` (sign-in, upload, library), `editor.html` + `editor.js`, `admin.html` +
  `admin.js`, `invite.html` + `invite.js`, shared `common.js` (API calls, header, icons, dialogs `ask`/`confirmDialog`/
  `promptDialog`, popover `menu`, storage `blocks`) and `app.css` (the design system: Aqua, glossy push buttons,
  switches, badges; page rules in `library.css`, `editor.css`, `admin.css`). One self-hosted font, Inter (`inter.woff2`, docs/font-licenses.md). No framework, no build, no external requests (CSP enforces it).
  The look is "Aqua" (old OS X / iTunes): grey gradient toolbar, source-list sidebar that becomes a bottom tab bar
  on phones, white content, glossy push buttons; light only. Motion (end of app.css) is short and physical: alerts pop, notices flip in,
  new items pop into place, deleted ones shrink away; all of it is off under `prefers-reduced-motion`. Installable: `/manifest.webmanifest` (index.js) + `icon-192/512.png`, `apple-touch-icon.png`.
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

