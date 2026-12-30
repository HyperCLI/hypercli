//! Typed Rust client for the HyperCLI managed-agent API.
//!
//! This crate intentionally covers the deployment surface needed by backend
//! providers. It does not implement a Buzz relay client.

/// App release identity, projected into the Cargo package metadata.
pub const APP_VERSION: &str = env!("CARGO_PKG_VERSION");

#[cfg(feature = "private-sessions")]
pub mod private;

mod acp;
mod artifacts;
mod billing;
mod channels;
mod chat_integrations;
mod client;
mod comfyui;
mod config;
mod deployment_shell;
mod feedback;
mod files;
mod gpu;
/// Platform-independent host publication and runtime-local MCP contracts.
pub mod host_access;
mod instances;
mod integrations;
pub mod job;
mod job_admission;
mod job_shell;
mod jobs;
mod keys;
mod mcp;
mod memory;
mod models;
mod openclaw;
mod personas;
mod reactions;
mod renders;
mod room_prompt;
pub use room_prompt::{format_room_prompt, unroll_room_prompt, RoomPromptDraft};
mod room_commands;
mod room_sync;
pub use room_sync::RoomObserverOptions;
#[cfg(test)]
#[path = "../tests/support/room_peer.rs"]
mod room_peer;
mod rooms;
pub use rooms::invitations::{
    RoomInvitation, RoomInvitationEmailStatus, RoomInvitationList, RoomInvitationSessionGrant,
    RoomInvitationStatus,
};
pub use rooms::{
    NativeBindingState, NativeRoomAgent, NativeRoomSession, RoomAccessRoster, RoomAgentReceipt,
    RoomMemberReceipt, RoomParticipantAccess, RoomParticipantReceipt,
};
mod first_message;
mod routines;
mod runners;
mod runtime_auth;
/// Download, verify, and atomically replace a standalone release binary.
pub mod self_update;
mod session_dump;
mod session_files;
mod session_observer;
mod session_operations;
pub use session_operations::{
    PromptCapabilityStatus, ResubmitState, RoomEvent, RoomEventPhase, RoomEventType,
    SessionDeleted, SessionMessageResubmit, SessionOperationError, SessionPromptCapabilities,
};
pub use session_files::{
    resolve_session_file_modified_since, SessionFileListOptions, SessionFilePage,
    SessionFileProcessingState, SessionFileSelector, SessionFileShare, SessionFileStat,
    SessionFileSyncFailure, SessionFileSyncOptions, SessionFileSyncReport, SessionFileUploader,
    SessionFileTask, SessionFileWithdrawal, SessionFilesClient,
};
mod sessions;
mod skills_catalog;
pub mod subagents;
mod subagent_observer;
mod subagent_transcript;
pub use subagent_observer::{SubagentList, SubagentObserver, SubagentTail, SubagentWatch};
pub use subagent_transcript::{SubagentSnapshot, SubagentTranscript};
/// Bound voice admission over the product Talk socket.
pub mod talk;
pub use talk::{TalkCause, TalkError, TalkEvent, TalkInput, TalkReceipt, TalkRole, TalkSession};
mod types;
mod user;
mod vllm_totals;
pub use vllm_totals::VllmTotals;
mod voice;
mod webhook_results;
mod webhooks;

pub use acp::{
    AcpClient, AcpError, AcpInitializeOptions, AcpPromptResult, AcpSetupError, AcpUpdateReceiver,
    SessionConfigOption, SessionModel, SessionModelCatalog, SessionModelChoice, SessionModelError,
    SubagentUpdate, ACP_PROTOCOL_VERSION, DEFAULT_OPEN_TIMEOUT,
};
pub use artifacts::{
    ArtifactAnswer, ArtifactDecision, ArtifactInteraction, ArtifactOption, ArtifactReceipt,
    ArtifactResolutionEvent, ArtifactResolutionRequest, ArtifactRevision, SessionArtifact,
};
pub use billing::{
    Balance, BillingClient, Invoice, InvoiceFilters, InvoiceListResponse, TopUpCheckoutSession,
    TopUpCodeBalance, TopUpCodeRedemption, Transaction, TransactionFilters,
    TransactionListResponse,
};
pub use channels::normalize_slack_relay_base_url;
pub use chat_integrations::{build_chat_integration_config, ChatIntegrationLaunchConfig};
pub use client::{
    build_browser_desktop_url, DeploymentLogsSubscribeOptions, DeploymentWaitOutcome,
    FileApiReadyOptions, HyperCliClient, HyperCliError, AGENT_FILE_READ_MAX_BYTES,
    AGENT_FILE_WRITE_MAX_BYTES, DEFAULT_HOSTNAME_SETTLE_DELAY, DEFAULT_REQUEST_TIMEOUT,
    ATTACHMENT_INLINE_IMAGE_MAX_BYTES, RUNNER_FILE_MAX_BYTES, SESSION_FILE_MAX_BYTES,
};
pub use comfyui::{
    apply_graph_modes, apply_params, expand_subgraphs, find_node, find_nodes, graph_to_api,
    value_matches_type, ComfyWorkflowParams,
};
pub use config::{
    agents_admin_base_url_from_product_base, agents_ws_url_from_product_base,
    default_hyper_acp_ws_url, default_runner_control_url, discover_agents_api_base,
    discover_agents_api_base_from, discover_agents_api_base_from_config_dir,
    discover_agents_ws_url, discover_agents_ws_url_from, discover_agents_ws_url_from_config_dir,
    discover_client_config, discover_client_config_from, discover_client_config_from_config_dir,
    normalize_agents_api_base, normalize_agents_ws_url, normalize_explicit_agents_api_base,
    read_config_values_in_data_dir, remove_config_api_keys, remove_config_api_keys_in_data_dir,
    remove_config_values_in_data_dir, runner_api_base_from_control_url, runner_client_config,
    save_api_base_in_data_dir, save_api_key, save_api_key_in_data_dir, write_config_values,
    write_config_values_in_data_dir, ClientConfig, ConfigError, API_KEY_CONFIG_KEYS,
    DEFAULT_AGENTS_ADMIN_API_BASE, DEFAULT_AGENTS_API_BASE, DEFAULT_AGENTS_WS_URL,
    DEFAULT_RUNNER_CONTROL_URL,
};
pub use deployment_shell::DeploymentShellSession;
pub use feedback::{BugReportAttachment, BugReportReceipt, BugReportSubmission};
pub use files::{File, FilesClient};
pub use gpu::{
    build_nvtop_graph, gpu_metric_history, parse_vllm_metrics, vllm_argv, vllm_command,
    vllm_recipe, GpuMetricHistoryRow, GpuMetricHistorySample, GpuMetricSample, GpuMetrics,
    NvidiaSmi, NvidiaSmiRow, NvtopGraph, NvtopGraphPoint, NvtopGraphSeries, VllmRecipe,
    VllmRecipeOptions, VllmStats, DEFAULT_VLLM_IMAGE, NVIDIA_SMI_ARGV,
};
pub use instances::{
    AvailableGpu, GpuConfig, GpuPricing, GpuType, InstancesClient, PricingTier, Region,
};
pub use integrations::{
    connection_tags, derive_integrations_api_base, ConnectCompletion, ConnectSession,
    ConnectionEntry, ConnectionInfo, ConnectionListFilters, CredentialsResponse, DisconnectReceipt,
    EnabledReceipt, IntegrationsApiError, IntegrationsClient, IntegrationsError, IntegrationsMcp,
    LabelReceipt,
    Provider, ProxyOptions, TokenResponse, UpdateReceipt,
};
pub use job_shell::ShellSession;
pub use jobs::{
    find_by_hostname, find_by_ip, is_uuid, CreateJobOptions, Job, JobExecResult, JobListFilters,
    JobListPage, JobTags, JobsClient, TERMINAL_JOB_STATES,
};
pub use keys::{
    issue_api_key_from_jwt, issue_api_key_from_jwt_with_http_builders, IssueApiKeyError,
    IssueApiKeyFromJwtOptions, KeysClient,
};
pub use mcp::build_additional_mcp_env;
pub use memory::{
    MemoryApiClient, MemoryApiError, MemoryChunk, MemoryChunkPage, MemoryChunksOptions,
    MemoryRebuildResponse, MemorySearchHit, MemorySearchOptions, MemorySearchPage, MemorySummary,
    MemoryTail, MemoryTailMessage,
};
pub use models::{ApiModel, ModelsClient};
pub use openclaw::{
    openclaw_control_ui_allowed_origins_env, openclaw_trusted_proxies_env, OpenClawLaunchConfig,
    AGENT_RUNTIME_SCOPES, HYPER_DESKTOP_ENABLED_ENV, OPENCLAW_CONTROL_UI_ALLOWED_ORIGIN_ENV,
    OPENCLAW_CRON_ENABLED_ENV, OPENCLAW_DESKTOP_PORT, OPENCLAW_DESKTOP_PREFIX, OPENCLAW_IMAGE,
    OPENCLAW_SYNC_EXCLUDE, OPENCLAW_SYNC_ROOT, OPENCLAW_TRUSTED_PROXIES_ENV,
};
pub use personas::{
    assert_persona_id, canonical_soul, persona_artifact_from_value,
    persona_catalog_entry_from_value, persona_catalog_from_value, persona_resolution_from_value,
    PersonaApiError, PersonaArtifact, PersonaCatalog, PersonaCatalogEntry, PersonaCatalogMetadata,
    PersonaError, PersonaErrorCode, PersonaResolution, PersonaResolutionSource,
    PersonaSourceDigest, PersonasClient,
};
pub use reactions::{
    apply_session_reaction_operation, newer_session_message_meta, session_message_meta_from_wire,
    session_reaction_display, ReactionKind, ReactionMetaError, ReactionSupport, RoomReactionTick,
    SessionMessageMeta, SessionReactionActor, SessionReactionActorId, SessionReactionDelivery,
    SessionReactionGroup, SessionReactionKey, SessionReactionOpKind, SessionReactionOperation,
    SessionReactionTarget,
};
pub use renders::{
    AudioToTextRequest, CreateRenderRequest, ImageToImageRequest, ImageToVideoRequest, Render,
    RenderCatalog, RenderCatalogFamily, RenderCatalogInput, RenderCatalogOutput,
    RenderCatalogTemplate, RenderListFilters, RenderStatus, RenderWaitOptions, RendersClient,
    SpeakingVideoRequest, TextToImageRequest, TextToSpeechRequest, TextToVideoRequest,
};
pub use rooms::{
    canonical_uuid, room_attachment_from_wire, room_message_from_wire, room_parent_from_wire,
    room_record_from_wire, GrantPeriod, GrantResource, RoomAgent, RoomAttachment,
    RoomAttachmentDelivery, RoomChild, RoomCreateOptions, RoomCreated, RoomGrantSubject,
    RoomMemberTarget, RoomMessage, RoomMessageOptions, RoomPage, RoomParent,
    RoomPromptCreateOptions, RoomRecord, RoomUpdateOptions, RoomUser, RoomWithPrompt, RoomsClient,
    SessionBudgetPatch, SessionBudgets,
};
pub use routines::{
    derive_routines_api_base, Routine, RoutineChanges, RoutineCreate, RoutineCreateWithoutAgent,
    RoutinePatch, RoutinesApiClient, RoutinesApiError,
};
pub use runners::{
    Runner, RunnerAvatar, RunnerAvatarPatch, RunnerDeleteError, RunnerDeletePartial,
    RunnerDeleteReceipt, RunnerMeta, RunnerPlatform, RunnerRegisterRequest, RunnerRemainingAgent,
    RunnerUiMeta, RunnerUiPatch, RunnerUpdateRequest, RunnersClient,
};
pub use runtime_auth::{
    NativeRuntime, RuntimeAuthError, RuntimeAuthMethod, RuntimeAuthStatus, RuntimeLoginChallenge,
    RuntimeLoginResult, RuntimeLoginSession, RuntimeShellToken,
};
pub use self_update::{ReleaseTag, SelfUpdateError, SelfUpdateReport, SelfUpdateSpec};
pub use session_observer::{
    RoomChildReaction, RoomPermissionChannel, RoomSessionChange, SessionObserverEvent,
    SessionObserverOptions, SessionRoomActor,
};
// Compatibility exports for callers using the original correlation API.
pub use first_message::{
    first_message_meta as session_opening_meta, first_message_of as session_opening_of,
    FirstMessageError as SessionOpeningError, FirstMessageMetadata as SessionOpeningMetadata,
    FIRST_MESSAGE_META_KEY as SESSION_OPENING_META_KEY,
};
pub use first_message::{
    first_message_meta, first_message_of, FirstMessageError, FirstMessageMetadata,
    FIRST_MESSAGE_META_KEY,
};
pub use sessions::{
    RoomParticipant, RoomParticipants, RoomPermission, RoomReactionReceipt, SessionDiscoveryStatus,
    SessionImportOutcome, SessionListOptions, SessionMessage, SessionMessagePage,
    SessionMessagesOptions, SessionMessagesWindow, SessionPage, SessionParticipant, SessionReceipt,
    SessionGoal, SessionObjective, SessionRecord, SessionSearchHit, SessionSearchOptions, SessionSetup, SessionSetupResponse,
    SessionUpdate, SessionsClient,
};
pub use skills_catalog::{
    CatalogArtifactBody, CatalogSkill, CatalogSkillArtifact, CatalogSkillDocument,
    CatalogSkillList, SkillCatalogClient,
};
pub use types::{
    canonical_deployment_name, deployment_event_from_wire, is_agent_delete_offerable,
    is_agent_runtime_inactive_state, is_agent_transitional_state, parse_agent_log_frame,
    validate_docker_launch_options, AgentAccessIdentity, AgentCapacity, AgentCapturedLogsSnapshot,
    AgentCorsConfig, AgentDirectoryListing, AgentFileEntry, AgentInferenceTarget,
    AgentInferenceTargetInput, AgentInferenceTargetList, AgentInferenceTargetMutation,
    AgentLaunchValueMutation, AgentLogCapture, AgentLogCaptureState, AgentLogFrame, AgentSize,
    AgentSlot, AgentSlotInventory, AgentsMe, ApiKey, AtlasCreateResult, AuthMe, BuzzLaunchConfig,
    BuzzLaunchError, CompleteDeploymentLaunchConfig, CreateApiKeyRequest, CreateDeploymentRequest,
    DeleteDeploymentResponse, Deployment, DeploymentAccessToken, DeploymentAvatarAudioResponse,
    DeploymentEnvironment, DeploymentEvent, DeploymentEventError, DeploymentFileWriteResponse,
    DeploymentImportStatusEvent, DeploymentLaunchConfig, DeploymentListFilters, DeploymentLogsRead,
    DeploymentLogsReadOptions, DeploymentLogsToken, DeploymentMeta, DeploymentMetaStatus,
    DeploymentProfileImageResponse, DeploymentRouteMap, DeploymentRoutes, DeploymentSecret,
    DeploymentSecretNames, DeploymentSize, DeploymentTransitionEvent, DesktopUrl, DesktopViewport,
    ExecDeploymentRequest, ExecDeploymentResponse, HyperAgentAgentUsage, HyperAgentAgentUsageEntry,
    HyperAgentBillingInfo, HyperAgentBillingProfileFields, HyperAgentBillingProfileResponse,
    HyperAgentBillingUser, HyperAgentCanonicalPlanId, HyperAgentCurrentPlan, HyperAgentEntitlement,
    HyperAgentEntitlementsSummary, HyperAgentGrant, HyperAgentGrantRedemption, HyperAgentKeyUsage,
    HyperAgentKeyUsageEntry, HyperAgentPayment, HyperAgentPaymentEntitlement,
    HyperAgentPaymentSubscription, HyperAgentPaymentsResponse, HyperAgentPlan,
    HyperAgentPlanResources, HyperAgentStripeBillingPortalResponse,
    HyperAgentStripeCheckoutResponse, HyperAgentSubscription, HyperAgentSubscriptionList,
    HyperAgentSubscriptionMutationResult, HyperAgentSubscriptionSummary,
    HyperAgentSubscriptionTrial, HyperAgentSubscriptionUser, HyperAgentTokenMetrics,
    HyperAgentTypeCatalog, HyperAgentTypePlan, HyperAgentTypePreset, HyperAgentUsageHistory,
    HyperAgentUsageHistoryEntry, HyperAgentUsageSummary, HyperAgentX402CheckoutResponse,
    IntegrationOverride, JobLifecycleEvent, LifecycleActionRequest, ManagedRuntime, Nullable,
    PlacementKind, RoomCreatedEvent, RoomMessageCommittedEvent, RoomSessionTitleChangedEvent,
    RoomTitleChangedEvent, RouteConfig, RunnerPresenceEvent, RunnerTargetSpec, RuntimeIdentity,
    SessionImportPolicy, SetDeploymentRoutesRequest, SlackInstallStatus, SlackOAuthStartResult,
    StartDeploymentRequest, UpdateDeploymentRequest, AGENT_RUNTIME_INACTIVE_STATES,
    AGENT_STOPPING_DELETE_OFFER_SECONDS, AGENT_TRANSITIONAL_STATES, BUZZ_DEPLOYMENT_TAG,
    BUZZ_RESERVED_ENV, BUZZ_RUNTIME_SCOPES, CANONICAL_AGENT_STATES, DEFAULT_BUZZ_RUST_LOG,
    DEFAULT_HYPER_ACP_WS_URL, DEV_HYPER_ACP_WS_URL, MAX_DOCKER_VOLUMES,
};
pub use user::{ApiUser, UserClient, UserProfile, UserProfileImage, UserProfilePatch, UserUpdate};
pub use voice::{
    TranscriptionResult, VoiceCloneChunk, VoiceCloneOptions, VoiceStreamError,
    VoiceTranscribeOptions,
};
pub use webhook_results::{
    get_webhook_result, WebhookResult, WebhookResultError, WebhookResultFailure,
    WebhookResultLookup, WebhookSettlement,
};
pub use webhooks::{
    derive_webhooks_api_base, CreateWebhookRequest, Webhook, WebhookKind, WebhookRegistration,
    WebhookRevokeReceipt, WebhookState, WebhooksApiClient, WebhooksApiError,
};
