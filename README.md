<p align="center"><img src="docs/screenshots/hero.png" alt="Arzeno: an autonomous coding agent that reads, edits, runs and verifies your code"></p>

<p align="center">
  <a href="https://marketplace.visualstudio.com/items?itemName=arzeno.arzeno"><img alt="VS Code Marketplace" src="https://img.shields.io/visual-studio-marketplace/v/arzeno.arzeno?label=VS%20Code%20Marketplace&color=7c5cff"></a>
  <a href="https://marketplace.visualstudio.com/items?itemName=arzeno.arzeno"><img alt="Installs" src="https://img.shields.io/visual-studio-marketplace/i/arzeno.arzeno?color=7c5cff"></a>
  <a href="https://github.com/dumitruiuga/arzeno/releases/latest"><img alt="Latest release" src="https://img.shields.io/github/v/release/dumitruiuga/arzeno?include_prereleases&color=7c5cff"></a>
  <a href="https://github.com/dumitruiuga/arzeno/releases"><img alt="Downloads" src="https://img.shields.io/github/downloads/dumitruiuga/arzeno/total?color=7c5cff"></a>
  <a href="#self-hosted-server-docker"><img alt="Docker" src="https://img.shields.io/badge/docker-ghcr.io-7c5cff?logo=docker&logoColor=white"></a>
</p>

# Arzeno

**Arzeno** is an autonomous coding agent for **VS Code**, for **Windows, macOS and Linux** as a desktop app, and for **any browser** as a self-hosted server. Arzeno reads and searches your code, edits files, runs your builds and tests, drives a real browser to check the result, and asks before it changes anything. It works with any OpenAI-compatible provider, including local models (Ollama, LM Studio, llama.cpp, vLLM) that never leave your machine.

## Get Arzeno

| | | |
|---|---|---|
| **VS Code extension** | [**Install from the Marketplace**](https://marketplace.visualstudio.com/items?itemName=arzeno.arzeno) | `code --install-extension arzeno.arzeno` |
| **Desktop app** | [**Download for Windows, macOS, Linux**](https://github.com/dumitruiuga/arzeno/releases/latest) | Installer, portable `.exe`, `.dmg`, `.AppImage`, `.deb` |
| **Self-hosted** | [**Docker image**](#self-hosted-server-docker) | `docker pull ghcr.io/dumitruiuga/arzeno-server:latest` |

All versions and release notes: [github.com/dumitruiuga/arzeno/releases](https://github.com/dumitruiuga/arzeno/releases).

## See it work

<p align="center"><img src="docs/screenshots/chat.png" alt="Arzeno builds a page: every change is shown as a diff you keep or undo"></p>
<p align="center"><sub>The agent builds, opens the page in a real browser and checks it on a phone-sized screen. Every change is a diff you keep or undo.</sub></p>

<table>
  <tr>
    <td width="50%"><img src="docs/screenshots/git.png" alt="Git panel with a commit message suggested by the model"><br><sub><b>Git, built in.</b> Review changes, let the model suggest the commit message, commit and push.</sub></td>
    <td width="50%"><img src="docs/screenshots/browser.png" alt="The page the agent built, in the live browser view"><br><sub><b>A real browser.</b> The agent opens your app, clicks through it and reads console errors.</sub></td>
  </tr>
  <tr>
    <td width="50%"><img src="docs/screenshots/files.png" alt="Code editor with the file tree"><br><sub><b>Files and editor.</b> Browse, edit and diff your project without leaving the chat.</sub></td>
    <td width="50%"><img src="docs/screenshots/both.png" alt="Chat and editor side by side"><br><sub><b>Chat and code side by side.</b> Follow the agent while it works in your files.</sub></td>
  </tr>
</table>

<sub>Screenshots: the self-hosted server in a browser, with a local llama.cpp model. The VS Code extension and the desktop app share the same interface.</sub>

## What Arzeno does

- **Works like a senior engineer in your repo.** Plans multi-step work with a visible task list, reads files before editing them, searches with ripgrep (fast, `.gitignore`-aware), runs real shell commands, and verifies its work with your own test and build commands.
- **You stay in control.** Every edit shows its diff before you approve it. Choose **Yes**, **Yes for this session** (for example all file edits, or every `npm test`), or **No** — and tell it what to do instead. Read-only actions run without interrupting you.
- **Plan mode.** Arzeno investigates read-only and hands you a plan; approve it and it implements in the same turn.
- **Asks when it should.** Questions appear as cards with options in the chat, not as guesses.
- **Parallel sub-agents.** Independent investigations run at the same time, each in its own card with live progress.
- **Long sessions.** When the context fills up, the conversation is compacted into a structured summary; everything you wrote is kept verbatim.
- **Project instructions.** Put your conventions in `AGENTS.md` (or `.arzeno/AGENTS.md`); Arzeno follows them. An `AGENTS.md` in a subfolder is read when the agent first works there.
- **Memory between conversations.** With your approval the agent notes your preferences (`~/.arzeno/memory/USER.md`) and facts about the project; later conversations start with them. It can also search and read earlier conversations of the project.
- **Skills and agents.** Install reusable workflows from the catalog, from skills.sh, or from your own folders.
- **MCP servers.** Tools from configured MCP servers are available to the agent.
- **A real browser.** The `browser` tool drives your Chrome (or Edge, Brave, Chromium) in its own window with tabs and its own profile (`~/.arzeno/browser-profile`): open pages and local dev servers, read them (outline with numbered elements, page text, element search), click, type, key combinations, hover, drag, read console errors and network requests, emulate a phone or tablet, take screenshots. Models that see images get screenshots with the element numbers drawn on them, act by coordinates and zoom into a region; several steps can run in one call (`batch`). Alerts and confirms are accepted and logged. Pages Arzeno controls have a glowing frame and an "Arzeno controls this tab" badge, and each action is animated (cursor, click pulse, caption); the model's screenshots leave these out. The globe button in the chat opens the browser on any address. Opening pages and interacting with a site ask for approval per site. The **Web tester** mode tests an app like a QA engineer (flows, edge inputs, console and network errors, mobile layout) and ends with a bug report. With the cursor button next to the paperclip you click any element in that window and it lands in the chat with its selector, HTML, styles and a screenshot. `ARZENO_BROWSER` points to a different browser executable.
- **Images and documents.** Paste, drop or attach images; PDF, Word, Excel, PowerPoint and OpenDocument files are attached as their text (long ones are saved in full for the agent to page through). Whether the model accepts images is detected from the server (llama.cpp, Ollama, LM Studio, OpenRouter), guessed from the name otherwise, and can be set in Settings; models without image input get a note instead of the image.
- **Several projects (desktop app).** Keep several project folders in the sidebar and switch between them; an agent keeps working in one project while you look at another. The agent can read files of the other open projects only after you allow it for that project (never write there). In VS Code the other folders of a multi-root workspace work the same way.
- **Search every conversation.** `Ctrl+Shift+F` (or **⋯ → Search all conversations**, or the search field in the desktop sidebar) searches the saved conversations of every project by title and text, ignoring case and diacritics, and opens the one you pick in its project. The **Projects** tab lists every project with saved history; deleting one removes its conversations and takes it off the list, without touching the files in its folder.

## Installation

### VS Code extension

```bash
code --install-extension arzeno-<version>.vsix --force
```

Then run **Developer: Reload Window**. Arzeno appears in the activity bar.

### Desktop app

| Platform | File | Notes |
|---|---|---|
| Windows | `Arzeno-Setup-<version>.exe` | Installer; lets you choose the install folder. |
| Windows | `Arzeno-<version>-portable.exe` | Runs without installing. |
| macOS | `Arzeno-<version>-arm64.dmg` / `-x64.dmg` (also `.zip`) | Drag Arzeno to Applications. |
| Linux | `Arzeno-<version>-x86_64.AppImage`, `arzeno_<version>_amd64.deb` | `chmod +x` the AppImage, or install the `.deb`. |

On first start the app asks for a **project folder** (later: **File → Open Folder…**, `Ctrl/Cmd+O`). You can also pass the folder on the command line: `Arzeno.exe D:\my-project`. The app reuses your providers and conversations from the extension (`~/.arzeno`); API keys are entered once per app.

The builds are not code-signed yet: Windows SmartScreen shows *"Windows protected your PC"* (**More info → Run anyway**), and macOS asks you to open the app with **right-click → Open** the first time.

### Self-hosted server (Docker)

Arzeno also runs on a server or a NAS and is used from any browser (PC or phone), with the same chat, agent and tools. Projects are folders inside one projects volume, and the agent cannot reach anything outside it.

```bash
docker compose up -d --build
docker logs arzeno        # shows the one-time password for the first sign-in
```

Open `http://<server>:8765` (by default the port is bound to `127.0.0.1`; see `docker-compose.yml`), enter the one-time password and choose your user name and password. For HTTPS, a reverse proxy, the projects volume, private Git repositories and the agent's browser, see [docs/SELF_HOSTING.md](docs/SELF_HOSTING.md).

> **Plain HTTP (for example `http://192.168.0.5:8765` on your home network):** the browser refuses the sign-in cookies unless you set `ARZENO_ALLOW_INSECURE_HTTP: "1"` and publish the port as `"8765:8765"`. Then recreate the container (`docker compose up -d`) and take the new one-time password from `docker logs arzeno`. Everything sent over plain HTTP, including the password, travels unencrypted, so use it only on a trusted network, and use HTTPS for anything reachable from the internet.

A minimal `docker-compose.yml` for a server behind a reverse proxy (HTTPS on your own domain):

```yaml
services:
  arzeno:
    image: ghcr.io/dumitruiuga/arzeno-server:0.9.0
    container_name: arzeno
    restart: unless-stopped
    ports:
      - "127.0.0.1:8765:8765"          # only the reverse proxy on this machine reaches it
    environment:
      PUID: "1000"                     # owner of the project files on the host (id -u)
      PGID: "1000"                     # their group (id -g)
      TZ: Europe/Bucharest
      #ARZENO_PUBLIC_URL: https://arzeno.example.com
      #ARZENO_TRUST_PROXY: "1"
      ARZENO_ALLOW_INSECURE_HTTP: "1"
    volumes:
      - ./projects:/projects           # one folder per project
      - arzeno-data:/data              # account, settings, conversations, encrypted API keys
      - arzeno-agent-home:/agent-home
    shm_size: 1gb                      # the agent's browser needs shared memory
    cap_drop: [ALL]
    cap_add: [CHOWN, DAC_OVERRIDE, FOWNER, SETUID, SETGID, KILL]
    security_opt: ["no-new-privileges:true"]

volumes:
  arzeno-data:
  arzeno-agent-home:
```

Start it with `docker compose up -d`. Use the image line above, or `build: .` to build from this repository. A model server on the same host is reached at `http://host.docker.internal:11434/v1` once you add `extra_hosts: ["host.docker.internal:host-gateway"]`.


## Building

Requirements: **Node.js 20+** and **npm**. Install the dependencies once:

```bash
npm install
```

### VS Code extension (any platform)

```bash
npm run package
```

Creates `arzeno-<version>.vsix` in the project folder (it cleans `out/` and builds the extension and the UI first).

For development, open the folder in VS Code and press **F5**, or run `npm run watch`.

### Desktop app, for development (any platform)

```bash
npm run desktop
```

Builds the desktop bundles and starts the app with Electron. Pass a folder to skip the folder dialog: `npm run desktop -- D:\my-project`.

### Windows installer — build on Windows

```bash
npm run dist:win
```

Output in `dist-desktop/`: `Arzeno-Setup-<version>.exe`, `Arzeno-<version>-portable.exe`, and the unpacked app in `win-unpacked/`.

`npm run publish:win` (and `dist:win`) prepare electron-builder's `winCodeSign` cache themselves, so the build works without
Developer Mode or an administrator terminal. Calling `electron-builder --win` directly may still fail with *"Cannot create
symbolic link: A required privilege is not held by the client"*: run the script once, or turn on **Windows Developer Mode**.

### macOS app — build on a Mac

```bash
npm run dist:mac
```

Output in `dist-desktop/`: `Arzeno-<version>-<arch>.dmg` and `.zip`, for the Mac's architecture (`arm64` on Apple silicon, `x64` on Intel). For both at once: `npx electron-builder --mac --x64 --arm64`. A `.dmg` can only be built on macOS. Signing and notarization need an Apple Developer ID (set `CSC_LINK`, `CSC_KEY_PASSWORD`, `APPLE_ID`, `APPLE_APP_SPECIFIC_PASSWORD`, `APPLE_TEAM_ID` before building).

### Linux app — on Linux, or on Windows/macOS with Docker

```bash
npm run publish:linux
```

Output in `dist-desktop/`: `Arzeno-<version>-x86_64.AppImage` and `arzeno_<version>_amd64.deb`.

On Linux it builds directly. On Windows and macOS the same command builds inside a Linux container
(`electronuserland/builder`), so **Docker Desktop must be running**; the first run downloads the image and Electron
for Linux (cached in Docker volumes afterwards). To install on a Linux machine, copy either file (on a USB stick, for example):

```bash
chmod +x Arzeno-<version>-x86_64.AppImage && ./Arzeno-<version>-x86_64.AppImage   # runs without installing
sudo apt install ./arzeno_<version>_amd64.deb                                    # installs it (Debian, Ubuntu, Mint)
```

The AppImage needs FUSE (`sudo apt install libfuse2` on Ubuntu 22.04+, `libfuse2t64` on 24.04).

### All scripts

| Script | What it does |
|---|---|
| `npm run package` | VS Code extension `.vsix` |
| `npm run build:extension` | Extension + UI bundles into `out/` |
| `npm run build:desktop` | Desktop + UI bundles into `out/` |
| `npm run desktop` | Build and start the desktop app |
| `npm run dist:win` / `dist:mac` / `dist:linux` | Desktop installers into `dist-desktop/` |
| `npm run publish:vsix` | Clean build + `.vsix` |
| `npm run publish:win` / `publish:mac` / `publish:linux` | Clean build + desktop installers (`win` on Windows, `mac` on macOS; `linux` anywhere, through Docker outside Linux) |
| `npm run publish:all` | `.vsix` + the desktop app of the current OS |
| `npm run publish:all:prod` | Type check + tests, then release: `vsce publish` to the Marketplace and `electron-builder --publish always` |
| `npm test` | Unit tests (vitest) |
| `npm run type-check` | TypeScript check |

Any `publish:*` script takes `--prod` to release instead of packaging locally, e.g. `npm run publish:vsix -- --prod`.
A release needs `VSCE_PAT` (or `npx vsce login arzeno`) for the Marketplace, and for the desktop app a `build.publish`
entry in `package.json` (e.g. `{ "provider": "github", "owner": "…", "repo": "…" }`) plus its token (`GH_TOKEN`).
Remember to raise `version` in `package.json` first: the Marketplace refuses a version it already has.

### How one codebase serves both

```
src/agent/arzeno/      the agent: loop, tools, system prompt, shell, search
src/agent/ChatController.ts   chat session: conversations, approvals, settings, skills (no VS Code API)
src/host/HostAdapter.ts       what a host must provide: dialogs, files, diff, storage, notifications
src/vscode/            VS Code host (sidebar view, chat participant, commands)
src/desktop/           Electron host (window, menu, dialogs, encrypted key storage)
src/webview/           the React UI, identical in both
```

## Configuration

Open **⋯ → Settings** in the Arzeno panel (or window). Settings are stored in `~/.arzeno/settings.json` and shared by the extension and the desktop app; API keys are kept in each app's encrypted storage (VS Code SecretStorage, or the OS keychain through Electron).

### Providers

| Field | Description |
|---|---|
| Name | Display name. |
| Type | `OpenAICompatible`, `OpenAI`, `Anthropic`, `OpenRouter` or `GoogleGemini`. |
| Base URL | API base URL, usually ending with `/v1`. |
| API key | Leave empty for local servers. |
| Model | Type it, or click **Load models**. |

- **Test connection** shows a notification with the result: connected (latency, number of models) or the reason it failed (server not running, wrong URL, rejected key).
- **Load models** works without an API key and detects each model's **context window** automatically: from `/v1/models` when the server reports it, otherwise from the server's own API (Ollama, LM Studio, llama.cpp, vLLM, LiteLLM, TGI). Models without a reported size use **Fallback context** from Runtime.

Examples: Ollama `http://localhost:11434/v1`, LM Studio `http://localhost:1234/v1`, OpenRouter `https://openrouter.ai/api/v1`.

### Runtime

Step limit, fallback context size, compaction threshold, timeout, temperature, streaming, and **auto-approve** (skips ordinary approvals; deletions and skill installs still ask).

### Permissions

Rules such as *always allow* or *always deny* a tool, optionally matched against its arguments. The first rule that matches decides. For commands, an *allow* rule must cover the whole line: `npm test*` allows `npm test -- --run`, not `npm test && rm -rf build`. A *deny* rule applies when any command in the line matches. Destructive commands (Docker removals, `terraform destroy`, `sudo`, deleting a drive…) ask every time in a red card, whatever the rules and auto-approve say; the worst ones are confirmed twice.

## Skills and agents

- A **skill** is a folder with a `SKILL.md` file (frontmatter `name` and `description`, then instructions) plus any scripts or resources. Arzeno loads a skill when your task matches it.
- An **agent** is an `*.agent.md` file with specialist instructions; it appears in the mode menu next to Agent / Ask / Plan.

Install them from **Settings → Store**:

- **From folder… / From file…** — pick a skill folder, a `SKILL.md`, an `*.agent.md`, or any folder that contains them (for example a cloned repository: every skill and agent inside is found).
- **Right-click** in the Explorer → *Arzeno: Install Skill or Agent from Disk*, or run the same command from the Command Palette.
- Choose **For me** (`~/.arzeno`, every project) or **Only this project** (`.arzeno/` in the workspace, can be committed for the team). Re-installing updates the copy.
- The catalog and skills.sh search install into `~/.arzeno`. Installed items are listed in the Store, with **Uninstall**.

## Usage

1. Open the **Arzeno** panel from the activity bar (or start the desktop app and pick a project folder).
2. Pick a mode: **Agent** (does the work), **Ask** (answers only), **Plan** (investigates, then proposes a plan to approve), or a specialist.
3. Describe the task. Type `@` to attach files; paste images or large text.
4. Follow the work in the timeline: tool calls, diffs, task list, sub-agents. Send a message while it runs to steer it; **Stop** ends the run.
5. Review the changed files at the bottom: keep them, or undo any of them.

### Advanced

These options live in `~/.arzeno/settings.json` (shared by the extension, the desktop app and the server).

#### Hooks

Run your own commands around the agent. The event arrives as JSON on the command's standard input; exit code **2** blocks (a `PreToolUse` call is refused with the command's stderr, a `Stop` sends the agent back to work with that text), any other non-zero code only shows a warning. `matcher` is a regular expression on the tool name.

```json
"hooks": {
  "PreToolUse":  [{ "matcher": "write_file|edit_file|apply_patch", "command": "node scripts/guard.js" }],
  "PostToolUse": [{ "matcher": "edit_file|write_file", "command": "npx eslint --quiet ." }],
  "Stop":        [{ "command": "npm test --silent" }],
  "UserPromptSubmit": [{ "command": "node scripts/context.js" }]
}
```

`PostToolUse` output is added to the tool result, so the agent sees lint errors right after an edit. A `Stop` hook can send the agent back at most twice per request.

#### More tools

| Tool | What it does |
|---|---|
| `apply_patch` | Several edits across files in one all-or-nothing patch. |
| `web_search` | Web search (DuckDuckGo by default). Set `"webSearch": { "provider": "searxng", "url": "https://searx.example" }`, or `brave` / `tavily` with `"apiKeyEnv": "NAME_OF_ENV_VAR"`. |
| `terminal` | A shell that stays open between calls (`cd`, variables, REPLs). |
| `worktree` | Git worktrees in `.arzeno/worktrees/<name>`, for risky or parallel changes. |
| `lsp` | Definitions, references, hover, symbols and diagnostics from a language server. TypeScript, Python, Go, Rust and C# servers are found on the PATH; others: `"lspServers": { "php": { "command": "intelephense", "args": ["--stdio"], "extensions": [".php"] } }`. |
| `goal` | A multi-turn objective: while it is active the agent keeps working (up to 6 rounds per request) until it marks it complete or blocked. |
| `schedule` | Prompts that run later, once, every N minutes or daily, while the app is open on the project. |

Tool output longer than `spillThresholdChars` (30000) is saved under the agent's temp folder and replaced by its start, its end and the file's path, so nothing is lost and the context stays small. A tool that does not end within `toolTimeoutSeconds` (600) is stopped.

#### Rewind

The **Rewind** button on one of your messages goes back to before it: the later messages are removed and the files the agent changed since then are restored.

#### Sandbox

`"sandbox": "workspace-write"` runs shell commands in bubblewrap (Linux and the Docker server): everything readable, only the project and temp folders writable. `"read-only"` allows no writes. On Windows and macOS a sandbox mode refuses to run commands (it never pretends to confine them); keep it `"off"` there. In Docker, also allow bubblewrap to start (`docker-compose.sandbox.yml`, see [self-hosting](docs/SELF_HOSTING.md)).

#### Command line

```bash
npm run build:cli
node out/server/arzeno.js run "fix the failing test" --cwd ./my-project --yes
echo "summarize the last commit" | node out/server/arzeno.js run - --mode ask
```

The answer goes to stdout and progress to stderr (`--json` prints one JSON object per event); the exit code is 1 when the run failed. Providers come from `settings.json`; API keys from `ARZENO_API_KEY` (or `ARZENO_API_KEY_<PROVIDER_ID>`). Without `--yes` only read-only actions run.

### Safety

- Edits stay inside the workspace (symlinks that point outside are refused); `.git`, `node_modules` and `.env` files are protected.
- Shell commands that only read run without asking; everything else needs approval, and commands that chain or embed other commands are always confirmed. Destructive commands (disk formatting, `rm -rf /`, piping downloads into a shell) are refused.

### Audit log

Every decision about a tool that changes something (a file edit, a command, a deletion) is appended to `approvals.jsonl`, one JSON object per line: time, who, project, conversation, tool, parameters (secrets redacted, long values cut), approved or denied, and what decided it (`user`, `auto-approve`, `rule-allow`, `rule-deny`, `session-allow`, `skip-all`). Read-only calls are not recorded. The file rolls over to `approvals.jsonl.1` at 10 MB.

- Server: `<data dir>/audit/approvals.jsonl`, with the signed-in user as the actor.
- Desktop and VS Code: `~/.arzeno/audit/approvals.jsonl`.

Read it with any text tool, for example `jq 'select(.decision=="denied")' approvals.jsonl`.

## License

Arzeno is **source-available, not open source**. It is free for **personal use only**: you may install and run it on your own devices for your own private purposes.

Copying the Software or its source code, forking or mirroring it, modifying it, redistributing it, or using it for work, for an organization, or for any commercial purpose is not allowed without a separate written license. The Software may not be used to train machine-learning models.

The Software is provided "AS IS", without warranties of any kind. See the [LICENSE](LICENSE) file for the complete terms (Arzeno Free Personal Use License).
