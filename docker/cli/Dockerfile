# syntax=docker/dockerfile:1.7

# Builds the HyperCLI agent toolchain from THIS repo's checked-out tree and
# ships only what agent images need at runtime:
# The parent agent image installs the native hyper binary separately.
#   /opt/hypercli/bin/worker.js — forked Linux host publisher exec worker
#   /opt/hypercli/sdk         — importable @hypercli.com/sdk + production deps

ARG NODE_IMAGE=docker.io/library/node:26-bookworm-slim@sha256:4a5807762790d6e489c993634938788d597859e636be4c5219f4f3690119ba2f

FROM ${NODE_IMAGE} AS builder

WORKDIR /opt/hypercli
COPY ts-sdk/package.json ts-sdk/package-lock.json ./ts-sdk/
RUN --mount=type=cache,target=/root/.npm \
    npm --prefix ts-sdk ci

COPY ts-sdk ./ts-sdk
RUN npm --prefix ts-sdk run build && \
    mkdir -p /bundle/opt/hypercli/bin && \
    cp /opt/hypercli/ts-sdk/dist/hosts/worker.js /bundle/opt/hypercli/bin/worker.js && \
    echo '{"type":"module"}' > /bundle/opt/hypercli/package.json

# Ship the real package entry points and only their production dependencies.
RUN npm --prefix /opt/hypercli/ts-sdk prune --omit=dev && \
    mkdir -p /bundle/opt/hypercli/sdk && \
    cp /opt/hypercli/ts-sdk/package.json /opt/hypercli/ts-sdk/package-lock.json /opt/hypercli/ts-sdk/README.md /bundle/opt/hypercli/sdk/ && \
    cp -a /opt/hypercli/ts-sdk/dist /opt/hypercli/ts-sdk/runtime /opt/hypercli/ts-sdk/generated /opt/hypercli/ts-sdk/node_modules /bundle/opt/hypercli/sdk/

# Resolve the package by name from a clean offline workspace and construct a
# semantic preview without changing the exact publication envelope.
RUN --network=none mkdir -p /verify-sdk/node_modules/@hypercli.com && \
    ln -s /bundle/opt/hypercli/sdk /verify-sdk/node_modules/@hypercli.com/sdk && \
    cd /verify-sdk && \
    node --input-type=module -e '\
    import assert from "node:assert/strict"; \
    import { Artifact, ReplyInteraction, ScenarioChartArtifact, assertInertHtml, htmlActions } from "@hypercli.com/sdk"; \
    const chart = new ScenarioChartArtifact({ scenarios: [{ id: "offline", label: "Offline", points: [{ x: "A", y: 4 }, { x: "B", y: -2 }] }], xLabel: "Step", yLabel: "Value", assumptions: ["Synthetic"], caveat: "Offline probe" }); \
    assert.match(assertInertHtml(chart.htmlPreview()), /<svg/); \
    assert.equal(Object.hasOwn(chart.toJSON(), "htmlPreview"), false); \
    assert.match(htmlActions(new ReplyInteraction([{ id: "yes", label: "Yes" }])), /data-action="reply"/); \
    class ThirdParty extends Artifact { htmlPreview() { return "<section><h2>Third party</h2></section>"; } } \
    assert.equal(new ThirdParty({ type: "third-party.offline" }).htmlPreview(), "<section><h2>Third party</h2></section>");'

FROM scratch AS toolchain
COPY --from=builder /bundle/opt/hypercli /opt/hypercli
COPY py-sdk/pyproject.toml py-sdk/README.md /opt/hypercli/python-src/
COPY py-sdk/hypercli /opt/hypercli/python-src/hypercli
