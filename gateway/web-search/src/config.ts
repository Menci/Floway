import type { WebSearchConfig } from './types.ts';
import { WEB_SEARCH_BACKEND_NAMES, isWebSearchBackendName } from '@floway-dev/gateway-contracts';
import { getRepo } from '@floway-dev/gateway-repo';
import type { Repo } from '@floway-dev/gateway-repo';
import { isJsonObject } from '@floway-dev/json-shared';

export const DEFAULT_WEB_SEARCH_CONFIG: WebSearchConfig = {
  backend: 'disabled',
  tavily: { apiKey: '' },
  microsoftWebIq: { apiKey: '' },
  jina: { apiKey: '' },
  deepseek: { apiKey: '' },
  passthroughOpenAiSearch: { enabled: false, upstreamId: '', model: '' },
};

export const FIXED_WEB_SEARCH_CONFIG_TEST_QUERY = 'React documentation';

// Returns a fresh deep copy so callers can mutate without corrupting
// the module-scoped singleton.
export const parseWebSearchConfigDefault = (): WebSearchConfig => structuredClone(DEFAULT_WEB_SEARCH_CONFIG);

// Strict parse: throws on malformed shape so persistence corruption
// surfaces instead of silently downgrading to `disabled`.
export const parseWebSearchConfigStrict = (input: unknown): WebSearchConfig => {
  if (!isJsonObject(input)) {
    throw new Error('search config must be a JSON object');
  }
  if (input.backend !== 'disabled' && !isWebSearchBackendName(input.backend)) {
    const allowed = ['disabled', ...WEB_SEARCH_BACKEND_NAMES].map(name => `'${name}'`).join(', ');
    throw new Error(`search config backend must be one of ${allowed}, got ${JSON.stringify(input.backend)}`);
  }
  const credential = (name: string) => {
    const slot = input[name];
    if (!isJsonObject(slot)) throw new Error(`search config ${name} must be an object`);
    if (typeof slot.apiKey !== 'string') throw new Error(`search config ${name}.apiKey must be a string`);
    return { apiKey: slot.apiKey.trim() };
  };
  if (!isJsonObject(input.passthroughOpenAiSearch)) {
    throw new Error('search config passthroughOpenAiSearch must be an object');
  }
  const passthrough = input.passthroughOpenAiSearch;
  if (typeof passthrough.enabled !== 'boolean' || typeof passthrough.upstreamId !== 'string' || typeof passthrough.model !== 'string') {
    throw new Error('search config passthroughOpenAiSearch must contain enabled, upstreamId, and model');
  }
  const upstreamId = passthrough.upstreamId.trim();
  const model = passthrough.model.trim();
  if (passthrough.enabled && (upstreamId === '' || model === '')) {
    throw new Error('enabled OpenAI search passthrough requires an upstream and model');
  }
  return {
    backend: input.backend,
    tavily: credential('tavily'),
    microsoftWebIq: credential('microsoftWebIq'),
    jina: credential('jina'),
    deepseek: credential('deepseek'),
    passthroughOpenAiSearch: { enabled: passthrough.enabled, upstreamId, model },
  };
};

export const loadWebSearchConfig = async (repo: Repo = getRepo()): Promise<WebSearchConfig> => {
  const stored = await repo.webSearchConfig.get();
  if (stored === null) return parseWebSearchConfigDefault();
  return parseWebSearchConfigStrict(stored);
};

export const saveWebSearchConfig = async (config: unknown, repo: Repo = getRepo()): Promise<WebSearchConfig> => {
  const parsed = parseWebSearchConfigStrict(config);
  await repo.webSearchConfig.save(parsed);
  return parsed;
};
