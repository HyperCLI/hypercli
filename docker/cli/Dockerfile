# syntax=docker/dockerfile:1.7

# Builds the HyperCLI agent toolchain from THIS repo's checked-out tree and
# ships only what agent images need at runtime:
#   /opt/hypercli/bin/hyper   — ts-cli bundled+minified into a single file
#                               (esbuild; ts-sdk inlined)
#   /opt/hypercli/bin/worker.js — forked Linux host publisher exec worker
#   /opt/hypercli/lib/cli-skills — JSON used only for explicit export/install
#   /opt/hypercli/sdk         — importable @hypercli.com/sdk + production deps

ARG NODE_IMAGE=docker.io/library/node:26-bookworm-slim@sha256:4a5807762790d6e489c993634938788d597859e636be4c5219f4f3690119ba2f

FROM ${NODE_IMAGE} AS builder

WORKDIR /opt/hypercli
COPY ts-sdk/package.json ts-sdk/package-lock.json ./ts-sdk/
COPY ts-cli/package.json ts-cli/package-lock.json ./ts-cli/
RUN --mount=type=cache,target=/root/.npm \
    npm --prefix ts-sdk ci && \
    npm --prefix ts-cli ci

COPY ts-sdk ./ts-sdk
COPY ts-cli ./ts-cli

RUN --mount=type=cache,target=/root/.npm \
    npm --prefix ts-sdk run build && \
    npm --prefix ts-cli run build && \
    node /opt/hypercli/ts-cli/dist/index.js --help >/dev/null

# Bundle to a single minified entrypoint. The banner supplies `require` for
# bundled CJS deps (ws) in the ESM output.
RUN --mount=type=cache,target=/root/.npm \
    npx -y esbuild /opt/hypercli/ts-cli/dist/index.js \
      --bundle --minify --platform=node --target=node24 --format=esm \
      '--banner:js=import { createRequire } from "node:module"; const require = createRequire(import.meta.url);' \
      '--define:HYPERCLI_SKILLS_RELATIVE_PATH="../lib/cli-skills/"' \
      --outfile=/bundle/opt/hypercli/bin/hyper && \
    chmod 0755 /bundle/opt/hypercli/bin/hyper && \
    cp /opt/hypercli/ts-sdk/dist/hosts/worker.js /bundle/opt/hypercli/bin/worker.js && \
    cp /opt/hypercli/ts-cli/package.json /bundle/opt/hypercli/package.json && \
    mkdir -p /bundle/opt/hypercli/lib/cli-skills && \
    cp /opt/hypercli/ts-cli/skills/*.json /bundle/opt/hypercli/lib/cli-skills/ && \
    node /bundle/opt/hypercli/bin/hyper --help >/dev/null

# Ship the real package entry points and only their production dependencies.
# The CLI bundle alone is not resolvable as @hypercli.com/sdk by agent code.
RUN npm --prefix /opt/hypercli/ts-sdk prune --omit=dev && \
    mkdir -p /bundle/opt/hypercli/sdk && \
    cp /opt/hypercli/ts-sdk/package.json /opt/hypercli/ts-sdk/package-lock.json /opt/hypercli/ts-sdk/README.md /bundle/opt/hypercli/sdk/ && \
    cp -a /opt/hypercli/ts-sdk/dist /opt/hypercli/ts-sdk/runtime /opt/hypercli/ts-sdk/generated /opt/hypercli/ts-sdk/node_modules /bundle/opt/hypercli/sdk/

# Exercise the shipped single-file layout, not the unbundled builder CLI.
RUN --network=none node --input-type=module -e '\
    import assert from "node:assert/strict"; \
    import { execFileSync } from "node:child_process"; \
    import { readFileSync } from "node:fs"; \
    const root = "/bundle/opt/hypercli"; \
    const cli = (...args) => execFileSync(process.execPath, [`${root}/bin/hyper`, ...args], { encoding: "utf8" }); \
    const expected = JSON.parse(readFileSync(`${root}/lib/cli-skills/index.json`)).skills.map(s => s.name); \
    assert.ok(expected.length > 0); \
    cli("skills", "export", "/verify-skills"); \
    for (const name of expected) { \
      const record = JSON.parse(readFileSync(`${root}/lib/cli-skills/${name}.json`, "utf8")); \
      const body = record.markdown; \
      const exported = readFileSync(`/verify-skills/${name}/SKILL.md`, "utf8"); \
      const stripFrontmatter = (text) => text.replace(/\r\n/g, "\n").replace(/^---\n[\s\S]*?\n---\n/, "").replace(/^\n+/, "").replace(/\s+$/, ""); \
      assert.equal(stripFrontmatter(exported), stripFrontmatter(body), `${name}: exported body must match the bundled markdown`); \
      assert.match(exported, /^---\nname: [a-z0-9][a-z0-9-]*\n/, `${name}: exported SKILL.md must open with YAML frontmatter`); \
      assert.ok(exported.includes("\nname: " + name + "\n"), `${name}: exported frontmatter must name the skill`); \
      assert.doesNotMatch(stripFrontmatter(exported), /^---\n/, `${name}: exported SKILL.md must not carry doubled frontmatter`); \
      assert.doesNotMatch(body.replace(/\\\r?\n/g, " "), /\bhyper[^`\n]*[ \t]--(?:dev|prod)\b/, `${name}: public commands must use HYPER_API_BASE or HyperCLI config`); \
    }'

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

FROM ${NODE_IMAGE} AS runtime
COPY --from=toolchain /opt/hypercli /opt/hypercli
RUN ln -s /opt/hypercli/bin/hyper /usr/local/bin/hyper
ENTRYPOINT ["/usr/local/bin/hyper"]
