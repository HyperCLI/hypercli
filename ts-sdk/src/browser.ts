import { Billing } from './billing.js';
export type { TopUpCodeBalance, TopUpCodeRedemption } from './billing.js';
import { BrowserJobs } from './browser-jobs.js';
import { getAgentsApiBaseUrl } from './config.js';
import { resolveAgentsApiBase } from './agent-urls.js';
import { HTTPClient } from './http.js';
import { Instances } from './instances.js';
import { KeysAPI } from './keys.js';
import { KeychainAPI } from './keychain.js';
export * from './keychain.js';
export * from './private/pairing.js';
export * as private_ from './private/index.js';
import { HyperAgent } from './agent.js';
import { UserAPI } from './user.js';
import { VoiceAPI } from './voice.js';
import { SessionsAPI } from './sessions.js';
export * from './artifacts.js';
export { isHostedAgent } from './agent-placement.js';
export * from './sessions.js';
export { discoverSessionModel, setSessionModel, type SessionModelTarget, type SessionModelSelector } from './session-model.js';
export { SubagentError, SubagentTranscript } from './subagents.js';
export type * from './subagents.js';
export * from './chat-integrations.js';
export { buildAdditionalMcpEnv } from './mcp.js';
export { DEFAULT_RUNNER_CONTROL_URL, defaultRunnerControlUrl } from './agent-urls.js';
export { BrowserJobs } from './browser-jobs.js';
export { JobSocketCloseError } from './job-socket-access.js';
export {
  API_KEY_BASELINE_FAMILIES,
  issueApiKeyFromJwt,
  type ApiKey,
  type ApiKeyBaselineFamily,
  type ApiKeyBaselineValue,
  type CreateApiKeyOptions,
  type IssueApiKeyFromJwtOptions,
} from './keys.js';
export type {
  Job,
  JobLifecycleEvent,
  JobListPage,
  JobLogEvent,
  JobMetrics,
} from './job-codecs.js';

export interface BrowserHyperCLIOptions {
  apiUrl: string;
  token: string;
  agentApiKey?: string;
  agentDev?: boolean;
  agentsApiBaseUrl?: string;
  timeout?: number;
}

function normalizeApiUrl(apiUrl: string): string {
  const trimmed = apiUrl.trim().replace(/\/+$/, '');
  return trimmed.endsWith('/api') ? trimmed.slice(0, -4) : trimmed;
}

/**
 * Browser-safe HyperCLI client for JWT-authenticated frontend apps.
 */
export class BrowserHyperCLI {
  private readonly http: HTTPClient;

  public readonly billing: Billing;
  public readonly jobs: BrowserJobs;
  public readonly agent: HyperAgent;
  public readonly user: UserAPI;
  public readonly instances: Instances;
  public readonly keys: KeysAPI;
  public readonly keychain: KeychainAPI;
  public readonly voice: VoiceAPI;
  public readonly sessions: SessionsAPI;

  constructor(options: BrowserHyperCLIOptions) {
    const apiUrl = normalizeApiUrl(options.apiUrl);
    this.http = new HTTPClient(apiUrl, options.token, options.timeout);

    this.billing = new Billing(this.http);
    this.jobs = new BrowserJobs(this.http);
    const agentsApiBaseUrl = resolveAgentsApiBase(
      options.agentsApiBaseUrl ||
      getAgentsApiBaseUrl(Boolean(options.agentDev), apiUrl), true);
    const agentsHttp = new HTTPClient(agentsApiBaseUrl, options.agentApiKey ?? options.token, options.timeout);
    this.sessions = new SessionsAPI(agentsHttp);
    this.keychain = new KeychainAPI(agentsHttp);
    this.agent = new HyperAgent(
      this.http,
      options.agentApiKey ?? options.token,
      Boolean(options.agentDev),
      agentsApiBaseUrl,
    );
    this.user = new UserAPI(this.http, this.http, agentsHttp);
    this.instances = new Instances(this.http);
    this.keys = new KeysAPI(this.http);
    this.voice = new VoiceAPI(agentsHttp);
  }
}

export { BrowserHostRuntime, type HostByteStream, type HostConnectRequest,
  type HostConnectChoice, type ApprovedHostConnect } from './browser-hosts.js';
