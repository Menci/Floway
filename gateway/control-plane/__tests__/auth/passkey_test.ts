import { expect, test } from 'vitest';

import { requestApp, setupAppTest } from '../test-utils/app.ts';
import { encodeBase64url } from '@floway-dev/json-shared';

const ORIGIN = 'https://floway.example.com';
const RP_ID = 'floway.example.com';

const concat = (...arrays: Uint8Array[]): Uint8Array<ArrayBuffer> => {
  const total = arrays.reduce((sum, item) => sum + item.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const item of arrays) {
    out.set(item, offset);
    offset += item.length;
  }
  return out;
};

const sha256 = async (data: Uint8Array<ArrayBuffer>): Promise<Uint8Array<ArrayBuffer>> =>
  new Uint8Array(await crypto.subtle.digest('SHA-256', data));

const cborBytes = (bytes: Uint8Array): Uint8Array => {
  if (bytes.length < 24) return concat(new Uint8Array([0x40 | bytes.length]), bytes);
  if (bytes.length < 256) return concat(new Uint8Array([0x58, bytes.length]), bytes);
  return concat(new Uint8Array([0x59, (bytes.length >> 8) & 0xff, bytes.length & 0xff]), bytes);
};

const cborText = (value: string): Uint8Array => {
  const bytes = new TextEncoder().encode(value);
  return concat(new Uint8Array([0x60 | bytes.length]), bytes);
};

// Minimal CBOR COSE EC2 P-256 public key: { 1: 2, 3: -7, -1: 1, -2: x, -3: y }.
const encodeCoseEc2PublicKey = (x: Uint8Array, y: Uint8Array): Uint8Array => concat(
  new Uint8Array([0xa5]),
  new Uint8Array([0x01, 0x02]), // kty: EC2
  new Uint8Array([0x03, 0x26]), // alg: ES256 (-7)
  new Uint8Array([0x20, 0x01]), // crv: P-256 (1)
  new Uint8Array([0x21]), cborBytes(x),
  new Uint8Array([0x22]), cborBytes(y),
);

const encodeDerInteger = (raw: Uint8Array): Uint8Array => {
  let start = 0;
  while (start < raw.length - 1 && raw[start] === 0) start += 1;
  const trimmed = raw.subarray(start);
  const needsZero = (trimmed[0]! & 0x80) !== 0;
  const body = needsZero ? concat(new Uint8Array([0x00]), trimmed) : trimmed;
  return concat(new Uint8Array([0x02, body.length]), body);
};

const rawEcdsaToDer = (sig: Uint8Array): Uint8Array => {
  const half = sig.length / 2;
  const r = encodeDerInteger(sig.subarray(0, half));
  const s = encodeDerInteger(sig.subarray(half));
  return concat(new Uint8Array([0x30, r.length + s.length]), r, s);
};

const createVirtualAuthenticator = async (options?: { rpId?: string; origin?: string }) => {
  const rpId = options?.rpId ?? RP_ID;
  const origin = options?.origin ?? ORIGIN;
  const keyPair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const jwk = await crypto.subtle.exportKey('jwk', keyPair.publicKey);
  const x = new Uint8Array(Buffer.from(jwk.x!, 'base64url'));
  const y = new Uint8Array(Buffer.from(jwk.y!, 'base64url'));
  const coseKey = encodeCoseEc2PublicKey(x, y);
  const credentialIdBytes = crypto.getRandomValues(new Uint8Array(32));
  const credentialId = encodeBase64url(credentialIdBytes);
  const rpIdHash = await sha256(new TextEncoder().encode(rpId));
  let signCount = 0;

  return {
    credentialId,
    async register(challenge: string, userId: string) {
      const clientDataJSON = new TextEncoder().encode(JSON.stringify({
        type: 'webauthn.create',
        challenge,
        origin,
        crossOrigin: false,
      }));
      const aaguid = new Uint8Array(16);
      const credIdLen = new Uint8Array([(credentialIdBytes.length >> 8) & 0xff, credentialIdBytes.length & 0xff]);
      const flags = new Uint8Array([0x5d]); // UP | UV | BE | BS | AT
      const counter = new Uint8Array(4);
      const authData = concat(rpIdHash, flags, counter, aaguid, credIdLen, credentialIdBytes, coseKey);
      // CBOR map { "fmt": "none", "attStmt": {}, "authData": bstr(authData) }
      const attestationObject = concat(
        new Uint8Array([0xa3]),
        cborText('fmt'), cborText('none'),
        cborText('attStmt'), new Uint8Array([0xa0]),
        cborText('authData'), cborBytes(authData),
      );
      return {
        id: credentialId,
        rawId: credentialId,
        type: 'public-key',
        authenticatorAttachment: 'platform',
        clientExtensionResults: {},
        response: {
          clientDataJSON: encodeBase64url(clientDataJSON),
          attestationObject: encodeBase64url(attestationObject),
          transports: ['internal'],
          userHandle: userId,
        },
      };
    },
    async authenticate(challenge: string, userHandle: string, options?: { incrementCounter?: boolean }) {
      if (options?.incrementCounter) signCount += 1;
      const clientDataJSON = new TextEncoder().encode(JSON.stringify({
        type: 'webauthn.get',
        challenge,
        origin,
        crossOrigin: false,
      }));
      const flags = new Uint8Array([0x1d]); // UP | UV | BE | BS
      const counter = new Uint8Array(4);
      new DataView(counter.buffer).setUint32(0, signCount, false);
      const authData = concat(rpIdHash, flags, counter);
      const clientDataHash = await sha256(clientDataJSON);
      const rawSig = new Uint8Array(await crypto.subtle.sign(
        { name: 'ECDSA', hash: 'SHA-256' },
        keyPair.privateKey,
        concat(authData, clientDataHash),
      ));
      const derSig = rawEcdsaToDer(rawSig);
      return {
        id: credentialId,
        rawId: credentialId,
        type: 'public-key',
        authenticatorAttachment: 'platform',
        clientExtensionResults: {},
        response: {
          clientDataJSON: encodeBase64url(clientDataJSON),
          authenticatorData: encodeBase64url(authData),
          signature: encodeBase64url(derSig),
          userHandle,
        },
      };
    },
  };
};

const setupWithOrigin = async (publicOrigin: string | null = ORIGIN) => {
  const ctx = await setupAppTest();
  await ctx.repo.siteSettings.save({ siteName: 'Floway Test', publicOrigin, offloadLargeRequestFields: null });
  return ctx;
};

test('full passkey registration, discoverable login, single-use replay rejection, rename, and delete', async () => {
  const { adminSession, repo } = await setupWithOrigin();
  const authenticator = await createVirtualAuthenticator();

  const startRegRes = await requestApp('/api/users/me/passkeys/register/start', {
    method: 'POST',
    headers: { 'x-floway-session': adminSession },
  });
  expect(startRegRes.status).toBe(200);
  const startReg = await startRegRes.json() as {
    challengeId: string;
    options: { challenge: string; rp: { id: string; name: string }; user: { id: string; name: string } };
  };
  expect(startReg.options.rp).toEqual({ id: RP_ID, name: 'Floway Test' });

  const attestation = await authenticator.register(startReg.options.challenge, startReg.options.user.id);
  const finishRegRes = await requestApp('/api/users/me/passkeys/register/finish', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-floway-session': adminSession },
    body: JSON.stringify({ challengeId: startReg.challengeId, name: 'MacBook Pro', response: attestation }),
  });
  expect(finishRegRes.status).toBe(201);
  const finishReg = await finishRegRes.json() as {
    passkey: { id: string; name: string; deviceType: string; backedUp: boolean; lastUsedAt: string | null };
    signal: { rpId: string; userId: string; userName: string; allAcceptedCredentialIds: string[] };
  };
  expect(finishReg.passkey).toMatchObject({
    id: authenticator.credentialId,
    name: 'MacBook Pro',
    deviceType: 'multiDevice',
    backedUp: true,
    lastUsedAt: null,
  });
  expect(finishReg.signal).toMatchObject({
    rpId: RP_ID,
    userName: 'admin',
    allAcceptedCredentialIds: [authenticator.credentialId],
  });

  const startLoginRes = await requestApp('/auth/passkey/login/start', { method: 'POST' });
  expect(startLoginRes.status).toBe(200);
  const startLogin = await startLoginRes.json() as { challengeId: string; options: { challenge: string; rpId: string } };
  expect(startLogin.options.rpId).toBe(RP_ID);

  const assertion = await authenticator.authenticate(startLogin.options.challenge, startReg.options.user.id);
  const finishLoginRes = await requestApp('/auth/passkey/login/finish', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ challengeId: startLogin.challengeId, response: assertion }),
  });
  expect(finishLoginRes.status).toBe(200);
  const loginBody = await finishLoginRes.json() as {
    token: string;
    user: { id: number; username: string };
    signal: { rpId: string; allAcceptedCredentialIds: string[] };
  };
  expect(loginBody.token).toMatch(/^[0-9a-f]{64}$/);
  expect(loginBody.user).toMatchObject({ id: 1, username: 'admin' });
  expect(loginBody.signal.allAcceptedCredentialIds).toEqual([authenticator.credentialId]);
  expect((await repo.passkeys.getById(authenticator.credentialId))?.lastUsedAt).not.toBeNull();

  const replayRes = await requestApp('/auth/passkey/login/finish', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ challengeId: startLogin.challengeId, response: assertion }),
  });
  expect(replayRes.status).toBe(400);
  expect(await replayRes.json()).toMatchObject({ code: 'expired' });

  const renameRes = await requestApp(`/api/users/me/passkeys/${encodeURIComponent(authenticator.credentialId)}`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json', 'x-floway-session': adminSession },
    body: JSON.stringify({ name: 'Work Mac' }),
  });
  expect(renameRes.status).toBe(200);
  expect(await renameRes.json()).toMatchObject({ passkey: { name: 'Work Mac' } });

  const deleteRes = await requestApp(`/api/users/me/passkeys/${encodeURIComponent(authenticator.credentialId)}`, {
    method: 'DELETE',
    headers: { 'x-floway-session': adminSession },
  });
  expect(deleteRes.status).toBe(200);
  expect(await deleteRes.json()).toMatchObject({
    ok: true,
    signal: { rpId: RP_ID, allAcceptedCredentialIds: [] },
  });

  const startAfterDelete = await (await requestApp('/auth/passkey/login/start', { method: 'POST' })).json() as {
    challengeId: string;
    options: { challenge: string };
  };
  const staleAssertion = await authenticator.authenticate(startAfterDelete.options.challenge, startReg.options.user.id);
  const staleRes = await requestApp('/auth/passkey/login/finish', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ challengeId: startAfterDelete.challengeId, response: staleAssertion }),
  });
  expect(staleRes.status).toBe(400);
  // `unknown_credential` includes `rpId` for WebAuthn Signal API cleanup.
  expect(await staleRes.json()).toMatchObject({ code: 'unknown_credential', rpId: RP_ID });
});

test('refuses passkey ceremonies when publicOrigin is missing or an IP address, and rejects mismatched origins or malformed responses', async () => {
  const { adminSession, repo } = await setupWithOrigin(null);
  expect((await requestApp('/auth/passkey/login/start', { method: 'POST' })).status).toBe(400);
  expect((await requestApp('/api/users/me/passkeys/register/start', {
    method: 'POST',
    headers: { 'x-floway-session': adminSession },
  })).status).toBe(400);

  await repo.siteSettings.save({ siteName: null, publicOrigin: 'http://127.0.0.1:5174', offloadLargeRequestFields: null });
  const ipBootstrap = await (await requestApp('/api/bootstrap', {})).json() as { passkey: unknown };
  expect(ipBootstrap.passkey).toBeNull();
  const ipRes = await requestApp('/auth/passkey/login/start', { method: 'POST' });
  expect(ipRes.status).toBe(400);

  await repo.siteSettings.save({ siteName: null, publicOrigin: ORIGIN, offloadLargeRequestFields: null });
  const startReg = await (await requestApp('/api/users/me/passkeys/register/start', {
    method: 'POST',
    headers: { 'x-floway-session': adminSession },
  })).json() as { challengeId: string; options: { challenge: string; user: { id: string } } };

  const evilAuth = await createVirtualAuthenticator({ rpId: 'evil.com', origin: 'https://evil.com' });
  const evilAttestation = await evilAuth.register(startReg.options.challenge, startReg.options.user.id);
  const badTransports = await requestApp('/api/users/me/passkeys/register/finish', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-floway-session': adminSession },
    body: JSON.stringify({
      challengeId: startReg.challengeId,
      response: { ...evilAttestation, response: { ...evilAttestation.response, transports: 'internal' } },
    }),
  });
  expect(badTransports.status).toBe(400);

  const evilFinish = await requestApp('/api/users/me/passkeys/register/finish', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-floway-session': adminSession },
    body: JSON.stringify({ challengeId: startReg.challengeId, name: 'Evil', response: evilAttestation }),
  });
  expect(evilFinish.status).toBe(400);
  expect(await repo.passkeys.listByUserId(1)).toEqual([]);

  const badLogin = await requestApp('/auth/passkey/login/finish', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ challengeId: 'unused-challenge', response: {} }),
  });
  expect(badLogin.status).toBe(400);
});

test('SSO users cannot register passkeys and admin DELETE /api/users/:id/passkeys revokes credentials and sessions', async () => {
  const { adminSession, repo } = await setupWithOrigin();
  await repo.restoreUsers({
    mode: 'merge',
    users: [
      { id: 2, username: 'alice', email: null, passwordHash: 'pbkdf2-sha256$600000$YQ==$YQ==', isAdmin: false, createdAt: '2026-01-01T00:00:00.000Z', deletedAt: null },
      { id: 3, username: 'sso-bob', email: null, passwordHash: null, isAdmin: false, createdAt: '2026-01-01T00:00:00.000Z', deletedAt: null },
    ],
    externalIdentities: [{
      issuer: 'https://sso.example.com/',
      subject: 'bob-sub',
      userId: 3,
      providerUsername: 'bob@example.com',
      idTokenClaims: { sub: 'bob-sub' },
      createdAt: '2026-01-01T00:00:00.000Z',
    }],
    passkeys: [{
      id: 'alice-cred-1',
      userId: 2,
      name: 'Alice Key',
      publicKey: 'cHVibGlj',
      counter: 0,
      deviceType: 'multiDevice',
      backedUp: true,
      transports: ['internal'],
      aaguid: '00000000-0000-0000-0000-000000000000',
      createdAt: '2026-01-01T00:00:00.000Z',
      lastUsedAt: null,
    }],
  });

  const ssoSession = (await repo.sessions.create(3, null)).id;
  expect((await requestApp('/api/users/me/passkeys/register/start', {
    method: 'POST',
    headers: { 'x-floway-session': ssoSession },
  })).status).toBe(400);

  expect((await requestApp('/api/users/3/passkeys', {
    method: 'DELETE',
    headers: { 'x-floway-session': adminSession },
  })).status).toBe(400);

  expect((await requestApp('/api/users/9999/passkeys', {
    method: 'DELETE',
    headers: { 'x-floway-session': adminSession },
  })).status).toBe(404);

  const directory = await (await requestApp('/api/user-directory', {
    headers: { 'x-floway-session': adminSession },
  })).json() as { users: Array<{ id: number; passkeyCount: number }> };
  expect(directory.users.find(user => user.id === 2)?.passkeyCount).toBe(1);

  const aliceSession = (await repo.sessions.create(2, null)).id;
  expect((await requestApp('/api/users/2/passkeys', {
    method: 'DELETE',
    headers: { 'x-floway-session': aliceSession },
  })).status).toBe(403);

  const revokeRes = await requestApp('/api/users/2/passkeys', {
    method: 'DELETE',
    headers: { 'x-floway-session': adminSession },
  });
  expect(revokeRes.status).toBe(200);
  expect(await revokeRes.json()).toEqual({ ok: true });
  expect(await repo.passkeys.listByUserId(2)).toEqual([]);
  expect(await repo.sessions.getByIdAndTouch(aliceSession)).toBeNull();
});
