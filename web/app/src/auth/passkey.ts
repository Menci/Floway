import type { PublicKeyCredentialCreationOptionsJSON, PublicKeyCredentialRequestOptionsJSON } from '@simplewebauthn/browser';

import {
  finishPasskeyLogin,
  finishPasskeyRegistration,
  startPasskeyLogin,
  startPasskeyRegistration,
  type PasskeyRecord,
  type PasskeySignal,
} from '../api/passkeys';
import type { TranslationKey } from '../i18n/translation';
import { useAuthStore } from '../stores/auth-store';

type SimpleWebAuthnBrowser = typeof import('@simplewebauthn/browser');

let loadedBrowserModule: SimpleWebAuthnBrowser | null = null;
const loadBrowserModule = async (): Promise<SimpleWebAuthnBrowser> => {
  loadedBrowserModule ??= await import('@simplewebauthn/browser');
  return loadedBrowserModule;
};

export const isPasskeySupportedInBrowser = (): boolean =>
  typeof window !== 'undefined' && typeof globalThis.PublicKeyCredential === 'function';

export const isPasskeyAutofillSupported = async (): Promise<boolean> => {
  if (!isPasskeySupportedInBrowser()) return false;
  const mod = await loadBrowserModule();
  return await mod.browserSupportsWebAuthnAutofill();
};

export const abortPendingPasskeyCeremony = (): void => {
  loadedBrowserModule?.WebAuthnAbortService.cancelCeremony();
};

// Signal API calls are best-effort synchronization hints to passkey providers;
// unsupported browsers reject inside sendSignal(), so rejections are settled silently.
// https://www.w3.org/TR/webauthn-3/#sctn-signal-methods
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

const isCancellationError = (error: unknown, mod: SimpleWebAuthnBrowser): boolean =>
  error instanceof mod.WebAuthnError
  && (error.code === 'ERROR_CEREMONY_ABORTED' || error.name === 'NotAllowedError');

type PasskeyCeremonyError<TKey extends TranslationKey> =
  | { readonly status: 'error'; readonly messageKey: TKey }
  | { readonly status: 'error'; readonly message: string };

type PasskeySignInResult =
  | { readonly status: 'ok' }
  | { readonly status: 'cancelled' }
  | PasskeyCeremonyError<'auth.passkey.unsupported' | 'auth.passkey.failed'>;

export const signInWithPasskey = async (options: {
  useBrowserAutofill: boolean;
}): Promise<PasskeySignInResult> => {
  if (!isPasskeySupportedInBrowser()) {
    return { status: 'error', messageKey: 'auth.passkey.unsupported' };
  }
  const mod = await loadBrowserModule();

  const start = await startPasskeyLogin();
  if (start.error) {
    return { status: 'error', message: start.error.message };
  }

  let credential: Awaited<ReturnType<SimpleWebAuthnBrowser['startAuthentication']>>;
  try {
    credential = await mod.startAuthentication({
      optionsJSON: start.data.options as unknown as PublicKeyCredentialRequestOptionsJSON,
      useBrowserAutofill: options.useBrowserAutofill,
    });
  } catch (error) {
    if (isCancellationError(error, mod)) return { status: 'cancelled' };
    return { status: 'error', messageKey: 'auth.passkey.failed' };
  }

  const finish = await finishPasskeyLogin({
    challengeId: start.data.challengeId,
    response: credential,
  });
  if (finish.error) {
    const raw = finish.error.raw;
    if (typeof raw === 'object' && raw !== null && 'code' in raw && raw.code === 'unknown_credential') {
      void Promise.allSettled([
        mod.sendSignal({
          signalName: 'unknownCredential',
          rpID: raw.rpId,
          credentialID: credential.id,
        }),
      ]);
    }
    return { status: 'error', message: finish.error.message };
  }

  useAuthStore.getState().primeFromLogin(finish.data);
  void syncPasskeySignal(finish.data.signal);
  return { status: 'ok' };
};

type PasskeyRegisterResult =
  | { readonly status: 'ok'; readonly passkey: PasskeyRecord }
  | { readonly status: 'cancelled' }
  | PasskeyCeremonyError<
    | 'settings.account.passkeys.errors.alreadyRegistered'
    | 'settings.account.passkeys.errors.failed'
  >;

export const registerPasskey = async (name: string): Promise<PasskeyRegisterResult> => {
  const mod = await loadBrowserModule();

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
    response: attestation,
  });
  if (finish.error) {
    return { status: 'error', message: finish.error.message };
  }

  void syncPasskeySignal(finish.data.signal);
  return { status: 'ok', passkey: finish.data.passkey };
};
