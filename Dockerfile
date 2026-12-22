# Arzeno self-hosted server: the agent and its UI, used from a browser.
# Build:  docker build -t arzeno-server .
# Run:    see docker-compose.yml and docs/SELF_HOSTING.md

# Always runs on the machine doing the build (not emulated for arm64): the bundles are plain JavaScript with no native
# addons, so one build serves every architecture, and npm ci and webpack do not crawl under QEMU.
FROM --platform=$BUILDPLATFORM node:22-bookworm-slim AS build
WORKDIR /src
# Electron is a dev dependency of the desktop app; the server build does not need its binary.
ENV ELECTRON_SKIP_BINARY_DOWNLOAD=1
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY . .
RUN npx webpack --mode production --config-name server --config-name web-ui
# Belt and braces: no source map may reach the image, whatever the build config says.
RUN find out -name '*.map' -delete

FROM node:22-bookworm-slim
RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      tini ca-certificates bash git openssh-client ripgrep curl procps bubblewrap \
      chromium fonts-liberation fonts-noto-color-emoji \
 && rm -rf /var/lib/apt/lists/* \
 && git config --system --add safe.directory '*'
# Toolchain for projects the agent builds (cargo, pip and npm packages with native parts) and the Docker client.
# The client does nothing until a Docker socket is mounted (see docs/SELF_HOSTING.md).
RUN apt-get update \
 && apt-get install -y --no-install-recommends build-essential pkg-config libssl-dev cmake python3 python3-dev python3-pip python3-venv \
      unzip zip wget file jq strace sqlite3 iputils-ping dnsutils libicu72 \
 && install -m 0755 -d /etc/apt/keyrings \
 && curl -fsSL https://download.docker.com/linux/debian/gpg -o /etc/apt/keyrings/docker.asc \
 && echo "deb [signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/debian bookworm stable" > /etc/apt/sources.list.d/docker.list \
 && apt-get update \
 && apt-get install -y --no-install-recommends docker-ce-cli docker-compose-plugin docker-buildx-plugin \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /app
# The bundles carry their dependencies: no node_modules at runtime.
COPY --from=build /src/out/server ./out/server
COPY --from=build /src/out/web ./out/web
COPY docker/entrypoint.sh /usr/local/bin/arzeno-entrypoint
COPY docker/arzeno-server /usr/local/bin/arzeno-server
RUN sed -i 's/\r$//' /usr/local/bin/arzeno-entrypoint /usr/local/bin/arzeno-server \
 && chmod 755 /usr/local/bin/arzeno-entrypoint /usr/local/bin/arzeno-server

ENV NODE_ENV=production \
    HOME=/data/home \
    ARZENO_PROJECTS_ROOT=/projects \
    ARZENO_DATA_DIR=/data \
    ARZENO_AGENT_HOME=/agent-home \
    ARZENO_AGENT_TEMP=/agent-home/tmp \
    ARZENO_PORT=8765 \
    ARZENO_BROWSER=/usr/bin/chromium \
    ARZENO_BROWSER_HEADLESS=1 \
    ARZENO_BROWSER_PROFILE=/agent-home/browser-profile \
    ARZENO_BROWSER_ARGS="--no-sandbox --disable-dev-shm-usage --disable-gpu"

VOLUME ["/projects", "/data", "/agent-home"]
EXPOSE 8765
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s \
  CMD node -e "fetch('http://127.0.0.1:8765/healthz').then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"
ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/arzeno-entrypoint"]
