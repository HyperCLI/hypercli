/**
 * HyperCLI SDK - TypeScript client for HyperCLI API
 */

// Main client
export { APP_VERSION } from './version.js';
export * from './artifacts.js';
export * as private_ from './private/index.js';
export * from './private/pairing.js';
export * from './chat-integrations.js';
export { HyperCLI, type HyperCLIOptions, type SystemStatus } from './client.js';
export { BrowserHyperCLI, type BrowserHyperCLIOptions } from './browser.js';
export { BrowserJobs } from './browser-jobs.js';

// Configuration
export { DEFAULT_RUNNER_CONTROL_URL, defaultRunnerControlUrl } from './agent-urls.js';
export {
  configure,
  getApiKey,
  getAgentApiKey,
  getApiUrl,
  getAgentsApiBaseUrl,
  getAgentsApiBaseUrlFromProductBase,
  getAgentsWsUrl,
  getWsUrl,
  API_KEY_CONFIG_KEYS,
  writeConfigValues,
  saveApiKeyInDataDir,
  readConfigValuesInDataDir,
  removeConfigApiKeys,
  removeConfigValuesInDataDir,
  saveApiBaseInDataDir,
  runnerApiBaseFromControlUrl,
  GHCR_IMAGES,
  COMFYUI_IMAGE,
  DEFAULT_API_URL,
  DEFAULT_AGENTS_API_BASE_URL,
  DEFAULT_AGENTS_WS_URL,
  DEFAULT_WS_URL,
  DEV_AGENTS_API_BASE_URL,
  DEV_AGENTS_WS_URL,
} from './config.js';

// Errors
export { APIError } from './errors.js';

// HTTP Client
export { HTTPClient } from './http.js';

// Billing API
export { Billing, type Balance, type Transaction, type TopUpCodeBalance, type TopUpCodeRedemption } from './billing.js';

// Jobs API
export {
  Jobs,
  GpuJob,
  VllmJob,
  NvidiaSmi,
  NVIDIA_SMI_ARGV,
  DEFAULT_VLLM_IMAGE,
  buildNvtopGraph,
  gpuMetricHistory,
  jobDescriptor,
  parseVllmMetrics,
  vllmArgv,
  vllmCommand,
  vllmRecipe,
  type Job,
  type JobListPage,
  type GPUMetrics,
  type SystemMetrics,
  type JobMetrics,
  type ExecResult,
  type JobLifecycleEvent,
  type CreateJobOptions,
  type CreateGpuJobOptions,
  type CreateVllmJobOptions,
  type GpuJobLaunchOptions,
  type GpuMetricSample,
  type GpuStatusArtifactOptions,
  type NvidiaSmiRow,
  type NvtopGraph,
  type NvtopGraphPoint,
  type NvtopGraphSeries,
  type VllmRecipe,
  type VllmRecipeOptions,
  type VllmStats,
  type VllmTotals,
  type VllmStatusArtifactOptions,
  type ListJobsOptions,
  ShellSession,
  type ShellSessionOptions,
  findJob,
  findById,
  findByHostname,
  findByIp,
  isUuid,
  TERMINAL_JOB_STATES,
} from './jobs.js';

// Instances API
export {
  Instances,
  type GPUType,
  type GPUConfig,
  type Region,
  type GPUPricing,
  type PricingTier,
  type AvailableGPU,
} from './instances.js';

// Renders API
export {
  Renders,
  type Render,
  type RenderStatus,
} from './renders.js';

// Files API
export {
  Files,
  type File,
} from './files.js';

// Voice API
export {
  VoiceAPI,
  type CloneOptions,
  type TranscribeOptions,
  type TranscribeStreamOptions,
  type TranscriptionResult,
} from './voice.js';

// Voice streaming session
export {
  VoiceSession,
  VoiceStreamError,
  encodeBase64,
  type VoiceSessionState,
  type VoiceAudioMetadata,
  type VoiceChunkEvent,
  type VoiceSessionOptions,
  type CloneSpeakOptions,
} from './voice-session.js';

export {
  VoiceTranscriptionSession,
  type TalkControlAction,
  type TalkControlPosition,
  type TalkCause,
  type TalkEvent,
  type TalkPosition,
  type TalkSealRequested,
  type TalkAssessment,
  type TalkUpdate,
  type TalkEditResult,
  type TalkSubmission,
  type TalkOutcome,
  type TalkTerminal,
  type TalkTerminalStopped,
  type TalkTerminalFailed,
  type TranscriptionStartOptions,
  type VoiceTranscriptDeltaEvent,
  type VoiceTranscriptFinalEvent,
  type VoiceTranscriptionAckEvent,
  type VoiceTranscriptionEvent,
  type VoiceTranscriptionSessionOptions,
  type VoiceTranscriptionSessionState,
} from './voice-transcription-session.js';

// User API
export { canonicalSoul } from './agents.js';
export { isHostedAgent } from './agent-placement.js';
export type { UserUi, UpdateUserOptions } from './user.js';
export {
  PersonasAPI,
  PersonaError,
  PERSONA_ID_PATTERN,
  PERSONA_DIGEST_PATTERN,
  PERSONA_REVISION_PATTERN,
  assertPersonaId,
  personaCatalogFromData,
  personaArtifactFromData,
  type PersonaSourceDigest,
  type PersonaCatalogEntry,
  type PersonaCatalogMetadata,
  type PersonaCatalog,
  type PersonaArtifact,
  type PersonaResolveOptions,
  type PersonaResolutionSource,
  type PersonaResolution,
  type PersonaErrorCode,
} from './personas.js';
export {
  UserAPI,
  isRuntimeAgent,
  runtimeAgentId,
  type User,
  type AuthMe,
  type AgentsMe,
  type RuntimeIdentity,
  type UserProfile,
  type UserProfileImage,
} from './user.js';
export {
  FeedbackAPI,
  type BugReportSubmission,
  type BugReportReceipt,
  type FeedbackAttachment,
} from './feedback.js';

// Keys API
export {
  KeysAPI,
  issueApiKeyFromJwt,
  type ApiKey,
  type CreateApiKeyOptions,
  type IssueApiKeyFromJwtOptions,
  type ApiKeyBaselineValue,
  type ApiKeyBaselineFamily,
  API_KEY_BASELINE_FAMILIES,
} from './keys.js';

export {
  ModelsAPI,
  type Model,
} from './models.js';

export {
  RoutinesAPI,
  deriveRoutinesApiBase,
  type Routine,
  type RoutineCreateOptions,
  type RoutineUpdateOptions,
} from './routines.js';

export {
  IntegrationsAPI,
  deriveIntegrationsApiBase,
  type Provider,
  type ConnectionEntry,
  type ConnectionInfo,
  type ConnectSession,
  type TokenResponse,
  type CredentialsResponse,
  type ProxyOptions,
} from './integrations.js';

export {
  RunnersAPI,
  deriveRunnersApiBase,
  RunnerDeleteIncomplete,
  type RunnerAvatar,
  type RunnerDeleteReceipt,
  type RunnerDeletePartial,
  type Runner,
  type RunnerMeta,
  type RunnerUiMeta,
  type RunnerUpdateOptions,
  type RunnerRegisterOptions,
} from './runners.js';

export {
  WebhooksAPI,
  deriveWebhooksApiBase,
  type Webhook,
  type WebhookCreateOptions,
  type WebhookKind,
  type WebhookRegistration,
  type WebhookRevokeReceipt,
  type WebhookState,
  type WebhooksAPIOptions,
} from './webhooks.js';
export {
  getWebhookResult,
  WebhookResultError,
  type WebhookResult,
  type WebhookResultLookup,
} from './webhook-results.js';

// Logs
export {
  LogStream,
  streamLogs,
  fetchLogs,
} from './logs.js';

// HyperAgent
export {
  HyperAgent,
  HYPER_AGENT_CANONICAL_PLAN_IDS,
  hasActivePlan,
  parseHyperAgentPlanId,
  type HyperAgentCanonicalPlanId,
  type HyperAgentPlan,
  type HyperAgentCurrentPlan,
  type HyperAgentEntitlements,
  type HyperAgentEntitlementsSummary,
  type HyperAgentEntitlement,
  type HyperAgentPaymentMethodSummary,
  type HyperAgentSubscription,
  type HyperAgentSubscriptionTrial,
  type HyperAgentSubscriptionMutationResult,
  type HyperAgentSubscriptionSummary,
  type HyperAgentUpdateSubscriptionRequest,
  type HyperAgentModel,
  type HyperAgentUsageSummary,
  type HyperAgentUsageHistoryEntry,
  type HyperAgentUsageHistory,
  type HyperAgentKeyUsageEntry,
  type HyperAgentKeyUsage,
  type HyperAgentUsageMetrics,
  type HyperAgentAgentUsageEntry,
  type HyperAgentAgentUsage,
  type HyperAgentUsageReport,
  type HyperAgentTypePreset,
  type HyperAgentTypePlan,
  type HyperAgentTypeCatalog,
  type HyperAgentBillingProfileFields,
  type HyperAgentBillingInfo,
  type HyperAgentBillingProfileResponse,
  type HyperAgentBillingUser,
  type HyperAgentBillingHistory,
  type HyperAgentPaymentSubscription,
  type HyperAgentPaymentEntitlement,
  type HyperAgentPayment,
  type HyperAgentPaymentsResponse,
  type HyperAgentPaymentsOptions,
  type HyperAgentGrant,
  type HyperAgentGrantRedemptionResponse,
  type HyperAgentBalanceEntitlementPurchaseRequest,
  type HyperAgentStripeCheckoutRequest,
  type HyperAgentStripeCheckoutResponse,
  type HyperAgentStripeBillingPortalFlowType,
  type HyperAgentStripeBillingPortalSessionRequest,
  type HyperAgentStripeBillingPortalSessionResponse,
  type HyperAgentX402CheckoutResponse,
  type HyperAgentX402PurchaseRequest,
  type HyperAgentX402PurchaseResponse,
} from './agent.js';

export {
  DEFAULT_AGENT_RUNTIME_SCOPES,
  DEFAULT_OPENCLAW_IMAGE,
  DEFAULT_HERMES_AGENT_IMAGE,
  DEFAULT_HERMES_AGENT_SYNC_EXCLUDE,
  DEFAULT_HERMES_AGENT_SYNC_ROOT,
  DEFAULT_HERMES_AGENT_SYNC_UID,
  DEFAULT_HERMES_AGENT_SYNC_GID,
  DEFAULT_BUZZ_AGENT_IMAGE,
  DEFAULT_OPENCODE_IMAGE,
  DEFAULT_CODEX_IMAGE,
  DEFAULT_CLAUDE_CODE_IMAGE,
  DEFAULT_GOOSE_IMAGE,
  DEFAULT_KIMI_CODE_IMAGE,
  DEFAULT_PI_IMAGE,
  DEFAULT_CODING_AGENT_IMAGES,
  DEFAULT_CODING_AGENT_SYNC_INCLUDES,
  DEFAULT_CODING_AGENT_SYNC_ROOT,
  AGENT_FILE_MAX_BYTES,
  AGENT_FILE_WRITE_MAX_BYTES,
  RUNNER_FILE_MAX_BYTES,
  SESSION_FILE_MAX_BYTES,
  ATTACHMENT_INLINE_IMAGE_MAX_BYTES,
  AGENT_FILE_OPERATION_TIMEOUT_MS,
  AGENT_FILE_TRANSFER_CHUNK_BYTES,
  AGENT_EXEC_STDIN_MAX_BYTES,
  Deployments,
  Agent,
  RuntimeAuthClient,
  RuntimeLoginSession,
  OPENCLAW_TRUSTED_PROXIES_ENV,
  buildAgentConfig,
  buildBuzzLaunchConfig,
  supportsBuzzRuntime,
  type BuzzLaunchConfig,
  buildBrowserDesktopUrl,
  buildOpenClawMemoryIndexEnv,
  buildOpenClawCronEnv,
  buildOpenClawDesktopRoute,
  buildOpenClawTrustedProxiesEnv,
  startSlackOAuth,
  getSlackInstallStatus,
  listSlackDirectoryConversations,
  listSlackDirectoryUsers,
  attachSlackRelayAgent,
  agentSlotFromDict,
  largestAvailableSize,
  canonicalDeploymentName,
  type OpenClawModelApi,
  type OpenClawModelProviderAuthMode,
  type OpenClawSecretInput,
  type OpenClawModelCompatConfig,
  type OpenClawModelDefinitionConfig,
  type OpenClawModelProviderConfig,
  type OpenClawModelProviderPatch,
  type OpenClawMemoryIndexOptions,
  type AgentExecResult,
  type AgentMetricsResult,
  type AgentOperationTokenResponse,
  type AgentAccessIdentity,
  type AgentFileApiReadyOptions,
  type AgentFileEntry,
  type AgentFileReadOptions,
  type AgentFileReadBytesResult,
  type AgentFileTokenResponse,
  type AgentCapacity,
  type AgentSlot,
  type AgentSlotInventory,
  type AgentSlotSize,
  type DeploymentSize,
  type AgentTokenResponse,
  type AgentEnvMutationResponse,
  type AgentSecretMutationResponse,
  type AgentInferenceTarget,
  type AgentInferenceTargetInput,
  type AgentInferenceTargetListResponse,
  type AgentInferenceTargetMutationResponse,
  type BrowserDesktopUrlOptions,
  type SlackOAuthStartOptions,
  type SlackOAuthStartResult,
  type SlackInstallStatusOptions,
  type SlackInstallStatus,
  type SlackDirectoryOptions,
  type SlackDirectoryConversationsOptions,
  type SlackDirectoryConversation,
  type SlackDirectoryUser,
  type SlackDirectoryConversationsResult,
  type SlackDirectoryUsersResult,
  type AttachSlackRelayAgentOptions,
  type AttachSlackRelayAgentResult,
  type AgentShellTokenResponse,
  type AgentShellConnectOptions,
  type AgentCorsConfig,
  type AgentRouteConfig,
  type AgentRoutesState,
  type SetRoutesOptions,
  type RegistryAuth,
  type AgentLaunchConfig,
  type BuildAgentConfigOptions,
  type ManagedAgentRuntime,
  type CodingAgentRuntime,
  type ManagedAgentCreateOptions,
  type RuntimeAuthMethod,
  type RuntimeAuthStatus,
  type RuntimeAuthLoginOptions,
  type OpenClawHeartbeatConfig,
  type OpenClawRouteOptions,
  type AgentMeta,
  type AgentAvatarAudio,
  type AgentUiMeta,
  type AgentUiMetadataMeta,
  type AgentUiPebbleMeta,
  type AgentUiRuntimeModelsMeta,
  type AgentUiUpdate,
  type CreateAgentOptions,
  type UpdateAgentOptions,
  type SessionImportPolicy,
  type StartAgentOptions,
  type LifecycleActionOptions,
  type AgentExecOptions,
  type AgentState,
  type DeploymentMetaObservedState,
  type DeploymentMetaStatus,
  AGENT_RUNTIME_INACTIVE_STATES,
  AGENT_TRANSITIONAL_STATES,
  AGENT_WAIT_RUNNING_FAILURE_STATES,
  CANONICAL_AGENT_STATES,
  DEFAULT_HOSTNAME_SETTLE_DELAY_MS,
  isAgentRuntimeInactiveState,
  isAgentTransitionalState,
  type DeploymentEvent,
  type RoomInvitationsChangedEvent,
  type RoomAccessChangedEvent,
  type RoomCatalogChangedEvent,
  type RoomTitleChangedEvent,
  type RoomMessageCommittedEvent,
  type DeploymentSubscribeOptions,
  type RunnerPresenceEvent,
  type AgentLogFrame,
  type AgentLogsSubscribeOptions,
  type AgentLogsConnectOptions,
  type AgentLogsReadOptions,
  type AgentLogsResponse,
  type AgentLogCapture,
  type AgentCapturedLogsSnapshot,
  type AgentCapturedLogsEvent,
  AgentCapturedLogsError,
  parseAgentLogFrame,
} from './agents.js';

export {
  parseControlUiAllowedOrigins,
} from './openclaw-control-ui-origin.js';

// Buzz activity transport
export {
  subscribeBuzzActivity,
  subscribeBuzzActivityRoute,
  resolveBuzzActivityRouteTarget,
  resolveBuzzOwnerFromEnv,
  buzzConversationKey,
  buzzPublicKeyHex,
  decodeBuzzSecret,
  decryptBuzzPayload,
  BuzzActivityGapError,
  BuzzActivityRouteUnavailableError,
  BUZZ_OBSERVER_EVENT_KIND,
  HYPER_ACP_ROUTE_NAME,
  type BuzzObserverFrame,
  type BuzzActivitySubscription,
  type BuzzActivityHandlers,
  type BuzzActivityRouteHandlers,
  type BuzzActivityRouteTarget,
  type BuzzEnvConfig,
  type BuzzDeploymentsClient,
  type BuzzRouteDeploymentsClient,
} from './buzz-activity.js';

// Coding-agent ACP client
export {
  CodingAgentAcpClient,
  CodingAgentAcpConnectionError,
  CodingAgentAcpRequestError,
  CodingAgentSessionStartupError,
  CodingAgentAcpAttachmentError,
  CodingAgentAcpUnavailableError,
  ACP_PROXY_UNKNOWN_SESSION_CLOSE_CODE,
  ACP_RECONNECT_DELAYS_MS,
  type CodingAgentAcpConnectOptions,
  type CodingAgentAcpStage,
  type CodingAgentAcpDiagnostic,
  type CodingAgentAcpDiagnosticError,
  type CodingAgentAcpProtocolVersion,
  type CodingAgentAcpPromptResult,
  type CodingAgentAcpTransport,
  type CodingAgentAcpTarget,
  type SessionSnapshot,
  type SessionAttachment,
  type SessionFilePublication,
  sessionAttachment,
  type EncryptedSessionAttachment,
} from './acp.js';
export {
  createFirstMessageMetadata,
  FIRST_MESSAGE_META_KEY,
  firstMessageMeta,
  firstMessageOf,
  type FirstMessageMeta,
  type FirstMessageMetadata,
  type FirstMessageChunk,
  type FirstMessageClaim,
  createSessionOpeningMetadata,
  SESSION_OPENING_META_KEY,
  sessionOpeningMeta,
  sessionOpeningOf,
  type SessionOpeningMeta,
  type SessionOpeningMetadata,
} from './acp.js';
export { CodingAgentAcpPool, type AcpLease } from './acp-pool.js';
export { buildAdditionalMcpEnv } from './mcp.js';
export { defaultAcpProxyWsUrl } from './agent-urls.js';
export {
  SessionsAPI,
  RoomCommandNotSentError,
  type AcpSessionSetup,
  type AcpSessionListOptions,
  type AcpSessionUpdate,
  type AcpSessionMessage,
  type SessionMessageEvent,
  type ArtifactRevision,
  type ArtifactResolutionRequest,
  type SessionSubscribeOptions,
  type RoomSessionChange,
  type RoomPermission,
  type RoomPermissionEvent,
  type RoomRecentActivity,
  type SessionMessageMeta,
  type SessionReactionGroup,
  type SessionReactionOperation,
  type RoomReactionTick,
  applySessionReactionOperation,
  artifactRevisionFromSessionEvent,
  talkReceiptFromMessage,
  type TalkReceipt,
  newerSessionMessageMeta,
  sessionMessageMetaFromWire,
  type AcpSessionMessagesOptions,
  type AcpSessionMessagesWindow,
  type AcpSessionPage,
  type AcpSessionParticipant,
  type AcpSessionRecord,
  type RoomEvent, type SessionDeleted, type SessionMessageResubmit, type SessionPromptCapabilities,
  type SessionDiscoveryStatus,
  type GrantPeriod,
  type SessionBudgets, type RoomParent, type RoomCreated, type RoomChild, type JoinedRoomChild, type RoomPage,
  type RoomAgentReceipt, type UnjoinedChild,
  type RoomInvitation, type RoomInvitationList, type RoomInvitationTarget, type RoomInvitationSessionGrant,
  type SessionImportOutcome,
  type AcpSessionMessagePage,
  type AcpTranscriptSearchHit,
  type AcpTranscriptSearchOptions,
  type RoomAgent,
  type RoomParticipant,
  type RoomParticipants,
  type RoomAccessRoster,
  type RoomParticipantAccess,
  type RoomAttachment,
  type RoomCreateOptions,
  type RoomMessage,
  type RoomRecord,
  type RoomUpdateOptions,
  type RoomUser,
  type AcpSessionNativeConfig,
} from './sessions.js';
export * from './session-goal.js';
export { SubagentError, SubagentTranscript } from './subagents.js';
export type * from './subagents.js';
export {
  SessionFilesAPI,
  resolveSessionFileModifiedSince,
  type SessionFileStat,
  type SessionFilePage,
  type SessionFileListOptions,
  type SessionFileSelector,
  type SessionFileUploader,
  type SessionFileProcessingState,
  type SessionFileUploadOptions,
  type SessionFileShare,
  type SessionFileTask,
  type SessionFileWithdrawal,
  type SessionFileShareOptions,
  type SessionFileSyncOptions,
  type SessionFileSyncReport,
} from './session-files.js';
export { getRoomModel, resumeRoomSession, setRoomModel } from './room-config.js';
export { discoverSessionModel, setSessionModel, type SessionModelTarget, type SessionModelSelector } from './session-model.js';
export {
  KeychainAPI,
  type KeychainStanza,
  type KeychainStanzaWrite,
  type KeychainKeySetView,
  type KeychainGenerationView,
  type KeychainPairingAdmissionView,
  type KeychainSessionMemberView,
  type KeychainSessionInventoryView,
  type KeychainHealIntentView,
  type PairingIntent,
  type PairingExchange,
  type PairingStatus,
  type KeychainAuditView,
  type KeychainRegisterOptions,
  type KeychainRegisterResult,
  type KeychainKeybag,
  type KeychainKeybagWrite,
  type KeychainPendingAdmission,
} from './keychain.js';
export {
  MemoryAPI,
  type MemorySummary,
  type MemoryChunk,
  type MemorySearchResult,
  type MemorySearchResponse,
  type MemoryChunkPage,
  type MemoryTailMessage,
  type MemoryTail,
  type MemoryRebuildResponse,
  type MemorySearchOptions,
  type MemoryChunksOptions,
} from './memory.js';
export {
  AcpTurnDriver,
  type AcpTurnBundle,
  type AcpTurnDriverOptions,
  type AcpTurnDriverState,
  type AcpTurnOutcome,
} from './acp-driver.js';

export { normalizeSlackRelayBaseUrl } from './slack-relay.js';

// Job helpers
export {
  BaseJob,
  type BaseJobOptions,
} from './job/base.js';

export {
  ComfyUIJob,
  DEFAULT_OBJECT_INFO,
  findNode,
  findNodes,
  applyParams,
  applyGraphModes,
  graphToApi,
  loadTemplate,
  expandSubgraphs,
  valueMatchesType,
} from './job/comfyui.js';

export {
  GradioJob,
  type GradioJobOptions,
} from './job/gradio.js';
export {
  SkillCatalog,
  type CatalogSkill,
  type CatalogSkillArtifact,
  type CatalogSkillDocument,
  type SkillListOptions,
} from './skill-catalog.js';
