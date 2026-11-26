# Clean container that runs the hidden tests against a frozen workspace.
# It never runs an agent. Test dependencies are baked in here, not installed by tasks.
FROM node:22.12-bookworm-slim

ARG PNPM_VERSION=10.32.1

RUN apt-get update \
 && apt-get install -y --no-install-recommends python3 python3-pip qpdf ca-certificates \
 && rm -rf /var/lib/apt/lists/* \
 && pip3 install --no-cache-dir --break-system-packages "pypdf==5.1.0" \
 && npm install -g "pnpm@${PNPM_VERSION}" && npm cache clean --force

ENV CI=1
WORKDIR /workspace
