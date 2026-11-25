FROM golang:1.26-bookworm AS go
FROM rust:1.100-bookworm AS rust
FROM eclipse-temurin:21-jdk AS java
FROM ghcr.io/astral-sh/uv:0.13.7 AS uv

FROM node:24-bookworm

RUN apt-get update \
  && apt-get install -y --no-install-recommends \
    build-essential pkg-config libssl-dev ca-certificates curl wget unzip zip xz-utils file procps less \
    ripgrep jq sqlite3 python3-pip python3-venv python3-dev maven \
  && rm -rf /var/lib/apt/lists/*

COPY --from=go /usr/local/go /usr/local/go
COPY --from=rust /usr/local/cargo /usr/local/cargo
COPY --from=rust /usr/local/rustup /usr/local/rustup
COPY --from=java /opt/java/openjdk /opt/java/openjdk
COPY --from=uv /uv /uvx /usr/local/bin/

ENV RUSTUP_HOME=/usr/local/rustup JAVA_HOME=/opt/java/openjdk \
  PATH=/cache/cargo/bin:/usr/local/cargo/bin:/usr/local/go/bin:/opt/java/openjdk/bin:/cache/go/bin:$PATH \
  CARGO_HOME=/cache/cargo GOPATH=/cache/go GOCACHE=/cache/go-build GOFLAGS=-modcacherw \
  npm_config_cache=/cache/npm npm_config_store_dir=/cache/pnpm YARN_CACHE_FOLDER=/cache/yarn \
  PIP_CACHE_DIR=/cache/pip UV_CACHE_DIR=/cache/uv MAVEN_OPTS=-Dmaven.repo.local=/cache/m2 GRADLE_USER_HOME=/cache/gradle \
  IS_SANDBOX=1

ARG PI_VERSION
ARG CLAUDE_CODE_VERSION
RUN mkdir -m 1777 -p /cache /tmp/home \
  && npm install -g pnpm@10 "@mariozechner/pi-coding-agent@${PI_VERSION}" "@anthropic-ai/claude-code@${CLAUDE_CODE_VERSION}" \
  && node /usr/local/lib/node_modules/@anthropic-ai/claude-code/install.cjs \
  && npm cache clean --force && rm -rf /cache/* \
  && go version && rustc --version && cargo --version && java -version && mvn -v && python3 --version && uv --version && node --version && pnpm --version && yarn --version && pi --version && claude --version

ENV HOME=/tmp/home BUN_INSTALL_CACHE_DIR=/cache/bun electron_config_cache=/cache/electron PLAYWRIGHT_BROWSERS_PATH=/cache/playwright
WORKDIR /workspace
