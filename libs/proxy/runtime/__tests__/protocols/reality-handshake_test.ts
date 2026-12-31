import { expect, it, vi } from 'vitest';

import { runRealityHandshake } from '../test-utils/reality-peer.ts';

it.each(['coalesced', 'split'] as const)('REALITY rejects an ECDSA leaf before sending Finished with %s records', async delivery => {
  const { result, server } = await runRealityHandshake('ECDSA', delivery);
  await expect(result).rejects.toMatchObject({
    name: 'ProxyDialError',
    stage: 'proxy-handshake',
    message: expect.stringContaining('leaf cert is not Ed25519'),
    cause: expect.objectContaining({ message: expect.stringContaining('Ed25519 SPKI') }),
  });
  expect(server.peekWritten()).toHaveLength(0);
});

it('REALITY rejects an Ed25519 leaf without the connection authentication tag', async () => {
  const { result, server } = await runRealityHandshake('Ed25519', 'coalesced');
  await expect(result).rejects.toMatchObject({
    name: 'ProxyDialError',
    stage: 'proxy-handshake',
    message: expect.stringContaining('HMAC-SHA512'),
  });
  expect(server.peekWritten()).toHaveLength(0);
});

it('REALITY completes authenticated TLS and sends a VLESS request to the peer', async () => {
  const verify = vi.spyOn(crypto.subtle, 'verify');
  try {
    const { request, uuid } = await runRealityHandshake('REALITY', 'coalesced');
    expect(verify).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'Ed25519' }), expect.anything(), expect.anything(), expect.anything(),
    );
    const host = Buffer.from('upstream.example');
    expect(request).toEqual(Buffer.concat([
      Buffer.of(0),
      Buffer.from(uuid.replaceAll('-', ''), 'hex'),
      Buffer.of(0, 1, 0x01, 0xbb, 2, host.length),
      host,
    ]));
  } finally {
    verify.mockRestore();
  }
});
