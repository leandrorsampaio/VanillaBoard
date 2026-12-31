# Vanilla Board

A self-hosted personal kanban tracker. Runs locally as a browser homepage. Vanilla JS + Web Components + Node (built-in `http`). No framework, no build step, no cloud, **zero npm dependencies**.

```
http://localhost:3001
```

---

## Daily use

```bash
npm run dev          # node --watch — auto-restarts on file save
node server.js       # one-shot
PORT=4000 node server.js
```

`StartDesktop.command` (macOS) opens the default profile in the browser.

Set `http://localhost:3001` as the browser homepage to land on the board on every new window.

### Your data

Everything is **plain JSON on your machine** — no account, no cloud, no database, no lock-in.

- **Where it lives:** `data/profiles.json` (global) + `data/{alias}/` per profile — `tasks.json`, `archived-tasks.json`, `reports.json`, `notes.json`, `epics.json`, `categories.json`, `ai-staged-tasks.json`. Open any of them in a text editor; they're human-readable.
- **AI config:** `data/ai-config.json` — gitignored, file mode `0600`. Stores provider, model, API key. Never leaves your machine except in your own requests to the AI provider you configured.
- **Back up:** copy the `data/` folder. That's the whole backup.
- **Restore / migrate machines:** paste the `data/` folder into a fresh clone and start the server.
- **One-click export:** Config page → General → **Export this profile** downloads the active profile as a single JSON file (also available at `GET /api/:profile/export`).
- **Whole-install backup:** **Export everything** / **Import backup…** on the same page — see "Moving your data" below.

- **Keep it outside the project folder** (recommended if you also change the code): write a path such as `~/VanillaBoard-data` into a file called `.data-folder` in the project, and move the contents of `data/` there. Git ignores the file.

### Connect an AI app (MCP)

An AI app that supports MCP can read and change your board: "What is late?",
"Split this task into five", "Move the invoice task to Done".

1. Start the board.
2. Open Config → General → **AI apps (MCP)** and choose what AI apps may do:
   off, read only, daily work, or full control.
3. Copy the text shown there into your AI app's MCP settings. In Claude Code:
   `claude mcp add vanilla-board -- node /path/to/VanillaBoard/mcp.js`

Deleting, archiving a column and restoring make a safety copy first, in
`safety-copies/` in your data folder. Files attached to tasks are not in it.
AI keys cannot be reached this way. What the app reads is sent to the AI
company behind it. The level limits these tools only: an AI app that may also
run commands on your computer is not held back by it.

### Deploy to Cloudflare

Optional. The same app runs on Cloudflare's free Workers plan, so you can
reach your board from any device. Locally nothing changes.

The app has no login of its own, so on Cloudflare it only answers requests
that **Cloudflare Access** has let through — and until Access is set up,
it answers every request with a "Not protected yet" page. It never runs open.

You need a Cloudflare account and Node 22. `wrangler`, Cloudflare's command
line tool, is fetched by `npx` on first use; nothing is added to this repo.

1. **Copy the config, log in and deploy once.** This creates the Worker (it
   will refuse everyone for now). `wrangler.jsonc` is your own copy and is
   not tracked by git:
   ```bash
   cp wrangler.example.jsonc wrangler.jsonc
   npx wrangler login
   npm run deploy
   ```
   Note the address it prints, `https://vanilla-board.<your-subdomain>.workers.dev`.
2. **Turn on Zero Trust**, if you never have: Cloudflare dashboard → **Zero
   Trust**. It asks you to pick a team name and a plan. Your **team domain**
   is shown under **Zero Trust → Settings**: `https://<team>.cloudflareaccess.com`.
3. **Put the Worker behind Access:** dashboard → **Workers & Pages** →
   `vanilla-board` → **Access** tab → **Protect this Worker behind Access** →
   **All traffic**, and choose who may sign in (your own email address is
   enough). Apply.
4. **Copy the application's Audience tag:** **Zero Trust → Access controls →
   Applications** → the application protecting `vanilla-board` → **Edit** →
   **Additional settings** → **Application Audience (AUD) Tag**.
5. **Fill in the two values** in `wrangler.jsonc`, then deploy again:
   ```jsonc
   "vars": {
       "ACCESS_TEAM_DOMAIN": "https://<team>.cloudflareaccess.com",
       "ACCESS_AUD": "<the AUD tag>"
   }
   ```
   ```bash
   npm run deploy
   ```
   Keep them in the file: a deploy replaces variables set in the dashboard.
6. **Open the address**, sign in through Access, and the installer creates
   your first profile.

What is different on Cloudflare:

- **Your data** lives in a Durable Object in your Cloudflare account, not in
  `data/`. Back it up with Config → General → **Export everything**.
- **File attachments** are not available yet (the app says so when you try).
- **Local AI** (LM Studio, Ollama on `localhost`) cannot be reached from
  Cloudflare. Hosted providers (Anthropic, OpenAI, …) work as before.
- **Free plan limits:** 100,000 requests a day, and every file the page loads
  counts as one. Plenty for one person.
- `worker.js` is bundled by wrangler when you deploy. That is the only build
  step in this project, and it exists only for Cloudflare.

To try the Cloudflare version on your own machine first: `npm run
dev:cloudflare`, then open `http://localhost:8787`. Only there, on localhost,
is the Access check skipped.

### Moving your data

To move everything from one install to another — your local board to
Cloudflare, JSON storage to SQLite, one machine to the next — open Config →
General → Your Data on the old install and click **Export everything**. That
downloads `vanilla-board-backup-YYYY-MM-DD.json`: every profile with its tasks,
archive, epics, categories, notes, reports and assistant data, your AI
configuration, and each profile's theme. On the new install (run the
installer first if it is fresh), click **Import backup…** and choose the
file. It **replaces everything** in that install and cannot be undone, so
it asks first. Two things to know: the file contains your AI API key, so
keep it private; and file attachments are not in it — tasks keep their
attachment list, but the files stay where they were uploaded.

### Tests
```bash
npm test              # all (API tests need the server running)
npm run test:unit
npm run test:api
```

### Contributing safely

Switch this on once per clone. It stops a commit that holds a home folder path,
a key, a data file, or a word from your own private list
(`~/.config/vanilla-board/private-words.txt`, one per line, never in the repo):
```bash
git config core.hooksPath .githooks
node scripts/check-private.js --all   # check everything, history included
```

### Docs (this repo)
- [AGENTS.md](AGENTS.md) — **point any LLM here first** ("read AGENTS.md, then start"). Stack, rules, doc map, in one page.
- [SPEC.md](SPEC.md) — source of truth for the current implementation. Edit on every feature change.
- [VISION.md](VISION.md) — strategic intent, audience, principles, dark-mode plan.
- [CHANGELOG.md](CHANGELOG.md) — one line per shipped version.
- [FUTURE.md](FUTURE.md) — deferred ideas.
- [docs/design/](docs/design/) — live design hire engagement (brief, component catalog, prompts).

---

## About this project

A solo-use kanban built around a single belief: **your daily task tool should live on your machine, in plain JSON, with no account in between**. Designed to replace the "browser new tab page" with a real board you trust enough to look at every morning.

### What's in the app

| Area | Features |
|---|---|
| Workflow | Multi-page app: Board, Dashboard, Backlog, Archive, Reports, AI Assistant, Configuration |
| Lifecycle | `AI Staging → Backlog → Board` — one direction, one verb ("Promote") |
| Profiles | Multiple profile sandboxes (e.g. Work, Personal) with separate data folders, URLs (`/:alias/...`), and colour avatars |
| Tasks | Title, description, priority, category, epic, deadline, snooze-until, activity log |
| Board | Drag-and-drop columns (dynamic per profile, max 15), epic pill, deadline urgency chip, priority star, category badge |
| AI | Paste meeting notes → AI proposes tasks → review in AI Staging → promote to backlog or board. Provider-agnostic (Anthropic, OpenAI, Groq, LM Studio, Ollama, Jan) |
| Reliability | Optimistic UI with rollback, race-condition lock on drag, server-side input validation, DIY rate limiting, 300+ tests via `node:test` |

### Architecture in one paragraph

A single zero-dependency Node server (built-in `http` via the `mini-server.js` shim) on port 3001 serves a single-page app shell at `/:alias/:page`. The client is a flat tree of ES modules (`app.js` wires `state.js` + `api.js` + per-page modules) and ~15 Web Components with Shadow DOM. Each component fetches its own `.html` + `.css` at runtime (cached as a Promise). Profiles are URL-scoped; data is per-profile JSON in `data/{alias}/`. No build tools — open the file, edit, refresh.

For the full file tree, API surface, data models, and code rules, see [SPEC.md](SPEC.md).

### Design philosophy

"Functional Calm" — restraint over decoration. 1px borders, system font, semantic colour (epic colour + priority dot only), 8px grid. Currently light-mode only; dark mode is the next major design milestone. See [VISION.md](VISION.md) and [docs/design/DESIGN_BRIEF.md](docs/design/DESIGN_BRIEF.md).

### Stack

| Layer | Tech |
|---|---|
| Frontend | Vanilla JS (ES modules), CSS, Web Components (Shadow DOM) |
| Backend | Node.js built-in `http` (via `mini-server.js` — a hand-written Express-compatible shim) |
| Storage | JSON files or SQLite (a Durable Object on Cloudflare) |
| Tests | `node:test` (no external test runner) |
| Dependencies | **None.** Clone the repo, run `node server.js` — no `npm install` required. |

### Conventions

- BEM camelCase: `.blockName__elementName`, `.--modifierName`, `.js-hookName`.
- No `alert()` / `confirm()` — use `<modal-dialog>` + toast notifications.
- No `window.fn` exports or inline `onclick` — event delegation only.
- Optimistic UI with rollback for every task operation.
- Server/client function duplications must carry a `// Source of truth: ...` JSDoc.

Full rule list in [SPEC.md § Code Rules](SPEC.md#code-rules).

---

## A note on security

There is no login, because there is no one to log in as — this is a single-user
tool serving your own files on your own machine. The server binds to
`127.0.0.1` by default, and that binding *is* the access control.

Other websites you visit cannot use it either: changes sent from another site's
page are refused, and the server answers only to `localhost`, this machine's
name and IP addresses. To reach it under another name, for example behind a
proxy, set `ALLOWED_HOSTS=board.example`.

Two things worth knowing before you change that:

- **Any process on your machine can reach the API.** It can read your whole
  board, and it can spend money through the AI chat endpoint if you have a
  provider configured.
- **`HOST=0.0.0.0` exposes more than a kanban board.** It also exposes an
  endpoint that will call your AI provider on your key. On a trusted home
  network that is usually fine; on shared or public wifi it is not.

API keys are stored in `data/ai-config.json` with mode `0600` and are
returned only by the full backup (`Export everything`). Both hold them in plain
text, so treat those files the way you would treat a `.env`.

## License

MIT.
