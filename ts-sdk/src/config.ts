/**
 * Configuration handling for HyperCLI SDK
 * Priority: env vars > config file > defaults
 */
import { getNodeRequire } from '#config-require';
import {
  agentsAdminApiBaseFromProductBase,
  defaultAgentsWsUrl,
  DEFAULT_AGENTS_API_BASE_URL,
  DEFAULT_AGENTS_WS_URL,
  DEV_AGENTS_API_BASE_URL,
  DEV_AGENTS_WS_URL,
  resolveAgentsApiBase,
} from './agent-urls.js';

function getNodeConfigPaths(): { configDir: string; configFile: string } | null {
  const req = getNodeRequire();
  if (!req) return null;
  try {
    const { homedir } = req('os') as typeof import('os');
    const { join } = req('path') as typeof import('path');
    const hyperHome = readEnvValue('HYPER_HOME')?.trim();
    const configDir = hyperHome || join(homedir(), '.hypercli');
    return {
      configDir,
      configFile: join(configDir, 'config'),
    };
  } catch {
    return null;
  }
}

export const DEFAULT_API_URL = 'https://api.hypercli.com';
// The agents defaults live in agent-urls.ts (single source for derivation);
// re-exported here for SDK surface compatibility.
export {
  DEFAULT_AGENTS_API_BASE_URL,
  DEFAULT_AGENTS_WS_URL,
  DEV_AGENTS_API_BASE_URL,
  DEV_AGENTS_WS_URL,
};
export const WS_LOGS_PATH = '/orchestra/ws/logs'; // WebSocket path for job logs

// GHCR images
export const GHCR_IMAGES = 'ghcr.io/compute3ai/images';
export const COMFYUI_IMAGE = `${GHCR_IMAGES}/comfyui`;

/** Default product WebSocket URL (the WS counterpart of {@link DEFAULT_API_URL}). */
export const DEFAULT_WS_URL = 'wss://api.hypercli.com';

/**
 * Load config from the active HyperCLI data directory.
 */
function loadConfigFile(): Record<string, string> {
  const config: Record<string, string> = {};

  const req = getNodeRequire();
  if (!req) {
    return config;
  }

  try {
    const paths = getNodeConfigPaths();
    if (!paths) {
      return config;
    }
    const { existsSync, readFileSync } = req('fs') as typeof import('fs');
    if (!existsSync(paths.configFile)) {
      return config;
    }

    const content = readFileSync(paths.configFile, 'utf-8');
    for (const [key, value] of parseConfigEntries(content)) {
      config[key] = value;
    }
  } catch {
    // Ignore read errors
  }

  return config;
}

function readEnvValue(key: string): string | undefined {
  if (typeof process === 'undefined' || !process?.env) {
    return undefined;
  }
  return process.env[key];
}

/**
 * Get config value: env var > config file > default
 */
export function getConfigValue(key: string, defaultValue?: string): string | undefined {
  // Try environment variable first
  const envVal = readEnvValue(key);
  if (envVal) {
    return envVal;
  }

  // Try config file
  const config = loadConfigFile();
  const fileVal = config[key];
  if (fileVal) {
    return fileVal;
  }

  return defaultValue;
}

/**
 * Get API key from env or config file
 */
export function getApiKey(): string | undefined {
  const envKey = readEnvValue('HYPER_API_KEY')?.trim();
  if (envKey) {
    return envKey;
  }
  const config = loadConfigFile();
  return config.HYPER_API_KEY || undefined;
}

/**
 * Get the user-selected key, falling back to the managed runtime token.
 */
export function getAgentApiKey(): string | undefined {
  const agentEnvKey = readEnvValue('HYPER_AGENTS_API_KEY')?.trim();
  return getApiKey() || agentEnvKey || undefined;
}

/**
 * Get API URL
 */
export function getApiUrl(): string {
  return getConfigValue('HYPER_API_BASE') || DEFAULT_API_URL;
}

/**
 * Get WebSocket URL, derived from the product API URL
 */
export function getWsUrl(): string {
  const apiUrl = getApiUrl();
  return apiUrl.replace('https://', 'wss://').replace('http://', 'ws://');
}

/**
 * Resolve Agents independently, falling back to the selected product base.
 */
export function getAgentsApiBaseUrl(dev: boolean = false, productBase?: string): string {
  const fallback = dev ? DEV_AGENTS_API_BASE_URL : DEFAULT_AGENTS_API_BASE_URL;
  if (dev) {
    return fallback;
  }
  const agentsBase = getConfigValue('HYPER_AGENTS_API_BASE');
  if (agentsBase) return resolveAgentsApiBase(agentsBase, true);
  const configuredBase = productBase || getConfigValue('HYPER_API_BASE');
  if (configuredBase) {
    return resolveAgentsApiBase(configuredBase);
  }
  return fallback;
}

export function getAgentsApiBaseUrlFromProductBase(productBase: string): string {
  return resolveAgentsApiBase(productBase);
}

/**
 * Derive the agents admin API base (service-key surface) from a product API base
 */
export function getAgentsAdminApiBaseUrlFromProductBase(productBase: string): string {
  return agentsAdminApiBaseFromProductBase(productBase);
}

/**
 * Get HyperClaw agents WebSocket URL, derived from the agents API base
 */
export function getAgentsWsUrl(dev: boolean = false): string {
  return defaultAgentsWsUrl(getAgentsApiBaseUrl(dev));
}

export function getAgentsWsUrlFromProductBase(productBase: string): string {
  return defaultAgentsWsUrl(getAgentsApiBaseUrlFromProductBase(productBase));
}

/**
 * Save configuration to ~/.hypercli/config
 */
export function configure(
  apiKey: string,
  apiUrl?: string,
): void {
  const req = getNodeRequire();
  if (!req) {
    throw new Error('configure() is only available in Node.js environments');
  }
  const paths = getNodeConfigPaths();
  if (!paths) {
    throw new Error('configure() is only available in Node.js environments');
  }
  const { existsSync, writeFileSync, mkdirSync, chmodSync } = req('fs') as typeof import('fs');

  // Create directory if it doesn't exist
  if (!existsSync(paths.configDir)) {
    mkdirSync(paths.configDir, { recursive: true });
  }

  // Load existing config
  const config = loadConfigFile();

  // Update values
  config['HYPER_API_KEY'] = apiKey;
  if (apiUrl) {
    config['HYPER_API_BASE'] = apiUrl;
  }

  // Write config file
  const lines = Object.entries(config).map(([k, v]) => `${k}=${v}`);
  writeFileSync(paths.configFile, lines.join('\n') + '\n', 'utf-8');

  // Set permissions to 0600 (owner read/write only)
  try {
    chmodSync(paths.configFile, 0o600);
  } catch {
    // Ignore permission errors (Windows doesn't support chmod)
  }
}

/** Current API-key config keys; a logout must clear every entry that could be set. */
export const API_KEY_CONFIG_KEYS: readonly string[] = ['HYPER_API_KEY', 'HYPER_AGENTS_API_KEY'];
const REMOVED_API_KEY_CONFIG_KEYS: readonly string[] = ['HYPERCLI_API_KEY'];

/**
 * Read every KEY=VALUE pair from a config file's text with the shared parse
 * rules: lines are trimmed, blanks and `#` comments are skipped, a leading
 * `export ` is allowed, the first `=` splits key from value, and one pair of
 * surrounding quotes is stripped.
 */
function parseConfigEntries(content: string): Array<[string, string]> {
  const entries: Array<[string, string]> = [];
  for (const rawLine of content.split('\n')) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const normalized = line.startsWith('export ') ? line.slice('export '.length).trim() : line;
    const separator = normalized.indexOf('=');
    if (separator === -1) continue;
    const key = normalized.slice(0, separator).trim();
    const rawValue = normalized.slice(separator + 1).trim();
    const quoted = (rawValue.length > 1
      && ((rawValue.startsWith('"') && rawValue.endsWith('"')) || (rawValue.startsWith("'") && rawValue.endsWith("'"))))
      ? rawValue.slice(1, -1)
      : rawValue;
    entries.push([key, quoted]);
  }
  return entries;
}

function withNodeConfigFs<T>(run: (fs: typeof import('fs'), path: typeof import('path')) => T): T {
  const req = getNodeRequire();
  if (!req) throw new Error('config writes are only available in Node.js environments');
  return run(req('fs') as typeof import('fs'), req('path') as typeof import('path'));
}

/**
 * Upsert KEY=VALUE lines in `<dataDir>/config` (written 0600 on Unix),
 * preserving unrelated lines. Values are written verbatim; callers need not
 * pre-quote them.
 */
export function writeConfigValues(dataDir: string, values: Record<string, string>): void {
  withNodeConfigFs((fs, path) => {
    fs.mkdirSync(dataDir, { recursive: true });
    const file = path.join(dataDir, 'config');
    const existing = fs.existsSync(file) ? fs.readFileSync(file, 'utf-8') : '';
    const existingLines = existing.split('\n');
    if (existingLines.length && existingLines[existingLines.length - 1] === '') existingLines.pop(); // `.lines()` semantics.
    const lines = existingLines.filter(line => {
      const trimmed = line.trim();
      const separator = trimmed.indexOf('=');
      if (separator === -1) return true;
      return !(trimmed.slice(0, separator).trim() in values);
    });
    for (const [key, value] of Object.entries(values)) lines.push(`${key}=${value}`);
    fs.writeFileSync(file, `${lines.join('\n')}\n`, 'utf-8');
    try { fs.chmodSync(file, 0o600); } catch { /* Windows has no Unix modes. */ }
  });
}

/** Persist an API key as `HYPER_API_KEY` in `<dataDir>/config`. */
export function saveApiKeyInDataDir(dataDir: string, apiKey: string): void {
  writeConfigValues(dataDir, { HYPER_API_KEY: apiKey.trim() });
}

/**
 * Read every KEY=VALUE pair from `<dataDir>/config`; a missing file reads as
 * an empty map. Uses the same parse rules as normal config discovery.
 */
export function readConfigValuesInDataDir(dataDir: string): Record<string, string> {
  return withNodeConfigFs((fs, path) => {
    const file = path.join(dataDir, 'config');
    if (!fs.existsSync(file)) return {};
    return Object.fromEntries(parseConfigEntries(fs.readFileSync(file, 'utf-8')));
  });
}

/**
 * Remove the `KEY=...` lines for `keys` from `<dataDir>/config`, preserving
 * every other line. A missing file is not an error.
 */
export function removeConfigValuesInDataDir(dataDir: string, keys: readonly string[]): void {
  withNodeConfigFs((fs, path) => {
    const file = path.join(dataDir, 'config');
    if (!fs.existsSync(file)) return;
    const forbidden = new Set(keys);
    const existingLines = fs.readFileSync(file, 'utf-8').split('\n');
    if (existingLines.length && existingLines[existingLines.length - 1] === '') existingLines.pop(); // `.lines()` semantics.
    const remaining = existingLines.filter(line => {
      const trimmed = line.trim();
      const separator = trimmed.indexOf('=');
      if (separator === -1) return true;
      return !forbidden.has(trimmed.slice(0, separator).trim());
    });
    if (!remaining.length) return;
    fs.writeFileSync(file, `${remaining.join('\n')}\n`, 'utf-8');
  });
}

/**
 * Remove every API-key entry from `<dataDir>/config`, preserving other lines,
 * and delete the legacy `agent-key.json` credential so a logout is complete.
 */
export function removeConfigApiKeys(dataDir: string): void {
  withNodeConfigFs((fs, path) => {
    removeConfigValuesInDataDir(dataDir, [...API_KEY_CONFIG_KEYS, ...REMOVED_API_KEY_CONFIG_KEYS]);
    try { fs.rmSync(path.join(dataDir, 'agent-key.json'), { force: true }); } catch { /* missing is fine */ }
  });
}

/**
 * Persist a backend-base override as `HYPER_API_BASE` in `<dataDir>/config`.
 * An empty value removes the line instead, returning discovery to the
 * env-then-default rule.
 */
export function saveApiBaseInDataDir(dataDir: string, apiBase: string): void {
  const trimmed = apiBase.trim();
  if (!trimmed) {
    removeConfigValuesInDataDir(dataDir, ['HYPER_API_BASE']);
    return;
  }
  writeConfigValues(dataDir, { HYPER_API_BASE: trimmed });
}

/**
 * REST base on the same plane as an explicit runner control URL. Standard
 * prod/dev control hosts use their gateways; custom origins keep their path
 * prefix. Nonstandard control paths use the origin's /agents. Query and
 * fragment never reach the returned base.
 */
export function runnerApiBaseFromControlUrl(raw: string): string {
  let url: URL;
  try { url = new URL(raw); } catch { throw new Error('Invalid runner control URL'); }
  const scheme = url.protocol === 'wss:' ? 'https:' : url.protocol === 'ws:' ? 'http:' : undefined;
  if (!scheme) throw new Error('Invalid runner control URL');
  url.protocol = scheme;
  const trimmedPath = url.pathname.replace(/\/+$/, '');
  const prefix = trimmedPath.endsWith('/ws/runners') ? trimmedPath.slice(0, -'/ws/runners'.length) : '';
  url.pathname = `${prefix}/agents`;
  if (url.pathname === '/agents' && !url.port) {
    const gatewayed: Record<string, string> = {
      'api.agents.hypercli.com': 'api.hypercli.com',
      'api.agents.dev.hypercli.com': 'api.dev.hypercli.com',
    };
    const gateway = gatewayed[url.hostname];
    if (gateway) url.hostname = gateway;
  }
  url.search = '';
  url.hash = '';
  return url.toString().replace(/\/$/, '');
}
