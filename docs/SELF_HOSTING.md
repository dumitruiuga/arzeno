# Arzeno on a server or NAS

Arzeno can run in a Docker container on a Linux server or NAS and be used from any browser (PC, phone). It is the
same agent and chat as the desktop app; projects are folders in one directory on the server. Design and roadmap:
[SELF_HOSTING_PLAN.md](SELF_HOSTING_PLAN.md).

> **Security first.** Whoever signs in can make the agent run commands on that machine. Expose Arzeno only over
> HTTPS, preferably only inside a VPN (Tailscale, WireGuard), and keep your password strong.

## Start

```sh
git clone https://github.com/dumitruiuga/arzeno.git arzeno && cd arzeno
mkdir -p projects
# Edit docker-compose.yml: PUID/PGID (id -u / id -g of the owner of your project files), ARZENO_PUBLIC_URL, volumes.
docker compose up -d --build
docker logs arzeno            # shows the one-time password
```

Open the address, enter the one-time password from the log, then choose your user name and password. The one-time
password stops working once the account exists; until then, every restart prints a new one. Only its hash is stored.

## What runs where

| Path in the container | What | Who can read it |
|---|---|---|
| `/projects` | the projects root: each subfolder is a project; the agent cannot leave it | server, agent (`PUID`) |
| `/data` | account, sessions, settings, conversations, encrypted API keys, logs | server only (`0700`) |
| `/agent-home` | the agent's HOME: browser profile, caches, scratch files | agent |

The server runs as root inside the container with a reduced set of capabilities; the shell commands, MCP servers,
ripgrep, git and Chromium it starts for the agent run as `PUID:PGID`, which cannot read `/data`.

## HTTPS and reverse proxy

Sign-in cookies are `Secure`, so browsers only keep them over HTTPS (or on `localhost`). Put a reverse proxy in front:

```
# Caddy (gets a certificate by itself)
arzeno.example.com {
  reverse_proxy 127.0.0.1:8765
}
```

nginx needs the WebSocket headers and a long read timeout:

```
location / {
  proxy_pass http://127.0.0.1:8765;
  proxy_http_version 1.1;
  proxy_set_header Upgrade $http_upgrade;
  proxy_set_header Connection "upgrade";
  proxy_set_header Host $host;
  proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
  proxy_set_header X-Forwarded-Proto $scheme;
  proxy_read_timeout 3600s;
  client_max_body_size 100m;
}
```

Set `ARZENO_PUBLIC_URL` to the address you open (it is the only Origin accepted for changes and WebSockets) and
`ARZENO_TRUST_PROXY=1`. On a Synology or QNAP reverse proxy, add the WebSocket headers in the custom headers section.

Plain HTTP on a trusted LAN only: `ARZENO_ALLOW_INSECURE_HTTP=1` and publish the port as `"8765:8765"`.

## Models

A model server on the same machine (llama.cpp, Ollama, LM Studio) is reachable from the container as
`http://host.docker.internal:<port>/v1`. API keys of hosted providers are stored encrypted in `/data/secrets.enc.json`.
To keep the encryption key off the data volume, create a Docker secret and set `ARZENO_SECRET_KEY_FILE` (see the
commented lines in `docker-compose.yml`).

## Private repositories

To clone a private repository, tick "Private repository: access token" in the new-project form and paste a token
(for GitHub, a fine-grained personal access token with *Contents: read and write*, limited to the repositories the
agent should use). It is saved for that host in the agent's `~/.git-credentials` (git's store helper), so the agent
can also pull and push from its shell. The page lists saved hosts under "Git access" and can remove them; tokens are
never sent back to the browser. The agent's user can read the token by design: keep its scope small.

## Maintenance

```sh
docker exec arzeno arzeno-server reset-password   # forgot the password: removes the account
docker exec arzeno arzeno-server rotate-keys      # sign every device out
docker restart arzeno                             # needed after either command
```

Sessions last 30 days on devices where "keep me signed in" is checked (`ARZENO_SESSION_DAYS`), 12 hours otherwise.
"Sign out everywhere" and a password change end every session at once.

## Building and testing projects, and Docker for the agent

The image has a C toolchain (`gcc`, `make`, `pkg-config`, `libssl-dev`), Python 3 and the Docker client, so the agent
can build Rust, Python and Node projects with native parts. It runs as an ordinary user and cannot `apt install`;
tools like `cargo` it installs in its own home (`/agent-home`).
For .NET it can install the SDK into `/agent-home` (`curl -fsSL https://dot.net/v1/dotnet-install.sh | bash -s -- --channel 8.0 --install-dir /agent-home/dotnet`); the ICU library .NET needs is already in the image.

To let the agent run Docker too (build images, `docker compose`), add the socket with the override file:

```bash
DOCKER_GID=$(getent group docker | cut -d: -f3) docker compose -f docker-compose.yml -f docker-compose.docker.yml up -d
```

**The Docker socket is root on the host.** The agent can start a privileged container, read every volume (including
`arzeno-data` with the API keys) and reach the host. Enable it only on a server you trust. In a `docker run -v` the agent
starts, the left side is a path on the host, not inside the Arzeno container.

The `"sandbox"` setting (agent commands confined with bubblewrap, already in the image) needs one more override, because
Docker's default seccomp profile blocks the namespaces bubblewrap creates:

```bash
docker compose -f docker-compose.yml -f docker-compose.sandbox.yml up -d
```

It turns that filter off for the whole container, so leave it out unless you use the sandbox.

## VS Code in the browser (optional)

`docker compose --profile vscode up -d` starts code-server on port 8766 with the same projects folder and its own
password (`HASHED_PASSWORD` in `code-server.env`). Put it behind the reverse proxy on its own host name.

## Environment variables

| Variable | Default | |
|---|---|---|
| `ARZENO_PROJECTS_ROOT` | `/projects` | the only folder the agent can reach |
| `ARZENO_DATA_DIR` | `/data` | server data |
| `ARZENO_AGENT_HOME`, `ARZENO_AGENT_TEMP` | `/agent-home`, `/agent-home/tmp` | the agent's HOME and scratch folder |
| `ARZENO_PORT`, `ARZENO_HOST` | `8765`, `0.0.0.0` | |
| `ARZENO_PUBLIC_URL` | — | e.g. `https://arzeno.example.com` |
| `ARZENO_TRUST_PROXY` | off | trust `X-Forwarded-For` / `X-Forwarded-Proto` |
| `ARZENO_ALLOW_INSECURE_HTTP` | off | allow sign-in over plain HTTP |
| `ARZENO_SECRET_KEY_FILE` | — | key that encrypts API keys |
| `ARZENO_ACCESS_TOKEN_MINUTES`, `ARZENO_SESSION_DAYS` | `15`, `30` | |
| `PUID`, `PGID` | `1000` | user and group of the agent and of new project files |
| `ARZENO_BROWSER_ARGS` | `--no-sandbox --disable-dev-shm-usage --disable-gpu` | extra Chromium flags |

## Not there yet

The built-in file tree and editor, and watching the agent's browser live, come in the next phases. Until then the
agent's browser runs headless and its screenshots appear in the chat.
