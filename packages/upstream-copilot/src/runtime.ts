import pRetry from 'p-retry';

import {
  getCopilotTokenCacheEpoch,
  githubHeaders,
  IN_PROCESS_TOKEN_TTL_MS,
  isCopilotTokenFetchTerminalStatus,
  isCopilotTokenValid,
  parseCopilotTokenResponse,
  type CopilotTokenCache,
} from './auth.ts';
import { getCopilotModels } from './catalog.ts';
import { readCopilotAuth, type CopilotAuth } from './config.ts';
import { githubApiOrigin } from './github-host.ts';
import { parseCopilotQuotaHeaders, putCopilotQuotaAtVersion } from './quota.ts';
import { runCopilotScheduledTask } from './scheduled.ts';
import { readCopilotUpstreamState, type CopilotTokenEntry } from './state.ts';
import {
  filterHeaders,
  isCausedBy,
  sendHttpRequest,
  setHeader,
  type Fetcher,
  type HttpHeaders,
  type HttpResponseSource,
  type HttpStreamError,
} from '@floway-dev/http';
import { secret, type Result, type Secret } from '@floway-dev/pipeline';
import {
  dimensionsFromBytes,
  getImageProcessor,
  type ImageProcessor,
  type ImageSizeCalculator,
} from '@floway-dev/platform';
import {
  getUpstreamRuntimeRepo,
  type UpstreamModel,
  type UpstreamModelConfig,
  type UpstreamRecord,
  type UpstreamRuntimeRepo,
  type UpstreamScheduledOptions,
} from '@floway-dev/upstream';

export interface CopilotPluginOptions {
  readonly repo?: UpstreamRuntimeRepo;
  readonly imageProcessor?: ImageProcessor;
}

export interface CopilotCredentials {
  readonly baseUrl: string;
  readonly token: Secret<string>;
}

export type CopilotCredentialFailure =
  | { readonly kind: 'http'; readonly response: HttpResponseSource }
  | { readonly kind: 'io'; readonly error: HttpStreamError };

export interface CopilotQuotaTarget {
  readonly id: string;
  readonly version: number;
}

export type CopilotCredentialResolution = Result<CopilotCredentials, CopilotCredentialFailure> & {
  readonly quotaTarget: CopilotQuotaTarget | null;
};

export interface CopilotRuntime {
  credentials(
    auth: CopilotAuth,
    fetcher: Fetcher,
    signal: AbortSignal,
    warn: (message: string, cause: unknown) => void,
  ): Promise<CopilotCredentialResolution>;
  observeQuota(target: CopilotQuotaTarget, headers: HttpHeaders): Promise<void>;
  compressImage(bytes: Uint8Array, calculator: ImageSizeCalculator): Promise<Uint8Array>;
  getModels(record: UpstreamRecord, fetcher: Fetcher, manualModels?: readonly UpstreamModelConfig[]): Promise<readonly UpstreamModel[]>;
  runScheduledTask(record: UpstreamRecord, options: UpstreamScheduledOptions): Promise<void>;
}

const TOKEN_BODY_BYTES = 256 * 1024;
const TOKEN_RETRIES = 3;
const QUOTA_HEADER_PREFIX = 'x-quota-snapshot-';

export const hasCopilotQuotaHeaders = (headers: HttpHeaders): boolean =>
  headers.some(([name]) => name.toLowerCase().startsWith(QUOTA_HEADER_PREFIX));

class TokenExchangeFailure extends Error {
  constructor(readonly failure: CopilotCredentialFailure) {
    super(
      failure.kind === 'http'
        ? `Copilot token exchange returned HTTP ${failure.response.status}`
        : 'Copilot token exchange failed',
      failure.kind === 'io' ? { cause: failure.error.cause } : undefined,
    );
  }
}

const retryable = (error: unknown): error is TokenExchangeFailure =>
  error instanceof TokenExchangeFailure && (error.failure.kind === 'http'
    ? !isCopilotTokenFetchTerminalStatus(error.failure.response.status)
    : error.failure.error.kind !== 'abort');

const readToken = async (response: HttpResponseSource): Promise<CopilotTokenEntry> => {
  const { body } = response;
  const decoder = new TextDecoder();
  let size = 0;
  let json = '';
  if (body !== null) {
    for await (const item of body) {
      if (!item.ok) throw new TokenExchangeFailure({ kind: 'io', error: item.error });
      size += item.value.byteLength;
      if (size > TOKEN_BODY_BYTES) throw new RangeError(`Copilot token response exceeds ${TOKEN_BODY_BYTES} bytes`);
      json += decoder.decode(item.value, { stream: true });
    }
  }
  return parseCopilotTokenResponse(JSON.parse(json + decoder.decode()));
};

class TokenExchangeAbortReason extends Error {
  constructor(cause: unknown) {
    super('Copilot token exchange aborted', { cause });
  }
}

const bindRetryAbort = (parent: AbortSignal): { signal: AbortSignal; release: () => void } => {
  const controller = new AbortController();
  const abort = (): void => {
    controller.abort(new TokenExchangeAbortReason(parent.reason));
  };
  if (parent.aborted) {
    abort();
    return { signal: controller.signal, release: () => {} };
  }
  parent.addEventListener('abort', abort, { once: true });
  return {
    signal: controller.signal,
    release: () => {
      parent.removeEventListener('abort', abort);
    },
  };
};

const resolveToken = async (
  githubHost: string,
  githubToken: string,
  fetcher: Fetcher,
  signal: AbortSignal,
  warn: (message: string, cause: unknown) => void,
): Promise<Result<CopilotTokenEntry, CopilotCredentialFailure>> => {
  // https://github.com/caozhiyuan/copilot-api/blob/b16e01909e747b5ad49ce38137a6c1453e0052a6/src/lib/api-config.ts
  const url = `${githubApiOrigin(githubHost)}/copilot_internal/v2/token`;
  const identities = Object.entries(githubHeaders(githubToken));
  const headers = setHeader(identities, 'authorization', secret(githubToken).map(value => `token ${value}`));
  const { signal: retrySignal, release } = bindRetryAbort(signal);
  let terminal: { cause: unknown } | undefined;
  let pending: TokenExchangeFailure | undefined;
  try {
    const value = await pRetry(async attempt => {
      pending = undefined;
      try {
        const sent = await sendHttpRequest(fetcher, { url, method: 'GET', headers, body: null }, signal);
        if (!sent.ok) throw new TokenExchangeFailure({ kind: 'io', error: sent.error });
        const response = sent.value;
        if (response.status < 200 || response.status >= 300) {
          throw new TokenExchangeFailure({ kind: 'http', response });
        }
        return await readToken(response);
      } catch (cause) {
        if (retryable(cause) && attempt <= TOKEN_RETRIES) pending = cause;
        else terminal = { cause };
        throw cause;
      }
    }, {
      retries: TOKEN_RETRIES,
      factor: 2,
      minTimeout: 1000,
      signal: retrySignal,
      async shouldRetry({ error }) {
        if (!retryable(error)) return false;
        pending = undefined;
        if (error.failure.kind === 'http') await error.failure.response.body?.return();
        return true;
      },
      onFailedAttempt: ({ error, attemptNumber, retryDelay }) => {
        if (retryDelay > 0 && retryable(error) && !signal.aborted && !retrySignal.aborted) {
          warn(`Retrying Copilot token exchange after ${retryDelay}ms (attempt ${attemptNumber})`, error);
        }
      },
    });
    return { ok: true, value };
  } catch (cause) {
    const error = terminal === undefined ? cause : terminal.cause;
    if (error instanceof TokenExchangeFailure) {
      if (
        error.failure.kind === 'io'
        && error.failure.error.kind === 'abort'
        && isCausedBy(error.failure.error.cause, signal.reason)
      ) {
        return { ok: false, error: { kind: 'io', error: { kind: 'abort', cause: signal.reason } } };
      }
      return { ok: false, error: error.failure };
    }
    if (pending?.failure.kind === 'http') await pending.failure.response.body?.return();
    if (terminal === undefined && isCausedBy(error, retrySignal.reason)) {
      return { ok: false, error: { kind: 'io', error: { kind: 'abort', cause: signal.reason } } };
    }
    throw error;
  } finally {
    release();
  }
};

const toCredentials = ({ baseUrl, token }: CopilotTokenEntry): CopilotCredentials => ({
  baseUrl,
  token: secret(token),
});

export const createCopilotRuntime = (options: CopilotPluginOptions = {}): CopilotRuntime => {
  const boundRepo = options.repo;
  const resolveRepo = boundRepo === undefined ? getUpstreamRuntimeRepo : () => boundRepo;
  const boundImageProcessor = options.imageProcessor;
  const resolveImageProcessor = boundImageProcessor === undefined ? getImageProcessor : () => boundImageProcessor;
  const tokenCache: CopilotTokenCache = new Map();
  let lastCacheEpoch = getCopilotTokenCacheEpoch();

  const currentTokenCache = (): CopilotTokenCache => {
    const epoch = getCopilotTokenCacheEpoch();
    if (epoch !== lastCacheEpoch) {
      tokenCache.clear();
      lastCacheEpoch = epoch;
    }
    return tokenCache;
  };

  const credentials: CopilotRuntime['credentials'] = async (auth, fetcher, signal, warn) => {
    const { id, githubHost, githubToken } = auth;
    const cache = currentTokenCache();
    const now = Date.now();
    const cached = cache.get(id);
    if (
      cached?.githubHost === githubHost
      && cached.githubToken === githubToken
      && isCopilotTokenValid(cached.entry.token, cached.entry.expiresAt)
      && now - cached.cachedAt < IN_PROCESS_TOKEN_TTL_MS
    ) {
      return {
        ok: true,
        value: toCredentials(cached.entry),
        quotaTarget: { id, version: cached.version },
      };
    }

    const { upstreams } = resolveRepo();
    const fresh = await upstreams.getById(id);
    if (fresh === null) throw new Error(`Copilot upstream ${id} disappeared during token exchange`);
    const liveAuth = fresh.kind === 'copilot' ? readCopilotAuth(fresh) : null;
    const compatible = liveAuth?.githubHost === githubHost && liveAuth.githubToken === githubToken;
    const quotaTarget = compatible ? { id, version: fresh.version } : null;
    if (quotaTarget !== null) {
      const { copilotToken } = readCopilotUpstreamState(fresh.state);
      if (copilotToken !== null && isCopilotTokenValid(copilotToken.token, copilotToken.expiresAt)) {
        cache.set(id, { entry: copilotToken, cachedAt: now, githubHost, githubToken, version: fresh.version });
        return { ok: true, value: toCredentials(copilotToken), quotaTarget };
      }
    }

    const exchange = await resolveToken(githubHost, githubToken, fetcher, signal, warn);
    if (!exchange.ok) return { ...exchange, quotaTarget };
    const entry = exchange.value;
    if (quotaTarget !== null) {
      cache.set(id, { entry, cachedAt: Date.now(), githubHost, githubToken, version: quotaTarget.version });
      try {
        await upstreams.saveState(id, (current, version) => version === quotaTarget.version
          ? { ...readCopilotUpstreamState(current), copilotToken: entry }
          : current);
      } catch (error) {
        warn(`Failed to persist Copilot token for ${id}`, error);
      }
    }
    return { ok: true, value: toCredentials(entry), quotaTarget };
  };

  const observeQuota: CopilotRuntime['observeQuota'] = async ({ id, version }, headers) => {
    const quota = new Headers();
    for (const [name, value] of filterHeaders(headers, name => name.startsWith(QUOTA_HEADER_PREFIX))) {
      if (typeof value !== 'string') throw new TypeError(`Copilot response header ${name} must be plain text`);
      quota.append(name, value);
    }
    const snapshot = parseCopilotQuotaHeaders(quota, new Date());
    if (snapshot !== null) await putCopilotQuotaAtVersion(resolveRepo(), id, snapshot, version);
  };

  const compressImage: CopilotRuntime['compressImage'] = async (bytes, calculator) => {
    const source = dimensionsFromBytes(bytes);
    const target = source ? calculator(source) : null;
    return await resolveImageProcessor().compressToWebp(bytes, target);
  };

  return {
    credentials,
    observeQuota,
    compressImage,
    getModels: async (record, fetcher, manualModels) => await getCopilotModels(record, fetcher, manualModels, {
      ...(boundRepo === undefined ? {} : { repo: boundRepo }),
      tokenCache: currentTokenCache(),
    }),
    runScheduledTask: async (record, scheduledOptions) => await runCopilotScheduledTask(record, scheduledOptions, boundRepo),
  };
};
