# @hypercli.com/sdk

TypeScript SDK for HyperCLI API - GPU cloud compute made simple.

## Installation

```bash
npm install @hypercli.com/sdk
```

**Dependencies:**
- `ws` - WebSocket client for log streaming
- Node.js 18+ (uses native `fetch`)

## Migrating image and launch config imports

Use `DEFAULT_CODING_AGENT_IMAGES` in place of `DEFAULT_BUZZ_CODING_AGENT_IMAGES`.
For `OPENCODE`, `CODEX`, `CLAUDE_CODE`, `GOOSE`, and `KIMI_CODE`, drop `BUZZ_`
from the image constant name (for example, `DEFAULT_CODEX_IMAGE`).
These constants expose production aliases for explicit image overrides.
Use the runtime label `buzz-agent` to select native Buzz Agent.

The `./agents` entry point no longer exports `flattenLaunchConfig` or
`LaunchConfigFlatMap`. For individual paths, import `getLaunchConfigValue`
from `@hypercli.com/sdk/agents` and call it with the original config and a path
such as `routes.desktop.port`. Applications that need every flattened key
must traverse the nested configuration themselves.

## Mutation delivery

Render submissions and runner mutations use `singleTransmission: true`.
For JSON requests, pass this option as the third argument to `HTTPClient.post`,
`patch` or `delete` (use `undefined` for an omitted body). It forces one SDK
attempt and rejects redirects. Node fetch receives a non-replayable stream
to prevent automatic resubmission after HTTP 421, including for empty DELETE.
JSON uploads may use chunked transfer encoding.

Browsers retain ordinary fetch bodies. Browser fetch provides no portable way
to disable internal 421 retries. If delivery is uncertain, check server state
before retrying; this option cannot guarantee exactly-once processing.

## Top-up redemption migration

`client.billing.redeemTopUpCode(code)` is **Node.js only**. The browser
binding rejects redemption before sending a request because browser fetch
can replay a POST after HTTP 421. Other browser billing methods are unchanged.

`TopUpCodeRedemption` and `hyper topup redeem --json` no longer include
`userId` or `newBalance.userId`. The SDK verifies that the two owner IDs
match, then discards them. Use the authenticated account context for the
owner and `transactionId` to identify the credit. `billing.balance()` still
returns the ordinary `Balance` shape.

Keep `amountUsd` as a six-decimal string and `amountUnits` as integer
micro-dollars. A precision mismatch or unsafe integer invalidates the
receipt. Check transaction history before retrying after an invalid or
missing receipt, a transport error, or HTTP 5xx.

## Vanilla ACP v1 (breaking API change)

Standard form elicitation is available through `onElicitationRequest` or
`setElicitationHandler`. Advertise `clientCapabilities: { elicitation: { form: {} } }`
when implementing a responder. The callback receives the untouched standard
request and its AbortSignal, and returns `accept` with native `content`, `decline`,
or `cancel`. Without a handler the SDK returns a standard no-responder error;
it never manufactures user answers. The SDK does not choose or render fields.

ACP permission callbacks (`onPermissionRequest`, `setPermissionHandler`) and the
exported `RequestPermissionRequest` use the upstream v1 shape: `request.toolCall`.
All offered permission options reach the callback, including unfamiliar kinds.
Without a handler,
the SDK answers `cancelled`; it never chooses a permission automatically.

Session setup and configuration retain native v1 shapes, including
`configOptions[].id` and native `modes`. `setConfigOption(sessionId, option.id, value)`
sends the standard v1 request. Optional runtime capabilities are not guaranteed.

Concurrent `prompt` calls each own their correlated native terminal result.
They do not require REST receipts, and uncertain input is never resent.
Use `AcpTurnDriver` when the consumer wants serialized turns.

## Quick Start

```typescript
import { HyperCLI } from '@hypercli.com/sdk';

// Initialize client (uses HYPER_API_KEY from env or ~/.hypercli/config)
const client = new HyperCLI();

// Check balance
const balance = await client.billing.balance();
console.log(`Balance: $${balance.total}`);

// Preview a GPU job without starting it
const job = await client.jobs.create({
  image: 'nvidia/cuda:12.0-runtime-ubuntu22.04',
  gpuType: 'l40s',
  gpuCount: 1,
  command: 'python train.py',
  dryRun: true,
  env: { MODEL: 'llama-3' },
});

console.log('Dry-run result:', job);
```

## Configuration

Set your API key via:
1. Environment variable: `export HYPER_API_KEY=your_key`
2. Config file: `~/.hypercli/config`
3. Constructor: `new HyperCLI({ apiKey: 'your_key' })`

```typescript
import { configure } from '@hypercli.com/sdk';

// Save to ~/.hypercli/config
configure('your_api_key');
```

## Examples

### Product artifacts

The root and browser entries export the same dependency-free artifact value
objects. They construct and parse the unchanged plain
`{v:1,title?,data,interaction?}` envelope; they perform **no I/O**, create no
artifact ID/revision/grant/callback, and do not fetch rich sources. Constructors
defensively copy and freeze JSON, preserve authored order, and return a fresh
plain dictionary from `toJSON()` (also used by `JSON.stringify`).

#### Construction, registry, and parsing

```typescript
import {
  Artifact,
  ARTIFACT_REGISTRY,
  ARTIFACT_AUTHORING_CATALOG,
  ReplyInteraction,
  MultiSelectInteraction,
  TextInteraction,
  parseArtifact,
  parseArtifactData,
} from '@hypercli.com/sdk';

const evidence = new Artifact(
  { finding: 'Two checks need attention', failed: 2 },
  { title: 'Build result' },
);
const question = new Artifact({}, {
  title: 'Do you like pizza?',
  interaction: new ReplyInteraction([
    { id: 'fuzzy_yes', label: 'Yes' },
    { id: 'fuzzy_no', label: 'No' },
  ]),
});

const multi = new MultiSelectInteraction([
  { id: 'status', label: 'Current status' },
  { id: 'next', label: 'Next steps' },
]);
multi.canonicalOptionIds(['next', 'status']); // ['status', 'next']

const note = new TextInteraction({ label: 'Anything else?', maxLength: 240 });
note.normalizeAnswer('  Include the migration caveat.  ');
// 'Include the migration caveat.'

const image = ARTIFACT_REGISTRY['hypercli.image'].fromData({
  url: 'https://example.test/chart.png',
  alt: 'Two failed checks and eight passed checks',
});
```

Pass typed constructor data **without** `type`; the model supplies its exact
`data.type`. Options are `{title?, interaction?}`. `HostRequestArtifact` and
`ConnectionRequestArtifact` are evidence-only and reject interactions.
`IntegrationRequestArtifact` is a purpose-requiring authoring specialization of
`ConnectionRequestArtifact`: it emits `reason:purpose` on the shared
`hypercli.connection-request` type and has no `hypercli.integration-request`
alias. `ARTIFACT_REGISTRY` has exactly 51 unique canonical types and maps each to
`{dataType,schema,authoring,example?,fromData(data,options?)}`; the integration
specialization is not registered twice. `schema` is exact full-data JSON Schema with
a required discriminator, and `example` is a constructor-validated full v1 dictionary.
Host alone has `authoring:"reference_only"`, a reference note, and no direct example.

`ARTIFACT_AUTHORING_CATALOG` combines those registrations with the envelope and all
three interaction schemas/examples. `artifactAuthoringCatalogJSON()` emits stable
pretty JSON. The same catalog is packaged as
`@hypercli.com/sdk/artifact-authoring-catalog.json` and served by Hyper-ACP at
`hypercli://artifacts/authoring-catalog` on explicit request. MCP `resources/list`
advertises only `hypercli://artifacts/authoring-catalog/index`. Read that index
for exact type keys, authoring availability, interaction kinds and URI patterns.
Use `uris.envelope` or replace `{key}` in the selected `uris.types` or
`uris.interactions` `schema` or `example` URI. Generated parity is checked at prepack.

| API | Exact behavior |
| --- | --- |
| `Artifact.fromJSON(value)` | Strict v1 envelope decoding. Returns the registered typed model for valid known data and generic `Artifact` for unknown `data.type`. Throws `TypeError` for an invalid envelope/JSON, malformed known data, or unsupported interaction. |
| `parseArtifact(value)` | Tolerant envelope parsing returning `Artifact \| null`. Malformed known data falls back to generic readable evidence; unsupported interaction JSON round-trips as inert `InertInteraction`; only an unreadable/invalid v1 dictionary returns `null`. A supported interaction on host/connection evidence is also made inert. |
| `parseArtifactData(value)` | Tolerant data-only parsing returning `Artifact \| null`, with no envelope title. Unknown or malformed registered data becomes generic `Artifact`; a non-object or invalid JSON value returns `null`. IntegrationPicker and ScopePicker still derive their documented interaction from the validated data. |

A failed typed parse never becomes a partially trusted renderer. Session reads
apply the same interaction gate: unsupported interaction shapes are withheld
from controls while other display fields remain readable.

#### Portable semantic HTML previews

Every artifact exposes `htmlPreview()`. Non-overriding subclasses inherit the
generic implementation; `TableArtifact`, `ActivityProgressArtifact`,
`ScenarioChartArtifact`, and `DocumentPreviewArtifact` override it. Built-in
implementations return inert semantic HTML/SVG, perform no I/O, and never change
the exact publication envelope. There is no HTML artifact class or additional
`data.type`.

```typescript
import {
  ReplyInteraction,
  ScenarioChartArtifact,
  assertInertHtml,
  htmlActions,
  htmlDocument,
  htmlSection,
} from '@hypercli.com/sdk';

const chart = new ScenarioChartArtifact({
  scenarios: [{ id: 'base', label: 'Base', points: [{ x: 'Jan', y: 8 }, { x: 'Feb', y: -2 }] }],
  xLabel: 'Month', yLabel: 'Runway', assumptions: ['Stable burn'], caveat: 'Not a prediction',
});
const html = assertInertHtml(chart.htmlPreview());
const envelope = chart.toJSON(); // still exactly {v:1,data}; publish this, not html

const interaction = new ReplyInteraction([{ id: 'yes', label: 'Yes' }]);
const directlyComposed = htmlDocument({
  body: htmlSection({ title: 'Decision', body: html }) + htmlActions(interaction),
});
```

`htmlDocument`, `htmlSection`, `htmlMetric`, `htmlTable`, `htmlList`, and
`htmlScenarioChart` compose semantic content; `escapeHtml` preserves literals.
`htmlDocument({ title?, subtitle?, body })` requires `body`; its optional header
is for standalone export. App projections omit both `title` and `subtitle` to
avoid duplicating the app card title. There is deliberately no `htmlCard()`
helper. One bounded iframe remains mounted while the app shell switches between
inline and expanded modal layouts.

A third-party override is arbitrary consumer code, not a built-in inertness
guarantee. App deserialization never reconstructs or invokes it. Existing
specialized renderers and generic literal fields/replies remain supported;
generic and unknown future models expose the generic HTML projection through
exact Open revision inspection.

`assertInertHtml` returns the original string or throws `TypeError`; it does not
sanitize markup. The agent-supplied fragment has a 256 KiB byte cap, depth 32,
4096 elements, 64 actions, and one text-answer control, exported as
`HTML_PREVIEW_MAX_BYTES`, `HTML_PREVIEW_MAX_DEPTH`, `HTML_PREVIEW_MAX_NODES`, and
`HTML_PREVIEW_MAX_ACTIONS`. Scripts, event attributes, inline CSS, forms,
navigation, external/resource URLs, active SVG, malformed markup, invalid
Unicode, and browser-ambiguous attributes are rejected before the app adds its
fixed client-owned CSS and exact-URL bridge.

`htmlActions(interaction, dismissLabel = 'Dismiss')` requires an already
validated interaction value object and always appends dismissal. It validates
the resulting markup, not the interaction's option/text semantics. **No
production `htmlPreview()` calls `htmlActions()`, and publication never transmits
HTML.** Ordinary published questions use the existing outer-card controls. Fixed
iframe actions work only when directly composed HTML is supplied to
`HtmlArtifactView`; `directlyComposed` above does not create a publication
channel. The app then checks its exact opaque frame/channel and offered
interaction before using the ordinary exact-revision resolution path.

Agent base images install this package and its production dependencies at
`/opt/hypercli/sdk` and link `/node_modules/@hypercli.com/sdk` to it. Node's
native ancestor lookup makes ordinary `import ... from '@hypercli.com/sdk'` work
from the agent workspace without network access, even when persistent storage
masks `/home/node`; no SDK content is added to the synced home directory.

#### B06 app-local link derivation

`deriveLinkArtifact(value, observed?)` derives one inert website/image/video/PDF
preview model from a recognized, credential-free HTTPS link, or returns `null`.
For a non-obvious `hypercli.app` link, supply an already-observed `contentType`;
without it the result is `website-needs-content-type`. Only explicit known
`audio:boolean` metadata is serialized for video: `false` means No audio, `true`
means known audio, and omitted audio remains unknown and absent—never guessed as
`false`.

`deriveLinkArtifactsFromText(text, {observations?})` returns at most **four
unique safe HTTPS derivations** in first-observed order, deduplicating by
canonical `URL.href` while preserving the first authored URL spelling.
`observations` supplies only already-observed `contentType`/explicit `audio`,
keyed by the exact authored URL or canonical `URL.href`:

```typescript
import { deriveLinkArtifact, deriveLinkArtifactsFromText } from '@hypercli.com/sdk';

const unknownAudio = deriveLinkArtifact('https://cdn.example.test/demo.mp4');
// unknownAudio?.artifact.toJSON().data omits audio; unknown is not false.
const previews = deriveLinkArtifactsFromText(replyText, {
  observations: {
    'https://agent.hypercli.app/report': { contentType: 'text/html; charset=utf-8' },
    'https://cdn.example.test/silent.mp4': { audio: false },
  },
});
```

Both helpers perform **no I/O** and manufacture no artifact ID, revision, URI,
session, decision, or receipt. **B06 is app-derived, not-backend-published
preview provenance, not a new wire type or `data.type`.** Derived models remain
inert until the ordinary deliberate app Load/Open action; derivation neither
publishes nor fetches them.

#### Interaction and exact resolution semantics

The three interaction value objects are orthogonal to artifact data types; quick
replies use generic `Artifact` plus `ReplyInteraction`, not another `data.type`.

| Kind | Closed authored shape | Closed human answer |
| --- | --- | --- |
| `reply` | `{kind:"reply",options:{id,label}[1..8]}` with nonblank strings and unique IDs | `{intent:"choose",optionId}` with one exact offered ID |
| `multi-select` | `{kind:"multi-select",options:{id,label}[1..8]}` with the same option rules | `{intent:"choose",optionIds}` with a nonempty distinct offered set |
| `text` | `{kind:"text",label,maxLength?,placeholder?}`; nonblank label, integer max 1–240 (default/effective 240), optional string placeholder | `{intent:"answer",text}` after ECMAScript trim; nonempty and at most the effective limit in Unicode code points |

`MultiSelectInteraction.canonicalOptionIds()` validates the complete set and
emits authored option order. Backend also canonicalizes a valid submitted set
into that order; selection/click order is not the answer. Empty selection is not
dismissal. `TextInteraction.normalizeAnswer()` applies trim and the interaction's
custom/effective code-point bound; use it before constructing a text resolution.
Placeholders are never answers. Option labels/IDs are literal, not handlers,
permissions, indexes, or fuzzy-match inputs.

`SessionsAPI.resolveArtifact(sessionId, artifactId, request)` is only for the
authenticated human DM owner's deliberate product choice/dismissal, never an
agent, native permission callback, or elicitation callback. Its closed request is
`{v:1,rev,requestId,intent,...}` with exactly one allowed answer variant:

```typescript
import type { ArtifactResolutionRequest } from '@hypercli.com/sdk';

const replyResolution: ArtifactResolutionRequest = {
  v: 1, rev: 1, requestId: 'resolve-pizza-1',
  intent: 'choose', optionId: 'fuzzy_yes',
};
const multiResolution: ArtifactResolutionRequest = {
  v: 1, rev: 1, requestId: 'resolve-update-1',
  intent: 'choose', optionIds: multi.canonicalOptionIds(['next', 'status']),
};
const textResolution: ArtifactResolutionRequest = {
  v: 1, rev: 1, requestId: 'resolve-note-1',
  intent: 'answer', text: note.normalizeAnswer('  Include the migration caveat.  '),
};
const dismissal: ArtifactResolutionRequest = {
  v: 1, rev: 1, requestId: 'resolve-pizza-dismiss-1', intent: 'dismiss',
};
```

Dismissal forbids `optionId`, `optionIds`, and `text`, even when undefined/null;
choice and answer variants likewise forbid one another's fields. `requestId` is
valid Unicode, nonblank, and at most 128 code points. Backend derives the actor
and checks the exact offered values. The SDK URL-encodes session/artifact path
segments and returns the current `ArtifactRevision`.

Questions begin `pending` with a Backend-assigned five-minute `expiresAt` and
settle once as `answered`, `dismissed`, or `expired`. Answer receipts contain the
corresponding `optionId`, canonical authored-order `optionIds`, or trimmed
`text`, plus `requestId`, `actorId`, and `resolvedAt`. Dismissal has no answer
field; expiry has no human receipt. Current decisions/receipts never edit the
immutable artifact or increment `rev`. Change answer, Reset, restoration,
another request key, or a stale pending projection cannot reopen a terminal
answer. Expiry is persisted lazily by an authorized current/revision read or a
late owner resolution, not by a synthetic turn.

In the native app, an answered generic single-choice `ReplyInteraction` can offer
**Change answer** when the composer is available. It reveals the exact original
options and drafts a new explicit ordinary user follow-up in the app composer.
This is only a composer draft: it never reopens or mutates the terminal artifact
or receipt, creates a second resolution, auto-sends, or synthesizes a turn. Dismissed and expired replies
remain inspection-only. `MultiSelectInteraction` and `TextInteraction` do not get
terminal Change/Reset controls.

Resolution idempotency is scoped by session + artifact + authenticated actor +
`requestId`. Replay of the identical complete accepted body returns its original
receipt without a new row, even after settlement/deadline; changing revision,
intent, selected set, or trimmed text under that key conflicts with `409`. A new
key after answered/dismissed gets `409`; a late new submission gets `410` and may
commit expiry. Other contract errors are `403` for missing owner authority,
non-disclosing `404` for absent/invisible artifacts, and `422` for malformed
input or unknown options. Retry an uncertain submission only with the identical
complete body and key; never automatically retry a conflict or mint a fresh key
for the same gesture.

Use `await client.sessions.artifactRevision(sessionId, artifactId, rev)` for an
authorized exact-revision read. Its DTO has `sessionId`, `artifactId`, `rev`,
`uri`, immutable `artifact`, `provenance`, optional `decision`/`expiresAt`, and
optional answer/dismissal `receipt`. `artifactRevisionFromSessionEvent()` narrows
only a committed full artifact publication for the exact session; a resolution
row intentionally returns `null`. Neither native ACP replay nor a product
resolution creates a prompt or turn.

For an agent publishing through MCP, `wait_artifact`—not an SDK method—accepts
exactly `targetSessionId`, `artifactId`, and `rev` from the publication receipt.
Without `waitSeconds` it reads once. With `waitSeconds` from 1 through 30 it
rechecks the authorized revision until settled or the wait expires. A pending
result is the last observed state, not dismissal, expiry, delivery, or proof of
viewing. The durable receipt survives the MCP call and runtime reconnects.

Publication or tool success means revision 1 committed, not that a human saw or
answered it. No answer label—including Approve, Allow, Send, Publish, Run, Share,
Notify, Remind, Deploy, Pay, or Revoke—executes that verb. Product answers never
synthesize a user bubble, agent acknowledgment, native callback, prompt, turn,
schedule, deployment, send/publication, grant, or money movement.

#### Complete 51-type constructor registry

Read exact schemas and constructor-validated full v1 examples from the SDK-generated authoring catalog.

The SDK schema objects also generate `ARTIFACT_AUTHORING_CATALOG`,
`artifactAuthoringCatalogJSON()`, the packaged
`@hypercli.com/sdk/artifact-authoring-catalog.json`, and Hyper-ACP's
`hypercli://artifacts/authoring-catalog` resource. Every direct-authoring entry has
exact JSON Schema plus a constructor-validated full v1 example. Host has a
`reference_only` schema and note with no direct example. The model tool points
to the compact `/index`. SDK tests validate the examples against the generated
catalog. `J` remains arbitrary JSON; there is no deep
keyword blacklist. Closed fields, explicit credential guards, and URL policy supply
the actual restrictions. Host/connection evidence interactions are rejected by the
producer, while unknown future types retain generic fallback.

The existing `hypercli.host-request`, `hypercli.connection-request`,
`hypercli.table`, `hypercli.excerpt`, and `hypercli.link` shapes are unchanged.
Host/connection remain closed; table/excerpt/link retain their existing support
for additional inert display facts. The new typed models below are closed to
their listed fields. Every nested object is likewise closed. Required fields have
no `?`; optional fields use `?`. Arrays are ordered, strings valid Unicode,
numbers finite, and counts nonnegative integers. `S` means a string that is
nonblank after ECMAScript trim and is otherwise preserved verbatim, `J` any valid
JSON value, `Time` a calendar-valid RFC 3339 timestamp with valid time/offset, and
`Url` a valid absolute **credential-free HTTPS** URL with no username, password,
or secret-bearing query/fragment. Constructors preserve the authored URL string;
validation is not a fetch or proof of safety, ownership, or availability.

Shared nested shapes keep the model table precise without introducing envelope
fields:

| Name | Closed shape and meaning |
| --- | --- |
| `Fact` | `{label:S,value:J}`; values retain empty, zero, false, null, and nested distinctions. |
| `Link` | `{label:S,url:Url}`. |
| `Source` | `{id?:S,label:S,url?:Url,publisher?:S,description?:S,retrievedAt?:Time}`; label/description provenance needs no invented ID or URL. IDs are unique when defined; central sources permit repeated `sourceId` references. |
| `Scope` | `{resources?:S[],read?:S[],write?:S[],exclusions?:S[]}`; sparse exact authored display scope with omitted arrays preserved, never a grant or raw OAuth-scope mapping. |
| `Check` | `{label:S,status:"passed"\|"failed"\|"pending"\|"unknown",detail?:S}`. |
| `Task` | `{id?:S,label:S,checked:boolean}`; IDs are unique when supplied and stable array index is sufficient otherwise. |
| `ExcerptData` | `{text:string,format?:"plain"\|"code"\|"diff",path?:S}`; `path` is display-only and is never read. |
| `PatchData` | `{path:S,text:string}`; added/removed/context counts are presentation-derived, never agent-supplied arithmetic, and the patch is preview-only. |
| `Draft` | `{recipient:S,subject:string,body:string}`; always unsent unless a separate real authority surface proves otherwise. |
| `ProviderChoice` | `{id:S,label:S,description?:S,resources:S[],handoffUrl?:Url}`; IDs are unique and choosing one does not connect it. |
| `ScopeCapability` | `{id:S,label:S,description?:S}`; IDs are unique across required and optional capabilities. |
| `RecipeStep` | `{type:S,title:S,description?:string,role?:string}`; description/role are presentation-only. |
| `RecipeAlternative` | `{name:S,steps:RecipeStep[]}`; a named inert alternative sequence uses only known steps from its recipe. |
| `JobDescriptor` | `{jobId:S,state:S,image:S,gpuType:S,gpuCount:integer≥1,region:string,runtimeSeconds:integer,elapsedSeconds:integer,timeLeftSeconds:integer,pricePerHour:number≥0,interruptible:boolean,hostname?:S,createdAt?:Time,startedAt?:Time}`. Credential-free current/supplied job evidence; state remains open to future Backend values. |
| `GpuMetric` | `{index:integer,name:string,utilization:number,memoryUsed:number≥0,memoryTotal:number≥0,temperature:number,powerDraw:number≥0}`. |
| `SystemMetric` | `{cpuPercent:number,cpuCores:number≥0,cpuUnixPercent:number,memoryUsed:number≥0,memoryLimit:number≥0}`. |
| `GpuMetricHistorySample` | `{at:Time,gpus:{index:integer,utilization:number,memoryPercent:number,powerDraw:number≥0}[]}`; a sparse observed capture, never an interpolated row. |

The complete `hypercli.*` registry implied by the inventory is:

| SDK model | Exact `data.type` | Minimum closed data supplied to the constructor |
| --- | --- | --- |
| `HostRequestArtifact` | `hypercli.host-request` | Existing `{requestId:S,host:{handle:S},operation:{kind:"connect",port:integer}\|{kind:"exec",argv:string[],cwd?:string,timeout?:integer,piped_stdin?:boolean}}`, unchanged: requestId is at most 128 code points; connect port is 1–65535; exec has 1–256 literal arguments with a nonempty executable, optional 1–300-second timeout, and no NUL arguments. Evidence-only and correlated only with the separate live native publisher. |
| `ConnectionRequestArtifact`, `IntegrationRequestArtifact` | `hypercli.connection-request` | Existing `{provider:S,can:S[],cannot:S[],reason?:string}`, unchanged and shared; `can` and `cannot` are nonempty arrays of nonblank strings. There is no `hypercli.integration-request` alias. Connect state comes only from the existing integration surface. App **Not now** only focuses an honest manual composer continuation; it does not dismiss the request, mutate provider/integration state, or create another alias. |
| `TableArtifact` | `hypercli.table` | Existing `{columns:{key:S,label:S}[1..8],rows:Record<string,J>[]}` with unique column keys, plus existing inert display facts. |
| `ExcerptArtifact` | `hypercli.excerpt` | Existing `{text:string,format?:"plain"\|"code"\|"diff",path?:S}`, plus existing inert display facts. File/line/run context and relevant/total counts remain display facts until separately typed. The app bounds collapsed previews to 12 lines and 1,600 Unicode code points, with accessible expand/collapse and exact full-text copy. Heavy diff expansion is app presentation, not a new SDK model or protocol feature. |
| `LinkArtifact` | `hypercli.link` | Existing `{url:Url,description?:string}`, plus existing inert display facts. Rendering never fetches or auto-opens it. |
| `AssumptionsArtifact` | `hypercli.assumptions` | `{values:{name:S,value:J,certainty:"actual"\|"estimated"\|"user-supplied",source?:Source,sourceId?:S}[],asOf?:Time,scope?:Scope,sources?:Source[]}`. Values and sources are read-only; source/sourceId are mutually exclusive and repeated references are allowed. |
| `ActivityProgressArtifact` | `hypercli.activity-progress` | `{steps:{id?:S,label:S,state:"pending"\|"active"\|"complete"\|"failed",detail?:S}[],result?:J}` with unique step IDs. This is an immutable published snapshot; active state is textual last-observed activity, never a permanent spinner. Live thinking, cancellation, and tool activity remain on their separate real surfaces. |
| `RecoveryArtifact` | `hypercli.recovery` | `{failure:S,retainedFacts:Fact[],asOf?:Time,recoveryLabels:S[],cacheCutoff?:Time,handoffUrl?:Url}`. Recovery labels are inert; only a real integration may reconnect or refresh. |
| `ScopedDraftPermissionArtifact` | `hypercli.scoped-draft-permission` | `{reason:S,repository:S,branch:S,draftCount:integer,oneTimeScope:Scope,exclusions:S[],noWriteAlternative:S}`. An Allow label grants nothing by itself. |
| `ActionApprovalArtifact` | `hypercli.action-approval` | `{action:S,count:integer,recipients:S[],content:string,timing:S,sideEffects:S[]}`. Approval and Keep unsent are authored answers, not send/publish authority. |
| `RecurringActionApprovalArtifact` | `hypercli.recurring-action-approval` | `{action:S,cadence:S,timeZone:S,perRunScope:Scope,nextRun?:Time,never:S[],oneTimeAlternative:S,pauseRevokeGuidance:S}`. No schedule, pause, or revocation is created by the artifact. |
| `CompletionReceiptArtifact` | `hypercli.completion-receipt` | `{object:S,result:S,checks:Check[],nonEffects:S[],scopeUsed?:Scope,inspectionLinks:Link[],permissionUsed?:S}`. This is authored display evidence, distinct from the host-authored resolution receipt. |
| `FindingsSummaryArtifact` | `hypercli.findings-summary` | `{finding:S,supportingFacts:Fact[],sources:Source[],scope?:Scope,asOf?:Time}`. |
| `ScenarioChartArtifact` | `hypercli.scenario-chart` | `{scenarios:{id:S,label:S,points:{x:string\|number,y:number,displayLabel?:S,valueLabel?:S}[]}[],xLabel:S,yLabel:S,assumptions:S[],caveat:S,selectedEndpoint?:{scenarioId:S,pointIndex:integer,render:"label"\|"value"\|"label-and-value"}}` with at least one scenario and unique scenario IDs. Exact values remain available beside the chart; a selected endpoint must name an offered point and is presentation-only, never a prediction, recalculation, or product answer. |
| `BeforeAfterComparisonArtifact` | `hypercli.before-after-comparison` | `{current:Fact[],proposed:Fact[],estimatedImpact:Fact[],changes:{label:S,before:J,after:J}[]}`. Proposed changes never imply that a change happened. |
| `ResearchArtifact` | `hypercli.research` | `{synthesis:string,claims:{text:S,citationIds:S[]}[],sources:Source[]}`; every citation ID names an offered source. Links are safe explicit opens, not automatic fetches. |
| `DocumentPreviewArtifact` | `hypercli.document-preview` | `{documentId?:S,name:S,previewFacts?:Fact[],content:string,source?:Source,externalUrl?:Url}`. Minimum name+content needs no invented ID, facts, timestamp, or URL. Open/close reveals immutable supplied content locally; it does not invent a backend Page. |
| `ChecklistArtifact` | `hypercli.checklist` | `{tasks:Task[],updatedBy?:S,updatedAt?:Time}`. Completion is derived from tasks; any local unsaved edit must be explicitly labelled and cannot rewrite the revision. |
| `PatchArtifact` | `hypercli.patch` | `PatchData`. Copy/select and literal fallback remain available; applying a patch is not an artifact operation. |
| `PullRequestArtifact` | `hypercli.pull-request` | `{title:S,number:integer,repository:S,sourceBranch:S,targetBranch:S,draft:boolean,url?:Url,checks:Check[],reviewStatus?:S,additions:integer,deletions:integer,scope?:Scope}`. The PR number is positive; additions/deletions are nonnegative. Merge/review remains a separate authority boundary. |
| `FileExportArtifact` | `hypercli.file-export` | `{filename:S,mediaType:S,url:Url,sizeBytes?:integer,textFallback?:string}`. Preview/download support is capability-dependent and failure is explicit; no local path or inline bytes are accepted. |
| `CiInvestigationArtifact` | `hypercli.ci-investigation` | `{runId:S,runStatus:S,likelyCause:S,failedEvidence:ExcerptData[],context?:Fact[],proposedPatch?:PatchData,reviewLinks:Link[]}`. Context is inert evidence; review/log links do not rerun CI or apply a patch. |
| `IncidentTimelineArtifact` | `hypercli.incident-timeline` | `{events:{at?:Time,label:S,detail?:S,tone?:"neutral"\|"alert"\|"good"}[],mitigationResult?:S,readiness:Task[],blockedGate?:S}`. Event array order is canonical; tone is presentation-only and a blocked gate cannot be cleared by presentation. |
| `CashRunwayArtifact` | `hypercli.cash-runway` | `{currency:S,cash:number,netBurn:number,netBurnRunwayMonths?:number,cashOnlyFloorMonths?:number,calculation:S,excludedEvents?:S[],sources?:Source[],averagingAssumptions?:S[],runwayStatus?:"finite"\|"no-net-burn"\|"unknown",noNetBurnReason?:S}`. Omit unknown runway fields rather than inventing zero, a source, timestamp, or assumption. The app presents positive, zero, and negative burn, `runwayStatus`, `noNetBurnReason`, and absent numeric values literally without deriving missing runway values; this is not a calculator or financial action. |
| `ReceivablesDraftArtifact` | `hypercli.receivables-draft` | `{invoices:{id:S,customer:S,amount:number,currency:S,dueDate?:S,status?:S,sourceId?:S}[],drafts:(Draft&{invoiceId:S})[],sources?:Source[]}`. Every draft links an offered invoice; invoice sourceId names an optional central source and may repeat. Invoice tabs and drafts remain read-only/unsent without a separate real send surface. |
| `DevOpsRecipeArtifact` | `hypercli.devops-recipe` | `{steps:RecipeStep[],alternatives?:RecipeAlternative[]}` whose exact ordered primary types are `hypercli.connection-request`, `hypercli.findings-summary`, `hypercli.ci-investigation`, `hypercli.scoped-draft-permission`, `hypercli.pull-request`, `hypercli.completion-receipt`. |
| `FinanceRecipeArtifact` | `hypercli.finance-recipe` | `{steps:RecipeStep[],alternatives?:RecipeAlternative[]}` whose exact ordered primary types are `hypercli.connection-request`, `hypercli.findings-summary`, `hypercli.scenario-chart`, `hypercli.receivables-draft`, `hypercli.action-approval`. |
| `ConnectionSequenceArtifact` | `hypercli.connection-sequence` | `{provider:S,purpose:S,requester:S,resources:S[],scope:Scope,exclusions:S[],handoffUrl?:Url,manualUrl?:Url,connectedIdentity?:S,authorizer?:S,receiptFacts?:Fact[]}`. Connected identity/authorizer/receipt facts are agent assertions shown only with real Connected state, not live state themselves. Request → Authorize → Connected requires the real integration surface. Waiting/cancel/failure presentation is local to the exact revision identity and attempt token; local Cancel does not cancel the provider flow or infer an outcome. |
| `IntegrationPickerArtifact` | `hypercli.integration-picker` | `{goal:S,providers:ProviderChoice[],publicLinks:Link[],uploadAlternative?:S}` with at least one provider. Its ReplyInteraction is derived in provider order from exact provider IDs/labels; a supplied interaction must match exactly. Continue/Choose another performs no connection. |
| `OAuthHandoffArtifact` | `hypercli.oauth-handoff` | `{provider:S,purpose:S,authorizationUrl:Url,scope:Scope,originalTask:S,returnLabel?:S}`. authorizationUrl is provider/broker-supplied, never a credential/code/tokenized transaction URL. Only the external provider/broker owns authorization; no automatic retry or combined grant is inferred. App waiting/cancel/failure state is local presentation scoped by exact revision identity and attempt token. Connected comes only from real integration state; local Cancel/Return neither cancels a provider flow nor infers success, and Return only focuses the composer while preserving the authored original task/return label. |
| `DeviceCodeSignInArtifact` | `hypercli.device-code-sign-in` | `{provider:S,userCode:S,verificationUrl:Url,scope:Scope,expiresAt?:Time}`. Only the safe user code is present—never a device secret. Verification/polling/regeneration require a real provider flow; Reset cannot regenerate a code. |
| `CredentialHandoffArtifact` | `hypercli.credential-request` | Exactly `{provider:S,purpose:S,can:S[],cannot:S[],handoffUrl:Url}`. No alternate credential type or secret/session/vault fields exist. |
| `ScopePickerArtifact` | `hypercli.scope-picker` | `{required:ScopeCapability[],optional:ScopeCapability[],defaultSelectedIds?:S[],alwaysExcluded:S[]}`. MultiSelectInteraction is derived from required+optional capability IDs/labels. Defaults are unique optional IDs only; required IDs are included centrally in the default selection rather than hand-authored twice. Selection/count/reset are local pending input; Authorize is inert without a separate real grant surface. |
| `SecretUseReceiptArtifact` | `hypercli.secret-use-receipt` | `{authenticationLocation:S,credentialDisposition:"used"\|"discarded"\|"used-and-discarded",allowed:S[],excluded:S[],inspectionLinks:Link[],revocationGuidance?:S,accountAlias?:S}`. It contains no secret, vault, session, or fabricated revocation state. The app renders this receipt evidence, including `accountAlias`, but production current status stays unknown until an authoritative provider/connection ID and current-status source exists; authored evidence alone never means Connected or Revoked. |
| `IncrementalAuthorizationArtifact` | `hypercli.incremental-authorization` | `{reason:S,currentScope:Scope,additionalScope:Scope}`. Allow/Keep current are authored replies only; declining never revokes an existing grant. |
| `ExpiredConnectionArtifact` | `hypercli.expired-connection` | `{provider:S,failure:S,retainedFacts:Fact[],attribution:Source[],asOf?:Time,reconnectScope:Scope}`. Reconnect/Keep cached cannot retry or mutate a connection from artifact data. |
| `RevokeConnectionArtifact` | `hypercli.revoke-connection` | `{provider:S,identity:S,resources:S[],stoppedReads:S[],retainedExcerpts:ExcerptData[],providerSignOutUrl?:Url}`. No provider revocation, deletion, or sign-out is claimed by the model. |
| `ConnectionHealthArtifact` | `hypercli.connection-health` | `{accounts:{id?:S,label:S,workspace?:S,resources:{id?:S,identity?:S,health:"healthy"\|"degraded"\|"expired"\|"disconnected"\|"unknown"\|"wrong-account",asOf?:Time,activeIdentity?:S,requiredIdentity?:S}[]}[],diagnosis?:S}`. Wrong-account evidence may name active/required identities; account switching never merges workspaces. |
| `UserAddedArtifact` | `hypercli.user-added` | `{participant:{id?:S,displayName:S},role:S,room:S,at?:Time,composition?:S,actor?:S,consequence?:S}`. Actor/consequence are attribution only; activity cannot enroll or invite a participant. |
| `AgentAddedArtifact` | `hypercli.agent-added` | `{agent:{id?:S,displayName:S},event:"joined"\|"removed",room:S,role:S,at?:Time,capabilities:S[],providerGrants:S[],removalScope?:S,actor?:S,consequence?:S}`. Actor/consequence are attribution only; membership is not a provider grant. |
| `ApprovalNeededArtifact` | `hypercli.approval-needed` | `{requester:S,action:S,artifactId?:S,artifactRev?:integer,expiresAt?:Time,details:Fact[]}`. `artifactRev` is positive when present, and artifactId+artifactRev require both or neither. Details/Approve/terminal reply create no generic revision-bound publish authority. |
| `AccessGrantedArtifact` | `hypercli.access-granted` | `{grantor:S,grantee:S,subject:S,resource:S,scope:Scope,grantedAt?:Time,expiresAt?:Time,exclusions:S[]}`. This is attributed activity, not authority to mint another grant or silently map roles. |
| `ConnectionCompleteArtifact` | `hypercli.connection-complete` | `{provider:S,identity?:S,resources:S[],scope:Scope,receiptFacts:Fact[],continueLabel?:S}`. Continue composition performs no provider effect and does not enable a disabled integration. |
| `WebsiteArtifact` | `hypercli.website` | `{url:Url,description?:string,textFallback?:string,route?:{prefix:S,port?:integer,auth:boolean}}`. Route port is 1–65535 when present. The initial URL is Home; prefix/port/auth are display-only browser route/sign-in metadata, never a local path, credential request, or authenticated-state proof. |
| `ImageArtifact` | `hypercli.image` | `{url:Url,alt:S,width?:integer,height?:integer,sizeBytes?:integer,mediaType?:S,downloadUrl?:Url}`. Dimensions are positive and sizeBytes nonnegative when present; mediaType is only a hint, and alt text is the always-available fallback. |
| `VideoArtifact` | `hypercli.video` | `{url:Url,description:S,audio?:boolean,durationSeconds?:number,mediaType?:S,captions?:{label:S,language:S,url:Url}[],posterUrl?:Url,downloadUrl?:Url,sizeBytes?:integer}`. `audio` is optional: omission means audio availability is unknown, `false` means explicit **No audio**, and `true` means known audio. Safe link derivation preserves unknown rather than guessing. `durationSeconds` is nonnegative and finite when present. Description is the text fallback; `mediaType` is a nonblank hint and caption/poster sources obey the same URL policy. |
| `PdfArtifact` | `hypercli.pdf` | `{url:Url,textFallback:string,pageCount?:integer,downloadUrl?:Url,sizeBytes?:integer}`. `textFallback` is literal supplied text for an accessible disclosure, never a text URL or fetched source. Page count is positive when present; empty fallback text is shown explicitly as unavailable text, never as a successful extraction. |
| `JobLaunchArtifact` | `hypercli.job-launch` | `{job:JobDescriptor,command:string,dryRun:boolean}`; command is NUL-free exact supplied text. A dry run is only preflight evidence and never claims a job launched. |
| `VllmRecipeArtifact` | `hypercli.vllm-recipe` | `{job?:JobDescriptor,image:S,model:S,servedName:S,port:integer,gpuType:S,gpuCount:integer≥1,region:string,runtimeSeconds:integer≥1,interruptible:boolean,args:string[],steps:RecipeStep[1..]}`. Port is 1–65535 and arguments are NUL-free. The recipe is inert and contains no environment values, registry authentication, job key, tags, or authenticated URL. |
| `JobStatusArtifact` | `hypercli.job-status` | `{job:JobDescriptor,capturedAt:Time,metrics?:{gpus:GpuMetric[],system?:SystemMetric,smiRaw?:string,history?:GpuMetricHistorySample[]},vllm?:{model:S,running?:integer,waiting?:integer,kvCacheUsagePercent?:number≥0,promptTokens?:integer,generationTokens?:integer,successfulRequests?:integer},canCancel:boolean,canExtend:boolean,canViewLogs:boolean}`. Unknown counters and captures stay absent rather than zero; history remains sparse. SMI raw text may be disclosed beside its summary. There is no raw vLLM/Prometheus artifact. Action flags are presentation hints only; the app supplies any Jobs callback, cancellation requires confirmation, and no action runs on render. |
| `VllmStatusArtifact` | `hypercli.vllm-status` | `{job:JobDescriptor,capturedAt:Time,vllm:{model:S,running?:integer,waiting?:integer,kvCacheUsagePercent?:number≥0,promptTokens?:integer,generationTokens?:integer,successfulRequests?:integer},gpuUtilizationPercent?:number≥0,gpuMemoryPercent?:number≥0,canCancel:boolean,canExtend:boolean,canViewLogs:boolean}`. Focused vLLM evidence without detailed GPU/system tables; GPU values are observed means and remain absent when unknown. |

Rich sources remain inert until deliberate app Load/Open. Only the HyperCLI-reviewed
viewer may embed, and only with exact-origin CSP and its sandbox; there is no general
website embedding, `frame-src https:` relaxation, or arbitrary agent-link fetch. No
local paths, inline bytes, `file:`, `data:`, `blob:`, credentials, and tokenized URLs
are invalid sources. Construction and parsing perform no I/O. For video,
`audio:false` explicitly means **No audio**, `audio:true` means known audio, and
omission means unknown and is never guessed.

CredentialHandoffArtifact supports Open protected handoff or Not now. Not now is the
ordinary `intent:"dismiss"`, not a hidden reply option. C08 uses ReplyInteraction IDs
`expand` / `keep-current` with "Allow exact expansion" / "Keep current access"; C14
uses `approve` / "Approve" plus ordinary dismissal, while Details is local inspection.
No secret, credential form, vault, session, callback, or fake outcome is authored.

Recipes are ordered composition fixtures, not batch publication or execution. Their
primary sequence is exact; description/role and named alternatives are presentation
only. Every referenced artifact retains independent publication and authority.

HostRequestArtifact is reference-only in the authoring catalog. An agent never materializes it directly. Host and existing
connection-request evidence reject interactions at the producer.

SDK/native catalog presence alone is not per-row app shipment evidence. Use the
explicit app behavior and authority limits above rather than inferring coverage
from model-registry presence.

#### Representative typed construction

```typescript
import {
  FindingsSummaryArtifact,
  ConnectionRequestArtifact,
  CredentialHandoffArtifact,
  ImageArtifact,
  DevOpsRecipeArtifact,
} from '@hypercli.com/sdk';

const findings = new FindingsSummaryArtifact({
  finding: 'Two checks need attention',
  supportingFacts: [{ label: 'Failed checks', value: 2 }],
  sources: [{
    id: 'local-run', label: 'Local test output',
    url: 'https://example.test/evidence/run-1',
  }],
  asOf: '2026-12-06T12:00:00Z',
}, { title: 'Verification findings' });

const connection = new ConnectionRequestArtifact({
  provider: 'github',
  can: ['Read issues in the selected repository'],
  cannot: ['Write, merge, or read credentials'],
  reason: 'Explain the failing check',
}, { title: 'Read-only repository connection' });

const protectedHandoff = new CredentialHandoffArtifact({
  provider: 'Example provider',
  purpose: 'Authenticate once in the protected broker',
  can: ['Authenticate in the external protected handoff'],
  cannot: ['Reveal credentials to the agent'],
  handoffUrl: 'https://broker.example.test/protected-handoff',
});

const image = new ImageArtifact({
  url: 'https://example.test/evidence/chart.png',
  alt: 'Bar chart of two failed checks and eight passed checks',
  width: 1200,
  height: 800,
});

const recipe = new DevOpsRecipeArtifact({
  steps: [
    { type: 'hypercli.connection-request', title: 'Read-only connection' },
    { type: 'hypercli.findings-summary', title: 'Repository findings' },
    { type: 'hypercli.ci-investigation', title: 'CI diagnosis' },
    { type: 'hypercli.scoped-draft-permission', title: 'Scoped draft request' },
    { type: 'hypercli.pull-request', title: 'Draft pull request' },
    { type: 'hypercli.completion-receipt', title: 'Authored completion evidence' },
  ],
});

// Each value is only a local plain-envelope author; none of these calls publishes.
const dictionaries = [findings, connection, protectedHandoff, image, recipe]
  .map(artifact => artifact.toJSON());
```

Connection/integration state comes only from the real integration surface.
`CredentialHandoffArtifact` supports only deliberate **Open protected handoff**
to its protected external/brokered origin, or Not now. The broker owns one-time
collection, validation, disposal, cancellation, and any real result. The app
never renders an in-chat secret form, and no password, API key, token, or other
secret belongs in artifact data, chat, component state, logs, screenshots, or
receipts. Without a separately integrated non-sensitive broker result, do not
claim Connected, Authenticated, Stored, Revoked, a vault, or a session.
Not now is the existing ordinary `intent:'dismiss'`, with no hidden reply option.
Incremental authorization (C08) uses ReplyInteraction IDs `expand` / `keep-current`
and labels "Allow exact expansion" / "Keep current access". Approval needed (C14)
uses `approve` / "Approve" plus ordinary dismissal; Details is local inspection,
not a reply option. These conventions create no new Backend kind or authority.

The handoff therefore has limits: the app has protected handoff and durable
Not now, but no correlated broker validation/disposal/authentication/`complete`
outcome. Receipt evidence is rendered, not authoritative current
connection/revocation status. Signed file-download URLs prove only a
file-download capability; they do not close any of these credential or receipt
limits.

Rich website/image/video/PDF/file-export/handoff URLs are **inert until a
deliberate app Load/Open action**. Construction, parsing, and initial card
rendering never fetch, attach credentials, download, or prove availability.
Local paths, `file:`, `data:`, `blob:`, inline bytes, cookies, authorization
headers, secrets, grants, and tokenized URLs are invalid sources. Only the
HyperCLI-reviewed viewer may embed a website, and only with an exact-origin CSP
allowance and sandbox; no general website embedding or `frame-src https:`
relaxation is implied. Video never autoplays. Viewer navigation/reset, zoom, playback, and page state are local only.
Failures retain literal fallback text/alt/description and exact-revision JSON,
with honest external/download behavior.

Recipes are ordered composition fixtures, **not batch execution or publication**.
Each referenced artifact is independently constructed, published, authorized,
read, and resolved under the ordinary contract. A recipe cannot skip a step,
combine scopes, settle an interaction, mint a grant, or claim a receipt.

`HostRequestArtifact` is the inert data model for the existing host-request card.
The catalog marks it `reference_only`. An agent never calls `materialize_artifact` for this card.
Use `hyper-proxy` for manual owner publications.

### Platform session metadata

```typescript
// The platform ID returned by /ws/acp session/new or the REST session catalog.
const session = await client.sessions.getSession(platformSessionId);
console.log(session.source, session.summaryText, session.participants);
```

Returns the `AcpSessionState` shape — the `AcpSessionRecord` catalog record
extended with `importOutcome` and platform history state (`lastMessageId`,
`messageCount`, `headSeq`, per-message `receipts`). This calls
`GET /agents/sessions/{id}` with the current caller's credentials;
runtime/leg IDs are not resolved. `source` is `string | null` and unknown values
are preserved. It reads stored metadata even while the agent is offline, without
connecting to the runtime. It advances the caller's user read receipt to the
session head; transcript pages use `getMessages` independently of ACP.
HTTP errors propagate as
`APIError`: 404 unknown session, 403 outside participation scope, 422 invalid UUID.

### Complete history pages

```typescript
const page = await client.sessions.getMessages(platformSessionId, { limit: 20 });
// { items: AcpSessionMessage[], nextCursor: string | null,
//   hasMore: boolean, importOutcome: SessionImportOutcome | null }
const older = page.hasMore
  ? await client.sessions.getMessages(platformSessionId, { cursor: page.nextCursor })
  : null;
```

This canonical helper normalizes platform DTO fields only. Native v1 ACP payloads,
message/tool IDs, complete non-binary tool fields, and separate platform identities
are retained. Rows are descending by sequence; readers fold ascending. The default
limit is 20, a target the server may extend for chunk runs and transitive tool
creation dependencies. The opaque cursor reads strictly older rows.

A page is delivered as one coherent result; it is not a transaction with a live
subscription and promises no zero-gap boundary. Keep fetched history and live
notifications independently owned. No SDK renderer, compatibility decoder, replay
cache, or ACP pagination extension is involved.

### Billing

```typescript
const balance = await client.billing.balance();
const txs = await client.billing.transactions(10);
```

### Jobs

```typescript
// List running jobs
const jobs = await client.jobs.list('running');

// Get job details
const job = await client.jobs.get(jobId);

// Cancel job
await client.jobs.cancel(jobId);

// Get logs
const logs = await client.jobs.logs(jobId);

// Get metrics
const metrics = await client.jobs.metrics(jobId);

// Non-interactive exec
const execResult = await client.jobs.exec(jobId, ['nvidia-smi']);

// Interactive shell WebSocket
const ws = await client.jobs.shellConnect(jobId, '/bin/bash');
ws.close();
```

### Agents Exec/Shell

For commands that run on the **publisher's** machine, see [Host access](#host-access-node-only).

```typescript
const models = await client.agent.models();
const activation = await client.agent.redeemGrantCode('PROMO123');
const renewal = await client.agent.redeemGrantCode('PROMO123', { extendExisting: true });

// Execute command in a hypercli-openclaw agent container
const agentExec = await client.deployments.exec(agentId, ['ls', '-la']);

// One live Reef metrics sample
const agentMetrics = await client.deployments.metrics(agentId);

// Interactive shell for a hypercli-openclaw agent
const agentWs = await client.deployments.shellConnect(agentId);
agentWs.close();
```

### Account Avatar and Per-Agent Usage

```typescript
const currentAvatar = await client.user.getProfileImage();
const updatedAvatar = await client.user.uploadProfileImage(imageBlob);
await client.user.deleteProfileImage();

const dailyByAgent = await client.agent.agentUsage(1);
```

Agent payloads also carry per-agent identity media: `Agent.avatarUrl` and, when
a voice reference has been uploaded, `Agent.avatarAudioUrl` (hydrated from the
backend's `avatar_audio_url`, mirroring `avatarUrl`; `null` when unset).

Plan IDs remain open strings so future and historical IDs keep parsing.
`plan.canonicalId` recognizes the current `solo`, `team`, and `pro` IDs.
Use the agents entitlement summary—not Orchestra `auth_me`—for plan access:

```typescript
import { hasActivePlan } from '@hypercli.com/sdk';

const summary = await client.agent.subscriptionSummary();
if (hasActivePlan(summary)) { // subscription OR direct entitlement
  console.log(summary.agentSlots);
}
```

A `401` or `403` from the summary means the selected key cannot determine plan
state. Consumers should represent that as unknown, never as an explicit no.

### Dynamic Personas

```typescript
const catalog = await client.personas.list();
const artifact = await client.personas.get('atlas');
const context = await client.personas.resolve({ agentId });
```

Every call uses the authenticated Agents Backend at request time. Selected
`Agent.meta.persona` returns the current assembled `INDEX.md` plus canonical
USER; absent selection returns canonical SOUL plus USER. Invalid selections and
fetch failures reject without a default-SOUL or static-content fallback. The SDK
ships no persona catalog and writes no prompt/runtime files.

### OpenClaw Agents

OpenClaw uses the generic deployment launch surface. `registryUrl`,
`registryAuth`, and `syncRoot` are generic deployment options. A nonblank
`syncRoot` enables Reef persistence. On generic create, no include/exclude
policy means the complete root; `syncExclude: []` also excludes nothing.
`syncInclude: []` and root-wide excludes such as `syncExclude: ["*"]` are
invalid.
Steady Reef synchronization is PVC-to-object-storage upload/overwrite, not a
two-way mirror: ordinary filesystem deletes are not propagated, and
remote-to-PVC copying occurs only during explicit cold restore. Files API
operations obtain a fresh files-scoped credential from Backend and then call
the retained Reef server directly; Backend never carries file bytes.
Per-file writes are limited to 100 MiB (`AGENT_FILE_WRITE_MAX_BYTES`, the
Cloudflare edge request-body cap on the agent hostname); split larger data
across files or sync it via the agent's own tooling. File
paths are relative to `syncRoot`, and `filesList("")` lists the complete root, including
dot-directories. The OpenClaw helpers add `syncRoot: "/home/node"` and
cache/Workspace exclusions by default. There is no public `openclaw` route
(the pod gateway binds loopback with auth mode `none` as an ACP hop only).
Desktop support uses the same OpenClaw image with explicit environment and routes.
Backend selects the managed container image unless you supply `image`.
See [runtime images](../docs/agents/images.mdx).
Coding helpers instead inject the runtime-specific include defaults
documented in
[`coding-runtimes.mdx`](../docs/agents/coding-runtimes.mdx); pass an explicit
nullable policy at create time to select the whole root.

Once the Backend serves `POST /agents/deployments/atlas`, call
`await client.deployments.createAtlas()` without arguments. It returns
`{ created, deployment }` with a bound `Agent`. The call does not start Atlas or
fall back to ordinary create on an older Backend.

With Backend support for `GET /agents/deployments/atlas/slot`,
`await client.deployments.isAtlasSlotUsed()` returns `false` before the owner
has a designated deployment and `true` once bound, even while stopped. This
read never provisions Atlas. An unsupported endpoint, failed request, or
malformed response rejects rather than reporting a free slot.
The regular deployment DELETE keeps the slot bound while cleanup is unconfirmed.
After terminal deletion the getter returns `false`; a subsequent enabled
`createAtlas()` creates a fresh deployment with a new ID and product key.
See [managed agent credentials](../docs/authentication.mdx#managed-agent-credentials)
for the owner-wide product key that CREATE and Reset mint and DELETE and Reset deactivate.

```typescript
const launchConfig = buildAgentConfig({}, {
  image: 'ghcr.io/example/agent:latest',
  registryUrl: 'registry.example.com',
  registryAuth: { username: 'ci', password: 'token' },
}).config;
const agent = await client.deployments.create({
  name: 'docs-demo',
  image: launchConfig.image,
  registryUrl: launchConfig.registry_url,
  registryAuth: launchConfig.registry_auth,
});
await client.deployments.waitForState(agent.id, ['STOPPED'], 330_000);
await client.deployments.update(agent.id, { launchConfig });
await client.deployments.start(agent.id);
const running = await client.deployments.waitForState(
  agent.id,
  ['RUNNING'],
  300_000,
  ['FAILED'],
);

const capacity = await client.deployments.listWithCapacity();
console.log(capacity.maxAgentsPerAccount, capacity.runningAgents);
for (const slot of capacity.agentSlots) {
  console.log(slot.size, slot.planId, slot.agentId);
}
```

`start()` starts the Backend-stored launch config. Change
launch settings through `update(..., { launchConfig })` before starting.
`start()` does not accept launch mutation options such as
`launchConfig`, `controlUiAllowedOrigins`, or `trustedProxies`.

`archive()` returns the accepted `ARCHIVING` Agent projection. `delete()` uses
HTTP 200 to accept a durable soft delete; cluster-local cleanup continues in
the background, so that response is not cleanup completion.

`list()` remains the compatibility array. `listWithCapacity()` preserves the
full deployment response: saved/running account limits, pooled TPD, aggregate
slot inventory, and individual entitlement-backed agent slots.

Deployment lifecycle snapshots use an open-string `state`. `reason` is the
stable cause of a transition, such as `start`,
`api_stop`, `runtime_exit`, `timeout`, or `delete`; `error` is populated for a
failed transition, while `message` is human-readable context. Consumers should
not bind these strings to a closed client-side enum.

Canonical states are `CREATING`, `STARTING`, `RESTORING`, `RUNNING`, `STOPPING`,
`STOPPED`, `ARCHIVING`, `ARCHIVED`, `FAILED`, and `DELETED`. `CREATING` is fresh
admission, `STARTING` resumes a warm retained agent, and `RESTORING` hydrates a
cold agent from its exact archive checkpoint.
`STOPPED` is warm and `ARCHIVING` is transitional. `ARCHIVED` is the
Backend-persisted, cold-restorable terminal projection after Lagoon drops its
agent task, namespace, PVC, and local S3 copy. `DELETED` is a Backend-only
terminal state and normally absent from user reads.

For a long-lived UI, subscribe to thin invalidations and refresh REST in the
handler:

```typescript
const controller = new AbortController();
const subscription = client.deployments.subscribe(async () => {
  render(await client.deployments.list());
}, {
  signal: controller.signal,
  onReady: async () => render(await client.deployments.list()),
});

// During application teardown:
controller.abort();
await subscription;
```

Abort during teardown. `onReady` runs after user-stream authentication and
before event frames are read; it repeats that order after reconnect.
Transition events carry `agent_id` for local filtering plus `state`, `reason`,
`error`, and `message`, but are not snapshots and may be duplicated or
coalesced; refresh REST for authority.

Use `createAgent('openclaw_acp', { env: { HYPER_DESKTOP_ENABLED: '1' }, openClawRoutes: { includeDesktop: true } })` to enable desktop/browser access on the standard image. The protected noVNC route is `desktop-<agent>.hypercli.app`.

For a running desktop-enabled agent, `client.deployments.desktopUrl(id)` returns
a JWT-signed URL that logs straight into the noVNC page: it builds
`<base>/_jwt_auth?jwt=…&redirect=vnc_lite.html`. `vnc_lite.html` is the default
redirect target (immediate RFB handoff, no connect screen); the builder accepts
any relative page via `BrowserDesktopUrlOptions.redirect`, and
`BrowserDesktopUrlOptions.resize` (default `'scale'`) renders as `scale=true`
for the lite pages (`vnc_lite.html`, `vnc_auto.html`) and as `resize=…` for
full-UI pages such as `vnc.html`. An already-minted token can be applied with
`agent.browserDesktopUrl(token, options)`; both resolve to `null`/`throw` when
the agent has no desktop route or is not running.

```typescript
const { url, expiresAt } = await client.deployments.desktopUrl(agent.id);
// e.g. https://desktop-<agent>.hypercli.app/_jwt_auth?jwt=…&redirect=vnc_lite.html%3Fscale%3Dtrue
```

### OpenClaw control-UI allowed origins

An OpenClaw agent records the browser origins allowed to drive its control UI
in the `OPENCLAW_CONTROL_UI_ALLOWED_ORIGIN` launch env. OpenClaw treats this env
as a comma-separated full replacement for `gateway.controlUi.allowedOrigins`,
with `*` allowing any origin. Stored values predate a single canonical writer,
so the value can exist in three shapes (space-separated, comma-separated, JSON
array). The helpers in
`@hypercli.com/sdk/openclaw/control-ui-origin` are pure parsing/normalization:
`normalizeControlUiOrigin()`, `parseControlUiAllowedOrigins()`, and
`mergeControlUiAllowedOrigins()`. `normalizeControlUiOrigin()` is display-only;
the launch env is user-controlled and is not scheme-validated by the SDK.
The OpenClaw create path always writes the wildcard replacement
(`OPENCLAW_CONTROL_UI_ALLOWED_ORIGIN='*'`): every HyperCLI surface (desktop,
console) drives the control UI from dynamic origins, and the wildcard is the
only value that lands reliably. `resetRuntimeDefaults(id, { runtime })` preserves
saved environment variables and secrets, adding the wildcard only when absent.
Pass `resetEnv: true` to clear both maps and restore runtime presets. Atlas
rotates its managed `HYPER_API_KEY` in either mode. Older servers reject
the explicit reset policy, so upgrade the server before resetting.

`OPENCLAW_TRUSTED_PROXIES` is likewise a comma-separated full replacement for
OpenClaw `gateway.trustedProxies`. Use `buildOpenClawTrustedProxiesEnv([...])`
to build the launch env.

Automatic memory indexing is off by default. Opt in with `memoryIndex: { onSessionStart: true, onSearch: true, watch: true, watchDebounceMs: 30000, intervalMinutes: 0 }`.

### ACP v1 conversation operations

The Backend `/ws/acp` surface and native runtime leg use vanilla v1.
The SDK uses the stable v1 entry point of `@agentclientprotocol/sdk` 2.16.1.
Only the existing unstable fork and provider APIs import draft v1 types.
Pass `clientCapabilities: { subagents: {} }` to receive announced child updates.
Use the outer `sessionId` to distinguish each session on the same connection.

```typescript
const acp = await agent.acpConnect({ onUpdate: handleSessionUpdate });
const { sessionId } = await acp.newSession({ cwd: '/home/node' });
const result = await acp.prompt(sessionId, [{ type: 'text', text: '  /plan\n' }]);
// result.stopReason is this native prompt's terminal result.
await acp.resumeSession(sessionId);
await acp.cancel(sessionId); // standard notification; never a replacement prompt
```

`prompt()` remains outstanding through callbacks and updates until its real
terminal response. Native text/thought chunks, tool creation and patches, plans
and configuration notifications are delivered directly. Platform source/title,
history identities and reader receipts remain on REST.
Unknown legacy workspace setup is not guessed into ACP catalog entries.

History pages use `SessionsAPI.getMessages`; ACP has no custom history-window
options. Reconnect reattaches tracked sessions with supported `session/resume`
and never resends a turn. There is no client-side full history load: managed
native reconciliation belongs to Backend, which drives `session/load` on its
own import leg, and is never driven by scrolling.

`AcpTurnDriver` serializes one queued submission per prompt, preserving all
content blocks. Its commit hook runs after verified completion and before
settling the submission or sending the next one. Cancelled completion pauses
the queue until a new explicit submission. Prompt observation or commit failure
fences the driver: pending and later submissions reject without resending input.

### Managed Coding Agents and Buzz ACP

Native Buzz Agent, OpenCode, Codex, Claude Code, Goose, and Kimi Code use
explicit managed runtime
discriminators while retaining the standard HyperCLI launch behavior: API-base
env injection and persistent `/home/node` storage. These runtimes receive no
OpenClaw gateway token. Workspace sync is opt-in. OpenCode and Goose default to the
bare `coding` alias over OpenAI Chat Completions; Kimi Code uses Moonshot's
upstream login and service.
Claude Code, Codex, and Kimi Code are native-login-first. For Buzz-managed
launches, `HYPERCLI_RUNTIME_INFERENCE=hypercli` is an explicit compatibility
switch for Claude and Kimi. The gateway now exposes `/v1/responses`, and Buzz
compatibility mode renders Codex with `wire_api="responses"`; a successful
HyperCLI-model Codex Responses E2E remains unvalidated, so that path is not yet
advertised as supported. See the
[runtime and persistence matrix](../docs/agents/coding-runtimes.mdx).

```typescript
const agent = await client.deployments.createAgent('opencode', {
  name: 'buzz-ci',
  buzz: {
    privateKeyNsec: agentNsec,
    relayUrl,
    authTag: ownerSignedAuthTag,
  },
});

const methods = await agent.auth.methods();
const status = await agent.auth.status();
const login = await agent.auth.login({ method: 'device' });
// login.verificationUrl and login.userCode are populated from terminal output.
const authenticated = await login.wait();
await agent.auth.logout();
```

Runner and Lagoon inject consistent defaults for `HYPER_API_BASE`
(product/inference), `HYPER_AGENTS_API_BASE` (direct Agent control), the
appropriate ACP URL, and agent-scoped `HYPER_AGENTS_API_KEY`.
Customers may override either base and supply canonical `HYPER_API_KEY`
through launch `env` or `secrets` on ordinary deployments. Any broader rights
belong to the supplied key. Clients
prefer an explicit canonical credential, environment `HYPER_API_KEY`, then the
configured canonical key before the platform runtime fallback. The launch
owner's auth key is never automatically forwarded.
The Agents base never selects inference. External inference URLs/keys must not
implicitly redirect platform callbacks or reconnects. Explicit `HYPER_ACP_WS_URL`
wins; otherwise derive from the Agents base, using the product base only when
no Agents base is supplied. ACP authentication uses the separate runtime key.

Authentication is runtime-specific rather than one universal login protocol.
Native Buzz Agent has no separate login step and uses its injected model and
provider configuration. `methods()` returns supported native commands: OpenCode
provider login, Codex device login, and Claude Code's Claude.ai, Console and SSO
login. Status uses the native OpenCode, Codex or Claude command. Buzz, Goose,
Kimi and Pi status discovery is unsupported through this SDK surface and raises
an error; use their native runtime authentication interface. No plugin probe or
fallback `authenticate` command is launched. Goose and Kimi expose no
noninteractive logout through this surface.

All seven coding runtimes launch through `createAgent(runtime,
...)` — `buzz-agent`, `opencode`, `codex`, `claude-code`, `goose`,
`kimi-code`, and `pi`. Set
the typed `buzz` object to derive the canonical child command, arguments,
native harness and Buzz-owned environment. `buzzEnabled`
remains as a deprecated raw-environment compatibility path. Both forms are
mutually exclusive with an explicit `command`.
Backend selects the coding runtime's managed image for Buzz launches
unless you supply `image`. Only native Buzz Agent uses `hypercli-buzz-agent`.

Buzz launches keep `/home/node` as the persistent Files API and credential
root and run
`hyper-acp` from the specialized `/home/node/.buzz` nest. The image reconciles
the nest after the home mount. OpenCode and Codex consume its canonical
`AGENTS.md`; Claude Code receives `CLAUDE.md -> AGENTS.md`.
The Buzz plugin supplies no compiled prompt or context-injection asset.

The typed `buzz` renderer writes model and response-policy values but does not
duplicate the stock Desktop provider's validation; invalid combinations are
rejected later by `hyper-acp`. The Desktop provider also maps structured Goose
model/provider fields to `GOOSE_MODEL`/`GOOSE_PROVIDER`; direct TypeScript SDK
callers must set any Goose-specific environment themselves.

Buzz launches default `size` to `'large'` (only `'large'` or `'medium'` are
accepted) and force `restart: false`;
ordinary coding-agent launches preserve a caller-provided size or the backend
default. Stock Buzz provider agents do not
start on app launch and the current provider protocol has no stop callback.
Editing a running agent does not replace its HyperCLI launch environment: stop
the deployment through the authenticated HyperCLI API and deploy it again from
Buzz to apply changes. Hosted Buzz implements no chat shutdown command. Native
process exit follows the ordinary `restart: false` deployment cleanup lifecycle.

Stock Buzz expects ACP NDJSON. It skips non-JSON child stdout and there is no
plaintext fallback; the hosted connector auto-publishes completed assistant
text to the channel (see `docs/agents/buzz.mdx` → “Message behavior”). The
six-runtime SDK coverage validates request rendering, not live launches.

The agent nsec and caller environment become raw deployment environment values.
The agents backend currently persists them in `Agent.launch_config`, and
authenticated deployment read, environment, or exec surfaces may expose them.
The default `RUST_LOG` filter disables `acp::stream` content logging; overriding
it can expose generated text in container logs.

Persisted launch values can be changed one key at a time while an agent is
stopped:

```typescript
await agent.setEnv('LOG_LEVEL', 'debug');
await agent.deleteEnv('LOG_LEVEL');
await agent.setSecret('SERVICE_TOKEN', token);
await agent.deleteSecret('SERVICE_TOKEN');
```

Secret mutations return metadata only and never echo the secret value.

`client.agent.redeemGrantCode()` redeems a promo/activation code and returns the applied grant plus the resulting entitlement. Codes create new entitlements by default; pass `extendExisting: true` only for renewal/extension behavior.

### Renders (Managed AI Workflows)

```typescript
// Text to image
const render = await client.renders.textToImage({
  prompt: 'a cat wearing sunglasses',
  width: 1024,
  height: 1024,
});

// Text to video
const video = await client.renders.textToVideo({
  prompt: 'a cat walking through a garden',
});

// Check status
const status = await client.renders.status(render.renderId);
```

### File Uploads

```typescript
// Upload local file
const localFile = await client.files.upload('./image.png');
await client.files.waitReady(localFile.id);

// Upload from URL
const file = await client.files.uploadUrl('https://example.com/image.png');
await client.files.waitReady(file.id);

// Use in renders
const render = await client.renders.imageToVideo({
  prompt: 'dancing',
  fileIds: [file.id],
});
```

### Log Streaming

```typescript
import { streamLogs } from '@hypercli.com/sdk';

await streamLogs(client, jobId, (line) => {
  console.log(line);
});
```

### Captured Agent Logs

`client.deployments.getLogs(agentId, { source, generation, maxBytes, maxLines })`
returns the backend REST response. Runner responses preserve `captures`: exact
base64 bytes, source/storage generation, file generation, assignment, launch
epoch, truncation, capture health/drop counts, and runner/build/executable
provenance. `logs` is display text (stdout then stderr), not a chronological
merge. Empty captured bytes are distinct from unavailable files. If every
source is unavailable, `AgentCapturedLogsError.snapshot` retains the metadata
and `statusCode` retains the HTTP failure.

```typescript
await client.deployments.subscribeLogs(agentId, appendClusterLine, {
  source: 'both', generation: 'current', maxBytes: 65536, maxLines: 1000,
  onCapturedLogs: snapshot => replaceRunnerLogView(snapshot),
  follow: true,
  signal: abortController.signal,
});
```

`onCapturedLogs` receives `AgentCapturedLogsEvent` (`event: 'captured_logs'`).
These are overlapping **replacement snapshots**, never append-line callbacks.
Replace the view and display per-source truncation/unavailability even when
another source succeeded. SDK callbacks preserve metadata-only updates too;
they do not deduplicate by text or invent byte offsets. A runner subscription
requires this replacement handler. `follow: false` resolves after its first
snapshot callback completes; cluster logs still resolve at `history_end`.
Callback failures reject and clean up the subscription. Reconnect remains
caller-owned; no runner capability probing or runtime protocol is added here.

### ComfyUI Workflows

```typescript
import { ComfyUIJob, applyParams, graphToApi } from '@hypercli.com/sdk';

// Launch ComfyUI instance
const comfy = await ComfyUIJob.createForTemplate(client, 'flux-dev', {
  gpuType: 'l40s',
  lb: 8188, // HTTPS load balancer
  auth: true,
});

// Wait for ready
await comfy.waitReady();

// Load and modify workflow
const workflow = JSON.parse(fs.readFileSync('workflow.json', 'utf-8'));
applyParams(workflow, {
  prompt: 'a beautiful landscape',
  seed: 42,
  steps: 20,
});

// Execute workflow
const response = await fetch(`${comfy.baseUrl}/prompt`, {
  method: 'POST',
  headers: { ...comfy.authHeaders, 'Content-Type': 'application/json' },
  body: JSON.stringify({ prompt: workflow }),
});
```

## API Reference

### Host access (Node only)

Import `HostPublisher` and `HostRuntime` from `@hypercli.com/sdk/hosts`.
On the owner machine, register once with `HostPublisher.register({ baseUrl,
bearer, host })`, where `baseUrl` is the Agents WebSocket base ending in `/ws`.
Then call `publisher.publish(agentId, { kind: 'connect', port: 5173 })`.
Keep the publisher alive; call `publication.close()` to withdraw the offer.

Inside the selected hosted agent, construct `new HostRuntime({ baseUrl, bearer,
proof })` with its START credentials. `runtime.connect({ host, port: 5173 })`
returns a forward with an `address` and a `close()` method.
`runtime.exec({ exposure })` consumes a published exec offer and returns
`stdout` and `stderr` buffers and the observed `exitCode`. Supply `stdin`
only when the owner enabled piped input. See the [host CLI walkthrough](https://github.com/HyperCLI/hypercli/blob/main/docs/cli/commands/host.mdx)
for an end-to-end example.

For agent-originated requests, register the interactive publisher with
`HostPublisher.registerWithRequests({ baseUrl, bearer, host }, onEvent)`.
Each relayed request arrives as one `request` event carrying the notice
(`handle`, `requestId`, `agent`, `sessionId`, `operation`). Review it with
`prepareOperation(notice.operation)` — it anchors a relative working
directory without probing any path — and then `publisher.allowOnce(handle)`,
`publisher.allowReviewed(handle, reviewed)` or `publisher.decline(handle)`.
The relay's decision arrives separately as an `owner_choice` event; `claimed`,
`ready`, `closed` and `expired` events report the operation's lifecycle. An
approval signs the exact prepared plan; claims on an approved exposure are
verified against that signature before they are answered. Approved access is
revoked with `publisher.stop(handle)`. Without an events sink the publisher
still auto-declines requests, exactly like the plain `register` publisher.

To review requests from another same-user process, call
`await publisher.enableOwnerControl(OwnerControl.default())` (or
`OwnerControl.named(instance)` paired with `HYPER_OWNER_CONTROL_INSTANCE`).
The endpoint speaks the same wire protocol as the Rust `hyper-proxy
requests`/`allow` CLI, so both tools can drive one publisher. Registering with
`registerWithHelper(..., helperPath)` executes approved operations only in
the installed Rust `hyper-proxy` helper (one child per exposure). The
`hyper-proxy` binary itself is Rust-only; the Node SDK spawns it, and its
Windows named-pipe owner-control endpoint remains a Rust surface.

### Client

- `client.billing` - Billing API
- `client.jobs` - Jobs API
- `client.user` - User API
- `client.instances` - GPU instances, types, regions, pricing
- `client.renders` - Render API
- `client.files` - File upload/download
- `client.keys` - API keys management
- `client.agent` - hosted inference API
- `client.personas` - dynamic persona discovery and Backend context resolution
- `client.deployments` - hosted agent lifecycle, exec, metrics, and shell
- `client.sessions` - session catalog and history reads
- `client.routines` - scheduled agent routines
- `client.runners` - runner registration and presence
- `client.memory` - session memory summaries and search
- `client.integrations` - provider OAuth connections
- `client.feedback` - bug reports and feedback
- `client.voice` - voice clones and transcription
- `client.skills` - the agent skill catalog
- `client.models` - available models

### Job Helpers

- `BaseJob` - Base class for GPU jobs
- `ComfyUIJob` - ComfyUI-specific helpers
- `GradioJob` - Gradio-specific helpers

## License

MIT

For private host access from Node or a trusted browser runtime, see
[Request access to a private host port](../docs/ts-sdk/index.mdx#request-access-to-a-private-host-port).
