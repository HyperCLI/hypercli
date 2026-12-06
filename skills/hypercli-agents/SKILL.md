---
name: hypercli-agents
description: >
  Create, run, inspect, and control managed HyperCLI agents across the
  openclaw, hermes, goose, opencode, and buzz runtimes. Use for
  `hyper agents` lifecycle and wait, logs, exec, shell, file copies,
  routines, grant activation with `hyper agents activate`, dynamic
  routes, archive and restore, and OpenClaw-only configuration through
  the hidden `hyper agents config` and `hyper agents models` commands.
  Also use for publishing inspectable evidence in a local agent DM.
  Credential precedence and API-base selection are owned by
  `hypercli-auth`.
commands:
  - hyper agents --help
  - hyper agents ls
  - hyper agents status <agent>
  - hyper agents create <name> --runtime openclaw --dry-run
  - hyper agents wait <agent> --state running
  - hyper agents exec <agent> -- uname -a
  - hyper agents cp <agent>:/workspace/result.txt ./result.txt
  - hyper agents token <agent>
  - hyper agents routines create --cron "0 9 * * *" --prompt <text> --agent <agent>
  - hyper agents activate <code>
  - hyper agents config set <agent>
  - hyper agents routes add <agent> <name> --port N
  - hyper agents archive <agent>
  - hyper agents restore <agent>
---

# HyperCLI Agents

Load the `hypercli` and `hypercli-auth` skills before remote work. The
managed image command reference is
`/opt/hypercli/docs/cli/commands/agents.mdx`. Run `hyper agents --help` and
`hyper agents <command> --help` against the installed CLI when exact
options matter; hidden power commands appear only in the reference docs.

## Complete command map

| Area | Commands |
| --- | --- |
| Discovery | `ls`, `status` |
| Lifecycle | `create`, `wait`, `start`, `stop`, `delete` |
| Container access | `logs`, `exec`, `shell`, `cp` |
| Routines | `routines list`, `routines create`, `routines delete` |
| Grants | `activate` |
| Hidden power | `token`, `routes`, `config get/set` (OpenClaw only), `models` (OpenClaw only), `archive`, `restore`, `routines update` |

API-base selection — `HYPER_API_BASE` for product/inference and
`HYPER_AGENTS_API_BASE` for direct Agent control — is owned by the
`hypercli-auth` skill; load it before changing either.

## Inspect before changing

For evidence worth inspecting in the current local DM, discover
`materialize_artifact` on the local `hypercli-agents` MCP server. If available,
pass only the exact product conversation's `targetSessionId`, a fresh `requestId`
for each new publication, and `artifact`. Never guess the session or include
secrets: tool arguments can appear in history. For evidence only, omit
`interaction`, for example
`artifact: {"v":1,"title":"Build result","data":{"Tests passed":12,"Warnings":[]}}`
(substitute the actual facts). For a simple answer, or if the tool is absent,
use text. A lost response is uncertain; retry only the identical request with
its original ID, never a fresh ID. A successful revision link means the
artifact was retained, not that anyone saw it. Don't repeat the card in prose.

Use the exact current DM's product session ID: `HYPER_SESSION_ID` from the
invocation when supplied, or another explicitly supplied exact ID. Given an exact
source reference, call `get_chat({"source":"<exact-source>"})` to resolve it; if
neither is available, ask. Never guess, select the latest chat, or substitute a
native session ID. `requestId` is fresh for a genuinely new publication and stable
only for an identical retry.

### Artifact catalog and data construction

The closed `{v:1,title?,data,interaction?}` envelope is unchanged. `data.type`
selects one of **47 canonical presentations**; it is not a private ACP field or
schema bypass. Omit `interaction` for evidence. Use plain prose instead when a
simple explanation needs no durable structure. Unknown or malformed types remain
literal readable data, never partially trusted rich controls.

The tables below are the complete registry. Constructor data excludes `type`;
when calling `materialize_artifact` directly, add the listed `type` inside
`artifact.data`. Notation: `S` is a nonblank valid-Unicode string, `s` is any
string, `J` is any JSON value, `n` is a finite number, `i` is an integer, `T` is
RFC 3339, and `U` is an absolute credential-free HTTPS URL with no secret- or
transport-bearing query/fragment. `X[]` is an ordered array, `X[]+` is nonempty,
`?` marks an optional field, and `/` separates alternatives. New models and
every nested object are closed to the listed fields. Existing
table/excerpt/link models additionally allow inert top-level display facts.

Shared shapes: `Fact={label:S,value:J}`; `Link={label:S,url:U}`;
`Source={id:S,label:S,url:U,publisher?:S,description?:s,retrievedAt?:T}`;
`Scope={resources:S[],read:S[],write:S[],exclusions:S[]}` (display prose, never
a grant or raw OAuth mapping);
`Check={label:S,status:"passed"/"failed"/"pending"/"unknown",detail?:s}`;
`Task={id:S,label:S,checked:boolean}`;
`Excerpt={text:s,format?:"plain"/"code"/"diff",path?:S}` (path is display-only);
`Patch={path:S,text:s,added:i≥0,removed:i≥0,context:i≥0}`;
`Draft={recipient:S,subject:s,body:s}` (always unsent here);
`Provider={id:S,label:S,description?:s,resources:S[],handoffUrl?:U}`; and
`Capability={id:S,label:S,description?:s}`. IDs are unique where the shape uses
them as keys; source citations must name offered sources.

#### Existing and core (25 types)

| SDK model | Exact `data.type` and constructor data |
| --- | --- |
| `HostRequestArtifact` | `hypercli.host-request`: `{requestId:S,host:{handle:S},operation:{kind:"connect",port:i(1..65535)} or {kind:"exec",argv:string[],cwd?:s,timeout?:i(1..300),piped_stdin?:boolean}}`. `requestId` ≤128 code points; `argv` has 1–256 NUL-free literal strings with nonempty executable. Evidence-only; **Hyper-ACP alone constructs it for `host_request`**. |
| `ConnectionRequestArtifact` / `IntegrationRequestArtifact` | `hypercli.connection-request`: `{provider:S,can:S[]+,cannot:S[]+,reason?:s}`. Integration authoring takes `{provider,purpose:S,can,cannot}` and emits `reason:purpose`; there is no `hypercli.integration-request` wire alias. Evidence-only; scope prose grants nothing. |
| `TableArtifact` | `hypercli.table`: `{columns:{key:S,label:S}[1..8],rows:object[]}` with unique column keys. Literal/missing cells stay distinct. |
| `ExcerptArtifact` | `hypercli.excerpt`: `Excerpt`; text is literal, never HTML/Markdown or a file read. |
| `LinkArtifact` | `hypercli.link`: `{url:U,description?:s}`. Rendering never fetches or auto-opens it. |
| `AssumptionsArtifact` | `hypercli.assumptions`: `{values:{name:S,value:J,certainty:"actual"/"estimated"/"user-supplied",source?:Source}[]+,asOf?:T,scope?:Scope,sources?:Source[]}`. Read-only. |
| `ActivityProgressArtifact` | `hypercli.activity-progress`: `{steps:{id:S,label:S,state:"pending"/"active"/"complete"/"failed",detail?:s}[]+,result?:J}`. Immutable activity snapshot, not a spinner, live thinking, or cancellation surface. |
| `RecoveryArtifact` | `hypercli.recovery`: `{failure:S,retainedFacts:Fact[],asOf:T,recoveryLabels:S[]+,cacheCutoff?:T,handoffUrl?:U}`. Labels do not reconnect or refresh. |
| `ScopedDraftPermissionArtifact` | `hypercli.scoped-draft-permission`: `{reason:S,repository:S,branch:S,draftCount:i≥1,oneTimeScope:Scope,exclusions:S[],noWriteAlternative:S}`. An Allow answer grants nothing. |
| `ActionApprovalArtifact` | `hypercli.action-approval`: `{action:S,count:i≥1,recipients:S[],content:s,timing:S,sideEffects:S[]+}`. Approval/Keep unsent are answers, not send or publish authority. |
| `RecurringActionApprovalArtifact` | `hypercli.recurring-action-approval`: `{action:S,cadence:S,timeZone:S,perRunScope:Scope,nextRun?:T,never:S[]+,oneTimeAlternative:S,pauseRevokeGuidance:S}`. No schedule, pause, or revocation is created. |
| `CompletionReceiptArtifact` | `hypercli.completion-receipt`: `{object:S,result:S,checks:Check[],nonEffects:S[]+,scopeUsed?:Scope,inspectionLinks:Link[],permissionUsed?:S}`. Authored display evidence, not a host resolution receipt. |
| `FindingsSummaryArtifact` | `hypercli.findings-summary`: `{finding:S,supportingFacts:Fact[]+,sources:Source[]+,scope?:Scope,asOf?:T}`. |
| `ScenarioChartArtifact` | `hypercli.scenario-chart`: `{scenarios:{id:S,label:S,points:{x:S/n,y:n}[]+}[]+,xLabel:S,yLabel:S,assumptions:S[],caveat:S}`. Scenario IDs are unique; selection/recalculation is not an external effect or prediction. |
| `BeforeAfterComparisonArtifact` | `hypercli.before-after-comparison`: `{current:Fact[],proposed:Fact[],estimatedImpact:Fact[],changes:{label:S,before:J,after:J}[]+}`. Proposed is not applied. |
| `ResearchArtifact` | `hypercli.research`: `{synthesis:s,claims:{text:S,citationIds:S[]+}[]+,sources:Source[]+}`. Every citation names a source; links open only deliberately. |
| `DocumentPreviewArtifact` | `hypercli.document-preview`: `{documentId:S,name:S,previewFacts:Fact[],content:s,source?:Source,externalUrl?:U}`. Open/close reveals supplied immutable content; no backend Page is invented. |
| `ChecklistArtifact` | `hypercli.checklist`: `{tasks:Task[]+,updatedBy?:S,updatedAt?:T}`. Completion is derived; local edits cannot rewrite the revision. |
| `PatchArtifact` | `hypercli.patch`: `Patch`. Preview/copy only; never applies a patch. |
| `PullRequestArtifact` | `hypercli.pull-request`: `{title:S,number:i≥1,repository:S,sourceBranch:S,targetBranch:S,draft:boolean,url?:U,checks:Check[],reviewStatus?:S,additions:i≥0,deletions:i≥0,scope?:Scope}`. Merge/review stays separate. |
| `FileExportArtifact` | `hypercli.file-export`: `{filename:S,mediaType:S,url:U,sizeBytes?:i≥0,textFallback?:s}`. No local path or inline bytes; preview/download support and failure are explicit. |
| `CiInvestigationArtifact` | `hypercli.ci-investigation`: `{runId:S,runStatus:S,likelyCause:S,failedEvidence:Excerpt[]+,proposedPatch?:Patch,reviewLinks:Link[]}`. Links neither rerun CI nor apply patches. |
| `IncidentTimelineArtifact` | `hypercli.incident-timeline`: `{events:{at:T,label:S,detail?:s}[]+,mitigationResult?:S,readiness:Task[]+,blockedGate?:S}`. Event order is canonical; presentation cannot clear a gate. |
| `CashRunwayArtifact` | `hypercli.cash-runway`: `{currency:S,cash:n,netBurn:n,netBurnRunwayMonths:n≥0,cashOnlyFloorMonths:n≥0,calculation:S,excludedEvents:S[],sources:Source[]+,averagingAssumptions:S[]+}`. Literal arithmetic only, never money movement. |
| `ReceivablesDraftArtifact` | `hypercli.receivables-draft`: `{invoices:{id:S,customer:S,amount:n,currency:S,dueDate?:S,status?:S,source?:Source}[]+,drafts:Draft[]+}`. Invoice evidence and drafts are read-only/unsent without a separate real send surface. |

#### Connections and attributed activity (16 types)

| SDK model | Exact `data.type` and constructor data |
| --- | --- |
| `ConnectionSequenceArtifact` | `hypercli.connection-sequence`: `{provider:S,purpose:S,requester:S,resources:S[]+,scope:Scope,exclusions:S[],handoffUrl?:U,manualUrl?:U}`. Request → Authorize → Connected requires real integration state. |
| `IntegrationPickerArtifact` | `hypercli.integration-picker`: `{goal:S,providers:Provider[]+,publicLinks:Link[],uploadAlternative?:S}`. Continue/Choose another does not connect. |
| `OAuthHandoffArtifact` | `hypercli.oauth-handoff`: `{provider:S,purpose:S,authorizationUrl:U,scope:Scope,originalTask:S,returnLabel?:S}`. Only the provider/broker owns authorization and return; no automatic retry or combined grant. |
| `DeviceCodeSignInArtifact` | `hypercli.device-code-sign-in`: `{provider:S,userCode:S,verificationUrl:U,scope:Scope,expiresAt?:T}`. Only the safe user code, never a device secret; reset cannot regenerate it. |
| `CredentialHandoffArtifact` | `hypercli.credential-request`: exactly `{provider:S,purpose:S,can:S[]+,cannot:S[]+,handoffUrl:U}`. External protected handoff only; no secret, session, vault, callback, or in-chat credential form. |
| `ScopePickerArtifact` | `hypercli.scope-picker`: `{required:Capability[],optional:Capability[],defaultSelectedIds:S[],alwaysExcluded:S[]}`. Capabilities are nonempty and IDs unique; defaults are unique, offered, and include every required ID. Local selection is not authorization. |
| `SecretUseReceiptArtifact` | `hypercli.secret-use-receipt`: `{authenticationLocation:S,credentialDisposition:"used"/"discarded"/"used-and-discarded",allowed:S[]+,excluded:S[],inspectionLinks:Link[],revocationGuidance?:S}`. Secret-free evidence only. |
| `IncrementalAuthorizationArtifact` | `hypercli.incremental-authorization`: `{reason:S,currentScope:Scope,additionalScope:Scope}`. Allow/Keep current are replies; declining never revokes an existing grant. |
| `ExpiredConnectionArtifact` | `hypercli.expired-connection`: `{provider:S,failure:S,retainedFacts:Fact[],attribution:Source[]+,asOf:T,reconnectScope:Scope}`. Reconnect/Keep cached cannot mutate the connection. |
| `RevokeConnectionArtifact` | `hypercli.revoke-connection`: `{provider:S,identity:S,resources:S[]+,stoppedReads:S[]+,retainedExcerpts:Excerpt[]+,providerSignOutUrl?:U}`. No revocation, deletion, or provider sign-out is claimed. |
| `ConnectionHealthArtifact` | `hypercli.connection-health`: `{accounts:{id:S,label:S,workspace?:S,resources:{id:S,identity?:S,health:"healthy"/"degraded"/"expired"/"disconnected"/"unknown",asOf?:T}[]+}[]+,diagnosis?:S}`. Account switching never merges workspaces. |
| `UserAddedArtifact` | `hypercli.user-added`: `{participant:{id:S,displayName:S},role:S,room:S,at:T,composition?:S}`. Activity cannot enroll or invite anyone. |
| `AgentAddedArtifact` | `hypercli.agent-added`: `{agent:{id:S,displayName:S},event:"joined"/"removed",room:S,role:S,at:T,capabilities:S[],providerGrants:S[],removalScope?:S}`. Membership is not a provider grant. |
| `ApprovalNeededArtifact` | `hypercli.approval-needed`: `{requester:S,action:S,artifactId?:S,artifactRev?:i≥1,expiresAt?:T,details:Fact[]+}`. Details/Approve/terminal reply create no generic publish authority. |
| `AccessGrantedArtifact` | `hypercli.access-granted`: `{grantor:S,grantee:S,subject:S,resource:S,scope:Scope,grantedAt:T,expiresAt?:T,exclusions:S[]}`. Attributed activity cannot mint grants or silently map roles. |
| `ConnectionCompleteArtifact` | `hypercli.connection-complete`: `{provider:S,identity:S,resources:S[]+,scope:Scope,receiptFacts:Fact[]+,continueLabel?:S}`. Continue performs no provider effect or integration enablement. |

#### Rich content (4 types)

| SDK model | Exact `data.type` and constructor data |
| --- | --- |
| `WebsiteArtifact` | `hypercli.website`: `{url:U,description?:s,textFallback?:s,route?:{prefix:S,port?:i(1..65535),auth:boolean}}`. The initial URL is Home; route/auth are display metadata, never credential collection or authentication proof. |
| `ImageArtifact` | `hypercli.image`: `{url:U,alt:S,width?:i≥1,height?:i≥1,downloadUrl?:U}`. Alt is the always-available fallback. |
| `VideoArtifact` | `hypercli.video`: `{url:U,description:S,audio?:boolean,durationSeconds?:n≥0,mediaType?:S,captions?:{label:S,language:S,url:U}[],posterUrl?:U,downloadUrl?:U}`. No autoplay; `audio:false` explicitly means **No audio**, `audio:true` means known audio, and omission means unknown and is never guessed. Do not fetch or infer missing metadata. |
| `PdfArtifact` | `hypercli.pdf`: `{url:U,textFallback:s,pageCount?:i≥1,downloadUrl?:U}`. The literal fallback needs no fetch; empty text means unavailable, not successful extraction. |

All rich URLs are **inert until a deliberate app Load/Open action**. Construction,
parsing, and card rendering do not fetch, attach credentials, download, or prove
safety/ownership/availability. Local paths, `file:`, `data:`, `blob:`, inline
bytes, cookies, authorization headers, secrets, grants, and tokenized URLs are
invalid sources. Website embedding additionally requires deployment CSP for the
exact origin and a sandboxed viewer; navigation/reset and media zoom/playback/page
controls are local viewer state only. Failures retain the authored text/alt/
description and exact-revision JSON plus honest external/download fallbacks.

For `hypercli.credential-request`, the only live path is **Open protected
handoff** to the protected external/brokered origin (or Not now). The broker owns
collection, validation, disposal, cancellation, and any real result. Never put a
password, API key, token, or other secret in artifact data, chat, component state,
logs, screenshots, or receipts. Without a separately integrated non-sensitive
broker result, do not claim Connected, Authenticated, Stored, Revoked, a vault,
or a session.

#### Ordered recipes (2 types)

| SDK model | Exact `data.type` and required ordered `steps:{type:S,title:S}[]` |
| --- | --- |
| `DevOpsRecipeArtifact` | `hypercli.devops-recipe`: `hypercli.connection-request` → `hypercli.findings-summary` → `hypercli.ci-investigation` → `hypercli.scoped-draft-permission` → `hypercli.pull-request` → `hypercli.completion-receipt`. |
| `FinanceRecipeArtifact` | `hypercli.finance-recipe`: `hypercli.connection-request` → `hypercli.findings-summary` → `hypercli.scenario-chart` → `hypercli.receivables-draft` → `hypercli.action-approval`. |

Recipes are ordered composition fixtures of **independent artifacts**, not batch
publication or execution. Publish, authorize, read, and resolve every referenced
artifact separately under the ordinary contract. A recipe cannot skip a step,
combine scopes, settle an interaction, mint a grant, or claim a receipt.

Representative `artifact.data` values (all identifiers and facts are fictitious):

```json
{
  "type": "hypercli.findings-summary",
  "finding": "Two checks need attention",
  "supportingFacts": [{"label": "Failed checks", "value": 2}],
  "sources": [{"id": "local-run", "label": "Local test output", "url": "https://example.test/evidence/run-1"}],
  "asOf": "2026-12-06T12:00:00Z"
}
```

```json
{
  "type": "hypercli.credential-request",
  "provider": "Example provider",
  "purpose": "Authenticate once in the protected broker",
  "can": ["Authenticate in the external protected handoff"],
  "cannot": ["Reveal credentials to the agent"],
  "handoffUrl": "https://broker.example.test/protected-handoff"
}
```

```json
{
  "type": "hypercli.image",
  "url": "https://example.test/evidence/chart.png",
  "alt": "Bar chart of two failed checks and eight passed checks",
  "width": 1200,
  "height": 800
}
```

```json
{
  "type": "hypercli.devops-recipe",
  "steps": [
    {"type": "hypercli.connection-request", "title": "Read-only connection"},
    {"type": "hypercli.findings-summary", "title": "Repository findings"},
    {"type": "hypercli.ci-investigation", "title": "CI diagnosis"},
    {"type": "hypercli.scoped-draft-permission", "title": "Scoped draft request"},
    {"type": "hypercli.pull-request", "title": "Draft pull request"},
    {"type": "hypercli.completion-receipt", "title": "Authored completion evidence"}
  ]
}
```

### Three authored interaction kinds

Interactions are orthogonal to `data.type`; quick replies use generic `Artifact`
data and have no separate wire subtype. The envelope remains exactly
`{v:1,title?:string,data:object,interaction?}`. Only these three closed shapes
activate controls:

| Kind | Exact interaction | Human resolution answer field |
| --- | --- | --- |
| `reply` | `{kind:"reply",options:{id:S,label:S}[1..8]}` | `intent:"choose",optionId:"<one exact offered ID>"` |
| `multi-select` | `{kind:"multi-select",options:{id:S,label:S}[1..8]}` | `intent:"choose",optionIds:["<one or more distinct offered IDs>"]` |
| `text` | `{kind:"text",label:S,maxLength?:i(1..240),placeholder?:s}` | `intent:"answer",text:"<trimmed nonempty answer>"` |

Option IDs are unique; IDs and labels are literal and ordered, never callbacks,
permissions, indexes, labels, substrings, or fuzzy matches. No option is selected
by default. Multi-select emits IDs in authored option order (Backend also
canonicalizes valid submitted sets into that order); an empty selection is
invalid, not dismissal. Text uses ECMAScript `trim`, then must be nonempty and
within the effective `maxLength` (default 240), counted in Unicode code points.
A placeholder is presentation only and is never submitted.

For example, publish a single-choice question with the exact bound session and a
fresh publication key:

```json
{
  "targetSessionId": "<exact-product-session-id>",
  "requestId": "<fresh-publication-request-id>",
  "artifact": {
    "v": 1,
    "title": "Do you like pizza?",
    "data": {},
    "interaction": {
      "kind": "reply",
      "options": [
        {"id": "fuzzy_yes", "label": "Yes"},
        {"id": "fuzzy_no", "label": "No"}
      ]
    }
  }
}
```

A human product resolution POST has the common closed fields
`{v:1,rev:1,requestId,intent,...}` plus exactly the answer field above. A
single-choice Yes therefore uses `optionId:"fuzzy_yes"`, never `"yes"` or the
label. Dismissal is exactly `{v:1,rev:1,requestId,intent:"dismiss"}` with no
`optionId`, `optionIds`, or `text`, even null. Resolution `requestId` is a
separate valid-Unicode 1–128-code-point key; Backend derives the authenticated
human owner, and only that owner may answer or dismiss. Agents never call the
resolution endpoint or `SessionsAPI.resolveArtifact` for the human.

Every question starts `pending` with a Backend-assigned five-minute `expiresAt`
and reaches at most one terminal state: `answered`, `dismissed`, or `expired`.
Answered receipts carry exactly the corresponding `optionId`, canonical
`optionIds`, or trimmed `text`, plus `requestId`, `actorId`, and `resolvedAt`;
dismissal omits the answer field, and expiry has no human receipt. Decisions and
receipts never edit the immutable artifact or increment `rev`. Change answer,
Reset, reload, restoration, another key, and stale pending projections cannot
reopen or alter a terminal answer. Expiry is durable and lazy on an authorized
current/revision read or late owner resolution, not a timer-driven turn.

Resolution keys are scoped by session + artifact + authenticated actor. An
identical accepted body/key replay returns the original receipt without another
row; the same key with a different revision, intent, or complete canonical answer
conflicts with `409`. A new key after answered/dismissed also gets `409`; a late
new submission gets `410` (and may durably commit expiry). Other behavior is
`403` for missing owner authority, non-disclosing `404` for absent/invisible
artifacts, and `422` for malformed input or unknown options. An uncertain
submission may be retried only with the identical complete body and key, never a
fresh key or an automatic conflict resubmission.

Successful question publication reports input pending and completes before an
answer exists. To observe it, the publishing agent may call `wait_artifact` with
exactly `targetSessionId`, `artifactId`, and `rev` from its publication receipt.
Without `waitSeconds`, it performs one authorized revision read. With
`waitSeconds` from 1 through 30, it rechecks until settled or the wait expires.
A returned `pending` is only the last observed state—not dismissal, expiry,
delivery, or proof anyone saw it. No listener needs to remain connected; the
receipt survives the MCP call and runtime reconnects.

Never fabricate an answer or treat labels such as Approve, Allow, Send, Publish,
Run, Share, Notify, Remind, Deploy, Pay, or Revoke as authority or an external
effect. Answers never create a synthetic user message/bubble, agent
acknowledgment, native permission/elicitation response, prompt, turn, scheduled
job, deployment, send/publication, or money movement. Publication success means
only that revision 1 was retained. Reloading history and displaying a receipt
do not resubmit anything.

Keep host access on the `hypercli-host` flow: call `host_request` with the exact
session, request ID, host, and operation. Hyper-ACP constructs and publishes the
matching `hypercli.host-request` card without `interaction`; agents never call
`materialize_artifact` for it. The owner's host choice comes from `host_request`,
not an authored reply. Approval, status updates, and history reloads need no card
publication call.

Resolve a user-supplied name with bounded reads:

```bash
hyper agents ls
hyper agents status <agent>
hyper agents logs <agent>
```

Table output is the safe default. `ls --json` can include launch
environment values; keep it private and never paste it wholesale. Logs and
config output can contain credentials or private user content, so query
narrowly and redact values when reporting.

## Create and lifecycle

Runtimes are `openclaw`, `hermes`, `goose`, `opencode`, and `buzz`. Confirm
the name, runtime, and target environment first, and dry-run the create:

```bash
hyper agents create docs-agent --runtime openclaw --dry-run
hyper agents create docs-agent --runtime openclaw
hyper agents wait <agent> --state running
```

Do not put secrets directly in command history; environment values passed
at create time are sensitive even in a dry run.

Lifecycle commands are mutations — obtain approval and re-resolve the exact
target immediately before acting:

```bash
hyper agents start <agent>
hyper agents stop <agent>
hyper agents delete <agent>
```

`stop` preserves the record and synced state; `delete` removes the runtime
and record. A successful acknowledgement can be transitional:
`hyper agents wait <agent>` (optionally with `--state`) confirms the target
state before dependent steps.

## Container access

Use the least powerful operation that answers the question:

```bash
hyper agents logs <agent> -f
hyper agents exec <agent> -- uname -a
hyper agents cp <agent>:/workspace/result.txt ./result.txt
hyper agents shell <agent>
```

- `logs` prints recent output; `-f` follows. Log content can include
  application secrets.
- `exec` runs one remote command after `--` and is non-interactive. Avoid
  environment or config dumps, and preserve the remote exit status and
  stderr.
- `cp` moves files in either direction with the `<agent>:<path>` syntax.
  Confirm overwrites and obtain approval before writing remotely.
- `shell` is an interactive session with broad authority, intended for
  human operator work such as harness sign-in; keep transcripts private.

`hyper agents token <agent>` (hidden) mints a fresh scoped key and prints
it once: plain stdout carries only the key, `--json` carries the full
record. Nothing is stored on disk, so treat stdout as secret-bearing, save
the key immediately, and never paste it into logs or replies.

## Routines

Routines are the scheduled and recurring task surface for an agent:

```bash
hyper agents routines list --agent <agent>
hyper agents routines create --cron "0 9 * * *" --prompt "Summarize overnight progress" --agent <agent>
hyper agents routines create --run-at 2026-10-01T09:00:00Z --prompt "One-shot reminder"
hyper agents routines delete <routine-id>
```

`routines create` takes no positionals: exactly one of `--cron EXPR` or
`--run-at ISO`, plus `--prompt TEXT`, with optional `--agent ID`,
`--name N`, and `--disabled`. `routines delete` takes the routine id (not
the agent id). Check `hyper agents routines create --help` for the exact
payload shape before submitting, and treat routine mutations as
approval-gated remote changes. `hyper agents routines update` (hidden)
edits an existing routine in place.

## Activate a grant code

```bash
hyper agents activate <code>
```

`activate` redeems a grant code for the current account and updates the
entitlements visible in `hyper me`. Codes are secrets: do not place an
unredeemed code in logs, issues, or responses, and confirm the resolved
identity with `hyper me` before redeeming.

## OpenClaw configuration

New OpenClaw agents come from `hyper agents create <name> --runtime openclaw`;
there is no separate setup helper. For agents on
that runtime, two hidden commands expose the runtime configuration and
model catalog:

```bash
hyper agents config get <agent>
hyper agents models <agent>
```

`hyper agents config set <agent>` applies changes to the live OpenClaw
runtime. Obtain approval first, keep payloads exact (validate JSON locally
when a payload is required), and treat config output as sensitive. These
commands are OpenClaw-only; they do not apply to hermes, goose, opencode,
or buzz agents.

## Routes, archive, and restore

`hyper agents routes list <agent>` (hidden) shows the agent's dynamic HTTPS
routes; `hyper agents routes add <agent> <name> --port N` (optional
`--prefix P`, `--no-auth`) adds one, and `hyper agents routes remove <agent> <name>`
deletes one. Inspect current routes before mutating, and change one named
route at a time.

`hyper agents archive <agent>` and `hyper agents restore <agent>` (hidden)
move an agent out of and back into active use. Both are mutations: resolve
the exact target and get approval first.

## Failure handling

- Resolve ambiguous names through `hyper agents ls`; never choose a match
  by guesswork.
- On `401`/`403`, load the `hypercli-auth` skill; do not rotate tokens or
  keys as an automatic retry.
- A timeout or lost response after `create` or `routines create` is
  ambiguous: stop, verify with `hyper agents ls` or `hyper agents routines
  list` under the same auth context, and only then decide — submissions are
  once-only; a blind resubmit can create a duplicate.
- Preserve remote exec exit status and stderr. Do not describe partial
  output as command success.
- A stop acknowledgement means cleanup was accepted, not that the slot is
  released; confirm with `wait` when the next step depends on the state.
- Report agent ID/name, requested action, resulting state, and whether a
  wait reached its target state. Never report a token, key, or code value.
