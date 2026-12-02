import { test } from 'vitest';

import { CLAUDE_CLI_VERSION } from '../../../../src/client-profiles/claude-code/headers.ts';
import { injectBillingBlock } from '../../../../src/client-profiles/claude-code/interceptors/inject-billing-block.ts';
import type { AnthropicMessagesBoundaryCtx } from '../../../../src/client-profiles/claude-code/interceptors/types.ts';
import type { AnthropicMessagesPayload, AnthropicMessagesStreamEventEx } from '@floway-dev/protocols/anthropic-messages';
import { assertEquals, stubUpstreamModel } from '@floway-dev/test-utils';
import type { UpstreamStreamResult } from '@floway-dev/upstream';

const okEvents = (): Promise<UpstreamStreamResult<AnthropicMessagesStreamEventEx>> =>
  Promise.resolve({ ok: true, events: (async function* () {})(), modelKey: 'test' });

const invocation = (payload: AnthropicMessagesPayload): AnthropicMessagesBoundaryCtx => ({
  payload,
  model: stubUpstreamModel({ endpoints: { anthropicMessages: {} } }),
  upstreamId: 'up_test',
});

test('drops a single billing block as system[0] with the pinned CLI version and a 3-hex fingerprint', async () => {
  const ctx = invocation({
    model: 'claude-sonnet-4-5-20250929',
    max_tokens: 16,
    messages: [{ role: 'user', content: 'hello world' }],
  });

  await injectBillingBlock(ctx, {}, okEvents);

  const system = ctx.payload.system;
  if (!Array.isArray(system)) throw new Error('expected system to be an array');
  assertEquals(system.length, 1);
  const [block] = system;
  assertEquals(block!.type, 'text');
  const fp = block!.text.match(/cc_version=([\d.]+)\.([0-9a-f]{3});/);
  if (!fp) throw new Error(`expected billing text to embed version.fingerprint, got: ${block!.text}`);
  assertEquals(fp[1], CLAUDE_CLI_VERSION);
  // cch=00000 is a literal in the wire shape, not a client-computed hash.
  assertEquals(block!.text.endsWith('cch=00000;'), true);
  assertEquals(block!.text.startsWith('x-anthropic-billing-header: '), true);
});
