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

Read exact schemas and constructor-validated full v1 examples from the SDK-generated authoring catalog.

The SDK schema objects also generate `ARTIFACT_AUTHORING_CATALOG`,
`artifactAuthoringCatalogJSON()`, the packaged
`@hypercli.com/sdk/artifact-authoring-catalog.json`, and Hyper-ACP's
`hypercli://artifacts/authoring-catalog` resource. Every direct-authoring entry has
exact JSON Schema plus a constructor-validated full v1 example. Host carries only a
`host_request` reference marker and no direct example. The model tool points to this
catalog instead of embedding a 47-type oneOf. SDK tests and generated parity validate
all examples and both JSON copies. `J` remains arbitrary JSON; there is no deep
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

The complete `hypercli.*` registry implied by the inventory is:

| SDK model | Exact `data.type` | Minimum closed data supplied to the constructor |
| --- | --- | --- |
| `HostRequestArtifact` | `hypercli.host-request` | Existing `{requestId:S,host:{handle:S},operation:{kind:"connect",port:integer}\|{kind:"exec",argv:string[],cwd?:string,timeout?:integer,piped_stdin?:boolean}}`, unchanged: requestId is at most 128 code points; connect port is 1–65535; exec has 1–256 literal arguments with a nonempty executable, optional 1–300-second timeout, and no NUL arguments. Evidence-only and correlated only with the separate live native publisher. |
| `ConnectionRequestArtifact`, `IntegrationRequestArtifact` | `hypercli.connection-request` | Existing `{provider:S,can:S[],cannot:S[],reason?:string}`, unchanged and shared; `can` and `cannot` are nonempty arrays of nonblank strings. There is no `hypercli.integration-request` alias. Connect state comes only from the existing integration surface. |
| `TableArtifact` | `hypercli.table` | Existing `{columns:{key:S,label:S}[1..8],rows:Record<string,J>[]}` with unique column keys, plus existing inert display facts. |
| `ExcerptArtifact` | `hypercli.excerpt` | Existing `{text:string,format?:"plain"\|"code"\|"diff",path?:S}`, plus existing inert display facts. File/line/run context and relevant/total counts remain display facts until separately typed. |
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
| `CashRunwayArtifact` | `hypercli.cash-runway` | `{currency:S,cash:number,netBurn:number,netBurnRunwayMonths?:number,cashOnlyFloorMonths?:number,calculation:S,excludedEvents?:S[],sources?:Source[],averagingAssumptions?:S[],runwayStatus?:"finite"\|"no-net-burn"\|"unknown",noNetBurnReason?:S}`. Runway fields are omitted when unknown or nonpositive burn makes them meaningless; no fake zero, source, timestamp, or assumption is required. Positive, zero, and negative burn remain literal authored input, not a calculator or financial action. |
| `ReceivablesDraftArtifact` | `hypercli.receivables-draft` | `{invoices:{id:S,customer:S,amount:number,currency:S,dueDate?:S,status?:S,sourceId?:S}[],drafts:(Draft&{invoiceId:S})[],sources?:Source[]}`. Every draft links an offered invoice; invoice sourceId names an optional central source and may repeat. Invoice tabs and drafts remain read-only/unsent without a separate real send surface. |
| `DevOpsRecipeArtifact` | `hypercli.devops-recipe` | `{steps:RecipeStep[],alternatives?:RecipeAlternative[]}` whose exact ordered primary types are `hypercli.connection-request`, `hypercli.findings-summary`, `hypercli.ci-investigation`, `hypercli.scoped-draft-permission`, `hypercli.pull-request`, `hypercli.completion-receipt`. |
| `FinanceRecipeArtifact` | `hypercli.finance-recipe` | `{steps:RecipeStep[],alternatives?:RecipeAlternative[]}` whose exact ordered primary types are `hypercli.connection-request`, `hypercli.findings-summary`, `hypercli.scenario-chart`, `hypercli.receivables-draft`, `hypercli.action-approval`. |
| `ConnectionSequenceArtifact` | `hypercli.connection-sequence` | `{provider:S,purpose:S,requester:S,resources:S[],scope:Scope,exclusions:S[],handoffUrl?:Url,manualUrl?:Url,connectedIdentity?:S,authorizer?:S,receiptFacts?:Fact[]}`. Connected identity/authorizer/receipt facts are agent assertions, not live state. Request → Authorize → Connected requires the real integration surface; otherwise it remains an honest inert sequence. |
| `IntegrationPickerArtifact` | `hypercli.integration-picker` | `{goal:S,providers:ProviderChoice[],publicLinks:Link[],uploadAlternative?:S}` with at least one provider. Its ReplyInteraction is derived in provider order from exact provider IDs/labels; a supplied interaction must match exactly. Continue/Choose another performs no connection. |
| `OAuthHandoffArtifact` | `hypercli.oauth-handoff` | `{provider:S,purpose:S,authorizationUrl:Url,scope:Scope,originalTask:S,returnLabel?:S}`. authorizationUrl is provider/broker-supplied, never a credential/code/tokenized transaction URL. Only the external provider/broker owns authorization and return; no automatic retry or combined grant is inferred. |
| `DeviceCodeSignInArtifact` | `hypercli.device-code-sign-in` | `{provider:S,userCode:S,verificationUrl:Url,scope:Scope,expiresAt?:Time}`. Only the safe user code is present—never a device secret. Verification/polling/regeneration require a real provider flow; Reset cannot regenerate a code. |
| `CredentialHandoffArtifact` | `hypercli.credential-request` | Exactly `{provider:S,purpose:S,can:S[],cannot:S[],handoffUrl:Url}`. No alternate credential type or secret/session/vault fields exist. |
| `ScopePickerArtifact` | `hypercli.scope-picker` | `{required:ScopeCapability[],optional:ScopeCapability[],defaultSelectedIds?:S[],alwaysExcluded:S[]}`. MultiSelectInteraction is derived from required+optional capability IDs/labels. Defaults are unique optional IDs only; required IDs are included centrally in the default selection rather than hand-authored twice. Selection/count/reset are local pending input; Authorize is inert without a separate real grant surface. |
| `SecretUseReceiptArtifact` | `hypercli.secret-use-receipt` | `{authenticationLocation:S,credentialDisposition:"used"\|"discarded"\|"used-and-discarded",allowed:S[],excluded:S[],inspectionLinks:Link[],revocationGuidance?:S,accountAlias?:S}`. It contains no secret, vault, session, or fabricated revocation state. |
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

Rich sources remain inert until deliberate app Load/Open. Only the HyperCLI-reviewed
viewer may embed, and only with exact-origin CSP and its sandbox; there is no general
website embedding, `frame-src https:` relaxation, or arbitrary agent-link fetch. No
local paths, inline bytes, `file:`, `data:`, `blob:`, credentials, and tokenized URLs
are invalid sources. Construction and parsing perform no I/O. For video,
`audio:false` explicitly means **No audio**, `audio:true` means known audio, and
omission means unknown and is never guessed. Do not fetch or infer missing metadata.

CredentialHandoffArtifact supports Open protected handoff or Not now. Not now is the
ordinary `intent:"dismiss"`, not a hidden reply option. C08 uses ReplyInteraction IDs
`expand` / `keep-current` with "Allow exact expansion" / "Keep current access"; C14
uses `approve` / "Approve" plus ordinary dismissal, while Details is local inspection.
No secret, credential form, vault, session, callback, or fake outcome is authored.

Recipes are ordered composition fixtures, not batch publication or execution. Their
primary sequence is exact; description/role and named alternatives are presentation
only. Every referenced artifact retains independent publication and authority.

HostRequestArtifact is reference-only in the authoring catalog: Hyper-ACP constructs
it inside host_request. An agent never materializes it directly. Host and existing
connection-request evidence reject interactions at the producer.

SDK/native catalog presence is not per-row app shipment evidence; the inventory alone
tracks that status.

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
