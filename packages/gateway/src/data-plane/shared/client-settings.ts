import type { GatewayCtx } from './gateway-ctx.ts';
import {
  isEarlyStreamResponseEnabled,
  type StreamingHttpProtocol,
} from '@floway-dev/protocols/common';

export const shouldEarlyRespondStream = (
  ctx: GatewayCtx,
  protocol: StreamingHttpProtocol,
): boolean => ctx.wantsStream && isEarlyStreamResponseEnabled(ctx.clientSettings, protocol);
