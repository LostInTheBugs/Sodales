# Sodales

Self-hosted virtual tabletop (VTT) for tabletop RPG campaigns — interactive maps with fog of war, character sheets for 15 game systems, 3D dice and real-time play.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="frontend/img/sodales-lockup-dark.png">
  <img src="frontend/img/sodales-lockup.png" alt="Sodales" width="320">
</picture>

**Stack**: Node.js · Express · Socket.io · PostgreSQL · Docker · nginx

## Features

- Interactive maps with tokens, fog of war, walls and dynamic lighting
- Per-character vision system and line-of-sight targeting
- Full D&D 5e character sheets (stats, spells, inventory, subclasses)
- Character sheets for 15 game systems: D&D 5e, Pathfinder 2e, Warhammer Fantasy, Call of Cthulhu, Starfinder, Shadowrun, Vampire: The Masquerade, Cyberpunk Red, Savage Worlds, Dune, Star Wars, The Lord of the Rings, Paranoia, Tomorrow City, Cats! La Mascarade
- AI-generated portraits and animations for the playable races and classes of every system
- 3D dice with multiple visual themes, chat with private messages and macros
- Ambient music and weather effects
- Markdown campaign journal, shared handouts, random tables
- Leveling with GM approval (D&D 5e rules)
- UVTT map import

## Screenshots

<img src="docs/sodales-login.png" alt="Login" width="720">

<img src="docs/sodales-lobby.png" alt="Campaign lobby" width="720">

<img src="docs/sodales-game.png" alt="Game room" width="720">

## Installation

### Prerequisites

- A Linux server (Ubuntu 22.04 / Debian 12 recommended)
- Docker >= 20.10 with the Compose plugin
- Git

### Install

```bash
git clone https://github.com/LostInTheBugs/Sodales.git
cd Sodales
sudo ./install.sh
```

The script asks how the application will be reached and where the database lives:

**Web server** — three options:
- Built-in Nginx (Docker) with automatic Let's Encrypt certificate and renewal — for a fresh server with a domain name
- Nginx or Apache already installed — the script prints the directives to add to your vhost
- Plain HTTP, no domain — for a local network or a trial, on port 8080 (`WEB_PORT`)

**Database** — two options:
- Built-in PostgreSQL (Docker) — no configuration required
- Existing PostgreSQL (local or remote) — you provide the connection URL; the numbered migrations are applied automatically (at install, at update, and at server start)

The script then generates the secrets (JWT, DB password), starts the application and prints a
**setup code**: use it as the invite code to create the first account, which becomes the
administrator. It stops working as soon as that account exists.

The script can be run again at any time: answers and secrets already in `.env` are kept.
For an unattended install, pass the answers as variables, e.g.
`sudo WEB_CHOICE=3 DB_CHOICE=1 ./install.sh`.

## Tests

Authorization regression tests (REST + WebSockets) run against a throwaway
PostgreSQL database and a real backend instance — no mocks:

```bash
backend/tests/run-local.sh     # starts rpg-db if needed, then runs the suite
```

They cover campaign isolation (non-members cut off), player vs GM permissions,
character ownership, admin routes, token revocation (REST + socket handshake)
and GM-only socket events. The suite greps below the rate limiters by signing
test JWTs directly; CI runs the same suite on every push to `main`
(`.github/workflows/tests.yml`).

End-to-end tests play a short session in a real Chromium (game master and
player: sign-in, chat, dice, sheet, map, tokens, drawing, fog), with real
keyboard and mouse input. They need a **brand-new** installation, never a live
one, and run in CI on the same push:

```bash
sudo WEB_CHOICE=3 DB_CHOICE=1 ./install.sh   # throwaway machine, plain HTTP
cd e2e && npm ci && npx playwright install --with-deps chromium
sudo env "PATH=$PATH" "HOME=$HOME" ./lancer.sh   # .env is readable by root only
```

## Media assets

The heavy media files (character portraits, I2V videos, music tracks — ~95 MB) are
**not stored in git** so the repository stays light. They ship as a dedicated
[`assets-2026.09`](https://github.com/LostInTheBugs/Sodales/releases/tag/assets-2026.09)
GitHub release, and the installer fetches them for you:

```bash
./fetch-assets.sh          # called automatically by install.sh
```

The app runs fine without them (missing portraits / videos / music), so a plain
clone is enough for development. `SODALES_ASSETS_URL` overrides the download URL.

## Configuration

`install.sh` creates `.env`. To change a value later, edit it and run `sudo ./install.sh` again.

**Main environment variables:**

| Variable | Default | Description |
|---|---|---|
| `RPG_PORT` | `8007` | Backend listen port |
| `RPG_BIND` | `127.0.0.1` | Binding interface |
| `DATABASE_URL` | — | PostgreSQL connection URL |
| `JWT_SECRET` | — | JWT secret key (auto-generated) |
| `ALLOWED_ORIGIN` | — | Public URL for CORS |
| `DOMAIN` | — | Domain name |
| `WEB_PORT` | `8080` | Port of the plain HTTP mode |
| `TRUST_PROXY` | `1` | Number of trusted proxies in front of the backend |
| `SETUP_CODE` | — | Invite code of the very first account (auto-generated) |
| `COMPOSE_PROFILES` | — | Docker profiles: `db`, `nginx` (HTTPS), `http` — set by `install.sh` |

**Dependencies:** Docker >= 20.10 with the Compose plugin, Git.

## Usage

```bash
# Install
sudo ./install.sh

# Update (or use Administration → Mises à jour, see below)
sudo ./update.sh

# Logs
docker compose logs -f rpg

# Backup
./backup.sh
```

## Updates

**Administration → Mises à jour** shows the installed version, the release notes
of newer ones, and installs them in one click. Checks run every hour by default;
unattended installation is optional and waits until nobody is at a table.

The application has no access to Docker. It only drops a request in
`data/maj/demande/`; a small root program on the host (`deploy/appliquer-maj.py`,
systemd timer `sodales-maj.timer`, every minute) validates it, backs up the
database to `backups-maj/`, runs `update.sh --version X`, waits for the new
version to answer, and puts the previous one back if it does not. The previous
version can also be restored from the same page.

- Requires systemd and Python 3 on the host. `install.sh` sets everything up;
  on an installation made before 2026.12.006, run `sudo ./install.sh` once.
- Log: `data/maj/etat/maj.log` and `journalctl -u sodales-maj`.
- Going back restores the code, not the data: migrations are additive, so the
  previous version runs on the newer database.
- Custom layouts (own compose file or web root): create `/etc/sodales-maj.conf`,
  documented at the top of `deploy/appliquer-maj.py`.
- `sudo ./update.sh` still works from the command line.

## Version

Current version: **2026.12.006**

[Release notes and GitHub releases](https://github.com/LostInTheBugs/Sodales/releases)

## Project structure

```
├── backend/          — REST API + Socket.io (Node.js)
│   ├── routes/       — REST endpoints
│   ├── socket/       — Real-time handlers
│   ├── middleware/   — JWT auth
│   └── migrations/   — numbered SQL migrations (applied automatically)
├── frontend/         — HTML/CSS/JS interface
├── deploy/           — updates requested from the admin page (host side)
├── nginx/            — nginx configuration (templates)
├── docs/             — Screenshots
├── docker-compose.yml
├── .env.example
└── install.sh        — Installation script
```

## Security

- `.env` is **never** committed (excluded by `.gitignore`)
- All secrets are randomly generated at installation
- HTTPS mandatory via Let's Encrypt
- JWT for authentication
- bcrypt password hashing, rate limiting and account lockout on authentication endpoints
- Upload validation (magic bytes, per-user quota)

## Development cost (LLM)

This project was built entirely through AI-assisted sessions (Hermes Agent, deepseek-v4-pro / deepseek-v4-flash). Usage so far (cumulative as of 2026-08-02):

| Metric | Value |
|---|---|
| Input tokens | 354 369 |
| Output tokens | 214 754 |
| **Total (input + output)** | **569 123** |
| Cache read (reused at reduced price) | 17 685 120 |
| API calls | 299 |
| **Estimated cost** | **≈ 0.41 USD** |

Full breakdown: [TOKENS.md](TOKENS.md).

## License

MIT — see [LICENSE](LICENSE).


## File access model

Uploaded files (`/uploads/…`) are served statically and are readable by **anyone who has the exact
URL** — the name is an unguessable UUID, listings are disabled and the files are marked
`noindex, nofollow`, but there is no per-campaign check on the download. Treat them as
shareable-by-link, not secret. Details and the `TRUST_PROXY` table: [docs/PERMISSIONS.md](docs/PERMISSIONS.md).

## Trademarks & third-party content

Sodales is an unofficial, non-commercial project — not affiliated with, sponsored or
endorsed by any game publisher. Game system names referenced in the interface (D&D,
Pathfinder, Warhammer, Call of Cthulhu, Shadowrun, Vampire, Cyberpunk, Savage Worlds,
Dune, Star Wars, The Lord of the Rings, Paranoia…) are trademarks of their respective
owners and are used descriptively to describe the rules a table plays with. Character
illustrations shipped with the app are AI-generated and original to this project.

