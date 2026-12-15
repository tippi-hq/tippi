# syntax=docker/dockerfile:1
# Dotkin sandbox base image: the root filesystem every sandbox provider boots.
# Published versions are kept forever, so pin everything that can be pinned.

FROM ghcr.io/astral-sh/uv:0.13.15@sha256:9e1afff0fa28872489c48436636abdb8b81f1a7cb4ad2052e73cb28b834f0027 AS uv

FROM node:24.24.0-trixie-slim@sha256:dba4ec110a0d6a2f5c030319586a231e634325e344b80577e25f9cbf303aa6f7

ARG VERSION=dev
LABEL org.opencontainers.image.source="https://github.com/sparq-ai/dotkin" \
      org.opencontainers.image.version="${VERSION}" \
      org.opencontainers.image.licenses="Apache-2.0" \
      org.opencontainers.image.description="Dotkin sandbox base image"

RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      build-essential ca-certificates chromium curl git jq python3 ripgrep sudo unzip \
      fonts-liberation fonts-noto-cjk fonts-noto-color-emoji \
 && rm -rf /var/lib/apt/lists/*

COPY --from=uv /uv /uvx /usr/local/bin/

# The node image's user already holds uid 1000; replace it with ours.
# sudo is limited to apt to state intent; the sandbox, not sudo, is the security boundary.
RUN userdel --remove node \
 && useradd --create-home --uid 1000 --shell /bin/bash agent \
 && echo 'agent ALL=(root) NOPASSWD: /usr/bin/apt-get, /usr/bin/apt' > /etc/sudoers.d/agent \
 && chmod 0440 /etc/sudoers.d/agent \
 && install -d -o agent -g agent /workspace \
 && corepack enable pnpm

WORKDIR /opt/dotkin/browser
COPY browser/package.json browser/pnpm-lock.yaml ./
RUN COREPACK_HOME=/tmp/corepack corepack pnpm install --frozen-lockfile --prod --store-dir /tmp/pnpm-store \
 && rm -rf /tmp/corepack /tmp/pnpm-store
COPY --chmod=755 browser/dotkin-browser.js ./
RUN install -d /opt/dotkin/bin \
 && ln -s /opt/dotkin/browser/dotkin-browser.js /opt/dotkin/bin/dotkin-browser

ENV PATH=/opt/dotkin/bin:$PATH \
    COREPACK_ENABLE_DOWNLOAD_PROMPT=0

USER agent
RUN corepack install --global pnpm@10.30.3
WORKDIR /workspace

# No guest daemon: the engine drives the sandbox through exec, so the main process only idles.
ENTRYPOINT []
CMD ["sleep", "infinity"]
