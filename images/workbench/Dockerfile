FROM golang:1.26-bookworm AS go

FROM node:24-bookworm

COPY --from=go /usr/local/go /usr/local/go
ENV PATH=/usr/local/go/bin:$PATH GOPATH=/tmp/go GOCACHE=/tmp/go-cache GOFLAGS=-modcacherw

RUN apt-get update \
  && apt-get install -y --no-install-recommends ripgrep jq python3-pip python3-venv \
  && rm -rf /var/lib/apt/lists/*

ARG PI_VERSION
ARG CLAUDE_CODE_VERSION
RUN npm install -g "@mariozechner/pi-coding-agent@${PI_VERSION}" "@anthropic-ai/claude-code@${CLAUDE_CODE_VERSION}" \
  && node /usr/local/lib/node_modules/@anthropic-ai/claude-code/install.cjs \
  && npm cache clean --force \
  && pi --version && claude --version

ENV HOME=/tmp/home
RUN mkdir -m 1777 -p /tmp/home
WORKDIR /workspace
