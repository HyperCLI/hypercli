# syntax=docker/dockerfile:1.7

ARG HYPERCLI_AGENT_BASE_IMAGE=hypercli-agent-base:local
FROM ${HYPERCLI_AGENT_BASE_IMAGE}

ARG TARGETARCH
ARG CODEX_VERSION=0.175.0
ARG HYPER_RUNTIME_HOME=/home/node/.codex
ENV HYPER_RUNTIME_HOME=${HYPER_RUNTIME_HOME}

USER root
COPY --chmod=0755 codex/entrypoint.sh /opt/hypercli/bin/codex-entrypoint
COPY --chmod=0755 codex/runtime-auth.sh /usr/local/bin/hypercli-codex-auth
# SHA-256 from OpenAI's GitHub release asset digests.
RUN set -eu; \
    case "$TARGETARCH" in \
      amd64) arch=x86_64; sha=9ed2110b4f0a2792faa7ee5a6bec2c56c14204470affbdef0f03c4c184299c42 ;; \
      arm64) arch=aarch64; sha=c0a23098ae235cb4336e04fe86a19dc0ffc81bcbcc07f7c1cc5e39dc88e11bad ;; \
      *) echo "Unsupported Codex architecture: $TARGETARCH" >&2; exit 1 ;; \
    esac; \
    asset="codex-${arch}-unknown-linux-musl"; \
    cd /opt/hypercli/bin && \
    curl -fsSL --retry 5 -o codex.tar.gz \
      "https://github.com/openai/codex/releases/download/rust-v${CODEX_VERSION}/${asset}.tar.gz" && \
    echo "$sha  codex.tar.gz" | sha256sum -c - && \
    tar -xOzf codex.tar.gz "$asset" > codex && \
    rm codex.tar.gz && chmod 0755 codex && \
    ln -s hypercli-codex-auth /usr/local/bin/hypercli-runtime-auth && \
    HOME=/root ./codex --version && \
    printf '%s\n' codex > /opt/hypercli/share/runtime/runtime

LABEL org.opencontainers.image.title="HyperCLI Codex Agent" \
      org.hypercli.coding_workspace="/home/node" \
      org.hypercli.coding_runtime="codex" \
      org.hypercli.coding_runtime_version="${CODEX_VERSION}"

ENV NO_BROWSER=1 \
    HYPER_ACP_AGENT_COMMAND=/opt/hypercli/bin/codex \
    HYPER_ACP_AGENT_ARGS=

USER node
ENTRYPOINT ["/usr/bin/tini", "--", "/opt/hypercli/bin/codex-entrypoint"]
CMD ["/usr/local/bin/hyper-acp"]
