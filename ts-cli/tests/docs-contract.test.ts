import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const read = (path: string) => readFileSync(join(ROOT, path), 'utf8');

describe('TS CLI documentation and generated skill contract', () => {
  it('maps soul/role/user in active docs and generated account skills', () => {
    for (const [path, command] of [
      ['docs/cli/index.mdx', 'hyper soul'],
      ['docs/cli/commands/soul.mdx', 'hyper soul'],
      ['docs/cli/commands/role.mdx', 'hyper role'],
      ['docs/cli/commands/user.mdx', 'hyper user'],
      ['skills/hypercli-account/SKILL.md', 'hyper soul'],
      ['ts-cli/skills/hypercli-account.json', 'hyper soul'],
    ] as const) {
      const text = read(path);
      expect(text, path).toContain(command);
      expect(text, path).not.toContain('hyper agent onboard');
      expect(text, path).not.toContain('hyper agent subscribe');
    }
    const index = read('docs/cli/index.mdx');
    expect(index).toContain('hyper role');
    expect(index).toContain('hyper user');
    for (const path of ['skills/hypercli-account/SKILL.md', 'ts-cli/skills/hypercli-account.json']) {
      expect(read(path), path).not.toContain('hyper role');
      expect(read(path), path).toContain('hyper_persona_resolve');
      expect(read(path), path).toContain('hyper user');
    }
    const canonical = read('docs/cli/commands/agent.mdx');
    expect(canonical).toContain('hyper agent <id> soul');
    expect(canonical).toContain('hyper agent <id> role');
    expect(canonical).not.toContain('hyper agent onboard');
    expect(canonical).not.toContain('hyper agent subscribe');
    const generated = JSON.parse(read('ts-cli/skills/hypercli-account.json'));
    expect(generated.commands).toEqual(expect.arrayContaining([
      'hyper agent <id> soul',
      'hyper configure',
      'hyper user',
    ]));
    // `hyper billing`, `hyper keys` and `hyper wallet` are not groups of this
    // CLI; the account bundle must not index a command under a retired group.
    expect(generated.commands.filter((command: string) => /^hyper (billing|keys|wallet)\b/.test(command))).toEqual([]);
    // Grant-code redemption moved to the agents family skill; the account
    // bundle must not carry it.
    expect(generated.commands).not.toContain('hyper agents activate <code>');
    const agentsGenerated = JSON.parse(read('ts-cli/skills/hypercli-agents.json'));
    expect(agentsGenerated.commands).toContain('hyper agents activate <code>');
  });

  it('documents dynamic-only persona discovery and resolution', () => {
    const cli = read('docs/cli/commands/persona.mdx');
    expect(cli).toContain('hyper persona list');
    expect(cli).toContain('hyper persona ls --json');
    expect(cli).toContain('hyper persona resolve --agent <id> --json');
    expect(cli).not.toContain('--source live');
    expect(cli).toContain('Every list, get, and resolve request goes through the authenticated');
    expect(cli).toContain('does not ship or read a generated');
    expect(cli).toContain('Resolution is always live');
    expect(cli).not.toContain('degraded_offline');
    const sdk = read('docs/ts-sdk/personas.mdx');
    expect(sdk).toContain('client.personas.resolve');
    expect(sdk).toContain('Deployments.accessIdentity()');
    expect(sdk).toContain('UserAPI.getProfile()');
    const navigation = JSON.stringify(JSON.parse(read('docs/docs.json')));
    expect(navigation).toContain('cli/commands/persona');
    expect(navigation).toContain('ts-sdk/personas');
    expect(read('skills/hypercli-account/SKILL.md')).toContain('hyper persona resolve');
    const account = JSON.parse(read('ts-cli/skills/hypercli-account.json'));
    expect(account.commands).toEqual(expect.arrayContaining([
      'hyper persona resolve',
      'hyper persona list',
    ]));
    expect(account.markdown).toContain('no generated persona catalog is installed with the CLI');
  });

  it('routes retired commands to supported interfaces without obsolete installs', () => {
    const navigation = JSON.parse(read('docs/docs.json'));
    const pages = JSON.stringify(navigation);
    expect(pages).toContain('cli/commands/agent-legacy');
    expect(pages).toContain('cli/commands/soul');
    expect(pages).toContain('cli/commands/role');
    expect(read('docs/cli/commands/agent-legacy.mdx')).toContain('Python CLI has been removed');
    for (const path of [
      'docs/cli/skills.mdx',
      'docs/cli/quickstart.mdx',
      'docs/inference/quickstart.mdx',
      'docs/cli/commands/wallet.mdx',
    ]) {
      expect(read(path), path).not.toContain('/cli/commands/agent#embed');
      expect(read(path), path).not.toContain('hypercli-cli');
    }
    expect(read('docs/cli/commands/memory.mdx')).toContain('no `hyper memory import` command');
    expect(read('docs/cli/commands/memory.mdx')).toContain('hyper memory search');
  });

  it('publishes the artifact model and semantic HTML preview reference with working navigation', () => {
    const page = read('docs/ts-sdk/artifacts.mdx');
    for (const contract of [
      'title: Artifacts',
      'artifact.toJSON()',
      'artifact.htmlPreview()',
      'new TableArtifact(',
      'new ScenarioChartArtifact(',
      'new MultiSelectInteraction(',
      'new TextInteraction(',
      'htmlDocument(',
      'htmlSection(',
      'htmlMetric(',
      'htmlTable(',
      'htmlActions(',
      'assertInertHtml(',
      'class PartnerPreview extends Artifact',
      'ARTIFACT_AUTHORING_CATALOG',
      '51 canonical `data.type` values',
      '52 public',
      'Open\nrevision',
      '/opt/hypercli/sdk',
    ]) expect(page, `artifact reference missing ${contract}`).toContain(contract);
    expect(page).toContain('htmlDocument({ title?, subtitle?, body })');
    expect(page).toContain('htmlActions(interaction, dismissLabel = "Dismiss")');
    expect(page).toContain('publication never transmits HTML');
    expect(page).toContain('outer-card reply/multi-select/text/dismiss controls');
    expect(page).toContain('returns the original string or throws `TypeError`');
    expect(page).toContain('UTF-8 preview-fragment size');
    expect(page).toContain('{ x: "February", y: -2 }');
    expect(page).toContain('assertInertHtml(progress.htmlPreview())');
    expect(page).toContain('assertInertHtml(documentPreview.htmlPreview())');
    expect(page).not.toContain('class HtmlArtifact');
    expect(page).not.toContain('htmlCard() {');
    expect(page).toContain('does **not** install third-party code in the app');
    expect(JSON.stringify(JSON.parse(read('docs/docs.json')))).toContain('"ts-sdk/artifacts"');
    for (const path of [
      'docs/ts-sdk/index.mdx',
      'docs/ts-sdk/reference.mdx',
      'docs/ts-sdk/agents.mdx',
      'docs/mcp-server/index.mdx',
      'docs/cli/skills.mdx',
      'docs/agents/api.mdx',
    ]) expect(read(path), path).toContain('/ts-sdk/artifacts');
    expect(read('docs/mcp-server/index.mdx')).toContain('materialize_artifact');
    expect(read('docs/mcp-server/index.mdx')).toContain('wait_artifact');
    expect(read('docs/agents/api.mdx')).toContain('not currently represented in the vendored public OpenAPI');
  });

  it('documents completed native artifact presentation and remaining authority limits', () => {
    const page = read('docs/ts-sdk/artifacts.mdx').replace(/\s+/g, ' ');
    for (const contract of [
      'Native app presentation and authority',
      'answered generic single-choice `ReplyInteraction` can offer **Change answer**',
      'correction never reopens or mutates them, creates a second resolution, auto-sends the draft, or synthesizes a turn',
      'Dismissed and expired replies remain inspection-only',
      '`MultiSelectInteraction` and `TextInteraction` do not get terminal Change/Reset controls',
      '**Not now** is only an honest manual composer continuation',
      '12 lines and 1,600 Unicode code points',
      '**Copy excerpt** always copies that exact full text',
      'Heavy diff expansion is app presentation, not a new SDK model or protocol feature',
      'positive, zero, and negative burn',
      'the app does not derive replacement runway values',
      'exact revision identity and attempt token',
      '**Connected** comes only from real integration state',
      'Local **Cancel** and **Return to original task** neither cancel a provider flow nor infer success',
      'C05 remains partial',
      'R05 remains covered only under its narrower no-fabricated-login requirement',
      'C07 renders supplied receipt evidence, including `accountAlias`',
      'production **Status unknown** remains correct',
      "B05's Damian scripted demo path remains unverified",
      'Signed file-download URLs prove only a file-download capability',
    ]) expect(page, `artifact app guidance missing ${contract}`).toContain(contract);
  });

  it('owns only the supported SDKs and TypeScript CLI release', () => {
    const ownership = JSON.parse(read('version-ownership.json'));
    expect(ownership.manifests['py-cli/pyproject.toml']).toBeUndefined();
    expect(ownership.manifests['py-sdk/pyproject.toml']).toBe('app');
    expect(ownership.manifests['ts-cli/package.json']).toBe('app');
  });
});
