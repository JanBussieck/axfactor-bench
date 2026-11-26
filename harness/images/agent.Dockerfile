# Sandbox the agent runs in. Pinned so that every run in a round uses the same image.
# The image hash is recorded on every run.
FROM node:22.12-bookworm

ARG CLAUDE_CODE_VERSION=2.1.322
ARG PNPM_VERSION=10.32.1

RUN apt-get update \
 && apt-get install -y --no-install-recommends git python3 python3-pip python3-venv ca-certificates curl jq ripgrep \
 && rm -rf /var/lib/apt/lists/*

RUN npm install -g "pnpm@${PNPM_VERSION}" "@anthropic-ai/claude-code@${CLAUDE_CODE_VERSION}" \
 && npm cache clean --force

# Cold start: no agent memory, no rules files, no telemetry.
ENV DISABLE_TELEMETRY=1 \
    DISABLE_ERROR_REPORTING=1 \
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1 \
    DISABLE_AUTOUPDATER=1 \
    CI=1

COPY entrypoint.sh /usr/local/bin/ax-entrypoint
RUN chmod +x /usr/local/bin/ax-entrypoint

WORKDIR /work
ENTRYPOINT ["/usr/local/bin/ax-entrypoint"]
