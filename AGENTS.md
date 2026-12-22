# gameclip uploading website: notes for agents and contributors

Self-hosted game-clip editor and sharing site. One Node process (standard library only) plus ffmpeg, one Docker image; no
framework, no build step. Layout and measurements: docs/architecture.md. If `local/DEPLOYMENT.md` exists, read it first: it describes the owner's live deployment.

## Safety rules
- Anonymous visitors reach only `/home` and other static pages, `/healthz`, and clip pages by exact id. No listings, search,
  sequential ids, or anything that reveals other clips or users.
- Every `/api/*` route needs a session, except login/logout/me, the invite routes and `/api/drop` (a per-person upload key;
  it can only add a recording). Every object has an `owner`; non-admins see and change only their own (`mine()` in api.js).
- State-changing requests need the `X-Clips: 1` header (CSRF), except `/api/drop`.
- Uploads are untrusted: every ffmpeg/ffprobe call on user files uses `SAFE` (protocol and demuxer allow-lists).
- Errors shown to users go through `userError()` (no server paths). No plaintext passwords or session tokens stored.
- The browser loads nothing external (CSP `default-src 'self'`).

## Things the code can't tell you
- The 250 MB cap (`EMBED_CAP_MB`) comes from real Discord tests: docs/discord-embeds.md.
- Don't use loudnorm's own second pass: it silently falls back to dynamic compression and changes the balance between
  speakers. Normalization is one constant gain plus a limiter.
- HDR sources are tone mapped, and rotated videos are decoded on the CPU, because VAAPI decoding ignores the rotation.
- In HTML, link assets as `/static/<file>`; the server adds the version hash (CDNs override `no-cache` on scripts).
- The look is "Aqua" (old OS X / iTunes), light only. Explain things through structure, defaults, labels and tooltips, not
  grey helper text. Use the dialogs in `common.js`, not `confirm()`/`prompt()`.

## Working on it
- Dev server: `ADMIN_PASSWORD=devpassword DATA_DIR=/tmp/clips-dev PORT=18090 HOST=127.0.0.1 node server/index.js` (ffmpeg on
  PATH). Restart it after changing web/ or server/; both are cached at startup.
- Run `npm test` before committing. Keep `docs/API.md`, `.env.example` and the README in sync with the code.
- Pushing to `main` publishes the image, and live deployments pick it up.

## Git identity and privacy
- The repo is public. No personal email, and nothing about a specific deployment (hostnames, domains, IPs, paths, account
  ids, people's names) in tracked files or commits. That belongs in the git-ignored `local/`.
- Commit as `frVasili <64988759+frVasili@users.noreply.github.com>`. The only other allowed address is
  `noreply@anthropic.com`. Before a push, `git log --format='%ae %ce' origin/main..HEAD | sort -u` shows only those.
- If a personal address was already pushed, stop and tell the owner: rewriting history doesn't remove it from GitHub.
- AI-written commits end with a `Co-Authored-By:` trailer. The project is openly AI-coded; keep that credit.
