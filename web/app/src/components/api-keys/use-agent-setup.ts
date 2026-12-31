import { useEffect, useState } from 'react';
import { useStore } from 'zustand';
import { createStore } from 'zustand/vanilla';

import { api, callApi, type ApiCallResult } from '../../api/client';
import { useTranslation } from '../../i18n/translation';
import {
  applyLocalAgentSetupChanges,
  blankAgentSetupDraft,
  type AgentSetupConfiguration,
  type AgentSetupLease,
} from './agent-setup';
import { isAbortError } from '@floway-dev/web-lib';

type Timer = ReturnType<typeof setTimeout>;

const SAVE_DEBOUNCE_MS = 400;
const HEARTBEAT_INTERVAL_MS = 60_000;
const RETRY_DELAY_MS = 15_000;
const REQUEST_TIMEOUT_MS = 20_000;

const isRetryableStatus = (status: number) =>
  status === 0 || status === 408 || status === 429 || status >= 500;
// Cloning and edits preserve property order, allowing serialized JSON comparisons.
const comparableConfiguration = (configuration: AgentSetupConfiguration): string => JSON.stringify(configuration);

export const agentSetupCommand = (origin: string, path: string, platform: 'unix' | 'windows'): string => platform === 'unix'
  ? `export SETUP_ENDPOINT='${origin.replaceAll("'", "'\\''")}'; curl -fsSL "$SETUP_ENDPOINT${path}" | bash`
  : `$SetupEndpoint = '${origin.replaceAll("'", "''")}'; irm "$SetupEndpoint${path}" | iex`;

// The lease is external state: a server owns it, timers renew and expire it,
// and the save and heartbeat callbacks have to act on what it holds when they
// run rather than on the render that created them. Holding the whole session in
// one store gives every fact a single writer and puts render and callbacks on
// the same snapshot.
interface SetupSessionState {
  lease: AgentSetupLease | null;
  // The form is editable before a lease exists, so the draft outlives one.
  // baseline is the last configuration a server answered for -- what a lease
  // seeded, or what a save stored -- and the difference between the two is the
  // unsaved edit set the next lease must keep.
  draft: AgentSetupConfiguration;
  baseline: AgentSetupConfiguration;
  generation: number;
  confirmedGeneration: number;
  terminated: boolean;
  expired: boolean;
  createError: string | null;
  saveError: string | null;
  heartbeatError: string | null;
}

export interface AgentSetupSession {
  lease: AgentSetupLease | null;
  draft: AgentSetupConfiguration;
  error: string | null;
  createError: string | null;
  dismissError: () => void;
  terminated: boolean;
  syncing: boolean;
  canCopy: boolean;
  updateDraft: (update: (current: AgentSetupConfiguration) => AgentSetupConfiguration) => void;
  retryCreate: () => void;
}

interface InitialResource {
  apiKeyId: string;
  error: string | null;
  lease: AgentSetupLease | null;
}

// Owns the external lease state, timers, and request queue for one mounted
// Agent Setup card so render and timer/network callbacks read and mutate one
// authoritative snapshot without React ref mirrors.
const createSetupController = (initial: InitialResource | null, getTimedOutMessage: () => string) => {
  const initialDraft = initial?.lease ? structuredClone(initial.lease.configuration) : blankAgentSetupDraft();
  const store = createStore<SetupSessionState>(() => ({
    lease: initial?.lease ?? null,
    draft: initialDraft,
    baseline: initialDraft,
    generation: 0,
    confirmedGeneration: 0,
    terminated: false,
    expired: false,
    createError: initial?.error ?? null,
    saveError: null,
    heartbeatError: null,
  }));

  let initialResource = initial;
  let currentKeyId = initial?.apiKeyId ?? '';
  let lifecycle = 0;
  let queue = Promise.resolve();
  const activeRequests = new Set<{ controller: AbortController; timeout: Timer }>();
  const timers: Record<'debounce' | 'saveRetry' | 'heartbeat' | 'expiry', Timer | null> = {
    debounce: null,
    saveRetry: null,
    heartbeat: null,
    expiry: null,
  };

  const clearTimer = (name: keyof typeof timers) => {
    if (timers[name] !== null) clearTimeout(timers[name]);
    timers[name] = null;
  };
  const clearAllTimers = () => {
    clearTimer('debounce');
    clearTimer('saveRetry');
    clearTimer('heartbeat');
    clearTimer('expiry');
  };
  const abortRequests = () => {
    for (const active of activeRequests) {
      clearTimeout(active.timeout);
      active.controller.abort();
    }
    activeRequests.clear();
  };
  const enqueue = (task: () => Promise<void>) => {
    const token = lifecycle;
    const guarded = () => (token === lifecycle ? task() : Promise.resolve());
    queue = queue.then(guarded, guarded);
  };

  const request = async <TResponse extends Response>(
    send: (signal: AbortSignal) => Promise<TResponse>,
  ): Promise<ApiCallResult<TResponse>> => {
    const controller = new AbortController();
    let timedOut = false;
    const entry = {
      controller,
      timeout: setTimeout(() => { timedOut = true; controller.abort(); }, REQUEST_TIMEOUT_MS),
    };
    activeRequests.add(entry);
    try {
      const result = await callApi(() => send(controller.signal));
      // Our own deadline is a request timeout, and it is described in our own
      // words; the abort we raised to enforce it says nothing an operator can use.
      if (result.error && timedOut && isAbortError(result.error.cause)) {
        return { error: { status: 408, message: getTimedOutMessage(), cause: result.error.cause } };
      }
      return result;
    } finally {
      clearTimeout(entry.timeout);
      activeRequests.delete(entry);
    }
  };

  const adoptLease = (next: AgentSetupLease) => {
    clearTimer('expiry');
    const remaining = next.expiresAt - Date.now();
    store.setState({ lease: next, expired: remaining <= 0 });
    if (remaining > 0) timers.expiry = setTimeout(() => store.setState({ expired: true }), remaining);
  };

  const markTerminated = () => {
    store.setState({ terminated: true });
    clearAllTimers();
  };

  const scheduleDebounce = () => {
    const { confirmedGeneration, generation, lease, terminated } = store.getState();
    clearTimer('debounce');
    if (lease && !terminated && generation !== confirmedGeneration) {
      timers.debounce = setTimeout(() => enqueue(runSave), SAVE_DEBOUNCE_MS);
    }
  };

  const scheduleHeartbeat = (delay: number) => {
    clearTimer('heartbeat');
    if (!store.getState().terminated && document.visibilityState !== 'hidden') {
      timers.heartbeat = setTimeout(() => enqueue(runHeartbeat), delay);
    }
  };

  const runSave = async () => {
    const { confirmedGeneration, draft, generation, lease, terminated } = store.getState();
    if (!lease || terminated || generation === confirmedGeneration) return;
    const token = lifecycle;
    const sentGeneration = generation;
    const sentConfiguration = structuredClone(draft);
    const result = await request(signal => api.api.setup.$put({
      json: {
        token: lease.token,
        configuration: sentConfiguration,
        expectedRevision: lease.configurationRevision,
      },
    }, { init: { signal } }));
    if (token !== lifecycle) return;
    if (result.error) {
      const failure = result.error.raw;
      if (failure && 'status' in failure) {
        if (failure.status === 'missing') { markTerminated(); return; }
        if (failure.status === 'revision-conflict') {
          const current: AgentSetupLease = { ...failure, status: 'ok' };
          adoptLease(current);
          if (store.getState().generation === sentGeneration
            && comparableConfiguration(current.configuration) === comparableConfiguration(sentConfiguration)) {
            store.setState({ baseline: sentConfiguration, confirmedGeneration: sentGeneration, saveError: null });
            return;
          }
          clearTimer('debounce');
          enqueue(runSave);
          return;
        }
      }
      store.setState({ saveError: result.error.message });
      if (isRetryableStatus(result.error.status) && !store.getState().terminated) {
        clearTimer('saveRetry');
        timers.saveRetry = setTimeout(() => enqueue(runSave), RETRY_DELAY_MS);
      }
      return;
    }
    clearTimer('saveRetry');
    adoptLease(result.data);
    store.setState(current => ({
      saveError: null,
      // The stored configuration is no longer an unsaved edit, so it leaves the
      // set the next lease carries over: without this the fields edited under
      // one key would be copied onto the configuration of the next.
      baseline: sentConfiguration,
      confirmedGeneration: Math.max(current.confirmedGeneration, sentGeneration),
    }));
  };

  const runHeartbeat = async () => {
    const { lease, terminated } = store.getState();
    if (!lease || terminated || document.visibilityState === 'hidden') return;
    const token = lifecycle;
    const result = await request(signal => api.api.setup.heartbeat.$post({
      json: { token: lease.token },
    }, { init: { signal } }));
    if (token !== lifecycle) return;
    if (result.error) {
      const failure = result.error.raw;
      if (failure && 'status' in failure && failure.status === 'missing') { markTerminated(); return; }
      store.setState({ heartbeatError: result.error.message });
      if (isRetryableStatus(result.error.status)) scheduleHeartbeat(RETRY_DELAY_MS);
      return;
    }
    adoptLease(result.data);
    store.setState({ heartbeatError: null });
    scheduleHeartbeat(HEARTBEAT_INTERVAL_MS);
  };

  // A lease answers with the configuration the account last stored. The fields
  // the draft still holds unsaved survive it and are unsaved against it; every
  // other field takes the server's value, and the draft becomes the baseline
  // the next lease is measured from.
  const adoptCreatedLease = (next: AgentSetupLease) => {
    adoptLease(next);
    store.setState(current => {
      const draft = applyLocalAgentSetupChanges(next.configuration, current.draft, current.baseline);
      return {
        draft,
        baseline: draft,
        generation: comparableConfiguration(draft) === comparableConfiguration(next.configuration) ? 0 : 1,
        confirmedGeneration: 0,
      };
    });
    scheduleDebounce();
    scheduleHeartbeat(HEARTBEAT_INTERVAL_MS);
  };

  const start = (apiKeyId: string, useInitial: boolean) => {
    currentKeyId = apiKeyId;
    const token = ++lifecycle;
    abortRequests();
    clearAllTimers();
    queue = Promise.resolve();
    const loaded = useInitial && initialResource?.apiKeyId === apiKeyId ? initialResource : null;
    // Discarding here rather than on the adopting pass keeps a re-entered
    // lifecycle for the same key idempotent.
    if (!loaded) initialResource = null;
    // The draft and its baseline deliberately survive the teardown: the form
    // keeps showing the configuration it is showing until a lease answers for
    // the new key, and anything edited in the meantime is still measured
    // against the baseline and merged over what that lease brings.
    store.setState({
      lease: null,
      generation: 0,
      confirmedGeneration: 0,
      terminated: false,
      expired: false,
      createError: loaded?.error ?? null,
      saveError: null,
      heartbeatError: null,
    });
    if (loaded?.lease) {
      adoptCreatedLease(loaded.lease);
      return;
    }
    if (loaded?.error) return;
    void (async () => {
      const result = await request(signal => api.api.setup.$post({
        json: { apiKeyId },
      }, { init: { signal } }));
      if (token !== lifecycle) return;
      if (result.error) {
        store.setState({ createError: result.error.message });
        return;
      }
      adoptCreatedLease(result.data);
    })();
  };

  return {
    store,
    setTimedOutMessageGetter: (next: () => string) => { getTimedOutMessage = next; },
    start,
    stop: () => {
      lifecycle += 1;
      abortRequests();
      clearAllTimers();
    },
    onVisibilityChange: () => {
      if (document.visibilityState === 'hidden') {
        clearTimer('heartbeat');
        return;
      }
      const state = store.getState();
      if (!state.lease || state.terminated) return;
      if (state.generation !== state.confirmedGeneration) {
        clearTimer('debounce');
        enqueue(runSave);
      }
      enqueue(runHeartbeat);
    },
    updateDraft: (update: (current: AgentSetupConfiguration) => AgentSetupConfiguration) => {
      const state = store.getState();
      if (state.terminated) return;
      const next = update(structuredClone(state.draft));
      if (comparableConfiguration(state.draft) === comparableConfiguration(next)) return;
      store.setState(current => ({ draft: next, generation: current.generation + 1 }));
      scheduleDebounce();
    },
    retryCreate: () => {
      if (store.getState().lease) return;
      start(currentKeyId, false);
    },
    dismissError: () => {
      store.setState({ saveError: null, heartbeatError: null, createError: null });
    },
  };
};

export const useAgentSetup = (
  apiKeyId: string,
  initialLease: AgentSetupLease | null = null,
  initialCreateError: string | null = null,
  initialApiKeyId: string | null = null,
): AgentSetupSession => {
  const { t } = useTranslation();
  const [controller] = useState(() => createSetupController(
    initialApiKeyId === apiKeyId
      ? { apiKeyId: initialApiKeyId, error: initialCreateError, lease: initialLease }
      : null,
    () => t('apiKeys.agentSetup.timedOut'),
  ));
  const session = useStore(controller.store);

  useEffect(() => {
    controller.setTimedOutMessageGetter(() => t('apiKeys.agentSetup.timedOut'));
  }, [controller, t]);

  useEffect(() => {
    controller.start(apiKeyId, true);
    return controller.stop;
  }, [apiKeyId, controller]);

  useEffect(() => {
    document.addEventListener('visibilitychange', controller.onVisibilityChange);
    return () => document.removeEventListener('visibilitychange', controller.onVisibilityChange);
  }, [controller]);

  const { confirmedGeneration, createError, draft, generation, lease, terminated } = session;
  const syncing = generation !== confirmedGeneration;
  return {
    lease,
    draft,
    error: session.saveError ?? session.heartbeatError ?? createError,
    createError,
    dismissError: controller.dismissError,
    terminated,
    syncing,
    canCopy: !!lease && !syncing && !terminated && !session.expired && draft.apiKeyId === apiKeyId,
    updateDraft: controller.updateDraft,
    retryCreate: controller.retryCreate,
  };
};
