# syntax=docker/dockerfile:1.7

ARG HYPERCLI_AGENT_BASE_IMAGE=hypercli-agent-base:local
FROM ${HYPERCLI_AGENT_BASE_IMAGE}

ARG TARGETARCH
ARG CLAUDE_CODE_VERSION=2.1.328
ARG HYPER_RUNTIME_HOME=/home/node/.claude
ENV HYPER_RUNTIME_HOME=${HYPER_RUNTIME_HOME}

USER root
COPY --chmod=0755 claude/entrypoint.sh /opt/hypercli/bin/claude-entrypoint
COPY --chmod=0755 claude/runtime-auth.sh /usr/local/bin/hypercli-claude-auth
# SHA-256 from the release's manifest.json (glibc targets).
RUN set -eu; \
    case "$TARGETARCH" in \
      amd64) platform=linux-x64; sha=a982d38030b97e750848add2cbb2df6d9a70d5544a22ca9b216a349ba25865e8 ;; \
      arm64) platform=linux-arm64; sha=307f8bada27b37db7553fac75e86004e3dbff5a931ffc611b54fe710ce1eb521 ;; \
      *) echo "Unsupported Claude architecture: $TARGETARCH" >&2; exit 1 ;; \
    esac; \
    cd /opt/hypercli/bin && \
    curl -fsSL --retry 5 -o claude \
      "https://downloads.claude.ai/claude-code-releases/${CLAUDE_CODE_VERSION}/${platform}/claude" && \
    echo "$sha  claude" | sha256sum -c - && \
    chmod 0755 claude && \
    ln -s hypercli-claude-auth /usr/local/bin/hypercli-runtime-auth && \
    HOME=/root ./claude --version && \
    printf '%s\n' claude-code > /opt/hypercli/share/runtime/runtime

LABEL org.opencontainers.image.title="HyperCLI Claude Code Agent" \
      org.hypercli.coding_workspace="/home/node" \
      org.hypercli.coding_runtime="claude-code" \
      org.hypercli.coding_runtime_version="${CLAUDE_CODE_VERSION}"

ENV HYPER_ACP_AGENT_COMMAND=/opt/hypercli/bin/claude \
    HYPER_ACP_AGENT_ARGS=

USER node
ENTRYPOINT ["/usr/bin/tini", "--", "/opt/hypercli/bin/claude-entrypoint"]
CMD ["/usr/local/bin/hyper-acp"]
