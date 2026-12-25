---
name: generate-artifact
version: 1
firstrun: false
related_skills:
  - hypercli-agents
  - hypercli-auth
description: >
  Publish a typed evidence, chart, table, document, rich-media, or interactive
  reply artifact in a hosted HyperCLI DM, then check the durable answer. Use for
  requests to create, visualize, show, ask, resend, or inspect an artifact and
  its receipt. Do not use it for host approval, native permission, credential
  collection, or an external action; those remain on their owning surfaces.
commands: []
---

# Generate an artifact

Load the `hypercli` router, `hypercli-agents` for the managed runtime, and
`hypercli-auth` before any remote work. Load this skill whenever an artifact
is authored, not only when a reply is expected. The artifact SDK owns
construction and validation; the agent must choose a real model and pass its
`toJSON()` result to `materialize_artifact`. Never hand-assemble a
visualization from whichever fields happen to seem useful.

Every direct-authoring model has exact JSON Schema and a constructor-validated
full v1 example in the SDK-generated catalog. Read the selected schema before using a model:

- SDK: `ARTIFACT_AUTHORING_CATALOG`, `artifactAuthoringCatalogJSON()`, or the
  packaged `@hypercli.com/sdk/artifact-authoring-catalog.json`.
- Hyper-ACP: start with `resources/read` at `hypercli://artifacts/authoring-catalog/index`.
  Pick a `direct` key in `types` and substitute it for `{key}` in `uris.types.schema`.
  Read `uris.types.example` with that same key when an example is needed.
  For the envelope use `uris.envelope`; for an interaction substitute its exact
  kind in `uris.interactions.schema` or `uris.interactions.example`.
  The unlisted `hypercli://artifacts/authoring-catalog` returns the entire catalog
  only on explicit request.

The catalog has **51 registered `data.type` values, 52 artifact classes, and 50
direct-authoring examples**. `HostRequestArtifact` is reference-only because
it represents historical host evidence. `IntegrationRequestArtifact` and
`ConnectionRequestArtifact` intentionally share `hypercli.connection-request`;
there is no `hypercli.integration-request` alias.

## Construct before publishing

1. Identify the exact current product DM from `HYPER_SESSION_ID` or resolve an
   exact source reference with `hyper session get '<exact-source>'`; never
   guess, select the latest chat, or substitute a native session ID.
2. Select the matching SDK class below and read its current schema and any needed example.
3. Construct that class with the literal evidence and an optional title or exact
   interaction. Let the constructor reject missing, unknown, or malformed fields.
4. Publish the resulting plain `{v:1,title?,data,interaction?}` envelope with the
   exact `targetSessionId` and a fresh `requestId`. Reuse the request ID only for
   an identical retry after an uncertain response.
5. Check the returned exact artifact ID/revision. Publication means retained
   revision 1, not visibility, approval, an external effect, or a user answer.

Every evidence model emits its exact registered `data.type`. Never omit it, infer
it from `kind`, invent a new type, or publish raw `bins`, `ascii_preview`, or
similar renderer internals as a substitute for a model. Generic `Artifact` data
is for the interaction patterns below and deliberately supplied generic evidence,
not for avoiding model selection. Unknown future types may remain readable generic
fallback evidence; malformed or untyped output is never evidence that a typed
renderer was used.

If none of the real models fits the request, use ordinary prose or explicitly
inert generic evidence instead of forcing a visualization. Do not repeat the
artifact contents in a prose reply.

## Portable HTML previews

The base `Artifact` class owns `htmlPreview()`. It is a URL-preview-style
projection, not another `data.type`, publication format, or interaction
authority. Non-overriding subclasses inherit the generic implementation;
`ScenarioChartArtifact`, `TableArtifact`, `ActivityProgressArtifact`, and
`DocumentPreviewArtifact` override it. Built-in implementations are inert and
perform no I/O. Calling the method never changes `toJSON()`.

```ts
import {
  ReplyInteraction,
  ScenarioChartArtifact,
  assertInertHtml,
  htmlActions,
  htmlDocument,
  htmlList,
  htmlSection,
} from "@hypercli.com/sdk";

const chart = new ScenarioChartArtifact({
  scenarios: [{ id: "base", label: "Base", points: [{ x: "A", y: 4 }, { x: "B", y: -2 }] }],
  xLabel: "Step",
  yLabel: "Value",
  assumptions: ["Synthetic example"],
  caveat: "Not a prediction",
});
const previewHtml = assertInertHtml(chart.htmlPreview());
const publicationEnvelope = chart.toJSON(); // exact input to materialize_artifact

const interaction = new ReplyInteraction([{ id: "yes", label: "Yes" }]);
const directlyComposed = htmlDocument({
  body: htmlSection({ title: "Decision", body: htmlList(["Exact evidence"]) }) +
    htmlActions(interaction),
});
```

Use `htmlDocument`, `htmlSection`, `htmlMetric`, `htmlTable`, `htmlList`, and
`htmlScenarioChart` for content and `escapeHtml` for literal values.
`htmlDocument({ title?, subtitle?, body })` requires `body`; omit both header
fields in app projections. There is no SDK card helper: app `RichArtifactShell`
owns the title, borders, inline/fullscreen behavior, light/dark themes, and one
bounded iframe that remains mounted while the shell changes layout. Existing
dedicated renderers and generic literal fields/replies remain in place; generic
and unknown future models expose the generic HTML projection through exact Open
revision inspection.

`assertInertHtml` returns the original string or throws `TypeError`; it does not
sanitize markup. The agent-supplied fragment is limited to 256 KiB, depth 32,
4096 elements, 64 actions, and one text-answer control. Scripts, external
resources, inline CSS, event handlers, forms, navigation, custom JavaScript,
malformed markup, and URL-bearing resource attributes are rejected before the
app adds fixed client-owned CSS and its exact-URL bridge. Do not put layout or
theme CSS in the preview.

Content and clickable actions stay separate. `htmlActions(interaction,
dismissLabel = "Dismiss")` requires an already validated interaction value object
and always appends dismissal. It validates resulting markup, not option/text
semantics. **No production `htmlPreview()` calls `htmlActions()`, and publication
never transmits HTML.** Ordinary published questions use the existing outer-card
controls. Fixed iframe actions apply only when directly composed HTML is supplied
to `HtmlArtifactView`; `directlyComposed` above is not a publication channel. The
app then checks its exact opaque frame, channel, closed message shape,
interaction kind, and offered option IDs before calling the existing
exact-revision resolution flow. Never encode a callback, command, grant, hidden
permission, navigation, or arbitrary script in preview markup.

A third-party override is arbitrary consumer code; app deserialization never
reconstructs or invokes it. In the agent base image, import the shipped package
normally from `/home/node` as `@hypercli.com/sdk`; the package and production
dependencies are installed at `/opt/hypercli/sdk`. The offline image probes
verify construction, HTML projection, and the unchanged envelope.

## Complete SDK model inventory

Notation: `S` is a nonblank string, `J` any valid JSON value, `Url` an absolute
credential-free HTTPS URL, and `Time` a valid RFC 3339 timestamp. Optional fields
end in `?`. The current catalog schema is authoritative for every nested rule and
full example; this table is the discovery inventory, not permission to bypass the
constructor.

| SDK class | Exact `data.type` | Evidence supplied to the constructor |
| --- | --- | --- |
| `HostRequestArtifact` | `hypercli.host-request` | Reference only: exact request ID, host handle, and connect/exec operation. Agents never materialize this historical card. |
| `ConnectionRequestArtifact`, `IntegrationRequestArtifact` | `hypercli.connection-request` | `{provider,can,cannot,reason?}`; integration state comes only from the real integration surface. App **Not now** is only an honest manual composer continuation: no dismissal, provider/integration mutation, connection, or new alias. |
| `TableArtifact` | `hypercli.table` | Ordered unique `{columns:[{key,label}],rows}` plus inert display facts. |
| `ExcerptArtifact` | `hypercli.excerpt` | `{text,format?,path?}` plus inert display facts; no file is read from `path`. App previews are bounded to 12 lines and 1,600 Unicode code points with accessible expand/collapse and exact full-text copy; heavy diff expansion is app presentation, not a new SDK model or protocol feature. |
| `LinkArtifact` | `hypercli.link` | `{url,description?}` plus inert display facts; no automatic fetch/open. |
| `AssumptionsArtifact` | `hypercli.assumptions` | `{values:[{name,value,certainty,source?,sourceId?}],asOf?,scope?,sources?}`; certainty is `actual`, `estimated`, or `user-supplied`. |
| `ActivityProgressArtifact` | `hypercli.activity-progress` | `{steps:[{id?,label,state,detail?}],result?}`; state is `pending`, `active`, `complete`, or `failed`; an immutable snapshot, not a permanent spinner. |
| `RecoveryArtifact` | `hypercli.recovery` | `{failure,retainedFacts,asOf?,recoveryLabels,cacheCutoff?,handoffUrl?}`; labels do not reconnect or refresh. |
| `ScopedDraftPermissionArtifact` | `hypercli.scoped-draft-permission` | `{reason,repository,branch,draftCount,oneTimeScope,exclusions,noWriteAlternative}`; Allow grants nothing by itself. |
| `ActionApprovalArtifact` | `hypercli.action-approval` | `{action,count,recipients,content,timing,sideEffects}`; no send/publish occurs. |
| `RecurringActionApprovalArtifact` | `hypercli.recurring-action-approval` | `{action,cadence,timeZone,perRunScope,nextRun?,never,oneTimeAlternative,pauseRevokeGuidance}`; no schedule/pause/revoke occurs. |
| `CompletionReceiptArtifact` | `hypercli.completion-receipt` | `{object,result,checks,nonEffects,scopeUsed?,inspectionLinks,permissionUsed?}`; authored evidence, not a human-resolution receipt. |
| `FindingsSummaryArtifact` | `hypercli.findings-summary` | `{finding,supportingFacts,sources,scope?,asOf?}`. |
| `ScenarioChartArtifact` | `hypercli.scenario-chart` | `{scenarios:[{id,label,points:[{x,y,displayLabel?,valueLabel?}]}],xLabel,yLabel,assumptions,caveat,selectedEndpoint?}`; unique scenario IDs and valid optional selected point. |
| `BeforeAfterComparisonArtifact` | `hypercli.before-after-comparison` | `{current,proposed,estimatedImpact,changes:[{label,before,after}]}`; proposed is not completed. |
| `ResearchArtifact` | `hypercli.research` | `{synthesis,claims:[{text,citationIds}],sources}`; every citation names an offered source. |
| `DocumentPreviewArtifact` | `hypercli.document-preview` | `{documentId?,name,previewFacts?,content,source?,externalUrl?}`; Open reveals supplied immutable content locally. |
| `ChecklistArtifact` | `hypercli.checklist` | `{tasks:[{id?,label,checked}],updatedBy?,updatedAt?}`; no durable task edit is simulated. |
| `PatchArtifact` | `hypercli.patch` | `{path,text}`; counts derive from the patch and never apply it. |
| `PullRequestArtifact` | `hypercli.pull-request` | `{title,number,repository,sourceBranch,targetBranch,draft,url?,checks,reviewStatus?,additions,deletions,scope?}`; merge/review stays separate. |
| `FileExportArtifact` | `hypercli.file-export` | `{filename,mediaType,url,sizeBytes?,textFallback?}`; no local path or inline bytes. |
| `CiInvestigationArtifact` | `hypercli.ci-investigation` | `{runId,runStatus,likelyCause,failedEvidence,context?,proposedPatch?,reviewLinks}`; links never rerun/apply. |
| `IncidentTimelineArtifact` | `hypercli.incident-timeline` | `{events:[{at?,label,detail?,tone?}],mitigationResult?,readiness,blockedGate?}`; array order is canonical. |
| `CashRunwayArtifact` | `hypercli.cash-runway` | `{currency,cash,netBurn,netBurnRunwayMonths?,cashOnlyFloorMonths?,calculation,excludedEvents?,sources?,averagingAssumptions?,runwayStatus?,noNetBurnReason?}`; omit unknown runway fields rather than inventing zero. The app presents positive, zero, and negative burn, authored status/reason, and absent numeric values literally without deriving missing runway values. |
| `ReceivablesDraftArtifact` | `hypercli.receivables-draft` | `{invoices,drafts,sources?}`; every draft names an offered invoice and remains unsent. |
| `DevOpsRecipeArtifact` | `hypercli.devops-recipe` | `{steps,alternatives?}` with the exact ordered connection → findings → CI → scoped draft → PR → receipt sequence. |
| `FinanceRecipeArtifact` | `hypercli.finance-recipe` | `{steps,alternatives?}` with the exact ordered connection → baseline → forecast → unsent drafts → separate send-approval sequence. |
| `ConnectionSequenceArtifact` | `hypercli.connection-sequence` | `{provider,purpose,requester,resources,scope,exclusions,handoffUrl?,manualUrl?,connectedIdentity?,authorizer?,receiptFacts?}`; authored sequence/receipt evidence is not live provider state and appears as a Connected receipt only with real integration state. Waiting/cancel/failure presentation is local to exact revision identity and attempt token; local Cancel neither cancels the provider flow nor infers an outcome. |
| `IntegrationPickerArtifact` | `hypercli.integration-picker` | `{goal,providers,publicLinks,uploadAlternative?}`; reply options derive from exact provider IDs in authored order. |
| `OAuthHandoffArtifact` | `hypercli.oauth-handoff` | `{provider,purpose,authorizationUrl,scope,originalTask,returnLabel?}`; provider owns authorization. App handoff presentation is local to exact revision identity and attempt token; Connected comes only from real integration state. Local Cancel/Return neither cancels a provider flow nor infers success; Return focuses the composer while the card preserves original task/return label. |
| `DeviceCodeSignInArtifact` | `hypercli.device-code-sign-in` | `{provider,userCode,verificationUrl,scope,expiresAt?}`; never include a device secret. |
| `CredentialHandoffArtifact` | `hypercli.credential-request` | Exactly `{provider,purpose,can,cannot,handoffUrl}`; no credential, vault, session, or password field. |
| `ScopePickerArtifact` | `hypercli.scope-picker` | `{required,optional,defaultSelectedIds?,alwaysExcluded}`; multi-select derives from exact capability IDs. |
| `SecretUseReceiptArtifact` | `hypercli.secret-use-receipt` | `{authenticationLocation,credentialDisposition,allowed,excluded,inspectionLinks,revocationGuidance?,accountAlias?}`; disposition is `used`, `discarded`, or `used-and-discarded`. App receipt evidence includes `accountAlias`, but production current status remains unknown until an authoritative provider/connection ID and current-status source exists; the authored receipt alone is not Connected/Revoked. |
| `IncrementalAuthorizationArtifact` | `hypercli.incremental-authorization` | `{reason,currentScope,additionalScope}`; keeping current access never revokes it. |
| `ExpiredConnectionArtifact` | `hypercli.expired-connection` | `{provider,failure,retainedFacts,attribution,asOf?,reconnectScope}`; reconnect controls do not retry/mutate by themselves. |
| `RevokeConnectionArtifact` | `hypercli.revoke-connection` | `{provider,identity,resources,stoppedReads,retainedExcerpts,providerSignOutUrl?}`; no provider revocation is claimed. |
| `ConnectionHealthArtifact` | `hypercli.connection-health` | `{accounts:[{id?,label,workspace?,resources}],diagnosis?}`; wrong-account evidence never merges workspaces. |
| `UserAddedArtifact` | `hypercli.user-added` | `{participant,role,room,at?,composition?,actor?,consequence?}`; activity cannot enroll/invite. |
| `AgentAddedArtifact` | `hypercli.agent-added` | `{agent,event,room,role,at?,capabilities,providerGrants,removalScope?,actor?,consequence?}`; event is `joined` or `removed`; membership is not a provider grant. |
| `ApprovalNeededArtifact` | `hypercli.approval-needed` | `{requester,action,artifactId?,artifactRev?,expiresAt?,details}`; artifact ID/revision require both and create no publication authority. |
| `AccessGrantedArtifact` | `hypercli.access-granted` | `{grantor,grantee,subject,resource,scope,grantedAt?,expiresAt?,exclusions}`; attributed activity cannot mint another grant. |
| `ConnectionCompleteArtifact` | `hypercli.connection-complete` | `{provider,identity?,resources,scope,receiptFacts,continueLabel?}`; Continue performs no provider effect. |
| `WebsiteArtifact` | `hypercli.website` | `{url,description?,textFallback?,route?}`; route prefix/port/auth are display-only and the initial URL is Home. |
| `ImageArtifact` | `hypercli.image` | `{url,alt,width?,height?,sizeBytes?,mediaType?,downloadUrl?}`; alt is always available and missing metadata is not guessed. |
| `VideoArtifact` | `hypercli.video` | `{url,description,audio?:boolean,durationSeconds?,mediaType?,captions?,posterUrl?,downloadUrl?,sizeBytes?}`; omitted audio is unknown. |
| `PdfArtifact` | `hypercli.pdf` | `{url,textFallback,pageCount?,downloadUrl?,sizeBytes?}`; fallback is literal supplied text, never fetched extraction. |
| `JobLaunchArtifact` | `hypercli.job-launch` | `{job,command,dryRun}` with a credential-free `JobDescriptor`; a dry-run receipt never claims a launch. |
| `VllmRecipeArtifact` | `hypercli.vllm-recipe` | `{job?,image,model,servedName,port,gpuType,gpuCount,region,runtimeSeconds,interruptible,args,steps}`; an inert recipe, not launch authority or a place for environment/registry secrets. |
| `JobStatusArtifact` | `hypercli.job-status` | `{job,capturedAt,metrics?,vllm?,canCancel,canExtend,canViewLogs}`; preserve sparse observations and omit unknown vLLM counters. Action hints are presentation-only; logs remain a direct callback/popup, and no raw vLLM/Prometheus artifact exists. |
| `VllmStatusArtifact` | `hypercli.vllm-status` | `{job,capturedAt,vllm,gpuUtilizationPercent?,gpuMemoryPercent?,canCancel,canExtend,canViewLogs}`; focused scheduler/token/request evidence with optional observed mean GPU and memory percentages, never the detailed GPU/system tables. |

`HostRequestArtifact` is reference-only: agents never call
`materialize_artifact` for it. It represents historical host evidence.
Host and existing connection-request evidence reject authored interactions.

Shared shapes such as `Fact`, `Link`, `Source`, `Scope`, `Check`, `Task`,
`ExcerptData`, `PatchData`, provider/capability choices, recipe steps, and drafts
are defined by the current catalog. Construction and parsing perform no I/O.
Rich sources remain inert until deliberate app Load/Open. Local paths, inline
bytes, credentials, tokenized URLs, arbitrary iframe authority, and fabricated
media metadata are not accepted. For video, `audio?:boolean` is exact: `audio:false`
explicitly means **No audio**, `audio:true` means known audio, and omission means
unknown and is never guessed. Do not fetch or infer missing metadata.

`CredentialHandoffArtifact` supports **Open protected handoff** or **Not now**.
Not now is ordinary dismissal, not a hidden reply option. The handoff has no
correlated broker validation, disposal, authentication, connection, or
`complete` outcome: a published handoff proves that the card was delivered,
never that the credential was used or connected. Signed file-download URLs prove
only file-download capability; they do not close these credential/status gaps.
Recipes are **not batch** publication or execution: every referenced artifact
retains independent publication and authority.

### Bounded link-derived previews

The SDK supplies `deriveLinkArtifact(value, observed?)` and
`deriveLinkArtifactsFromText(text, {observations?})` for at most four unique safe
HTTPS derivations. They consume only already-observed `contentType`; omitted audio
remains unknown and absent. They create no artifact ID, revision, URI, session,
decision, or receipt. Results are app-derived, not-backend-published preview
provenance, **not a new wire type**, and involve **no I/O**.

## Example: a histogram uses ScenarioChartArtifact

A histogram is a scenario series whose exact points are the supplied bins. Do not
publish an untyped `kind:"histogram"`, `ascii_preview`, `bins`, or `stats` object.
Construct the real model, for example with synthetic values:

```ts
import { ScenarioChartArtifact } from "@hypercli.com/sdk";

const chart = new ScenarioChartArtifact({
  scenarios: [{
    id: "sample",
    label: "Synthetic sample",
    points: [
      { x: "−15 to −10", y: 0 },
      { x: "−10 to −5", y: 22 },
      { x: "−5 to 0", y: 16 },
    ],
  }],
  xLabel: "Value bin",
  yLabel: "Count",
  assumptions: ["Synthetic input supplied for this example"],
  caveat: "Exact authored bins only; no distribution or scenario was recalculated.",
}, { title: "Histogram — synthetic sample" });

const publication = {
  targetSessionId: "<exact-current-product-session-id>",
  requestId: "<fresh-publication-request-id>",
  artifact: chart.toJSON(),
};
// Supply that exact publication to materialize_artifact only after construction
// succeeds and the intended current DM has been verified.
```

Use meaningful labels and actual task data in place of these synthetic values.
Exact values remain available beside the chart. Chart selection changes only the
local view and never predicts, recalculates, or runs anything.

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

In the native app, an answered generic single-choice `ReplyInteraction` can offer
**Change answer** when the composer is available. It reveals the exact original
options and drafts a new explicit ordinary user follow-up in the app composer.
This is only a composer draft: it never reopens or mutates the terminal artifact
or receipt, creates a second resolution, auto-sends, or synthesizes a turn. Dismissed and expired replies
remain inspection-only. `MultiSelectInteraction` and `TextInteraction` do not get
terminal Change/Reset controls.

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
