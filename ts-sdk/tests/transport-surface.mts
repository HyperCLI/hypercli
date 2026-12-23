import type { RuntimeAuthMethod, ApiKeyBaselineFamily } from '@hypercli.com/sdk';
import type { RuntimeAuthMethod as AgentMethod } from '@hypercli.com/sdk/agents';
import type { CHAT_INTEGRATIONS, ApiKeyBaselineFamily as BrowserFamily } from '@hypercli.com/sdk/browser';
import type { API_KEY_BASELINE_FAMILIES } from '@hypercli.com/sdk/keys';

type ExactKeys<T, K extends PropertyKey> = T extends unknown
  ? [keyof T, K] extends [K, keyof T] ? true : false
  : never;
type Check<T extends true> = T;

type MethodFields = 'id' | 'kind' | 'command' | 'metadata';
type FamilyFields = 'key' | 'allowed';
type Connectors = typeof CHAT_INTEGRATIONS;
type _RootMethod = Check<ExactKeys<RuntimeAuthMethod, MethodFields>>;
type _AgentMethod = Check<ExactKeys<AgentMethod, MethodFields>>;
type _RootFamily = Check<ExactKeys<ApiKeyBaselineFamily, FamilyFields>>;
type _BrowserFamily = Check<ExactKeys<BrowserFamily, FamilyFields>>;
type _Families = Check<ExactKeys<typeof API_KEY_BASELINE_FAMILIES[number], FamilyFields>>;
type _Connectors = Check<ExactKeys<Connectors[keyof Connectors], 'fields' | 'secrets' | 'defaults'>>;
