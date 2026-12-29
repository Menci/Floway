import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
  type AuthenticationResponseJSON,
  type RegistrationResponseJSON,
} from '@simplewebauthn/server';
import type { Context } from 'hono';

import type {
  passkeyLoginFinishBody,
  passkeyRegisterFinishBody,
  renamePasskeyBody,
} from '../../schemas.ts';
import { openSession } from '../session.ts';
import { describePasskeyOrigin, type PasskeyOriginState } from '@floway-dev/gateway-contracts';
import { getRepo, type Passkey } from '@floway-dev/gateway-repo';
import {
  sessionIdFromContext,
  userFromContext,
  type AuthedContext,
  type CtxWithJson,
} from '@floway-dev/gateway-runtime';
import { decodeCanonicalBase64url, encodeBase64url } from '@floway-dev/json-shared';

const CHALLENGE_TTL_MS = 5 * 60 * 1000;
const DEFAULT_PASSKEY_NAME = 'Passkey';
const EXTERNAL_PASSKEY_ERROR = 'This account signs in through single sign-on and cannot use passkeys.';
const SESSION_REQUIRED_ERROR = 'Managing passkeys requires a signed-in dashboard session.';

export interface PasskeyWire {
  id: string;
  name: string;
  deviceType: Passkey['deviceType'];
  backedUp: boolean;
  transports: string[];
  aaguid: string;
  createdAt: string;
  lastUsedAt: string | null;
}

export interface PasskeySignalState {
  rpId: string;
  userId: string;
  userName: string;
  allAcceptedCredentialIds: string[];
}

const encodePasskeyUserId = (userId: number): Uint8Array<ArrayBuffer> =>
  new TextEncoder().encode(String(userId));

const encodePasskeyUserIdBase64url = (userId: number): string =>
  encodeBase64url(encodePasskeyUserId(userId));

const toPasskeyWire = (passkey: Passkey): PasskeyWire => ({
  id: passkey.id,
  name: passkey.name,
  deviceType: passkey.deviceType,
  backedUp: passkey.backedUp,
  transports: passkey.transports,
  aaguid: passkey.aaguid,
  createdAt: passkey.createdAt,
  lastUsedAt: passkey.lastUsedAt,
});

const originUnavailableMessage = (state: Extract<PasskeyOriginState, { ready: false }>): string =>
  state.reason === 'ip-address'
    ? 'Passkeys require a domain name or localhost as External URL; IP addresses are not supported.'
    : 'Passkeys require External URL to be configured in Site settings.';

const buildSignalState = (
  originState: PasskeyOriginState,
  userId: number,
  userName: string,
  passkeys: readonly Passkey[],
): PasskeySignalState | null =>
  originState.ready
    ? {
        rpId: originState.rpId,
        userId: encodePasskeyUserIdBase64url(userId),
        userName,
        allAcceptedCredentialIds: passkeys.map(passkey => passkey.id),
      }
    : null;

const loadOriginState = async () => {
  const siteSettings = await getRepo().siteSettings.get();
  return {
    siteSettings,
    originState: describePasskeyOrigin(siteSettings.publicOrigin),
  };
};

// --- Public sign-in routes ---

export const startPasskeyLogin = async (c: Context) => {
  c.header('Cache-Control', 'no-store');
  const { originState } = await loadOriginState();
  if (!originState.ready) {
    return c.json({ error: originUnavailableMessage(originState) }, 400);
  }

  const options = await generateAuthenticationOptions({
    rpID: originState.rpId,
    allowCredentials: [],
    userVerification: 'preferred',
  });

  const challengeId = crypto.randomUUID();
  const now = Date.now();
  await getRepo().passkeyChallenges.create({
    id: challengeId,
    kind: 'authentication',
    userId: null,
    challenge: options.challenge,
    rpId: originState.rpId,
    origin: originState.origin,
    createdAt: new Date(now).toISOString(),
    expiresAt: new Date(now + CHALLENGE_TTL_MS).toISOString(),
  });

  return c.json({ challengeId, options });
};

export const finishPasskeyLogin = async (c: CtxWithJson<typeof passkeyLoginFinishBody>) => {
  c.header('Cache-Control', 'no-store');
  const { originState } = await loadOriginState();
  if (!originState.ready) {
    return c.json({ error: originUnavailableMessage(originState), code: 'unavailable' as const }, 400);
  }

  const { challengeId, response } = c.req.valid('json');
  const repo = getRepo();
  const nowIso = new Date().toISOString();
  const challenge = await repo.passkeyChallenges.take(challengeId, 'authentication', nowIso);
  if (
    challenge === null
    || challenge.rpId !== originState.rpId
    || challenge.origin !== originState.origin
  ) {
    return c.json({ error: 'This passkey sign-in attempt has expired. Try again.', code: 'expired' as const }, 400);
  }

  const credentialId = typeof response.id === 'string' ? response.id : '';
  const passkey = credentialId === '' ? null : await repo.passkeys.getById(credentialId);
  if (passkey === null) {
    return c.json({
      error: 'This passkey is no longer recognized by Floway.',
      code: 'unknown_credential' as const,
      rpId: originState.rpId,
    }, 400);
  }

  const user = await repo.users.getById(passkey.userId);
  if (user === null) {
    return c.json({
      error: 'This passkey is no longer recognized by Floway.',
      code: 'unknown_credential' as const,
      rpId: originState.rpId,
    }, 400);
  }

  if (await repo.externalIdentities.getByUserId(user.id) !== null) {
    return c.json({
      error: EXTERNAL_PASSKEY_ERROR,
      code: 'external_account' as const,
    }, 403);
  }

  const publicKeyBytes = decodeCanonicalBase64url(passkey.publicKey);
  if (publicKeyBytes === null) {
    throw new Error(`Stored passkey ${passkey.id} has malformed publicKey`);
  }

  let verification: Awaited<ReturnType<typeof verifyAuthenticationResponse>>;
  try {
    verification = await verifyAuthenticationResponse({
      response: response as unknown as AuthenticationResponseJSON,
      expectedChallenge: challenge.challenge,
      expectedOrigin: originState.origin,
      expectedRPID: originState.rpId,
      requireUserVerification: false,
      credential: {
        id: passkey.id,
        publicKey: publicKeyBytes,
        counter: passkey.counter,
        transports: passkey.transports,
      },
    });
  } catch {
    return c.json({
      error: 'Passkey verification failed. Try again.',
      code: 'verification_failed' as const,
    }, 400);
  }

  if (!verification.verified) {
    return c.json({
      error: 'Passkey verification failed. Try again.',
      code: 'verification_failed' as const,
    }, 400);
  }

  await repo.passkeys.recordUse(
    passkey.id,
    verification.authenticationInfo.newCounter,
    verification.authenticationInfo.credentialBackedUp,
    nowIso,
  );

  const [session, userPasskeys] = await Promise.all([
    openSession(user, null),
    repo.passkeys.listByUserId(user.id),
  ]);

  return c.json({
    ...session,
    signal: buildSignalState(originState, user.id, user.username, userPasskeys),
  });
};

// --- Authenticated self-service routes ---

export const listOwnPasskeys = async (c: AuthedContext) => {
  if (!sessionIdFromContext(c)) {
    return c.json({ error: SESSION_REQUIRED_ERROR }, 401);
  }
  const user = userFromContext(c);
  const repo = getRepo();
  const [{ originState }, passkeys] = await Promise.all([
    loadOriginState(),
    repo.passkeys.listByUserId(user.id),
  ]);
  return c.json({
    passkeys: passkeys.map(toPasskeyWire),
    originState,
    signal: buildSignalState(originState, user.id, user.username, passkeys),
  });
};

export const startPasskeyRegistration = async (c: AuthedContext) => {
  c.header('Cache-Control', 'no-store');
  if (!sessionIdFromContext(c)) {
    return c.json({ error: SESSION_REQUIRED_ERROR }, 401);
  }
  const user = userFromContext(c);
  const repo = getRepo();
  if (await repo.externalIdentities.getByUserId(user.id) !== null) {
    return c.json({ error: EXTERNAL_PASSKEY_ERROR }, 400);
  }

  const { siteSettings, originState } = await loadOriginState();
  if (!originState.ready) {
    return c.json({ error: originUnavailableMessage(originState) }, 400);
  }

  const existing = await repo.passkeys.listByUserId(user.id);
  const options = await generateRegistrationOptions({
    rpName: siteSettings.siteName ?? 'Floway',
    rpID: originState.rpId,
    userID: encodePasskeyUserId(user.id),
    userName: user.username,
    userDisplayName: user.username,
    attestationType: 'none',
    excludeCredentials: existing.map(passkey => ({
      id: passkey.id,
      transports: passkey.transports,
    })),
    authenticatorSelection: {
      residentKey: 'required',
      requireResidentKey: true,
      userVerification: 'preferred',
    },
  });

  const challengeId = crypto.randomUUID();
  const now = Date.now();
  await repo.passkeyChallenges.create({
    id: challengeId,
    kind: 'registration',
    userId: user.id,
    challenge: options.challenge,
    rpId: originState.rpId,
    origin: originState.origin,
    createdAt: new Date(now).toISOString(),
    expiresAt: new Date(now + CHALLENGE_TTL_MS).toISOString(),
  });

  return c.json({ challengeId, options });
};

export const finishPasskeyRegistration = async (c: CtxWithJson<typeof passkeyRegisterFinishBody>) => {
  c.header('Cache-Control', 'no-store');
  if (!sessionIdFromContext(c)) {
    return c.json({ error: SESSION_REQUIRED_ERROR }, 401);
  }
  const user = userFromContext(c);
  const repo = getRepo();
  if (await repo.externalIdentities.getByUserId(user.id) !== null) {
    return c.json({ error: EXTERNAL_PASSKEY_ERROR }, 400);
  }

  const { originState } = await loadOriginState();
  if (!originState.ready) {
    return c.json({ error: originUnavailableMessage(originState) }, 400);
  }

  const { challengeId, name, response } = c.req.valid('json');
  const nowIso = new Date().toISOString();
  const challenge = await repo.passkeyChallenges.take(challengeId, 'registration', nowIso);
  if (
    challenge === null
    || challenge.userId !== user.id
    || challenge.rpId !== originState.rpId
    || challenge.origin !== originState.origin
  ) {
    return c.json({ error: 'This passkey registration attempt has expired. Try again.' }, 400);
  }

  let verification: Awaited<ReturnType<typeof verifyRegistrationResponse>>;
  try {
    verification = await verifyRegistrationResponse({
      response: response as unknown as RegistrationResponseJSON,
      expectedChallenge: challenge.challenge,
      expectedOrigin: originState.origin,
      expectedRPID: originState.rpId,
      requireUserVerification: false,
    });
  } catch {
    return c.json({ error: 'Passkey registration verification failed. Try again.' }, 400);
  }

  if (!verification.verified || !verification.registrationInfo) {
    return c.json({ error: 'Passkey registration verification failed. Try again.' }, 400);
  }

  const { credential, credentialDeviceType, credentialBackedUp, aaguid } = verification.registrationInfo;
  if (await repo.passkeys.getById(credential.id) !== null) {
    return c.json({ error: 'This passkey is already registered.' }, 409);
  }

  const trimmedName = name?.trim() ?? '';
  const passkey: Passkey = {
    id: credential.id,
    userId: user.id,
    name: trimmedName === '' ? DEFAULT_PASSKEY_NAME : trimmedName,
    publicKey: encodeBase64url(credential.publicKey),
    counter: credential.counter,
    deviceType: credentialDeviceType,
    backedUp: credentialBackedUp,
    transports: credential.transports ?? [],
    aaguid,
    createdAt: nowIso,
    lastUsedAt: null,
  };
  await repo.passkeys.insert(passkey);

  const userPasskeys = await repo.passkeys.listByUserId(user.id);
  return c.json({
    passkey: toPasskeyWire(passkey),
    signal: buildSignalState(originState, user.id, user.username, userPasskeys),
  }, 201);
};

export const renameOwnPasskey = async (c: CtxWithJson<typeof renamePasskeyBody>) => {
  if (!sessionIdFromContext(c)) {
    return c.json({ error: SESSION_REQUIRED_ERROR }, 401);
  }
  const user = userFromContext(c);
  const id = c.req.param('id')!;
  const { name } = c.req.valid('json');
  const updated = await getRepo().passkeys.rename(id, user.id, name);
  if (updated === null) return c.json({ error: 'Passkey not found' }, 404);
  return c.json({ passkey: toPasskeyWire(updated) });
};

export const deleteOwnPasskey = async (c: AuthedContext) => {
  if (!sessionIdFromContext(c)) {
    return c.json({ error: SESSION_REQUIRED_ERROR }, 401);
  }
  const user = userFromContext(c);
  const id = c.req.param('id')!;
  const repo = getRepo();
  const removed = await repo.passkeys.deleteByIdForUser(id, user.id);
  if (!removed) return c.json({ error: 'Passkey not found' }, 404);
  const [{ originState }, remaining] = await Promise.all([
    loadOriginState(),
    repo.passkeys.listByUserId(user.id),
  ]);
  return c.json({
    ok: true,
    signal: buildSignalState(originState, user.id, user.username, remaining),
  });
};
