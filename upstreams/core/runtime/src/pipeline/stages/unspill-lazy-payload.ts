import type { ProtocolOp, ProtocolOpMap } from '../ops.ts';
import type { UpstreamServices } from '../space.ts';
import {
  defineStep,
  required,
  service,
} from '@floway-dev/pipeline';
import { unspillAllLazyText, type UnspilledText } from '@floway-dev/protocols/common';

// Unspills every `LazyText` value in `req.payload`, updating both `payload` and
// the pure-string `'payload.unspilled'` slot to the same object reference so
// downstream stages receive compile-time string payloads without retaining a
// stale lazy copy.
export const createUnspillPayloadStage = <Op extends ProtocolOp>(_op: Op, name: string) =>
  defineStep({
    name,
    services: service<UpstreamServices>(),
    request: {
      needs: {
        payload: required<ProtocolOpMap[Op]['request']['payload']>(),
      },
      provides: {
        payload: required<ProtocolOpMap[Op]['request']['payload']>(),
        'payload.unspilled': required<UnspilledText<ProtocolOpMap[Op]['request']['payload']>>(),
      },
    },
    execute: async (req, scope) => {
      const unspilled = await unspillAllLazyText(req.payload, scope.services.fileStore);
      return await scope.next({
        ...req,
        payload: unspilled as ProtocolOpMap[Op]['request']['payload'],
        'payload.unspilled': unspilled,
      });
    },
  });
