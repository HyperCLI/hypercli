ARG HERMES_BASE_IMAGE=nousresearch/hermes-agent:v1.0.1@sha256:46cb0bc70cdcbacd875b6594c28bc57c71b802fb8858742f2661cdc2405268d2
ARG HYPERCLI_REF=main
ARG HYPERCLI_SHA
ARG HYPERCLI_AGENT_BASE_IMAGE=hypercli-agent-base:local

FROM ${HERMES_BASE_IMAGE} AS upstream-hermes

FROM ${HYPERCLI_AGENT_BASE_IMAGE}

ARG HERMES_BASE_IMAGE
ARG HYPERCLI_AGENT_BASE_IMAGE

USER root

# Upstream v1.0.1 is a self-contained install under /opt/hermes: the sealed
# .venv (its interpreters live in the pm tool store inside this same tree),
# the s6 supervision shebang tree, and docker/{main-wrapper,hermes-exec-shim,
# entrypoint-dispatch}.sh. Copy it wholesale instead of rebuilding the venv
# against this base image's system python: the image only augments the
# upstream environment (mem0 deps and the catalog plugin below), and every
# interpreter path the venv and stage2 hook use stays intact inside the tree.
COPY --from=upstream-hermes /opt/hermes /opt/hermes
COPY --from=upstream-hermes /init /init
COPY --from=upstream-hermes /command /command
COPY --from=upstream-hermes /package /package
COPY --from=upstream-hermes /etc/s6-overlay /etc/s6-overlay
COPY --from=upstream-hermes /etc/cont-init.d /etc/cont-init.d
# /etc/hermes carries the build-uid stamp the stage2 boot hook re-owns from
# and the resolved pinned-Chromium path hermes_cli/browser_runtime.py reads.
COPY --from=upstream-hermes /etc/hermes /etc/hermes

# hyper-acp comes from hypercli-agent-base (/usr/local/bin/hyper-acp symlink).
RUN groupadd -g 10000 hermes \
    && useradd -u 10000 -g 10000 -d /home/hermes -s /bin/sh hermes \
    && printf '%s\n' 'hermes ALL=(ALL) NOPASSWD:ALL' > /etc/sudoers.d/90-hermes-nopasswd \
    && chmod 0440 /etc/sudoers.d/90-hermes-nopasswd \
    && cd /opt/hermes \
    # The sealed upstream venv resolves bin/python through an absolute
    # /usr/local/bin/python3 link, which upstream points at the
    # pm-provisioned interpreter under /opt/hermes/tools. Recreate exactly
    # that one link (the base image provides its own node/npm stack, so
    # node/npm/npx links stay the base's versions); the venv interpreters
    # and the s6 stage2 hook then resolve python through it.
    && python3 -c 'from pathlib import Path; from pm import installed_package; path = Path("/usr/local/bin/python3"); assert not path.exists(); path.symlink_to(installed_package("python").binary)' \
    && test -x /usr/local/bin/python3 \
    && hyper --help >/dev/null \
    && hyper-acp --help >/dev/null \
    && test -x /opt/hermes/.venv/bin/hermes-acp \
    && /opt/hermes/.venv/bin/python -c "import acp_adapter.entry"

# mem0 left the Hermes core tree (it is maintained by mem0ai and ships as
# plugin-catalog entry "mem0"). Bake exactly the catalog's reviewed pin --
# repo, full commit SHA and subdir from upstream's plugin-catalog/mem0.yaml at
# v1.0.1 -- into the bundled providers directory the Hermes memory discovery
# walks first (bundled wins on the "mem0" name, image-owned and offline): the
# hosted runtime never depends on a runtime catalog install or GitHub
# egress. Install breaks when its dependency declarations move, not when a
# needle in some future file changes.
ARG MEM0_PLUGIN_REPO=https://github.com/mem0ai/mem0.git
ARG MEM0_PLUGIN_SHA=43849c6e9d4d773b83a8144b6373aedc67241a5d
ARG MEM0_PLUGIN_SUBDIR=integrations/hermes-plugin-mem0
RUN set -eux; \
    plugin_tmp="$(mktemp -d)"; \
    git init "${plugin_tmp}"; \
    git -C "${plugin_tmp}" remote add origin "${MEM0_PLUGIN_REPO}"; \
    git -C "${plugin_tmp}" fetch --depth 1 origin "${MEM0_PLUGIN_SHA}"; \
    test "$(git -C "${plugin_tmp}" rev-parse FETCH_HEAD)" = "${MEM0_PLUGIN_SHA}"; \
    git -C "${plugin_tmp}" checkout --detach FETCH_HEAD; \
    plugin_dir="/opt/hermes/plugins/memory/mem0"; \
    mkdir -p "${plugin_dir}"; \
    cp -a "${plugin_tmp}/${MEM0_PLUGIN_SUBDIR}/." "${plugin_dir}/"; \
    rm -rf "${plugin_tmp}" "${plugin_dir}/tests" "${plugin_dir}/.gitignore"

# Python dependencies of the pinned mem0 plugin, baked into the sealed
# upstream venv: its pyproject declares mem0ai>=2.0.10,<3 and httpx>=0.27,<1,
# plus the qdrant extra qdrant-client>=1.9,<2 for the OSS vector store this
# image seeds. uv is the pinned binary from the pm tool store inside
# /opt/hermes (upstream v1.0.1 no longer installs /usr/local/bin/uv); no venv
# rebuild (the upstream environment stays the sealed authority).
RUN set -eux; \
    cd /opt/hermes; \
    uv_bin="$(python3 -c 'from pm import uv_launcher; print(uv_launcher("uv"))')"; \
    test -n "${uv_bin}" && test -x "${uv_bin}"; \
    UV_NO_CONFIG=1 "${uv_bin}" pip install \
      --python /opt/hermes/.venv/bin/python \
      "mem0ai>=2.0.10,<3" \
      "httpx>=0.27,<1" \
      "qdrant-client>=1.9,<2" \
    && /opt/hermes/.venv/bin/python -c "import mem0, qdrant_client; from plugins.memory.mem0 import Mem0MemoryProvider"

COPY --chmod=0755 patch_hermes_acp_failed_turn.py /tmp/hermes-patches/patch_hermes_acp_failed_turn.py
# Failed-turn deliveries: apply the patch at build time, prove the server
# compiles against it, then drop the patch payload from the image (openclaw
# patch-payload precedent).
RUN /tmp/hermes-patches/patch_hermes_acp_failed_turn.py \
    && /opt/hermes/.venv/bin/python -c "import ast; ast.parse(open('/opt/hermes/acp_adapter/server.py').read())" \
    && rm -rf /tmp/hermes-patches

COPY --chmod=0644 config.yaml /opt/hypercli-hermes/config.yaml
COPY --chmod=0644 mem0.json /opt/hypercli-hermes/mem0.json
COPY --chmod=0755 entrypoint.sh /opt/hypercli-hermes/entrypoint.sh
COPY --chmod=0755 init.sh /opt/hypercli-hermes/init.sh
COPY --chmod=0755 configure_mem0.py /opt/hypercli-hermes/configure_mem0.py
COPY --chmod=0755 config.py /opt/hypercli-hermes/config.py
COPY --chmod=0755 env.py /opt/hypercli-hermes/env.py
COPY --chmod=0755 models.py /opt/hypercli-hermes/models.py

RUN usermod -d /home/hermes hermes \
    && mkdir -p /home/hermes/.hermes /home/hermes/shared /tmp/hermes-runtime \
    && chmod 0700 /tmp/hermes-runtime \
    && sed -i \
      -e 's#export HOME=/opt/data#export HOME=/home/hermes#g' \
      -e 's#cd /opt/data#cd /home/hermes#g' \
      /opt/hermes/docker/main-wrapper.sh \
      /opt/hermes/docker/hermes-exec-shim.sh \
      /opt/hermes/docker/s6-rc.d/dashboard/run \
      /opt/hermes/hermes_cli/service_manager.py \
    && sed -i \
      -e 's#export HOME=/opt/data#export HOME=/home/hermes#g' \
      /opt/hermes/bin/hermes \
    && chown -R hermes:hermes /home/hermes

ARG HYPERCLI_REF
ARG HYPERCLI_SHA
# Image-owned model defaults: CI (agents-ci.yml AGENT_HYPER_MODELS /
# AGENT_HYPER_EMBEDDING_MODELS) and pulumi/pulumi-docker pass these build args;
# the values live there, not in this Dockerfile. Launch-time env still wins.
ARG HYPER_MODELS
ARG HYPER_EMBEDDING_MODELS
ENV HYPERCLI_REF=${HYPERCLI_REF}
ENV HYPERCLI_SHA=${HYPERCLI_SHA}
ENV HYPER_MODELS=${HYPER_MODELS}
ENV HYPER_EMBEDDING_MODELS=${HYPER_EMBEDDING_MODELS}

ENV HOME=/home/hermes
ENV HERMES_HOME=/home/hermes/.hermes
ENV HERMES_WRITE_SAFE_ROOT=/home/hermes
ENV HYPER_WORKSPACES_DIR=/home/hermes/shared
# Container-scoped XDG runtime the upstream s6 boot (dashboard/webapp) seeds
# and chowns; profiled under /tmp so it survives no volume mount.
ENV XDG_RUNTIME_DIR=/tmp/hermes-runtime
ENV NO_PROXY=localhost,127.0.0.1,host.docker.internal
ENV no_proxy=localhost,127.0.0.1,host.docker.internal
ENV HYPER_DESKTOP_ENABLED=0
ENV HYPER_DESKTOP_PORT=3000
ENV HYPER_DESKTOP_GEOMETRY=1280x800x24
ENV DISPLAY=:99
ENV HERMES_CRON_ENABLED=
# The pinned mem0 plugin forwards turns to its configured OSS backend; the
# mem0ai library ships anonymous PostHog telemetry that stays on unless this
# flag is set, and outbound opt-out telemetry is not a default here.
ENV MEM0_TELEMETRY=false
# Hyper-acp composes mcpServers host-side and marks its children itself;
# upstream Hermes no longer reads the legacy ACP-MCP skip knob, so no ENV
# ships it.
ENV HYPER_ACP_AGENT_COMMAND=/opt/hermes/.venv/bin/hermes-acp
ENV PATH=/opt/hermes/bin:/opt/hermes/.venv/bin:/home/hermes/.local/bin:/usr/local/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
WORKDIR /home/hermes

EXPOSE 3000

# Keep the wrapper as PID 1 only long enough to seed missing default config,
# then exec the upstream dispatcher so s6-overlay retains its native lifecycle.
ENTRYPOINT ["/opt/hypercli-hermes/entrypoint.sh"]
CMD ["/usr/local/bin/hyper-acp"]
