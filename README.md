# pi-mcp-bridge

**English** | [简体中文](README.zh-CN.md)

Expose local files, shell commands, local Skills, and local stdio MCP servers on your PC to web-based AI agents (**Gemini Web**, **ChatGPT**, **Claude**) through a minimal, stateless **4-tool MCP bridge** with **OAuth 2.1**, **local approval controls**, **Cloudflare Tunnel**, and a **Windows desktop tray app** (English / 中文 UI, English by default).

---

## Why pi-mcp-bridge?

**Motivation**: **Gemini Web** and **Antigravity** have separate usage quotas, yet on Windows, Gemini Web still lacks native access to local files, folders, and projects. Rather than letting that independent web quota sit idle or copying snippets back and forth by hand, `pi-mcp-bridge` was built to give Gemini Web — and any other web AI agent like ChatGPT or Claude — the ability to work directly on local projects safely via MCP.

Beyond simply exposing localhost, it is engineered around four design choices:

- **Minimal 4-tool surface (pi philosophy)**: Remote agents always see only 4 tools (`read`, `write`, `edit`, `powershell` / `bash`, < 5 KB total schema). Your context window stays clean instead of being flooded with dozens of tool schemas.
- **Zero-bloat local Skills & MCP reuse**: Local `SKILL.md` workflows and existing local MCP servers (from Cursor, Claude Code/Desktop, Windsurf, Gemini CLI, Antigravity) are accessible on demand without adding a single extra tool to the remote MCP tool list.
- **Battle-tested for web agents (especially Gemini Web)**:
  - Pure **stateless JSON** MCP endpoint (no session IDs, no SSE warmup, GET returns 405) — survives reconnects cleanly.
  - Automatic image downscaling and **client-aware image encoding** (Gemini Web drops standard `image` blocks and multiple text blocks, so `pi-mcp-bridge` automatically switches to embedded `resource` blobs + merged text for Gemini).
  - **Auto-backgrounding shell**: long commands automatically return a `task_id` before hitting web client (~125 s) or Cloudflare (~100 s) timeouts, so the agent can poll incrementally or kill the task.
- **Zero-secret URL + local security controls**: Built-in OAuth 2.1 (RFC 7591 DCR, PKCE S256, refresh token rotation), per-folder RW/RO allowlist, interactive approval policies, dangerous-command interception, and one-click pause.
- **Out-of-the-box Windows desktop app**: Runs on Windows 10/11's built-in `.NET Framework 4.8` and bundles `Node.js` + `cloudflared` — download and run with zero runtime installation.

---

## Architecture & How It Works

```text
  Gemini Web / ChatGPT / Claude (Cloud)
                 │  HTTPS POST /mcp  (OAuth 2.1 Bearer, stateless JSON)
                 ▼
         Cloudflare Edge ─────── Cloudflare Tunnel (cloudflared)
                 │
                 ▼  http://127.0.0.1:8787  (Public MCP + OAuth port)
┌─────────────────────────── pi-mcp-bridge (Node 22+) ───────────────────────────┐
│  • OAuth 2.1 Server (/.well-known/*, /oauth/*)  → local approval / passphrase  │
│  • Stateless MCP Handler (/mcp)                 → 4 pi-style tools             │
│  • PathGuard + Policy Engine                    → folder whitelist + approvals │
│  • Skill Registry                               → SKILL.md index + RO guard    │
│  • Local MCP Pool (stdio)                       → lazy start + idle shutdown   │
├────────────────────────────────────────────────────────────────────────────────┤
│  http://127.0.0.1:8788  (Loopback-only — NEVER exposed to the tunnel)          │
│  • Local Web Panel (WebView2 tray app / browser, EN & 中文, SSE live updates)  │
│  • /local/mcp/* bridge (ephemeral per-run key for shell `mcp` CLI only)        │
└────────────────────────────────────────────────────────────────────────────────┘
```

1. **Port isolation**: The MCP & OAuth endpoint listens on `127.0.0.1:8787` (forwarded by `cloudflared`). The management panel and `/local/mcp/*` endpoint listen on `127.0.0.1:8788` (loopback only, guarded by Host header check, Origin check, and random keys) and are never exposed through the tunnel.
2. **Stateless Streamable HTTP MCP**: Every `POST /mcp` request is self-contained JSON-RPC returning `application/json`, avoiding session-expiry failures in web MCP clients.
3. **Desktop shell**: The Windows tray executable (`pi-mcp-bridge.exe`, WinForms + WebView2) supervises the Node backend process via stdin/stdout; closing the app cleanly shuts down the backend, running shell tasks, local MCP processes, and `cloudflared`.

---

## Quick Start

### Option 1: Windows Desktop Release (Recommended)

Download from GitHub **Releases**:

- **Installer**: `pi-mcp-bridge-v<version>-win-x64-setup.exe` (no admin rights required)
- **Portable Zip**: `pi-mcp-bridge-v<version>-win-x64-portable.zip` (unzip and run `pi-mcp-bridge.exe`)

`Node.js` and `cloudflared` are bundled, and the lightweight tray shell runs directly on Windows 10/11's built-in `.NET Framework 4.8` + Edge WebView2 (preinstalled on Windows 11 and updated Windows 10).

> - Unsigned release binaries may trigger Windows SmartScreen — click **More info → Run anyway**.
> - On first launch, **no folders are exposed by default** for safety. Add your project folders in the **Folders** tab.
> - Switch UI language anytime between **English** (default) and **简体中文** via the top bar button, the **Settings** tab, or the system tray menu.

### Option 2: CLI (Windows / macOS / Linux)

Requires **Node.js 22.19+** (runs `.ts` directly with native type stripping):

```bash
git clone https://github.com/xiaguanxi/pi-mcp-bridge.git
cd pi-mcp-bridge
npm install
node src/main.ts
```

Config and logs are stored in `%APPDATA%\pi-mcp-bridge\` (Windows) or `~/.config/pi-mcp-bridge/` (macOS / Linux). See [src/config.ts](src/config.ts) for all configuration options.

---

## How to Connect a Web Agent

### Step 1: Allow Local Folders

Open the **Folders** tab and click **Add folder…**:
- Toggle each folder on/off or switch between **Read/Write** and **Read-only** (takes effect immediately).
- The first enabled Read/Write folder becomes the **Default** working directory for relative paths and shell commands.

### Step 2: Set Up a Public HTTPS Tunnel

Open the **Connect** tab and choose a tunnel mode:

1. **Quick Tunnel (Temporary URL, zero account)**
   - Select **Quick Tunnel**, click **Save & Connect**.
   - A temporary `https://<random>.trycloudflare.com/mcp` URL is generated automatically. Great for quick testing (the URL changes on restart).
2. **Named Tunnel (Permanent custom domain, recommended for daily use)**
   - In **Cloudflare Zero Trust → Networks → Tunnels**, create a tunnel and copy the connector token (starts with `eyJ`).
   - Add a **Published application route** pointing your hostname (e.g. `agent.example.com`) to HTTP Service URL `http://127.0.0.1:8787` (**the MCP port, NOT the panel port 8788**).
   - Disable **Bot Fight Mode**, **WAF challenges**, and **Cloudflare Access** for this hostname so cloud agents are not blocked.
   - Paste the hostname and Tunnel Token into the **Connect** tab and click **Save & Connect**.
3. Click **Check** to run the built-in 4-step health check (**Local service → Tunnel → Public endpoint → OAuth metadata**).

### Step 3: Add to Gemini / ChatGPT / Claude

1. Copy the **MCP endpoint URL** (`https://<your-host>/mcp` — contains no secrets).
2. In your web agent (e.g. **Gemini → Settings → Connected Apps / Custom MCP**, **ChatGPT Connectors**, or **Claude Custom Integrations**), paste the URL and **leave OAuth Client ID / Secret empty** (pi-mcp-bridge supports RFC 7591 Dynamic Client Registration).
3. When the browser opens the authorization wait page, click **Allow** in the `pi-mcp-bridge` desktop panel (tray icon flashes red).
   - **Away from your PC?** Expand *"Authorize with passphrase"* on the browser page and enter the passphrase shown in the **Settings** tab. One wrong attempt immediately voids that request.

---

## Provided Tools (4 pi-Style Tools)

| Tool | Purpose | Key Parameters & Behavior |
| :--- | :--- | :--- |
| **`read`** | Read text files or view images | `path`, `offset?`, `limit?`. Text returns numbered lines with truncation guidance. Images (`png/jpg/gif/webp/bmp`) are auto-downscaled (default max `1568px` / `1.5 MB`) and encoded per client (`resource` blob for Gemini, standard `image` block for others). |
| **`write`** | Create or overwrite files | `path`, `content`. Automatically creates parent directories; strictly restricted to enabled RW folders. |
| **`edit`** | Precise text replacements | `path`, `edits[{ oldText, newText }]`. Supports multi-hunk edits and returns a unified diff; restricted to RW folders. |
| **`powershell`** *(Win)*<br>**`bash`** *(macOS/Linux)* | Run commands & manage background tasks | `command?`, `cwd?`, `wait?`, `timeout?`, `task_id?`, `kill?`. Windows auto-uses PowerShell 7 (`pwsh`) or falls back to PowerShell 5.1 with UTF-8 output. Commands exceeding `wait` (default 60 s, max 90 s) move to background and return a `task_id` for incremental polling or killing. Truncated output is saved to a readable temp log file. |

---

## How Local Skills & Local MCPs Work

Instead of dumping dozens of skills and third-party MCP tools into `tools/list` (which degrades tool selection and wastes tokens), `pi-mcp-bridge` exposes them cleanly through the existing 4 tools:

### 1. Local Skills (`SKILL.md` on-demand loading)

- **Discovery**: Automatically detects existing skill directories (workspace `.agents/skills` in enabled folders, `~/.agents/skills`, `~/.claude/skills`, `~/.codex/skills`, `~/.cursor/skills`, `~/.gemini/...`), and lets you add/toggle directories or individual skills in the **Skills & MCP** tab.
- **Injection**: Only **active** skills are summarized (name, 1-line description, `SKILL.md` path) inside the MCP server `instructions`. When a task matches, the model calls `read` on `SKILL.md` and follows its workflow.
- **Security**: Only directories of **enabled** skills are dynamically added to `PathGuard`'s read-only whitelist. Disabled skills cannot even be read if the model guesses their path.

### 2. Local & Remote MCP Servers (Lazy pool + `mcp` shell CLI)

- **Discovery**: Automatically detects existing MCP config files (`mcpServers` JSON format from Antigravity, Gemini CLI, Cursor, Windsurf, Claude Code, Claude Desktop), plus any custom config file you add in the **Skills & MCP** tab. Toggle whole config files or individual servers, and start/stop/restart or inspect tools live.
- **Lazy Pool (stdio + HTTP/SSE)**: Supports both local `stdio` servers and remote **Streamable HTTP / Legacy HTTP+SSE** servers (`url` / `serverUrl` / `httpUrl` / `sseUrl`, custom `headers` with `${env:VAR}` expansion, optional `type`/`transport`, and automatic Streamable HTTP → SSE fallback). Servers connect only on first call and automatically stop after 15 minutes of inactivity (`mcp.idleMinutes`).
- **How the model calls them**: Every shell invocation gets a lightweight `mcp` command injected into its environment, authenticated with a **random per-run local key** that can only access `/local/mcp/*` (never approvals or settings, and never exposed on the public port):

```powershell
mcp list                                    # List enabled local MCP servers
mcp tools <server>                          # List tool names & one-line descriptions
mcp schema <server> <tool>                  # Inspect full JSON Schema for one tool
mcp call <server> <tool> key=value count=3  # Call a tool (auto-parses JSON values)
mcp call <server> <tool> --args args.json   # Pass complex arguments via JSON file
mcp read <server> <uri>                     # Read an MCP resource
```

- Responses are printed as JSON; images or binary blobs returned by a local MCP tool are saved to a temp file whose path is printed so the model can inspect them with `read`. Multiple `mcp` calls can be batched inside a single shell script.

---

## Security Model

- **OAuth 2.1 + Hashed Tokens**: Access tokens (1 h) and rotating refresh tokens (30 d) are stored only as SHA-256 hashes in `auth.json`. Revoke any client instantly from the **Clients** tab.
- **Temporary Access Links**: In the **Clients** tab, create a link like `https://<host>/mcp/t/<uuid>` that works without OAuth. It expires after 24 h by default (choose 1 h to 7 days, or a custom number of hours), its expiry can be changed later, and revoking it cuts access immediately. Link calls still follow the approval policy and the pause switch. Links are stored in `temp-links.json` so the panel can copy them again. Each link has a **Copy prompt** button that copies the link plus a short connection prompt for pasting into a web agent; the prompt text is editable in **Settings**.
- **Approval Policies**: Switch live between `Full access`, `Auto`, `Ask on writes & shell` (default, with optional 30-minute category grant), and `Ask every time`. `Full access` approves every call, including dangerous commands, without asking. Pending calls time out and auto-deny after 80 s.
- **Dangerous Command Guard**: Commands matching destructive patterns (`rm -rf`, `Remove-Item -Recurse`, `git reset --hard`, `git push --force`, `reg delete`, pipe-to-shell downloads, etc. — see [src/policy.ts](src/policy.ts)) require explicit confirmation under every policy except `Full access`.
- **Important note on shell access**: Folder allowlists restrict `read`/`write`/`edit` and the shell's initial `cwd`, but shell commands execute with your OS user privileges. Watch out for prompt injection in untrusted files/webpages, keep approval enabled, and use **Pause remote access** whenever unattended.

---

## Building & Testing from Source

Requires **Node.js 22.19+** (and **.NET 10 SDK** on Windows for the desktop app; **Inno Setup 6** for `setup.exe`):

```powershell
# Typecheck & unit/integration tests
npm run typecheck
npm test

# Fast dev build of Windows tray app (reuses repo src/ and system Node)
powershell -ExecutionPolicy Bypass -File desktop\build.ps1

# Full self-contained Release build (pi-mcp-bridge.exe + app + Node + cloudflared + zip + setup.exe)
powershell -ExecutionPolicy Bypass -File desktop\build.ps1 -Release
```

Pushing a Git tag `v*` triggers [.github/workflows/release.yml](.github/workflows/release.yml) to run tests, build both `setup.exe` and `portable.zip` with `SHA256SUMS.txt`, and publish a GitHub Release automatically.

## License

[MIT](LICENSE)
