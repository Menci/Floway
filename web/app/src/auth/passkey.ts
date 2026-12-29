import type { PublicKeyCredentialCreationOptionsJSON, PublicKeyCredentialRequestOptionsJSON } from '@simplewebauthn/browser';

import {
  finishPasskeyLogin,
  finishPasskeyRegistration,
  startPasskeyLogin,
  startPasskeyRegistration,
  type PasskeyLoginFinishResponse,
  type PasskeyRecord,
  type PasskeySignal,
} from '../api/passkeys';
import { useAuthStore } from '../stores/auth-store';

type SimpleWebAuthnBrowser = typeof import('@simplewebauthn/browser');

let browserModulePromise: Promise<SimpleWebAuthnBrowser> | null = null;
const loadBrowserModule = (): Promise<SimpleWebAuthnBrowser> => {
  browserModulePromise ??= import('@simplewebauthn/browser');
  return browserModulePromise;
};

export const isPasskeySupportedInBrowser = (): boolean =>
  typeof window !== 'undefined' && typeof globalThis.PublicKeyCredential !== 'undefined';

export const isPasskeyAutofillSupported = async (): Promise<boolean> => {
  if (!isPasskeySupportedInBrowser()) return false;
  const mod = await loadBrowserModule();
  if (!mod.browserSupportsWebAuthn()) return false;
  return await mod.browserSupportsWebAuthnAutofill();
};

export const abortPendingPasskeyCeremony = async (): Promise<void> => {
  if (!isPasskeySupportedInBrowser()) return;
  const mod = await loadBrowserModule();
  mod.WebAuthnAbortService.cancelCeremony();
};

// Signal API calls are best-effort synchronization hints to passkey providers
// (supported on Chrome/Edge 132+ and Safari 26+; unsupported on Firefox).
export const syncPasskeySignal = async (signal: PasskeySignal | null | undefined): Promise<void> => {
  if (!signal || !isPasskeySupportedInBrowser()) return;
  const mod = await loadBrowserModule();
  await Promise.allSettled([
    mod.sendSignal({
      signalName: 'allAcceptedCredentials',
      rpID: signal.rpId,
      userID: signal.userId,
      allAcceptedCredentialIDs: signal.allAcceptedCredentialIds,
    }),
    mod.sendSignal({
      signalName: 'currentUserDetails',
      rpID: signal.rpId,
      userID: signal.userId,
      userName: signal.userName,
      userDisplayName: signal.userName,
    }),
  ]);
};

export const syncUnknownPasskeySignal = async (rpId: string, credentialId: string): Promise<void> => {
  if (!isPasskeySupportedInBrowser()) return;
  const mod = await loadBrowserModule();
  await Promise.allSettled([
    mod.sendSignal({
      signalName: 'unknownCredential',
      rpID: rpId,
      credentialID: credentialId,
    }),
  ]);
};

const isCancellationError = (error: unknown, mod: SimpleWebAuthnBrowser): boolean => {
  if (error instanceof mod.WebAuthnError) {
    return error.code === 'ERROR_CEREMONY_ABORTED'
      || error.name === 'NotAllowedError'
      || error.name === 'AbortError';
  }
  return error instanceof DOMException && (error.name === 'NotAllowedError' || error.name === 'AbortError');
};

export type PasskeySignInResult =
  | { readonly status: 'ok'; readonly data: PasskeyLoginFinishResponse }
  | { readonly status: 'cancelled' }
  | { readonly status: 'error'; readonly messageKey?: string | undefined; readonly message?: string | undefined };

export const signInWithPasskey = async (options?: {
  useBrowserAutofill?: boolean | undefined;
}): Promise<PasskeySignInResult> => {
  if (!isPasskeySupportedInBrowser()) {
    return { status: 'error', messageKey: 'auth.passkey.unsupported' };
  }
  const mod = await loadBrowserModule();
  if (!mod.browserSupportsWebAuthn()) {
    return { status: 'error', messageKey: 'auth.passkey.unsupported' };
  }

  const start = await startPasskeyLogin();
  if (start.error) {
    return { status: 'error', message: start.error.message };
  }

  let credential: Awaited<ReturnType<SimpleWebAuthnBrowser['startAuthentication']>>;
  try {
    credential = await mod.startAuthentication({
      optionsJSON: start.data.options as unknown as PublicKeyCredentialRequestOptionsJSON,
      useBrowserAutofill: options?.useBrowserAutofill ?? false,
    });
  } catch (error) {
    if (isCancellationError(error, mod)) return { status: 'cancelled' };
    return { status: 'error', messageKey: 'auth.passkey.failed' };
  }

  const finish = await finishPasskeyLogin({
    challengeId: start.data.challengeId,
    response: credential as unknown as Record<string, unknown>,
  });
  if (finish.error) {
    const body = finish.error.raw as { code?: unknown; rpId?: unknown } | undefined;
    if (body?.code === 'unknown_credential' && typeof body.rpId === 'string') {
      void syncUnknownPasskeySignal(body.rpId, credential.id);
    }
    return { status: 'error', message: finish.error.message };
  }

  useAuthStore.getState().primeFromLogin(finish.data);
  void syncPasskeySignal(finish.data.signal);
  return { status: 'ok', data: finish.data };
};

export type PasskeyRegisterResult =
  | { readonly status: 'ok'; readonly passkey: PasskeyRecord; readonly signal: PasskeySignal | null }
  | { readonly status: 'cancelled' }
  | { readonly status: 'error'; readonly messageKey?: string | undefined; readonly message?: string | undefined };

export const registerPasskey = async (name: string): Promise<PasskeyRegisterResult> => {
  if (!isPasskeySupportedInBrowser()) {
    return { status: 'error', messageKey: 'settings.account.passkeys.errors.unsupported' };
  }
  const mod = await loadBrowserModule();
  if (!mod.browserSupportsWebAuthn()) {
    return { status: 'error', messageKey: 'settings.account.passkeys.errors.unsupported' };
  }

  const start = await startPasskeyRegistration();
  if (start.error) {
    return { status: 'error', message: start.error.message };
  }

  let attestation: Awaited<ReturnType<SimpleWebAuthnBrowser['startRegistration']>>;
  try {
    attestation = await mod.startRegistration({
      optionsJSON: start.data.options as unknown as PublicKeyCredentialCreationOptionsJSON,
    });
  } catch (error) {
    if (error instanceof mod.WebAuthnError && error.code === 'ERROR_AUTHENTICATOR_PREVIOUSLY_REGISTERED') {
      return { status: 'error', messageKey: 'settings.account.passkeys.errors.alreadyRegistered' };
    }
    if (isCancellationError(error, mod)) return { status: 'cancelled' };
    return { status: 'error', messageKey: 'settings.account.passkeys.errors.failed' };
  }

  const trimmed = name.trim();
  const finish = await finishPasskeyRegistration({
    challengeId: start.data.challengeId,
    ...(trimmed === '' ? {} : { name: trimmed }),
    response: attestation as unknown as Record<string, unknown>,
  });
  if (finish.error) {
    return { status: 'error', message: finish.error.message };
  }

  void syncPasskeySignal(finish.data.signal);
  return { status: 'ok', passkey: finish.data.passkey, signal: finish.data.signal };
};
