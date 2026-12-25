# Changelog

All notable changes to Sodales are documented in this file.

## 2026.12.006 (2026-12-26)

### New — updates from the administration page
- **Administration → Mises à jour**: installed version, release notes of newer ones, one-click installation, return to the previous version. Hourly check by default (configurable), optional unattended installation that waits until nobody is at a table.
- The application still has no access to Docker: a program on the host backs up the database, installs, checks, and puts the previous version back if the new one does not answer.
- `update.sh --version X` installs a given release; `backup.sh --base-seule` backs up the database only.

### Fixes — game table
- **A fight survives a server restart**: turn order, current turn, hit points and targets, as well as weather and night mode. They were only kept in memory.
- Vision mode and hit point display chosen during play are saved with the campaign settings.
- Adding or removing a fighter no longer hands the turn to someone else.
- Reloading the page before rolling initiative asks for it again.

### Upgrade notes
- Run `sudo ./install.sh` once after updating to enable updates from the administration page (keeps your settings).

## 2026.12.005 (2026-12-25)

### Maintenance
- `helmet` 9.0.0 (security headers sent by the API are unchanged), `socket.io` 4.8.4.
- Browser tests: Playwright 1.66.1.

## 2026.12.004 (2026-12-25)

### Fixes — game table
- **The token menu stays on screen.** Near the bottom of the window, "Delete token" could be out of reach.
- **Reassigning a character to another player works again**: the list sent an empty identifier.

### Quality
- **End-to-end browser tests** on every push to `main`: a fresh installation, then a game master and a player using keyboard and mouse. Any script error on a page fails the run.
- Node.js 24 replaces Node.js 20, which is no longer maintained.
- `multer` 2.x and updated dependencies: `npm audit` reports no known vulnerability. `uuid` is no longer needed.
- Dependabot now watches the right Dockerfile and the browser tests.

## 2026.12.003 (2026-12-25)

### Fixes — sign-in and buttons
- **Signing in and registering with the keyboard work again.** Since 2026.09.012, the action engine reacted to every event: each keystroke submitted the form, regenerated the captcha and was discarded. Hovering a button was also enough to trigger it (dice rolls, dialogs…). Each element now only reacts to its own event.
- Sign-in and registration each have their own captcha answer; the second one used to overwrite the first.
- Importing a preset random table, playing and renaming (double-click) a custom music track work again.
- Spell slots are no longer lost when a sheet left open during a level-up is saved.

### Fixes — first installation
- **The first account can be created**: `install.sh` prints a one-time setup code that creates the administrator. Registration used to require a code from an existing member.
- **The installer asks its questions again.** `.env.example` shipped ready-made answers, so it always tried to get a certificate for `sodales.example.com`.
- **Built-in HTTPS starts**: the nginx configuration no longer depends on files certbot does not create, and is reloaded once the certificate is there.
- **Certificates are renewed**: the scheduled task targeted a service that does not exist. It now logs to `/var/log/certbot-renew.log`.
- **The backend waits for the database** instead of running without tables; `/rpg/api/health` answers 503 until it is ready.
- "No proxy" becomes a real **plain HTTP mode**: the site was not served at all.
- Default maps are installed, uploads are writable by the unprivileged backend user, `TRUST_PROXY` reaches the backend, `.env` is readable by root only.
- A PostgreSQL on the host (`localhost`) is reachable from the container.

### Upgrade notes
- **Built-in nginx installations: run `sudo ./install.sh` once** after updating. It keeps your settings and repairs the HTTPS configuration and the renewal task. Later updates are handled by `update.sh`.

## 2026.12.002 (2026-12-25)

### Fixes — game table
- **Fog of war no longer vanishes when the map changes.** Players saw the whole new map until they reloaded. Fog now travels with the map, and revealing an area after a server restart no longer erases what was already revealed.
- **Drawings survive a reload** and objects survive a map change. Simultaneous drawings no longer overwrite each other.
- **Targets are shared**: the GM sees every player's target, not only the last one; a player sees their own and the revealed ones.
- **"Delete token" and "Attack" in the token menu work again** — both read the token after it had been cleared.
- **Transferring a campaign** when deleting an account makes the new owner GM and keeps the journal. The whole deletion is now a single transaction.
- **Initiative**: name and hit points are read from the character sheet; a player can no longer submit someone else's character or arbitrary values.
- **Level-up** stops at 20 and no longer corrupts spells of characters created in the lobby.
- Switching to an unknown map no longer leaves the campaign without an active map.

### Database
- Migration `002_reparations.sql` gives a GM back to campaigns left without one, and repairs spell lists damaged by past level-ups.

## 2026.12.001 (2026-12-25)

### Security
- **Malformed input can no longer stop the server.** Express 4 and Socket.io do not catch errors from async handlers: a single bad request — including an unauthenticated one on `/auth/register` — ended the process. Now on Express 5 with a final error handler, every socket handler is wrapped, and authentication fields are type-checked.
- **HTML injection closed.** A player could make the GM's browser run an application action without a click, through a dice roll name, a spell name or a portrait URL. `esc()` now has a single definition (`js/esc.js`), escapes quotes, and is applied to all user-supplied values; the action engine only accepts image fallbacks on `error` events; sanitised Markdown refuses `data-*` attributes; dice modifiers are always numbers.
- **Tokens of another campaign** could be read by any GM who knew the map UUID. The map must now belong to the campaign.
- **Demoting an admin with `set-tier`** left admin rights in place. `is_admin` now follows the tier; admins can no longer change their own tier.
- **Players only receive what they may see**: the active map only, and NPC hit points according to the GM's setting (nothing, a percentage, or exact values), on tokens and in the combat tracker.
- **`/uploads/`** was served by nginx without `nosniff` or CSP. Both are back, with a stricter CSP for user files.

### Fixes
- **Uploads above 1 MB were refused by nginx** (413). The limit is now 32 MB in the nginx configurations.

### Upgrade notes
- `nginx/default.conf` is generated at install time and is **not** updated by `update.sh`. Existing nginx installations must copy `client_max_body_size` and the `/uploads/` block from the template, then reload nginx. Apache installations need no change.

## 2026.09.023 (2026-09-22)

### External review follow-up — repository hygiene, DOMPurify, container hardening
- **Internal work files removed from the repository — and from its history**: `claude/` (working notes, screenshots and a leftover token from a throw-away local session), `patch.diff`, `wip_socket_index.patch`, `RESUME.md` and compiled `__pycache__` artefacts had been swept in by a too-broad `git add` in 2026.09.019. They are purged from every commit; `.gitignore` now guards the paths (`claude/`, `*.patch`, `*.diff`, `RESUME.md`, `__pycache__/`). The leftover token was signed with a local-only secret and is accepted by neither the production nor the test instance (both verified).
- **DOMPurify 3.0.6 → 3.4.15** (vendored): 3.0.6 predates the published sanitiser bypasses fixed across 3.1.x–3.4.x (prototype pollution, mXSS, `IN_PLACE` / `SAFE_FOR_TEMPLATES` issues). Cache-buster bumped so browsers fetch the new file.
- **Backend container hardened**: runs as the unprivileged `node` user, `npm ci` against the lockfile instead of `npm install`, `.dockerignore` added so the build context no longer ships `tests/` or a local `node_modules/`; compose sets `read_only: true` (with a `tmpfs` for `/tmp`), `cap_drop: [ALL]` and `no-new-privileges` on the `rpg` service.

## 2026.09.022 (2026-09-21)

### Fixes — CI guard test
- The new CSP markup guard used `String.prototype.matchAll(...).map(...)` — `matchAll` returns an iterator, so the test crashed in CI (Node version dependent); it now spreads the iterator first. No application change.

## 2026.09.021 (2026-09-21)

### Security follow-up — file access model, trust proxy, CSP leftovers
- **Documented file access model** (`/uploads/` = readable by anyone with the exact URL; UUID names, no listings, `X-Robots-Tag: noindex, nofollow` added to the nginx and Apache configs) — the honest counterpart of *not* pretending UUIDs are an access control.
- **`TRUST_PROXY` is configurable** (default 1) for multi-hop deployments; the bundled-nginx topology was verified against forged `X-Forwarded-For` headers (still rate-limited by the real client address) and two hops are now documented.
- **Three last inline handlers removed** (`Annuler` buttons of the journal, admin "edit user" button) — they were dead under `script-src 'self'`.
- **New CI guard** (`csp-markup.test.js`): every `data-act` must exist, element-first actions must carry `data-a='["$el"]'`, and no inline handler or external script may reappear — the class of bug that silently broke six buttons is now a test.

## 2026.09.020 (2026-09-21)

### Fixes — serialised upload quota
- The per-user storage quota (500 MB) is now enforced inside a transaction with a `SELECT … FOR UPDATE` on the user row, so two simultaneous uploads cannot each pass the check and add up beyond the limit. Upload tests still green.

## 2026.09.019 (2026-09-21)

### External review follow-up — migrations, hardening, tests, docs
- **Numbered SQL migrations** replace the cumulative `schema.sql`: `backend/migrations/NNN_*.sql` applied at server start (and by `install.sh` / `update.sh` / `deploy.sh`) through `migrations/run.js` — idempotent, serialised by a PostgreSQL advisory lock, baseline-aware for databases created before the change. Tests cover fresh / re-run / baseline / failed-migration paths. Fixed a **pre-existing syntax error in `install.sh`** (the installer did not parse at all).
- **No external runtime dependency left in the frontend**: three.js, marked and DOMPurify vendored in `js/vendor/`, the Socket.io client served by the app itself → CSP `script-src 'self'` (both CDN origins removed). Markdown rendering now fails **closed** (escaped) when the sanitiser is unavailable.
- **Six `data-act` handlers were missing their `$el` argument** (item/spell row delete, portrait fallbacks, audio queue button, invite-code input) — silent regressions from the CSP migration. Fixed; a scanner guards this class of bug.
- **Uploads**: tests added (valid upload → UUID filename, content/extension mismatch → rejected *and* deleted from disk, SVG refused, delete permissions).
- **Deployment hardening**: pinned images (`postgres:15.8-alpine`, `nginx:1.27-alpine`, `certbot/certbot:v5.8.0`), explicit Docker network, log rotation, CPU/memory limits, PostgreSQL never published on the host.
- **Backups**: `backup.sh` / `restore.sh` (pg_dump + uploads, retention); restore verified against a scratch database with row-count comparison.
- **Docs**: `docs/PERMISSIONS.md` (permission matrix mapped to the covering test), `docs/USAGE.md` (GM/player guide, backups, updates, media), Dependabot config.

## 2026.09.018 (2026-09-21)

### Removals — Star Wars / The Lord of the Rings systems, and per-character videos
- The `Star Wars` and `Le Seigneur des Anneaux` systems are removed from the app: definitions, race/class image maps, selectors and map presets, along with their media (60 files, ~11 MB).
- Per-character animation videos (`*-i2v.mp4`, `*-grok.mp4`; 94 files, ~22 MB) are removed — the "Animation" link in the character picker simply stays hidden when the file is absent (portraits, GIFs and system intros are untouched).
- New media bundle `assets-2026.10` (248 files, 65 MB instead of 95 MB) with its pinned SHA-256; `fetch-assets.sh` now pins version 2026.10.

## 2026.09.017 (2026-09-21)

### Internal — no code path depends on the single-process socket map anymore
- Remaining `io.sockets.sockets.get(id).role` reads replaced by `fetchSockets()` + `socket.data.role`: whispers, combat targets (`set_target`, `clear_target`, `reveal_targets_on_roll`), combat HP ownership, level-up notifications, campaign join filters and the `scoped()` GM guard.
- 2 new tests covering those GM-targeted broadcasts (combat targets, whispers) — 63 total in CI.

## 2026.09.016 (2026-09-21)

### Fixes — all hidden-token leaks closed, centralised in one helper
- New `emitToken(campaignId, token, event, payload, opts)` helper: an invisible token is emitted **to GMs only**. Every token-related event goes through it now — `token_moved`, `token_created`, `token_deleted`, `token_hp_updated`, `token_conditions_updated` — plus the per-recipient `map_changed` (015).
- `token_move`, `token_hp` and `token_delete` now read the token's visibility with the same write and emit nothing if the row is not in the campaign.
- `token_conditions` verifies the token belongs to the campaign before broadcasting.
- The role is also stored in `socket.data.role`, so the GM filter keeps working with a multi-node adapter (Redis), where `fetchSockets()` only returns `socket.data`.
- 3 new socket tests (61 total in CI); the new tests were verified to **fail without the fix** (3 failures) and pass with it.

## 2026.09.015 (2026-09-21)

### Tests — coverage beyond authorization + two hidden-token leaks fixed
- New test suites (35 tests, total 58 in CI): `tests/sheet-rules.test.js` (encumbrance math, item weights, vision meters, PF2e class DC and proficiency ranks — pure Node, no browser) and `tests/map-sync.socket.test.js` (token move broadcast/persistence/ownership, map change, fog of war, cross-campaign isolation).
- **Fixed**: `map_change` filtered invisible tokens using the *sender's* role (always GM, since the event is GM-only) and then broadcast the same payload to everyone — players received invisible tokens. The payload is now built per recipient.
- **Fixed**: `token_create` now accepts a `visible` flag and only sends an invisible token to GMs (same rule as the initial campaign load).
- Test runner labels updated (`tests.yml`, `run-local.sh`).

## 2026.09.014 (2026-09-21)

### Fixes — fourth review: media handling on existing instances
- `update.sh` now restores the media right after `git reset --hard` (they are no longer tracked, so the reset used to delete them on existing installs) and installs a newer asset version when one is published.
- `fetch-assets.sh`: the archive's SHA-256 is pinned and verified **before** extraction (a tampered download is rejected, nothing is extracted); `--no-same-owner` on extraction; the installed asset version is recorded in `frontend/.assets-version` and compared, so future `assets-YYYY.MM` releases reach existing instances.
- A custom `SODALES_ASSETS_URL` now requires an explicit `SODALES_ASSETS_SHA` — no silent unverified download.

## 2026.09.013 (2026-09-21)

### Fixes — third review: CSP everywhere, local QR, media residue, admin delete ordering
- CSP added to the standalone-proxy configs (`nginx/sodales.conf.example`, `nginx/sodales-apache.conf.example`) so installs behind an existing proxy get it too.
- QR code generated locally (vendored `qrcode-generator`, MIT) instead of calling `api.qrserver.com`; the CSP `img-src` no longer allows any third-party host.
- Removed the remaining media from git tracking (AI cat portraits + default maps, ~13 MB) and purged them from history; the asset bundle (402 files, ~95 MB) is updated accordingly.
- Admin account deletion now disconnects the user's sockets **before** the row is deleted (no window).
- `window.ACT` alias exposed so module-level action helpers register (fixes `ACT is not defined` in the chat/audio modules).
- Cache-busters bumped to `?v=2` for all modular JS.

## 2026.09.012 (2026-09-21)

### Security — Content-Security-Policy enforced (no more unsafe-inline for scripts)
- Removed every inline event handler (360 attributes across 9 pages and the JS modules) in favour of event delegation: `data-act` / `data-a` attributes handled by a single engine (`js/csp-actions.js`) with an explicit action registry (`js/csp-registry.js`, 224 actions).
- Moved the 9 inline `<script>` blocks out of the pages into `js/page/*.js` and `js/game/core.js` — no page ships inline JavaScript anymore.
- CSP switched from Report-Only to enforced: `script-src 'self' https://cdn.socket.io https://cdnjs.cloudflare.com` (no `unsafe-inline`, no `unsafe-eval`).
- Verified in a real browser: 9 pages, 0 violations, 0 JS errors, dice rolls / panels / character sheet / forms all exercised under the blocking policy.

## 2026.09.011 (2026-09-21)

### Refactor — game.html modularization (step 4, final)
- Extracted ~2,430 more lines from `game.html` (4,839 → 2,430) into seven modules: `js/game/socket-events.js`, `js/game/audio-player.js` (procedural ambiences, queue, playlists, upload), `js/game/map-presets.js`, `js/game/combat-tracker.js`, `js/game/item-picker.js`, `js/game/gm-tools.js`, `js/game/socket-listeners.js`.
- And before them (steps 3-4 of today): map interactions, map tools, walls, lighting, vision/fog, map settings/UVTT.
- Final state: `game.html` went from **11,072 lines to 2,430** (CSS + HTML + a ~260-line bootstrap shell: state, auth guard, campaign loading); the app logic now lives in **25 modules** under `js/game/` (~8,850 lines).
- Verbatim moves throughout (function census identical at each step), 0 JS errors in real browser sessions — map, tokens, fog, chat, dice, character sheet, NPC library, audio panel, combat tracker, item picker all exercised.

## 2026.09.010 (2026-09-21)

### Refactor — game.html modularization (step 3, map layer)
- Extracted ~1,000 more lines from `game.html` (8,262 → 7,275; 11,072 originally) into five modules: `js/game/map-render.js` (grid + token drawing), `js/game/token-render.js` (token image cache), `js/game/map-overlays.js` (HP on tokens, pings, turn sound, freehand drawing, targeting), `js/game/shortcuts.js` (keyboard shortcuts + Ctrl+Z history), `js/game/map-extras.js` (spell zones, objects, render optimization).
- Verbatim move (function census identical: 273 → 273), 0 JS errors in a real browser session — map rendered, tokens drawn, ping sent, hex grid toggled, all exercised.

## 2026.09.009 (2026-09-21)

### Refactor — game.html modularization (step 2)
- Extracted ~1,070 more lines from `game.html` (9,323 → 8,262; 11,072 originally) into four modules: `js/game/token-creator.js` (token creation + placement), `js/game/npc-library.js` (D&D 5e NPC library, CR 0 → 20+), `js/game/combo-select.js` (sheet dropdown helpers), `js/game/sheet-rules.js` (encumbrance, vision in meters, class abilities, PF2e helpers).
- Same guarantees as step 1: verbatim move (function census identical: 325 → 325, no duplicates), no logic rewrite, 0 JS errors in a real browser session — NPC library (103 cards), token creator and the character sheet all exercised.

## 2026.09.008 (2026-09-21)

### Refactor — game.html modularization (step 1)
- Extracted ~1,760 lines out of the `game.html` monolith (11,072 → 9,323 lines) into three plain-script modules loaded before the main inline script: `js/game/chat.js` (chat + random tables), `js/game/dice.js` (2D/3D dice), `js/game/char-sidebar.js` (sheet tooltips, quick rolls, spell casting).
- Verbatim move, no logic rewrite: function census identical before/after (412 functions, no duplicates), and a real browser session shows 0 JS errors — chat, dice picker, random tables and the character-sheet modal all exercised.

## 2026.09.007 (2026-09-21)

### Tests — authorization suite
- First test suite in the repo: 23 integration tests (REST + WebSockets) covering campaign isolation (non-members), player vs GM permissions, character ownership, admin routes, JWT revocation (REST + socket handshake) and GM-only socket events.
- Tests run against a throwaway PostgreSQL database (`PG_SUPER_URL`): the harness creates the DB, spawns the real backend and signs test JWTs directly to stay clear of the auth rate limiters.
- New CI workflow `.github/workflows/tests.yml` runs the suite on every push / PR to `main`; `backend/tests/run-local.sh` runs it locally.
- Validated as a real safety net: neutralizing the non-member guard in `campaigns.js` makes the suite fail.

## 2026.09.006 (2026-09-21)

### Repository & installer — media out of git
- The heavy media (~95 MB: 256 character portraits, 118 I2V videos, 10 music tracks) are no longer stored in git. They now ship as a dedicated `assets-2026.09` GitHub release, fetched by the new `fetch-assets.sh` (called automatically by `install.sh`, and by `deploy.sh` when the clone lacks them).
- Git history was rewritten accordingly: the repository drops from ~108 MB to a few MB.
- The app still runs without the assets (missing portraits/videos/music) — a plain clone is enough for development.

## 2026.09.005 (2026-09-21)

### Security — review follow-up #2
- Roles are re-read from the database on every request (and at socket handshake): an admin demotion or tier change now takes effect immediately, instead of remaining valid in the JWT for up to 7 days.
- Admin promotion/demotion, tier changes and account deletion now increment `token_version` and disconnect every live socket of that account — each socket joins a per-user room (`user:<id>`) at handshake.
- Changing the password also disconnects the account's live sockets, and a new route `POST /account/logout-others` revokes every other session (tokens + sockets) without changing the password — exposed as a button on the account page.

### Web server
- Content-Security-Policy added in **Report-Only** mode (measures the inline-script surface — `game.html` — before any enforcement; nothing is blocked).

## 2026.09.004 (2026-09-21)

### Security — hardening (external review follow-up)
- CORS no longer falls back to a wildcard: without `ALLOWED_ORIGIN`, no CORS headers are sent (same-origin only); an explicit value (including `*`) still works.
- Added `helmet` on the API (without CSP — the app relies on inline scripts; a strict CSP is a separate project), an explicit `express.json` body limit (1 MB), and `install.sh` no longer defaults `ALLOWED_ORIGIN` to `*`.
- Token revocation: JWTs now carry the account's `token_version`; changing the password increments it and invalidates all previous tokens (API middleware + socket handshake), then issues a fresh token to the current session.

### Documentation
- `TOKENS.md` cleaned up for a public audience (no internal references); README gained a trademarks / third-party content note.

## 2026.09.002 (2026-09-21)

### Corrections
- **Character sheet modal broken on the game page** — the "✏ Modifier la fiche" button no longer opened (JavaScript ReferenceError: race, class and subclass lists were referenced but had been removed by mistake in an earlier cleanup). Subclass lists restored; race and class lists now come from the campaign's game system (all 15 systems, instead of two hard-coded lists).

### Technical
- Frontend-only fix (`frontend/game.html`) — no schema or API change.

## 2026.09.001 (2026-09-21)

### Changed
- **Project renamed to Sodales** — family logo and brand assets (favicon set, app icon, login lockup), all app pages and titles updated, README rewritten in English with screenshots, MIT license added.

### Technical
- Repository renamed to `LostInTheBugs/Sodales` (old URLs redirect). Version bumped to 2026.09.001.

## 2026.08.008 (2026-08-13)

### Ajouts
- **Animations vidéo (I2V) pour les 108 races** : chaque race des 15 systèmes a maintenant son animation générée (LTX 0.9.5, ~2 s, 512×512) — le lien « Animation » apparaît automatiquement au choix de la race, en complément des 7 races Cats déjà animées (115 races animées au total).
- ComfyUI du lab stabilisé : mise à jour 0.32.0 + `--disable-cuda-malloc` + watchdog RAM + swap 11 GB (plus de segfaults sous charge, 108 jobs d'affilée sans incident).

## 2026.08.006 (2026-08-13)

### Ajouts
- **Portraits automatiques pour toutes les classes** : 142 portraits IA générés (RealVisXL) couvrant les 15 systèmes (Barbare, Magicien, Jedi, Decker, Nosferatu Ancilla…). À la création de personnage, sélectionner une classe remplit aussi automatiquement le portrait (dernier choix gagnant). Nouvelle map `SYSTEM_CLASS_PORTRAITS` (lobby.html) ; 3 classes réutilisent leur portrait de race (Vagabond Cats, Mentat et Bene Gesserit Dune).

### Technique
- Génération IA en lots résilients (le lab a subi 2 segfaults ComfyUI sous charge — reprise automatique par lots de 20 avec vérification des fichiers).

## 2026.08.004 (2026-08-13)

### Ajouts
- **Portraits automatiques pour toutes les races** : 108 portraits IA générés (RealVisXL) couvrant les 15 systèmes (D&D 5e, Pathfinder 2e, Warhammer Fantasy, Call of Cthulhu, Starfinder, Shadowrun, Vampire : La Mascarade, Cyberpunk Red, Savage Worlds, Dune, Star Wars, Le Seigneur des Anneaux, Paranoia, Tomorrow City). À la création de personnage, sélectionner une race remplit automatiquement le portrait. Nouvelle map `SYSTEM_RACE_PORTRAITS` (lobby.html) remplaçant la map Cats locale.
- **Vidéos d'intro par système** : 15 cinématiques LTX générées (château fantasy, mégapole cyberpunk, désert d'Arrakis, nefs spatiales…) affichées au premier lancement de campagne via `SYSTEM_INTRO_VIDEOS`.

## 2026.08.002-c1 (2026-08-13)

### Ajouts
- **Animations I2V pour toutes les races de Cats! La Mascarade** : vidéos LTX 0.9.5 générées depuis les portraits pour Persan, Maine Coon, Bengal, Sphynx et Européen (le lien « 🎬 Animation (LTX) » de création de personnage fonctionne désormais pour les 7 races).

## 2026.08.002 (2026-08-13)

### Corrections
- **Animation des portraits de races (Cats! La Mascarade)** : l'animation proposée pour « Chat de gouttière » ne correspondait pas au portrait (mauvais asset I2V : chat roux cartoon à écharpe violette). Priorité des animations inversée en `Grok > I2V > GIF` (le code contredisait son propre commentaire qui annonçait déjà le MP4 Grok en premier), et vidéo I2V du Vagabond **régénérée depuis le portrait** (LTX 0.9.5) — l'animation montre désormais le même chat tigré brun aventurier que le portrait.

## 2026.08.001-c1 (2026-08-12)

Fusion des travaux en attente + durcissement sécurité. Port par défaut : **8007** (`RPG_PORT` surchargeable — la prod utilise `PORT=3001`).

### Sécurité
- **Quota d'upload persistant en base** : remplacement du quota mémoire par la table `uploads` (SUM par utilisateur, 500 Mo), avec routes `DELETE /rpg/api/upload/:filename` et `GET /rpg/api/upload/quota`, et script `scripts/purge-orphans.js` (liste + `--delete`)
- **Vérification magic bytes** à l'upload (contenu réel vs extension), limites 10 Mo images / 30 Mo audio
- **Socket scoped** : tous les handlers temps réel sont désormais scopés à la campagne rejointe par le socket (`scoped()`), le `campaign_id` du client est ignoré ; handlers MJ protégés par `gmOnly`
- **Anti-DoS dés** : `rollDice` limité à 100 dés / 1000 faces, expressions invalides ignorées
- **`combat_hp` ownership** : un joueur ne peut modifier les PV que de son propre personnage (PNJ et autres → MJ uniquement)
- **JWT_SECRET fail-fast** : démarrage refusé si le secret est absent ou vaut `change-me-in-production`
- **Rate limit `/campaigns/join`** : 10 tentatives / 15 min par IP (anti brute-force des codes)
- **Codes d'invitation cryptographiques** : `crypto.randomBytes` au lieu de `Math.random()`

### CI / Docs
- Workflow GitHub Actions : création automatique des releases sur push de tag
- `VERSION` + `CHANGELOG.md`, `TOKENS.md` (suivi des coûts LLM)
- README : URL de clone corrigée (`virtualtable-rpg-ds`)

### Corrections
- Message d'erreur upload cohérent avec la limite réelle (30 Mo)

## 2026.08.001 (2026-08-01)

### Changed
- **Version** : adoption du format `ANNEE.MM.NNN` (2026.08.001). Fichier `VERSION` créé à la racine, `backend/package.json` mis à jour.
- **Port par défaut** : le backend écoute désormais sur le port **8007** (au lieu de 3001). La variable `RPG_PORT` permet de surcharger ce port dans `.env`.
- **Docker** : `docker-compose.yml` et `Dockerfile` utilisent `RPG_PORT` (défaut 8007) pour le mapping de port, la variable `PORT` du conteneur et le healthcheck.
- **Scripts** : `install.sh`, `update.sh`, `deploy.sh` utilisent `${RPG_PORT}` au lieu du port 3001 codé en dur pour les healthchecks.
- **Nginx** : tous les exemples de configuration et le template par défaut pointent vers le port 8007.
- **Documentation** : `README.md` enrichi avec la section configuration (variables d'environnement, port 8007, dépendances), version courante et lien vers les releases GitHub.

### Fixed
- Suppression de tous les ports 3001 codés en dur au profit de `RPG_PORT`.
