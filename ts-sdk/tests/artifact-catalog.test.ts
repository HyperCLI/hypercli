import { describe, expect, it, vi } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import * as root from '../src/index.js';
import * as browser from '../src/browser.js';
import {
  AccessGrantedArtifact,
  ActionApprovalArtifact,
  ActivityProgressArtifact,
  AgentAddedArtifact,
  ApprovalNeededArtifact,
  Artifact,
  ARTIFACT_AUTHORING_CATALOG,
  ARTIFACT_REGISTRY,
  artifactAuthoringCatalogJSON,
  AssumptionsArtifact,
  BeforeAfterComparisonArtifact,
  CashRunwayArtifact,
  ChecklistArtifact,
  CiInvestigationArtifact,
  CompletionReceiptArtifact,
  ConnectionCompleteArtifact,
  ConnectionHealthArtifact,
  ConnectionRequestArtifact,
  ConnectionSequenceArtifact,
  CredentialHandoffArtifact,
  DeviceCodeSignInArtifact,
  DevOpsRecipeArtifact,
  deriveLinkArtifact,
  deriveLinkArtifactsFromText,
  DocumentPreviewArtifact,
  ExpiredConnectionArtifact,
  ExcerptArtifact,
  FileExportArtifact,
  FinanceRecipeArtifact,
  FindingsSummaryArtifact,
  ImageArtifact,
  IncidentTimelineArtifact,
  IncrementalAuthorizationArtifact,
  JobLaunchArtifact,
  JobStatusArtifact,
  InertInteraction,
  IntegrationPickerArtifact,
  IntegrationRequestArtifact,
  LinkArtifact,
  MultiSelectInteraction,
  OAuthHandoffArtifact,
  parseArtifact,
  parseArtifactData,
  PatchArtifact,
  PdfArtifact,
  PullRequestArtifact,
  ReceivablesDraftArtifact,
  RecoveryArtifact,
  RecurringActionApprovalArtifact,
  ReplyInteraction,
  ResearchArtifact,
  RevokeConnectionArtifact,
  ScenarioChartArtifact,
  ScopePickerArtifact,
  ScopedDraftPermissionArtifact,
  SecretUseReceiptArtifact,
  TableArtifact,
  TextInteraction,
  UserAddedArtifact,
  VideoArtifact,
  VllmRecipeArtifact,
  VllmStatusArtifact,
  WebsiteArtifact,
} from '../src/artifacts.js';

const at = '2026-12-06T00:00:00Z';
const scope = { resources: ['owner/repo'], read: ['Read repository'], write: [], exclusions: ['Secrets'] } as const;
const source = { id: 'source-1', label: 'Source', publisher: 'Publisher', url: 'https://example.test/source', retrievedAt: at } as const;
const link = { label: 'Open evidence', url: 'https://example.test/evidence' } as const;
const excerpt = { text: 'Failure excerpt', format: 'code', path: 'display-only.log' } as const;
const patch = { path: 'display-only.patch', text: '-old\n+new' } as const;
const steps = (types: readonly string[]) => types.map(type => ({ type, title: `${type} title` }));

type Model = { readonly dataType: string; readonly name: string; new (data: never, options?: never): Artifact };
interface Fixture { readonly type: string; readonly model: Model; readonly input: Record<string, unknown> }

function fixtureFor(model: Model): Fixture {
  const fixture = FIXTURES.find(candidate => candidate.model === model);
  if (!fixture) throw new Error('Missing catalog fixture');
  return fixture;
}

function parsedArtifact(value: unknown): Artifact {
  const artifact = parseArtifact(value);
  if (!artifact) throw new Error('Expected readable artifact');
  return artifact;
}

const FIXTURES = [
  { type: 'hypercli.assumptions', model: AssumptionsArtifact, input: { values: [{ name: 'Coverage', value: 0.5, certainty: 'estimated', source: { ...source, id: 'assumption-source' } }], asOf: at, scope, sources: [source] } },
  { type: 'hypercli.activity-progress', model: ActivityProgressArtifact, input: { steps: [{ id: 'inspect', label: 'Inspect', state: 'complete', detail: 'Done' }, { id: 'report', label: 'Report', state: 'active' }], result: { working: true } } },
  { type: 'hypercli.recovery', model: RecoveryArtifact, input: { failure: 'Connection lost', retainedFacts: [{ label: 'Prior', value: 'Cached' }], asOf: at, recoveryLabels: ['Reconnect', 'Keep cached'], cacheCutoff: at, handoffUrl: 'https://example.test/reconnect' } },
  { type: 'hypercli.scoped-draft-permission', model: ScopedDraftPermissionArtifact, input: { reason: 'Prepare a patch', repository: 'hypercli', branch: 'fix', draftCount: 1, oneTimeScope: scope, exclusions: ['Push'], noWriteAlternative: 'Keep unsent' } },
  { type: 'hypercli.action-approval', model: ActionApprovalArtifact, input: { action: 'Send draft', count: 2, recipients: ['a@example.test'], content: 'Draft', timing: 'Now', sideEffects: ['Two recipients'] } },
  { type: 'hypercli.recurring-action-approval', model: RecurringActionApprovalArtifact, input: { action: 'Send digest', cadence: 'Weekly', timeZone: 'UTC', perRunScope: scope, nextRun: at, never: ['Send externally'], oneTimeAlternative: 'Run once', pauseRevokeGuidance: 'Use the real schedule surface' } },
  { type: 'hypercli.completion-receipt', model: CompletionReceiptArtifact, input: { object: 'Draft', result: 'Completed', checks: [{ label: 'Reviewed', status: 'passed', detail: 'Exact' }], nonEffects: ['Nothing sent'], scopeUsed: scope, inspectionLinks: [link], permissionUsed: 'Read-only' } },
  { type: 'hypercli.findings-summary', model: FindingsSummaryArtifact, input: { finding: 'Two failures', supportingFacts: [{ label: 'Failed', value: 2 }], sources: [source], scope, asOf: at } },
  { type: 'hypercli.scenario-chart', model: ScenarioChartArtifact, input: { scenarios: [{ id: 'base', label: 'Base', points: [{ x: 'Jan', y: 8 }] }], xLabel: 'Month', yLabel: 'Runway', assumptions: ['Stable burn'], caveat: 'Not a prediction' } },
  { type: 'hypercli.before-after-comparison', model: BeforeAfterComparisonArtifact, input: { current: [{ label: 'Retries', value: 1 }], proposed: [{ label: 'Retries', value: 2 }], estimatedImpact: [{ label: 'Resilience', value: 'Higher' }], changes: [{ label: 'Retries', before: 1, after: 2 }] } },
  { type: 'hypercli.research', model: ResearchArtifact, input: { synthesis: 'Synthesis', claims: [{ text: 'Claim', citationIds: ['source-1'] }], sources: [source] } },
  { type: 'hypercli.document-preview', model: DocumentPreviewArtifact, input: { documentId: 'doc-1', name: 'Plan', previewFacts: [{ label: 'Pages', value: 1 }], content: '# Plan', source, externalUrl: 'https://example.test/document' } },
  { type: 'hypercli.checklist', model: ChecklistArtifact, input: { tasks: [{ id: 'inspect', label: 'Inspect', checked: true }, { id: 'report', label: 'Report', checked: false }], updatedBy: 'Atlas', updatedAt: at } },
  { type: 'hypercli.patch', model: PatchArtifact, input: patch },
  { type: 'hypercli.pull-request', model: PullRequestArtifact, input: { title: 'Fix', number: 42, repository: 'hypercli', sourceBranch: 'fix', targetBranch: 'main', draft: true, url: 'https://example.test/pull/42', checks: [{ label: 'Tests', status: 'passed' }], reviewStatus: 'Draft', additions: 2, deletions: 1, scope } },
  { type: 'hypercli.file-export', model: FileExportArtifact, input: { filename: 'report.pdf', mediaType: 'application/pdf', url: 'https://example.test/report.pdf', sizeBytes: 1024, textFallback: 'Literal report' } },
  { type: 'hypercli.ci-investigation', model: CiInvestigationArtifact, input: { runId: 'run-1', runStatus: 'failed', likelyCause: 'Assertion', failedEvidence: [excerpt], proposedPatch: patch, reviewLinks: [link] } },
  { type: 'hypercli.incident-timeline', model: IncidentTimelineArtifact, input: { events: [{ at, label: 'Started', detail: 'Failed' }], mitigationResult: 'Mitigated', readiness: [{ id: 'verify', label: 'Verify', checked: false }], blockedGate: 'Verification pending' } },
  { type: 'hypercli.cash-runway', model: CashRunwayArtifact, input: { currency: 'USD', cash: 100, netBurn: 10, netBurnRunwayMonths: 10, cashOnlyFloorMonths: 8, calculation: '100 / 10 = 10', excludedEvents: ['One-time event'], sources: [source], averagingAssumptions: ['Three-month average'] } },
  { type: 'hypercli.receivables-draft', model: ReceivablesDraftArtifact, input: { invoices: [{ id: 'invoice-1', customer: 'Customer', amount: 10, currency: 'USD', dueDate: 'Friday', status: 'Open', sourceId: 'source-1' }], drafts: [{ recipient: 'customer@example.test', subject: 'Invoice', body: 'Unsent body', invoiceId: 'invoice-1' }], sources: [source] } },
  { type: 'hypercli.devops-recipe', model: DevOpsRecipeArtifact, input: { steps: steps(['hypercli.connection-request', 'hypercli.findings-summary', 'hypercli.ci-investigation', 'hypercli.scoped-draft-permission', 'hypercli.pull-request', 'hypercli.completion-receipt']) } },
  { type: 'hypercli.finance-recipe', model: FinanceRecipeArtifact, input: { steps: steps(['hypercli.connection-request', 'hypercli.findings-summary', 'hypercli.scenario-chart', 'hypercli.receivables-draft', 'hypercli.action-approval']) } },
  { type: 'hypercli.connection-sequence', model: ConnectionSequenceArtifact, input: { provider: 'github', purpose: 'Read issues', requester: 'Atlas', resources: ['owner/repo'], scope, exclusions: ['Write'], handoffUrl: 'https://provider.example/authorize', manualUrl: 'https://example.test/manual' } },
  { type: 'hypercli.integration-picker', model: IntegrationPickerArtifact, input: { goal: 'Read issues', providers: [{ id: 'github', label: 'GitHub', description: 'Issues', resources: ['owner/repo'], handoffUrl: 'https://provider.example/authorize' }], publicLinks: [link], uploadAlternative: 'Upload a public export' } },
  { type: 'hypercli.oauth-handoff', model: OAuthHandoffArtifact, input: { provider: 'github', purpose: 'Read issues', authorizationUrl: 'https://provider.example/authorize?client_id=safe', scope, originalTask: 'Read issues', returnLabel: 'Return to task' } },
  { type: 'hypercli.device-code-sign-in', model: DeviceCodeSignInArtifact, input: { provider: 'github', userCode: 'ABCD-EFGH', verificationUrl: 'https://provider.example/activate', scope, expiresAt: at } },
  { type: 'hypercli.credential-request', model: CredentialHandoffArtifact, input: { provider: 'agent', purpose: 'Authenticate once', can: ['Read public status'], cannot: ['Read credentials'], handoffUrl: 'https://broker.example/protected-handoff' } },
  { type: 'hypercli.scope-picker', model: ScopePickerArtifact, input: { required: [{ id: 'read', label: 'Read' }], optional: [{ id: 'comment', label: 'Comment', description: 'Draft comments' }], defaultSelectedIds: ['comment'], alwaysExcluded: ['Administration'] } },
  { type: 'hypercli.secret-use-receipt', model: SecretUseReceiptArtifact, input: { authenticationLocation: 'Protected provider', credentialDisposition: 'used-and-discarded', allowed: ['Deploy once'], excluded: ['Read secret'], inspectionLinks: [link], revocationGuidance: 'Use the provider surface' } },
  { type: 'hypercli.incremental-authorization', model: IncrementalAuthorizationArtifact, input: { reason: 'Comment on one issue', currentScope: scope, additionalScope: { resources: ['owner/repo'], read: [], write: ['Comment on issue'], exclusions: ['Administration'] } } },
  { type: 'hypercli.expired-connection', model: ExpiredConnectionArtifact, input: { provider: 'github', failure: 'Expired', retainedFacts: [{ label: 'Prior', value: 'Cached' }], attribution: [source], asOf: at, reconnectScope: scope } },
  { type: 'hypercli.revoke-connection', model: RevokeConnectionArtifact, input: { provider: 'github', identity: 'owner', resources: ['owner/repo'], stoppedReads: ['Future reads'], retainedExcerpts: [excerpt], providerSignOutUrl: 'https://provider.example/logout' } },
  { type: 'hypercli.connection-health', model: ConnectionHealthArtifact, input: { accounts: [{ id: 'account-1', label: 'Account', workspace: 'one', resources: [{ id: 'repo', identity: 'owner', health: 'degraded', asOf: at }] }], diagnosis: 'Switch account without merging workspaces' } },
  { type: 'hypercli.user-added', model: UserAddedArtifact, input: { participant: { id: 'user-1', displayName: 'Penny' }, role: 'Member', room: 'Launch', at, composition: 'Continue in room' } },
  { type: 'hypercli.agent-added', model: AgentAddedArtifact, input: { agent: { id: 'agent-1', displayName: 'Atlas' }, event: 'joined', room: 'Launch', role: 'Reader', at, capabilities: ['Read'], providerGrants: ['Provider access remains separate'], removalScope: 'Remove this room membership' } },
  { type: 'hypercli.approval-needed', model: ApprovalNeededArtifact, input: { requester: 'Atlas', action: 'Create draft', artifactId: 'artifact-1', artifactRev: 1, expiresAt: at, details: [{ label: 'Files', value: 1 }] } },
  { type: 'hypercli.access-granted', model: AccessGrantedArtifact, input: { grantor: 'Owner', grantee: 'Atlas', subject: 'Repository', resource: 'owner/repo', scope, grantedAt: at, expiresAt: at, exclusions: ['Write'] } },
  { type: 'hypercli.connection-complete', model: ConnectionCompleteArtifact, input: { provider: 'github', identity: 'owner', resources: ['owner/repo'], scope, receiptFacts: [{ label: 'Scope', value: 'Read' }], continueLabel: 'Continue to work' } },
  { type: 'hypercli.website', model: WebsiteArtifact, input: { url: 'https://example.test/dashboard', description: 'Read-only', textFallback: 'Dashboard text', route: { prefix: '/dashboard', port: 443, auth: false } } },
  { type: 'hypercli.image', model: ImageArtifact, input: { url: 'https://example.test/chart.png', alt: 'Chart', width: 1200, height: 800, downloadUrl: 'https://example.test/chart-download.png' } },
  { type: 'hypercli.video', model: VideoArtifact, input: { url: 'https://example.test/demo.mp4', description: 'Demo transcript', audio: false, durationSeconds: 42, mediaType: 'video/mp4', captions: [{ label: 'English', language: 'en', url: 'https://example.test/captions.vtt' }], posterUrl: 'https://example.test/poster.png', downloadUrl: 'https://example.test/demo-download.mp4' } },
  { type: 'hypercli.pdf', model: PdfArtifact, input: { url: 'https://example.test/report.pdf', textFallback: 'Literal report', pageCount: 12, downloadUrl: 'https://example.test/report-download.pdf' } },
  { type: 'hypercli.job-launch', model: JobLaunchArtifact, input: { job: { jobId: 'job-1', state: 'running', image: 'vllm/vllm-openai:v0.35.0', gpuType: 'b200', gpuCount: 8, region: 'se', runtimeSeconds: 21600, elapsedSeconds: 60, timeLeftSeconds: 21540, pricePerHour: 45.6395, interruptible: true }, command: 'vllm serve org/model', dryRun: false } },
  { type: 'hypercli.vllm-recipe', model: VllmRecipeArtifact, input: { image: 'vllm/vllm-openai:v0.35.0', model: 'org/model', servedName: 'model', port: 8000, gpuType: 'b200', gpuCount: 8, region: 'se', runtimeSeconds: 21600, interruptible: true, args: ['--max-model-len', '8192'], steps: steps(['hypercli.job-launch', 'hypercli.vllm-recipe', 'hypercli.job-status']) } },
  { type: 'hypercli.job-status', model: JobStatusArtifact, input: { job: { jobId: 'job-1', state: 'running', image: 'vllm/vllm-openai:v0.35.0', gpuType: 'b200', gpuCount: 8, region: 'se', runtimeSeconds: 21600, elapsedSeconds: 60, timeLeftSeconds: 21540, pricePerHour: 45.6395, interruptible: true }, capturedAt: at, metrics: { gpus: [{ index: 0, name: 'NVIDIA B200', utilization: 100, memoryUsed: 178898, memoryTotal: 183359, temperature: 49, powerDraw: 456.2 }] }, vllm: { model: 'model', running: 2, waiting: 0, kvCacheUsagePercent: 1.52698 }, canCancel: true, canExtend: true, canViewLogs: true } },
  { type: 'hypercli.vllm-status', model: VllmStatusArtifact, input: { job: { jobId: 'job-1', state: 'running', image: 'vllm/vllm-openai:v0.35.0', gpuType: 'b200', gpuCount: 8, region: 'se', runtimeSeconds: 21600, elapsedSeconds: 60, timeLeftSeconds: 21540, pricePerHour: 45.6395, interruptible: true }, capturedAt: at, gpuUtilizationPercent: 100, gpuMemoryPercent: 98, vllm: { model: 'model', running: 2, waiting: 0, kvCacheUsagePercent: 1.52698, promptTokens: 120, generationTokens: 30, successfulRequests: 2 }, canCancel: true, canExtend: true, canViewLogs: true } },
] as unknown as readonly Fixture[];

describe('complete inventory registry and constructors', () => {
  it('registers every unique canonical wire type exactly once', () => {
    const expected = [
      'hypercli.host-request', 'hypercli.connection-request', 'hypercli.table', 'hypercli.excerpt', 'hypercli.link',
      ...FIXTURES.map(fixture => fixture.type),
    ].sort();
    expect(Object.keys(ARTIFACT_REGISTRY).sort()).toEqual(expected);
    expect(Object.keys(ARTIFACT_REGISTRY)).toHaveLength(51);
    expect(new Set(Object.keys(ARTIFACT_REGISTRY)).size).toBe(51);
    expect(ARTIFACT_REGISTRY).not.toHaveProperty('hypercli.integration-request');
  });

  it('exports every registered model and shared parser from root and browser entries', () => {
    const rootExports = root as unknown as Record<string, unknown>;
    const browserExports = browser as unknown as Record<string, unknown>;
    for (const fixture of FIXTURES) {
      expect(rootExports[fixture.model.name]).toBe(fixture.model);
      expect(browserExports[fixture.model.name]).toBe(fixture.model);
    }
    expect(root.IntegrationRequestArtifact).toBe(IntegrationRequestArtifact);
    expect(browser.IntegrationRequestArtifact).toBe(IntegrationRequestArtifact);
    expect(root.parseArtifact).toBe(parseArtifact);
    expect(browser.parseArtifact).toBe(parseArtifact);
    expect(root.parseArtifactData).toBe(parseArtifactData);
    expect(browser.parseArtifactData).toBe(parseArtifactData);
  });

  it.each(FIXTURES.map(fixture => [fixture.type, fixture] as const))('constructs and strictly/tolerantly parses %s', (_type, fixture) => {
    const input = fixture.input;
    const interaction = fixture.type === 'hypercli.integration-picker'
      ? { kind: 'reply' as const, options: (input.providers as readonly { id: string; label: string }[]).map(({ id, label }) => ({ id, label })) }
      : fixture.type === 'hypercli.scope-picker'
        ? { kind: 'multi-select' as const, options: [...input.required as readonly { id: string; label: string }[],
            ...input.optional as readonly { id: string; label: string }[]].map(({ id, label }) => ({ id, label })) }
        : undefined;
    const expected = { v: 1 as const, data: { type: fixture.type, ...input }, ...(interaction ? { interaction } : {}) };
    const authored = new fixture.model(input as never);

    expect(authored).toBeInstanceOf(fixture.model);
    expect(authored.toJSON()).toEqual(expected);
    expect(Object.keys(authored.toJSON().data)).toEqual(['type', ...Object.keys(input)]);
    expect(JSON.parse(JSON.stringify(authored))).toEqual(expected);
    expect(() => new fixture.model({ ...input, Extra: 'closed models reject additional fields' } as never)).toThrow(TypeError);

    const strict = Artifact.fromJSON(expected);
    expect(strict).toBeInstanceOf(fixture.model);
    expect(strict.toJSON()).toEqual(expected);
    expect(parseArtifact(expected)).toBeInstanceOf(fixture.model);
    expect(parseArtifact(expected)?.toJSON()).toEqual(expected);
    expect(parseArtifactData(expected.data)).toBeInstanceOf(fixture.model);
    expect(parseArtifactData(expected.data)?.toJSON()).toEqual(expected);
    expect(ARTIFACT_REGISTRY[fixture.type].fromData(input)).toBeInstanceOf(fixture.model);
  });

  it('shares connection-request with a purpose-requiring authoring subclass', () => {
    const artifact = new IntegrationRequestArtifact({ provider: 'github', purpose: 'Read issues', can: ['Read'], cannot: ['Write'] });
    expect(artifact).toBeInstanceOf(ConnectionRequestArtifact);
    expect(artifact.purpose).toBe('Read issues');
    expect(artifact.toJSON().data).toEqual({ type: 'hypercli.connection-request', provider: 'github', can: ['Read'], cannot: ['Write'], reason: 'Read issues' });
    expect(Artifact.fromJSON(artifact.toJSON())).toBeInstanceOf(ConnectionRequestArtifact);
    expect(Artifact.fromJSON(artifact.toJSON())).not.toBeInstanceOf(IntegrationRequestArtifact);
    expect(ARTIFACT_REGISTRY['hypercli.connection-request'].dataType).toBe(IntegrationRequestArtifact.dataType);
  });

  it('derives integration replies from provider IDs and rejects mismatched hand-authored options', () => {
    const input = fixtureFor(IntegrationPickerArtifact).input;
    const picker = new IntegrationPickerArtifact(input as never);
    expect(picker.interaction).toBeInstanceOf(ReplyInteraction);
    expect(picker.interaction?.toJSON()).toEqual({
      kind: 'reply', options: [{ id: 'github', label: 'GitHub' }],
    });
    expect(() => new IntegrationPickerArtifact({ ...input, interaction: new ReplyInteraction([{ id: 'other', label: 'Other' }]) } as never)).toThrow(TypeError);
    expect(() => new IntegrationPickerArtifact({ ...input, interaction: new MultiSelectInteraction([{ id: 'github', label: 'GitHub' }]) } as never)).toThrow(TypeError);
  });

  it('derives checklist completion without serializing local view state', () => {
    const checklist = new ChecklistArtifact(fixtureFor(ChecklistArtifact).input as never);
    expect(checklist.completionCount).toBe(1);
    expect(checklist.toJSON()).not.toHaveProperty('completionCount');
    expect(checklist.toJSON().data).not.toHaveProperty('completionCount');
  });
});

describe('public artifacts documentation', () => {
  const guide = readFileSync(new URL('../../docs/ts-sdk/artifacts.mdx', import.meta.url), 'utf8');
  const reference = readFileSync(new URL('../../docs/ts-sdk/reference.mdx', import.meta.url), 'utf8');

  it('lists every registered wire type and public model class', () => {
    for (const dataType of Object.keys(ARTIFACT_REGISTRY)) {
      expect(guide).toContain(`\`${dataType}\``);
    }
    for (const fixture of FIXTURES) {
      expect(guide).toContain(`\`${fixture.model.name}\``);
    }
    expect(guide).toContain('`HostRequestArtifact`');
    expect(guide).toContain('`ConnectionRequestArtifact`');
    expect(guide).toContain('`IntegrationRequestArtifact`');
  });

  it('documents derivation, exact reads, resolutions, and the public guide link', () => {
    for (const symbol of [
      'deriveLinkArtifact', 'deriveLinkArtifactsFromText', 'artifactRevision',
      'readArtifactReference', 'resolveArtifact', 'artifactRevisionFromSessionEvent',
    ]) {
      expect(guide).toContain(symbol);
    }
    expect(reference).toContain('[Artifacts and semantic HTML previews](/ts-sdk/artifacts)');
  });
});

describe('interaction models and parser fallback', () => {
  it('constructs multi-select with exact unique options and authored order', () => {
    const interaction = new MultiSelectInteraction([{ id: 'risks', label: 'Open risks' }, { id: 'status', label: 'Current status' }]);
    expect(interaction.toJSON()).toEqual({ kind: 'multi-select', options: [{ id: 'risks', label: 'Open risks' }, { id: 'status', label: 'Current status' }] });
    expect(new Artifact({}, { interaction }).interaction).toBe(interaction);
    expect(interaction.canonicalOptionIds(['status', 'risks'])).toEqual(['risks', 'status']);
    expect(() => interaction.canonicalOptionIds([])).toThrow(TypeError);
    expect(() => interaction.canonicalOptionIds(['risks', 'risks'])).toThrow(TypeError);
    expect(() => interaction.canonicalOptionIds(['unknown'])).toThrow(TypeError);
    expect(() => interaction.canonicalOptionIds(['\ud800'])).toThrow(TypeError);
    expect(() => new MultiSelectInteraction([])).toThrow(TypeError);
    expect(() => new MultiSelectInteraction([{ id: 'same', label: 'One' }, { id: 'same', label: 'Two' }])).toThrow(TypeError);
  });

  it('uses effective text max 240 while omitting an unauthored maxLength', () => {
    const interaction = new TextInteraction({ label: 'Anything else?', placeholder: '' });
    expect(interaction.maxLength).toBe(240);
    expect(interaction.toJSON()).toEqual({ kind: 'text', label: 'Anything else?', placeholder: '' });
    expect(interaction.toJSON()).not.toHaveProperty('maxLength');

    const parsed = Artifact.fromJSON({ v: 1, data: {}, interaction: interaction.toJSON() });
    expect(parsed.interaction).toBeInstanceOf(TextInteraction);
    expect((parsed.interaction as TextInteraction).maxLength).toBe(240);
    expect(parsed.toJSON()).toEqual({ v: 1, data: {}, interaction: { kind: 'text', label: 'Anything else?', placeholder: '' } });
  });

  it.each([1, 240])('preserves an authored text maxLength of %s', maxLength => {
    expect(new TextInteraction({ label: 'Note', maxLength }).toJSON()).toEqual({ kind: 'text', label: 'Note', maxLength });
  });

  it.each([0, -1, 241, 1.5, Number.NaN])('rejects invalid text maxLength %s', maxLength => {
    expect(() => new TextInteraction({ label: 'Note', maxLength })).toThrow(TypeError);
  });

  it('normalizes answers with ECMAScript trim, valid Unicode, and the effective custom bound', () => {
    const interaction = new TextInteraction({ label: 'Note', maxLength: 3, placeholder: 'Never submitted' });
    expect(interaction.normalizeAnswer('  😀😀😀 \n')).toBe('😀😀😀');
    expect(interaction.normalizeAnswer(' e\u0301 ')).toBe('e\u0301');
    expect(() => interaction.normalizeAnswer('😀😀😀😀')).toThrow(TypeError);
    expect(() => interaction.normalizeAnswer(' \n ')).toThrow(TypeError);
    expect(() => interaction.normalizeAnswer('\ud800')).toThrow(TypeError);
  });

  it('uses the effective 240-code-point default when normalizing an answer', () => {
    const interaction = new TextInteraction({ label: 'Note' });
    expect(interaction.normalizeAnswer(` ${'😀'.repeat(240)} `)).toBe('😀'.repeat(240));
    expect(() => interaction.normalizeAnswer('😀'.repeat(241))).toThrow(TypeError);
  });

  it('strictly decodes all three active interaction dictionaries', () => {
    const interactions = [
      new ReplyInteraction([{ id: 'yes', label: 'Yes' }]),
      new MultiSelectInteraction([{ id: 'status', label: 'Status' }]),
      new TextInteraction({ label: 'Note', maxLength: 240 }),
    ];
    for (const interaction of interactions) {
      const artifact = Artifact.fromJSON({ v: 1, data: {}, interaction: interaction.toJSON() });
      expect(artifact.interaction).toBeInstanceOf(interaction.constructor);
      expect(artifact.toJSON().interaction).toEqual(interaction.toJSON());
    }
  });

  it('preserves future interactions as inert JSON instead of activating controls', () => {
    const wire = { v: 1, data: {}, interaction: { kind: 'future-ranked-choice', options: [{ id: 'one' }], future: true } };
    expect(() => Artifact.fromJSON(wire)).toThrow(TypeError);
    const artifact = parsedArtifact(wire);
    expect(artifact.interaction).toBeInstanceOf(InertInteraction);
    expect(artifact.interaction).not.toBeInstanceOf(ReplyInteraction);
    expect(artifact.interaction).not.toBeInstanceOf(MultiSelectInteraction);
    expect(artifact.interaction).not.toBeInstanceOf(TextInteraction);
    expect(artifact.toJSON()).toEqual(wire);
  });

  it('treats future fields on a known interaction as inert while retaining known typed data', () => {
    const wire = {
      v: 1,
      data: { type: 'hypercli.table', columns: [{ key: 'name', label: 'Name' }], rows: [{ name: 'One' }] },
      interaction: { kind: 'reply', options: [{ id: 'one', label: 'One', futureOption: true }], futureInteraction: true },
    };
    expect(() => Artifact.fromJSON(wire)).toThrow(TypeError);
    const artifact = parsedArtifact(wire);
    expect(artifact).toBeInstanceOf(TableArtifact);
    expect(artifact.interaction).toBeInstanceOf(InertInteraction);
    expect(artifact.toJSON()).toEqual(wire);
  });

  it('keeps unknown data readable with a supported active interaction', () => {
    const wire = { v: 1, data: { type: 'hypercli.future', Value: 'readable' }, interaction: new MultiSelectInteraction([{ id: 'one', label: 'One' }]).toJSON() };
    const strict = Artifact.fromJSON(wire);
    expect(strict.constructor).toBe(Artifact);
    expect(strict.interaction).toBeInstanceOf(MultiSelectInteraction);
    expect(strict.toJSON()).toEqual(wire);
    expect(parseArtifact(wire)?.toJSON()).toEqual(wire);
  });

  it('falls back to readable generic evidence for malformed known data', () => {
    const wire = {
      v: 1,
      data: { type: 'hypercli.table', columns: [{ key: 'same', label: 'One' }, { key: 'same', label: 'Two' }], rows: [] },
      interaction: new ReplyInteraction([{ id: 'keep', label: 'Keep' }]).toJSON(),
    };
    expect(() => Artifact.fromJSON(wire)).toThrow(TypeError);
    const artifact = parsedArtifact(wire);
    expect(artifact.constructor).toBe(Artifact);
    expect(artifact.interaction).toBeInstanceOf(ReplyInteraction);
    expect(artifact.toJSON()).toEqual(wire);
    expect(parseArtifactData(wire.data)?.constructor).toBe(Artifact);
    expect(parseArtifactData(wire.data)?.toJSON()).toEqual({ v: 1, data: wire.data });
  });

  it('never adds generic reply authority to host or existing connection evidence', () => {
    for (const data of [
      { type: 'hypercli.host-request', requestId: 'r', host: { handle: 'mbp' }, operation: { kind: 'connect', port: 1 } },
      { type: 'hypercli.connection-request', provider: 'github', can: ['Read'], cannot: ['Write'] },
    ]) {
      const wire = { v: 1, data, interaction: { kind: 'reply', options: [{ id: 'allow', label: 'Allow' }] } };
      const artifact = parsedArtifact(wire);
      expect(artifact.constructor).toBe(Artifact);
      expect(artifact.interaction).toBeInstanceOf(InertInteraction);
      expect(artifact.toJSON()).toEqual(wire);
    }
  });

  it('preserves an explicitly unsupported null interaction without confusing it with omission', () => {
    const artifact = parsedArtifact({ v: 1, data: {}, interaction: null });
    expect(artifact.interaction).toBeInstanceOf(InertInteraction);
    expect(artifact.toJSON()).toEqual({ v: 1, data: {}, interaction: null });
  });

  it.each([null, [], {}, { v: 2, data: {} }, { v: 1, data: [] }, { v: 1, data: {}, futureEnvelope: true },
    { v: 1, data: { bad: Number.NaN } }, { v: 1, data: {}, interaction: { kind: 'text', label: ' ' } }])(
    'returns null only when no valid readable v1 dictionary remains', value => {
      if (value && typeof value === 'object' && 'interaction' in value) {
        // Unsupported-but-valid interaction data is still readable, unlike malformed core envelopes.
        expect(parseArtifact(value)?.interaction).toBeInstanceOf(InertInteraction);
      } else expect(parseArtifact(value)).toBeNull();
    },
  );
});

describe('credential and rich-media safety', () => {
  const credential = fixtureFor(CredentialHandoffArtifact).input;

  it.each([
    { ...credential, password: 'never serialize this' },
    { ...credential, nested: { access_token: 'never serialize this' } },
    { ...credential, sessionRef: 'sess_demo_481' },
    { ...credential, callback: 'native' },
    { ...credential, vault: 'fake-vault' },
  ])('rejects secret, session, callback, and vault content rather than serializing it: %j', input => {
    expect(() => new CredentialHandoffArtifact(input as never)).toThrow(TypeError);
  });

  it.each([
    'http://broker.example/handoff',
    'https://user:password@broker.example/handoff',
    'https://broker.example/handoff?token=secret',
    'https://broker.example/handoff#access_token=secret',
    'https://broker.example/handoff?session_id=session',
  ])('rejects unprotected or credential-bearing handoff URL %s', handoffUrl => {
    expect(() => new CredentialHandoffArtifact({ ...credential, handoffUrl } as never)).toThrow(TypeError);
  });

  it('rejects viewer state rather than persisting it as artifact content', () => {
    const website = fixtureFor(WebsiteArtifact).input;
    for (const viewState of [{ zoom: 2 }, { currentPage: 3 }, { isPlaying: true }, { selected: 'scenario' }]) {
      expect(() => new WebsiteArtifact({ ...website, ...viewState } as never)).toThrow(TypeError);
    }
  });

  it('validates the Website route object instead of accepting a string or invalid port', () => {
    for (const route of [
      '/dashboard',
      { prefix: '/dashboard' },
      { prefix: '/dashboard', auth: true, port: 0 },
      { prefix: '/dashboard', auth: true, port: 65536 },
      { prefix: '/dashboard', auth: true, port: 1.5 },
      { prefix: '/dashboard', auth: true, currentRoute: '/other' },
    ]) expect(() => new WebsiteArtifact({ url: 'https://example.test', route } as never)).toThrow(TypeError);
    expect(new WebsiteArtifact({ url: 'https://example.test', route: { prefix: '/dashboard', port: 1, auth: true } }).toJSON().data.route).toEqual({
      prefix: '/dashboard', port: 1, auth: true,
    });
  });

  it('requires Video description, preserves optional audio, and validates duration, mediaType, captions, poster, and download', () => {
    const base = { url: 'https://example.test/video.mp4', description: 'Description', audio: false };
    const invalid = [
      { url: base.url, audio: false },
      { ...base, audio: 'no' },
      { ...base, durationSeconds: -1 },
      { ...base, durationSeconds: Number.POSITIVE_INFINITY },
      { ...base, mediaType: ' ' },
      { ...base, captions: [{ label: 'English', language: 'en', url: 'http://example.test/captions.vtt' }] },
      { ...base, captions: [{ label: 'English', language: 'en' }] },
      { ...base, posterUrl: 'data:image/png;base64,AA==' },
      { ...base, downloadUrl: 'https://example.test/video?token=secret' },
    ];
    for (const input of invalid) expect(() => new VideoArtifact(input as never)).toThrow(TypeError);
    const unknownAudio = new VideoArtifact({ url: base.url, description: base.description });
    expect(unknownAudio.toJSON().data).not.toHaveProperty('audio');
    expect(new VideoArtifact({ ...base, durationSeconds: 0, mediaType: 'video/mp4' }).toJSON().data).toMatchObject({ durationSeconds: 0, mediaType: 'video/mp4' });
  });

  it('requires literal PDF textFallback and validates optional positive pageCount/downloadUrl', () => {
    const base = { url: 'https://example.test/file.pdf', textFallback: '' };
    expect(new PdfArtifact(base).toJSON().data).toMatchObject({ textFallback: '' });
    for (const input of [
      { url: base.url },
      { ...base, pageCount: 0 },
      { ...base, pageCount: 1.5 },
      { ...base, downloadUrl: 'blob:local' },
      { ...base, url: 'file:///tmp/file.pdf' },
    ]) expect(() => new PdfArtifact(input as never)).toThrow(TypeError);
  });

  it('requires nonblank Image alt and positive optional dimensions, with no inline/source aliases', () => {
    for (const input of [
      { url: 'https://example.test/image.png', alt: ' ' },
      { url: 'https://example.test/image.png', alt: 'Image', width: 0 },
      { url: 'https://example.test/image.png', alt: 'Image', height: -1 },
      { sourceUrl: 'https://example.test/image.png', alt: 'Image' },
      { url: 'https://example.test/image.png', alt: 'Image', inlineBytes: 'AA==' },
    ]) expect(() => new ImageArtifact(input as never)).toThrow(TypeError);
  });

  it('allows rich metadata and fallback URLs to remain omitted without view or I/O fields', () => {
    expect(new ImageArtifact({ url: 'https://example.test/image.png', alt: 'Image' }).toJSON().data).toEqual({
      type: 'hypercli.image', url: 'https://example.test/image.png', alt: 'Image',
    });
    const video = new VideoArtifact({ url: 'https://example.test/video.mp4', description: 'Literal description', audio: false });
    expect(video.toJSON().data).toEqual({ type: 'hypercli.video', url: 'https://example.test/video.mp4', description: 'Literal description', audio: false });
    expect(video.toJSON().data).not.toHaveProperty('durationSeconds');
    expect(video.toJSON().data).not.toHaveProperty('captions');
    expect(video.toJSON().data).not.toHaveProperty('downloadUrl');
    expect(new PdfArtifact({ url: 'https://example.test/file.pdf', textFallback: '' }).toJSON().data).toEqual({
      type: 'hypercli.pdf', url: 'https://example.test/file.pdf', textFallback: '',
    });
  });
});

describe('closed contract cross-field validation', () => {
  it('requires every research citation to name an offered source', () => {
    const input = { ...fixtureFor(ResearchArtifact).input, claims: [{ text: 'Claim', citationIds: ['missing-source'] }] };
    expect(() => new ResearchArtifact(input as never)).toThrow(TypeError);
    const wire = { v: 1, data: { type: 'hypercli.research', ...input } };
    expect(() => Artifact.fromJSON(wire)).toThrow(TypeError);
    expect(parsedArtifact(wire)).not.toBeInstanceOf(ResearchArtifact);
  });

  it('keeps nested source IDs unique within their containing model', () => {
    const input = fixtureFor(AssumptionsArtifact).input;
    const sources = input.sources as readonly { id: string }[];
    const values = input.values as readonly Record<string, unknown>[];
    expect(() => new AssumptionsArtifact({ ...input, values: [{ ...values[0], source: sources[0] }] } as never)).toThrow(TypeError);
  });

  it('derives scope options and accepts only unique optional defaults, with required IDs handled centrally', () => {
    const input = fixtureFor(ScopePickerArtifact).input;
    const picker = new ScopePickerArtifact(input as never);
    expect(picker.interaction).toBeInstanceOf(MultiSelectInteraction);
    expect(picker.defaultOptionIds()).toEqual(['read', 'comment']);
    expect(() => new ScopePickerArtifact({ ...input, interaction: new MultiSelectInteraction([{ id: 'other', label: 'Other' }]) } as never)).toThrow(TypeError);
    for (const invalid of [
      { ...input, defaultSelectedIds: ['read'] },
      { ...input, defaultSelectedIds: ['comment', 'comment'] },
      { ...input, defaultSelectedIds: ['unknown'] },
      { ...input, optional: [{ id: 'read', label: 'Duplicate required ID' }] },
    ]) expect(() => new ScopePickerArtifact(invalid as never)).toThrow(TypeError);
  });

  it('requires exact recipe order rather than executable or partial flows', () => {
    const devops = fixtureFor(DevOpsRecipeArtifact).input;
    const reversed = { steps: [...(devops.steps as readonly unknown[])].reverse() };
    expect(() => new DevOpsRecipeArtifact(reversed as never)).toThrow(TypeError);
    const finance = fixtureFor(FinanceRecipeArtifact).input;
    expect(() => new FinanceRecipeArtifact({ steps: (finance.steps as readonly unknown[]).slice(0, -1) } as never)).toThrow(TypeError);
  });

  it('rejects invalid RFC 3339 times and nested unknown fields without partial typed parsing', () => {
    expect(() => new RecoveryArtifact({ ...fixtureFor(RecoveryArtifact).input, asOf: 'yesterday' } as never)).toThrow(TypeError);
    const wire = { v: 1, data: { type: 'hypercli.website', url: 'https://example.test', route: { prefix: '/safe', auth: false, currentPage: 2 } } };
    expect(() => Artifact.fromJSON(wire)).toThrow(TypeError);
    const fallback = parsedArtifact(wire);
    expect(fallback.constructor).toBe(Artifact);
    expect(fallback).not.toBeInstanceOf(WebsiteArtifact);
    expect(fallback.toJSON()).toEqual(wire);
  });
});

describe('direct native authoring remediation', () => {
  it('allows arbitrary nested J values without a deep keyword blacklist', () => {
    const value = { selected: 'local', session: { id: 'inert' }, grant: ['display'], cwd: '/literal' };
    const artifact = new AssumptionsArtifact({ values: [{ name: 'Nested', value, certainty: 'actual' }] });
    expect(artifact.toJSON().data).toMatchObject({ values: [{ name: 'Nested', value, certainty: 'actual' }] });
    expect(Artifact.fromJSON(artifact.toJSON()).toJSON()).toEqual(artifact.toJSON());
    expect(parseArtifact(artifact.toJSON())?.toJSON()).toEqual(artifact.toJSON());
  });

  it('uses calendar-aware RFC 3339 validation for real dates, times, and offsets', () => {
    const input = fixtureFor(RecoveryArtifact).input;
    for (const invalid of [
      '2023-02-29T00:00:00Z', '2023-02-30T00:00:00Z', '2024-02-30T00:00:00Z',
      '2024-01-01T24:00:00Z', '2024-01-01T00:60:00Z', '2024-01-01T00:00:00+24:00',
      '2024-01-01T00:00:00-24:00', '2024-01-01T00:00:00+01:60',
    ]) expect(() => new RecoveryArtifact({ ...input, asOf: invalid } as never)).toThrow(TypeError);
    for (const valid of ['2024-02-29T23:59:59Z', '2024-02-29T00:00:00+01:30', '2024-01-01T00:00:00-03:00']) {
      expect(new RecoveryArtifact({ ...input, asOf: valid } as never).toJSON().data).toHaveProperty('asOf', valid);
    }
  });

  it('requires only patch path/text and document name/content, without invented IDs or arithmetic', () => {
    expect(new PatchArtifact(patch).toJSON().data).toEqual({ type: 'hypercli.patch', ...patch });
    expect(() => new PatchArtifact({ ...patch, added: 1 } as never)).toThrow(TypeError);
    const document = new DocumentPreviewArtifact({ name: 'Plan', content: '' });
    expect(document.toJSON().data).toEqual({ type: 'hypercli.document-preview', name: 'Plan', content: '' });
    expect(document.toJSON().data).not.toHaveProperty('documentId');
    expect(document.toJSON().data).not.toHaveProperty('previewFacts');
  });

  it('allows task IDs to be omitted while preserving stable authored array order', () => {
    const checklist = new ChecklistArtifact({ tasks: [{ label: 'First', checked: false }, { label: 'Second', checked: true }] });
    expect(checklist.toJSON().data.tasks).toEqual([{ label: 'First', checked: false }, { label: 'Second', checked: true }]);
    const incident = new IncidentTimelineArtifact({
      events: [{ at, label: 'Recovered', tone: 'good' }], readiness: [{ label: 'Verify', checked: false }],
    });
    expect(incident.toJSON().data).toMatchObject({ events: [{ at, label: 'Recovered', tone: 'good' }], readiness: [{ label: 'Verify', checked: false }] });
    expect(() => new IncidentTimelineArtifact({ events: [{ at, label: 'Bad', tone: 'urgent' }], readiness: [] } as never)).toThrow(TypeError);
  });

  it('preserves sparse display scopes without manufacturing empty arrays', () => {
    const artifact = new IncrementalAuthorizationArtifact({
      reason: 'Comment', currentScope: {}, additionalScope: { write: ['Comment'] },
    });
    expect(artifact.toJSON().data).toMatchObject({ currentScope: {}, additionalScope: { write: ['Comment'] } });
    expect(artifact.toJSON().data.currentScope).not.toHaveProperty('resources');
    expect(artifact.toJSON().data.additionalScope).not.toHaveProperty('read');
  });

  it('does not require unobserved timestamps or opaque IDs', () => {
    const recovery = new RecoveryArtifact({ failure: 'Offline', retainedFacts: [], recoveryLabels: ['Keep cached'] });
    expect(recovery.toJSON().data).not.toHaveProperty('asOf');
    const user = new UserAddedArtifact({ participant: { displayName: 'Penny' }, role: 'Member', room: 'Launch' });
    expect(user.toJSON().data).not.toHaveProperty('at');
    expect(user.toJSON().data.participant).not.toHaveProperty('id');
    const granted = new AccessGrantedArtifact({ grantor: 'Owner', grantee: 'Atlas', subject: 'Repository', resource: 'repo', scope: {}, exclusions: [] });
    expect(granted.toJSON().data).not.toHaveProperty('grantedAt');
  });

  it('supports URL-less provenance without manufacturing IDs or links', () => {
    const source = { label: 'Operator note', description: 'Observed locally' };
    const artifact = new FindingsSummaryArtifact({ finding: 'Finding', supportingFacts: [{ label: 'Count', value: 1 }], sources: [source] });
    expect(artifact.toJSON().data.sources).toEqual([source]);
    expect(artifact.toJSON().data.sources[0]).not.toHaveProperty('url');
    expect(artifact.toJSON().data.sources[0]).not.toHaveProperty('id');
  });

  it('represents positive, zero, and negative burn without fake runway values', () => {
    const base = { currency: 'USD', cash: 100, netBurn: 10, calculation: 'Literal inputs' };
    expect(new CashRunwayArtifact(base).toJSON().data).toMatchObject(base);
    for (const netBurn of [0, -5]) {
      const artifact = new CashRunwayArtifact({ ...base, netBurn, runwayStatus: 'no-net-burn', noNetBurnReason: 'No ongoing burn' });
      expect(artifact.toJSON().data).toMatchObject({ netBurn, runwayStatus: 'no-net-burn' });
      expect(artifact.toJSON().data).not.toHaveProperty('netBurnRunwayMonths');
      expect(artifact.toJSON().data).not.toHaveProperty('cashOnlyFloorMonths');
      expect(artifact.toJSON().data).not.toHaveProperty('sources');
      expect(artifact.toJSON().data).not.toHaveProperty('averagingAssumptions');
    }
    expect(() => new CashRunwayArtifact({ ...base, netBurn: 0, netBurnRunwayMonths: 0 } as never)).toThrow(TypeError);
    expect(() => new CashRunwayArtifact({ ...base, runwayStatus: 'no-net-burn' } as never)).toThrow(TypeError);
  });

  it('supports point labels and validates the selected scenario endpoint without creating an answer', () => {
    const input = fixtureFor(ScenarioChartArtifact).input;
    const artifact = new ScenarioChartArtifact({
      ...input,
      scenarios: [{ id: 'base', label: 'Base', points: [{ x: 'Jan', y: 8, displayLabel: 'January', valueLabel: '8 months' }] }],
      selectedEndpoint: { scenarioId: 'base', pointIndex: 0, render: 'label-and-value' },
    });
    expect(artifact.toJSON().data).toHaveProperty('selectedEndpoint.render', 'label-and-value');
    expect(() => new ScenarioChartArtifact({ ...input, selectedEndpoint: { scenarioId: 'missing', pointIndex: 0, render: 'label' } } as never)).toThrow(TypeError);
    expect(() => new ScenarioChartArtifact({ ...input, selectedEndpoint: { scenarioId: 'base', pointIndex: 99, render: 'value' } } as never)).toThrow(TypeError);
  });

  it('accepts CI context and linked receivables drafts with repeated central source references', () => {
    const ci = new CiInvestigationArtifact({ ...fixtureFor(CiInvestigationArtifact).input, context: [{ label: 'Attempt', value: 1 }] } as never);
    expect(ci.toJSON().data).toHaveProperty('context[0].label', 'Attempt');
    const receivables = new ReceivablesDraftArtifact({
      invoices: [
        { id: 'invoice-1', customer: 'One', amount: 10, currency: 'USD', sourceId: 'source-1' },
        { id: 'invoice-2', customer: 'Two', amount: 20, currency: 'USD', sourceId: 'source-1' },
      ],
      drafts: [{ recipient: 'customer@example.test', subject: 'Invoice', body: 'Unsent', invoiceId: 'invoice-2' }],
      sources: [source],
    });
    expect(receivables.toJSON().data).toHaveProperty('drafts[0].invoiceId', 'invoice-2');
    expect(() => new ReceivablesDraftArtifact({
      invoices: [{ id: 'invoice-1', customer: 'One', amount: 10, currency: 'USD' }],
      drafts: [{ recipient: 'customer@example.test', subject: 'Invoice', body: 'Unsent', invoiceId: 'missing' }],
    } as never)).toThrow(TypeError);
    expect(() => new ReceivablesDraftArtifact({
      invoices: [{ id: 'invoice-1', customer: 'One', amount: 10, currency: 'USD', sourceId: 'missing' }],
      drafts: [{ recipient: 'customer@example.test', subject: 'Invoice', body: 'Unsent', invoiceId: 'invoice-1' }],
    } as never)).toThrow(TypeError);
  });

  it('keeps recipe descriptions, presentation roles, and named alternatives inert and ordered', () => {
    const input = fixtureFor(DevOpsRecipeArtifact).input;
    const artifact = new DevOpsRecipeArtifact({
      ...input,
      alternatives: [{ name: 'Inspection only', steps: [{ type: 'hypercli.findings-summary', title: 'Findings', description: 'Read only', role: 'presentation' }] }],
    });
    expect(artifact.toJSON().data).toHaveProperty('alternatives[0].name', 'Inspection only');
    expect(() => new DevOpsRecipeArtifact({
      ...input, alternatives: [{ name: 'Invalid', steps: [{ type: 'hypercli.image', title: 'Image' }] }],
    } as never)).toThrow(TypeError);
  });

  it('supports closed rich metadata and connection/activity attribution without implying authority', () => {
    expect(new ImageArtifact({ url: 'https://example.test/image.png', alt: 'Image', sizeBytes: 0, mediaType: 'image/png' }).toJSON().data).toMatchObject({ sizeBytes: 0, mediaType: 'image/png' });
    expect(new VideoArtifact({ url: 'https://example.test/video.mp4', description: 'Video', sizeBytes: 0 }).toJSON().data).toHaveProperty('sizeBytes', 0);
    expect(new PdfArtifact({ url: 'https://example.test/file.pdf', textFallback: '', sizeBytes: 0 }).toJSON().data).toHaveProperty('sizeBytes', 0);
    expect(() => new ImageArtifact({ url: 'https://example.test/image.png', alt: 'Image', sizeBytes: -1 } as never)).toThrow(TypeError);

    expect(new ConnectionSequenceArtifact({ ...fixtureFor(ConnectionSequenceArtifact).input,
      connectedIdentity: 'Agent assertion', authorizer: 'Attributed authorizer', receiptFacts: [{ label: 'Scope', value: 'Read' }] } as never).toJSON().data)
      .toHaveProperty('connectedIdentity', 'Agent assertion');
    expect(new SecretUseReceiptArtifact({ ...fixtureFor(SecretUseReceiptArtifact).input, accountAlias: 'Work account' } as never).toJSON().data)
      .toHaveProperty('accountAlias', 'Work account');
    expect(new ConnectionHealthArtifact({ accounts: [{ id: 'account', label: 'Account', resources: [{ id: 'repo', health: 'wrong-account', activeIdentity: 'current', requiredIdentity: 'required' }] }] }).toJSON().data)
      .toHaveProperty('accounts[0].resources[0].health', 'wrong-account');
    expect(new UserAddedArtifact({ ...fixtureFor(UserAddedArtifact).input, actor: 'Owner', consequence: 'Can read room' } as never).toJSON().data)
      .toHaveProperty('actor', 'Owner');
    expect(new AgentAddedArtifact({ ...fixtureFor(AgentAddedArtifact).input, actor: 'Owner', consequence: 'Provider access unchanged' } as never).toJSON().data)
      .toHaveProperty('consequence', 'Provider access unchanged');
  });

  it('requires approval artifactId and artifactRev together or neither', () => {
    const input = { requester: 'Atlas', action: 'Review', details: [{ label: 'Detail', value: 'Exact' }] };
    expect(new ApprovalNeededArtifact(input).toJSON().data).not.toHaveProperty('artifactId');
    expect(new ApprovalNeededArtifact({ ...input, artifactId: 'artifact-1', artifactRev: 1 }).toJSON().data).toMatchObject({ artifactId: 'artifact-1', artifactRev: 1 });
    expect(() => new ApprovalNeededArtifact({ ...input, artifactId: 'artifact-1' })).toThrow(TypeError);
    expect(() => new ApprovalNeededArtifact({ ...input, artifactRev: 1 })).toThrow(TypeError);
  });
});

describe('generated authoring catalog', () => {
  it('exposes exact JSON Schema and a constructor-validated full v1 example for every type', () => {
    expect(Object.keys(ARTIFACT_AUTHORING_CATALOG.types).sort()).toEqual(Object.keys(ARTIFACT_REGISTRY).sort());
    for (const [type, entry] of Object.entries(ARTIFACT_AUTHORING_CATALOG.types)) {
      const registration = ARTIFACT_REGISTRY[type];
      expect(entry.schema).toEqual(registration.schema);
      if (type === 'hypercli.host-request') {
        expect(entry.authoring).toBe('reference_only');
        expect(entry).not.toHaveProperty('example');
        expect(entry.note).toContain('never materialize');
        continue;
      }
      expect(entry.authoring).toBe('direct');
      expect(entry.example).toBeDefined();
      const parsed = Artifact.fromJSON(entry.example);
      expect(parsed.toJSON()).toEqual(entry.example);
      expect(parsed.toJSON().data.type).toBe(type);
    }
  });

  it('contains full reply, multi-select, text, picker, scope, credential, recipe, and existing-data examples', () => {
    for (const kind of ['reply', 'multi-select', 'text']) {
      const entry = ARTIFACT_AUTHORING_CATALOG.interactions[kind];
      expect(entry.artifactExample.interaction).toMatchObject({ kind });
      expect(Artifact.fromJSON(entry.artifactExample).toJSON()).toEqual(entry.artifactExample);
    }
    expect(Artifact.fromJSON(ARTIFACT_AUTHORING_CATALOG.types['hypercli.integration-picker'].example)).toBeInstanceOf(IntegrationPickerArtifact);
    expect(Artifact.fromJSON(ARTIFACT_AUTHORING_CATALOG.types['hypercli.scope-picker'].example)).toBeInstanceOf(ScopePickerArtifact);
    const credentialExample = ARTIFACT_AUTHORING_CATALOG.types['hypercli.credential-request'].example;
    expect(Artifact.fromJSON(credentialExample)).toBeInstanceOf(CredentialHandoffArtifact);
    expect(credentialExample?.interaction).toEqual({
      kind: 'reply', options: [{ id: 'handoff', label: 'Use protected handoff' }],
    });
    expect(Artifact.fromJSON(ARTIFACT_AUTHORING_CATALOG.types['hypercli.devops-recipe'].example)).toBeInstanceOf(DevOpsRecipeArtifact);
    expect(Artifact.fromJSON(ARTIFACT_AUTHORING_CATALOG.types['hypercli.finance-recipe'].example)).toBeInstanceOf(FinanceRecipeArtifact);
    expect(Artifact.fromJSON(ARTIFACT_AUTHORING_CATALOG.types['hypercli.table'].example)).toBeInstanceOf(TableArtifact);
    expect(Artifact.fromJSON(ARTIFACT_AUTHORING_CATALOG.types['hypercli.excerpt'].example)).toBeInstanceOf(ExcerptArtifact);
    expect(Artifact.fromJSON(ARTIFACT_AUTHORING_CATALOG.types['hypercli.link'].example)).toBeInstanceOf(LinkArtifact);
  });

  const canonicalSpec = new URL('../../../docs/ARTIFACTS-SPEC.md', import.meta.url);
  // Canonical docs live in the parent mono checkout, not standalone HyperCLI CI.
  it.runIf(existsSync(canonicalSpec))('validates the canonical documentation JSON artifact and interaction examples', () => {
    const spec = readFileSync(canonicalSpec, 'utf8');
    const kinds = new Set<string>();
    let publications = 0;
    for (const match of spec.matchAll(/```json\s*([\s\S]*?)```/g)) {
      const example = JSON.parse(match[1]) as Record<string, unknown>;
      if (example.artifact && typeof example.artifact === 'object') {
        const artifact = Artifact.fromJSON(example.artifact);
        expect(artifact.toJSON()).toEqual(example.artifact);
        publications++;
      }
      if (typeof example.kind === 'string' && ['reply', 'multi-select', 'text'].includes(example.kind)) {
        const artifact = Artifact.fromJSON({ v: 1, data: {}, interaction: example });
        expect(artifact.interaction?.toJSON()).toEqual(example);
        kinds.add(example.kind);
      }
    }
    expect(publications).toBeGreaterThan(0);
    expect(kinds).toEqual(new Set(['reply', 'multi-select', 'text']));
  });

  it('matches the committed generated JSON exactly', () => {
    const generated = JSON.parse(readFileSync(new URL('../generated/artifact-authoring-catalog.json', import.meta.url), 'utf8'));
    expect(generated).toEqual(JSON.parse(artifactAuthoringCatalogJSON()));
  });
});

describe('B06 pure link derivation', () => {
  it.each(['png', 'jpg', 'jpeg', 'gif', 'webp', 'avif'])('derives an immediate image for .%s without inventing dimensions', extension => {
    const url = `https://cdn.example.test/image.${extension.toUpperCase()}?download=1`;
    const result = deriveLinkArtifact(url);
    expect(result?.status).toBe('ready');
    expect(result?.artifact).toBeInstanceOf(ImageArtifact);
    expect(result?.artifact.toJSON().data).toMatchObject({ type: 'hypercli.image', url });
    expect(result?.artifact.toJSON().data).not.toHaveProperty('width');
    expect(result?.artifact.toJSON().data).not.toHaveProperty('height');
  });

  it.each(['mp4', 'webm', 'mov'])('derives .%s with unknown audio and preserves an explicit false hint', extension => {
    const url = `https://cdn.example.test/movie.${extension}`;
    const unknown = deriveLinkArtifact(url);
    expect(unknown?.status).toBe('ready');
    expect(unknown?.artifact).toBeInstanceOf(VideoArtifact);
    expect(unknown?.artifact.toJSON().data).toMatchObject({ type: 'hypercli.video', url });
    expect(unknown?.artifact.toJSON().data).not.toHaveProperty('audio');
    expect(unknown?.artifact.toJSON().data).not.toHaveProperty('durationSeconds');
    expect(unknown?.artifact.toJSON().data).not.toHaveProperty('mediaType');

    const noAudio = deriveLinkArtifact(url, { audio: false });
    expect(noAudio?.artifact.toJSON().data).toMatchObject({ type: 'hypercli.video', url, audio: false });
    const knownAudio = deriveLinkArtifact(url, { audio: true });
    expect(knownAudio?.artifact.toJSON().data).toMatchObject({ type: 'hypercli.video', url, audio: true });
  });

  it('derives PDF with an honest empty text fallback and no page count', () => {
    const result = deriveLinkArtifact('https://cdn.example.test/report.PDF');
    expect(result?.status).toBe('ready');
    expect(result?.artifact).toBeInstanceOf(PdfArtifact);
    expect(result?.artifact.toJSON().data).toMatchObject({ type: 'hypercli.pdf', textFallback: '' });
    expect(result?.artifact.toJSON().data).not.toHaveProperty('pageCount');
  });

  it('distinguishes a hypercli.app website awaiting observed content type from a ready website', () => {
    const url = 'https://agent.hypercli.app/non-obvious';
    const pending = deriveLinkArtifact(url);
    expect(pending).toMatchObject({ status: 'website-needs-content-type' });
    expect(pending?.artifact).toBeInstanceOf(WebsiteArtifact);
    expect(pending?.artifact.toJSON().data).toMatchObject({ type: 'hypercli.website', url, textFallback: url });

    const ready = deriveLinkArtifact(url, { contentType: 'text/html; charset=utf-8' });
    expect(ready).toMatchObject({ status: 'ready' });
    expect(ready?.artifact).toBeInstanceOf(WebsiteArtifact);
  });

  it('uses observed content type only for non-obvious hypercli.app links', () => {
    const url = 'https://agent.hypercli.app/download';
    for (const [contentType, model] of [
      ['image/png', ImageArtifact],
      ['application/pdf', PdfArtifact],
      ['video/webm', VideoArtifact],
    ] as const) {
      const result = deriveLinkArtifact(url, { contentType, ...(model === VideoArtifact ? { audio: true } : {}) });
      expect(result?.status).toBe('ready');
      expect(result?.artifact).toBeInstanceOf(model);
    }
    expect(deriveLinkArtifact(url, { contentType: 'text/plain' })).toBeNull();
    expect(deriveLinkArtifact('https://example.test/download', { contentType: 'image/png' })).toBeNull();
    expect(deriveLinkArtifact('https://example.test/unknown')).toBeNull();
  });

  it('bounds, dedupes, and orders reply-text derivations while preserving the first authored URL', () => {
    const image = 'https://cdn.example.test/first.png';
    const website = 'https://agent.hypercli.app/page';
    const pdf = 'https://cdn.example.test/report.pdf';
    const video = 'https://cdn.example.test/movie.mp4';
    const text = [
      `[first](${image}).`,
      'HTTPS://CDN.EXAMPLE.TEST/first.png',
      'https://example.test/no-preview',
      website,
      pdf,
      video,
      'https://cdn.example.test/fifth.gif',
    ].join(' ');
    const results = deriveLinkArtifactsFromText(text, { observations: { [video]: { audio: false } } });

    expect(results).toHaveLength(4);
    expect(results.map(result => result.artifact.toJSON().data.type)).toEqual([
      'hypercli.image', 'hypercli.website', 'hypercli.pdf', 'hypercli.video',
    ]);
    expect(results[0].artifact.toJSON().data.url).toBe(image);
    expect(results[1].status).toBe('website-needs-content-type');
    expect(results.some(result => result.artifact.toJSON().data.url === 'https://cdn.example.test/fifth.gif')).toBe(false);
  });

  it('rejects insecure, credentialed, token-bearing, and unknown links without artifacts', () => {
    const rejected = [
      'http://cdn.example.test/image.png',
      'javascript:alert(1)',
      'https://user:password@cdn.example.test/image.png',
      'https://cdn.example.test/image.png?jwt=placeholder',
      'https://cdn.example.test/image.png#proof=placeholder',
      'https://cdn.example.test/movie.mp4?api_key=placeholder',
    ];
    for (const url of rejected) expect(deriveLinkArtifact(url, { audio: true })).toBeNull();
    expect(deriveLinkArtifactsFromText(rejected.join(' '), {
      observations: { 'https://cdn.example.test/movie.mp4?api_key=placeholder': { audio: true } },
    })).toEqual([]);
  });

  it('performs no fetch and manufactures no artifact identity, revision, session, decision, or receipt', () => {
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    try {
      const results = deriveLinkArtifactsFromText('https://cdn.example.test/image.png https://agent.hypercli.app/page');
      expect(fetch).not.toHaveBeenCalled();
      for (const result of results) {
        const dictionary = result.artifact.toJSON() as unknown as Record<string, unknown>;
        expect(Object.keys(dictionary).sort()).toEqual(['data', 'v']);
        for (const key of ['artifactId', 'rev', 'uri', 'sessionId', 'sessionRef', 'decision', 'receipt']) {
          expect(dictionary).not.toHaveProperty(key);
          expect(dictionary.data).not.toHaveProperty(key);
        }
      }
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
