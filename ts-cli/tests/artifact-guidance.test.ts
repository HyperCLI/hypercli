import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const read = (path: string) => readFileSync(join(ROOT, path), 'utf8');

const skill = read('skills/generate-artifact/SKILL.md');
const readme = read('ts-sdk/README.md');
const agentsSkill = read('skills/hypercli-agents/SKILL.md');
const source = read('ts-sdk/src/artifacts.ts');

const registeredTypes = [...source.matchAll(/static readonly dataType = '([^']+)'/g)].map(match => match[1]);
const artifactModels = [...source.matchAll(/export class (\w+Artifact) extends/g)].map(match => match[1]);

describe('public artifact guidance', () => {
  it('documents every one of the 51 canonical registry types in both agent-facing documents', () => {
    expect(registeredTypes).toHaveLength(51);
    expect(new Set(registeredTypes).size).toBe(51);
    expect(artifactModels).toHaveLength(52); // IntegrationRequest shares connection-request.

    for (const [name, document] of Object.entries({ skill, readme })) {
      for (const type of registeredTypes) expect(document, `${name} missing ${type}`).toContain(type);
      for (const model of artifactModels) expect(document, `${name} missing ${model}`).toContain(model);
    }
    expect(readme).toContain('Complete 51-type constructor registry');
    expect(agentsSkill).toContain('complete 52-class SDK inventory');
    expect(agentsSkill).not.toContain('48-class SDK inventory');
  });

  it('retains the three interaction models and exact resolution/wait contracts', () => {
    for (const document of [skill, readme]) {
      for (const contract of [
        'kind:"reply"', 'kind:"multi-select"', 'kind:"text"',
        'intent:"choose",optionId', 'intent:"choose",optionIds', 'intent:"answer",text',
        'wait_artifact', 'waitSeconds', '409', '410', 'pending', 'answered', 'dismissed', 'expired',
      ]) expect(document).toContain(contract);
    }
    expect(skill).toContain('intent:"dismiss"');
    expect(readme).toContain("intent: 'dismiss'");
    expect(readme).toContain('canonicalOptionIds');
    expect(readme).toContain('normalizeAnswer');
    expect(skill).toContain('HYPER_SESSION_ID');
    expect(skill).toContain('get_chat({"source":"<exact-source>"})');
    expect(skill).toContain('Without `waitSeconds`, it performs one authorized revision read.');
    expect(skill).toContain('With\n`waitSeconds` from 1 through 30');
  });

  it('documents optional video audio and bounded app-local B06 derivation', () => {
    for (const document of [skill, readme]) {
      const normalized = document.replace(/\s+/g, ' ');
      expect(normalized).toContain('audio?:boolean');
      expect(normalized).toContain('`audio:false` explicitly means **No audio**');
      expect(normalized).toContain('`audio:true` means known audio');
      expect(normalized).toContain('omission means unknown and is never guessed');
    }
    expect(skill).toContain('Do not fetch or infer missing metadata.');

    const normalized = readme.replace(/\s+/g, ' ');
    for (const contract of [
      'deriveLinkArtifact(value, observed?)',
      'deriveLinkArtifactsFromText(text, {observations?})',
      'four unique safe HTTPS derivations',
      'already-observed `contentType`',
      'omitted audio remains unknown and absent',
      'no artifact ID, revision, URI, session, decision, or receipt',
      'app-derived, not-backend-published preview provenance',
      'not a new wire type',
      'no I/O',
    ]) expect(normalized).toContain(contract);
  });

  it('keeps construction/parsing and authority boundaries explicit', () => {
    for (const api of ['Artifact.fromJSON', 'ARTIFACT_REGISTRY', 'parseArtifact', 'parseArtifactData', 'SessionsAPI.resolveArtifact']) {
      expect(readme).toContain(api);
    }
    for (const example of ['FindingsSummaryArtifact', 'ConnectionRequestArtifact', 'CredentialHandoffArtifact', 'ImageArtifact', 'DevOpsRecipeArtifact']) {
      expect(readme).toContain(`new ${example}`);
    }
    expect(skill).toMatch(/agents never call\s+`materialize_artifact`/);
    expect(readme).toMatch(/agent never calls `materialize_artifact`/i);
    for (const document of [skill, readme]) {
      const normalized = document.replace(/\s+/g, ' ');
      expect(normalized).toContain('Open protected handoff');
      expect(normalized).toContain('deliberate app Load/Open');
      expect(normalized).toContain('tokenized URLs');
      expect(normalized).toContain('not batch');
    }
  });

  it('documents completed app presentation without inventing resolution or provider authority', () => {
    for (const [name, document] of Object.entries({ skill, readme })) {
      const normalized = document.replace(/\s+/g, ' ');
      for (const contract of [
        'answered generic single-choice `ReplyInteraction` can offer **Change answer**',
        'exact original options',
        'new explicit ordinary user follow-up in the app composer',
        'never reopens or mutates the terminal artifact or receipt, creates a second resolution, auto-sends, or synthesizes a turn',
        'Dismissed and expired replies remain inspection-only',
        '`MultiSelectInteraction` and `TextInteraction` do not get terminal Change/Reset controls',
        'honest manual composer continuation',
        '12 lines and 1,600 Unicode code points',
        'exact full-text copy',
        'diff expansion is app presentation, not a new SDK model or protocol feature',
        'positive, zero, and negative burn',
        'without deriving missing runway values',
        'exact revision identity and attempt token',
        'Connected comes only from real integration state',
        'Cancel/Return neither cancels a provider flow nor infers success',
        // The credential-handoff limits: no document may claim a correlated
        // broker result, a `complete` outcome, or more than download proof.
        'correlated broker',
        '`complete` outcome',
        'authoritative provider/connection ID and current-status source exists',
        'Signed file-download URLs prove only',
      ]) expect(normalized, `${name} missing ${contract}`).toContain(contract);
    }
    for (const name of ['skill', 'readme'] as const) {
      const document = { skill, readme }[name];
      expect(document, `${name} must not leak internal QA identifiers`).not.toMatch(/\b(C05|R05|B05|R08|C07)\b/);
      expect(document, `${name} must not name a private individual`).not.toContain('Damian');
    }
  });
});
