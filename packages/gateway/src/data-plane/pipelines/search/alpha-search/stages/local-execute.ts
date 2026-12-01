import {
  executeOperationToText,
  startBatchFetch,
  type WebSearchExecutionSession,
} from '../../../../../tools/web-search/operations.ts';
import { localHttpHead, openaiErrorPayload } from '../../../common/lib/errors.ts';
import { alphaSearchSpace, type AlphaSearchLocalBatch } from '../lib/facts.ts';
import { isCausedBy, type HttpResponseFact } from '@floway-dev/http';
import { required } from '@floway-dev/pipeline';
import { isAbortError, type UpstreamOutcome } from '@floway-dev/upstream';

const MAX_OUTPUT_CODE_UNITS = 16 * 1024 * 1024;
const BLOCK_SEPARATOR = '\n\n';

const { defineStage } = alphaSearchSpace;

const cancelledOutcome = (): {
  readonly http: HttpResponseFact | null;
  readonly outcome: UpstreamOutcome<'alphaSearch'>;
} => ({
  http: null,
  outcome: {
    kind: 'error',
    source: 'local',
    error: openaiErrorPayload('Search request cancelled.'),
  },
});

export const localExecuteAlphaSearch = defineStage({
  name: 'alphaSearch.local-execute',
  request: {
    needs: {
      alphaSearchBatch: required<AlphaSearchLocalBatch>(),
    },
  },
  return: {
    provides: {
      http: required<HttpResponseFact | null>(),
      outcome: required<UpstreamOutcome<'alphaSearch'>>(),
    },
  },
  async execute({ alphaSearchBatch }, scope) {
    const { signal, log, services: { localWebSearch } } = scope;
    if (signal.aborted) return cancelledOutcome();

    const { operations, filters, includeSearchActionSources, responseLength } = alphaSearchBatch;
    const session: WebSearchExecutionSession = {
      ...(responseLength === undefined ? {} : { responseLength }),
      getBackend: () => localWebSearch.getBackend(),
      filters,
      apiKeyId: localWebSearch.apiKeyId,
      pageCache: localWebSearch.pageCache,
      includeSearchActionSources,
      signal,
      log,
      repo: localWebSearch.repo,
    };

    try {
      const batch = await startBatchFetch({ kind: 'ops', ops: [...operations] }, session);
      let outputLength = Math.max(0, operations.length - 1) * BLOCK_SEPARATOR.length;
      const blocks = await Promise.all(operations.map(async operation => {
        const block = await executeOperationToText(operation, session, batch);
        outputLength += block.length;
        if (outputLength > MAX_OUTPUT_CODE_UNITS) {
          throw new RangeError(`Alpha Search output exceeds ${MAX_OUTPUT_CODE_UNITS} UTF-16 code units`);
        }
        return block;
      }));
      return {
        http: localHttpHead(200),
        outcome: {
          kind: 'result',
          result: { encrypted_output: null, output: blocks.join(BLOCK_SEPARATOR) },
        },
      };
    } catch (cause) {
      if (signal.aborted && (isCausedBy(cause, signal.reason) || isAbortError(cause))) {
        return cancelledOutcome();
      }
      throw cause;
    }
  },
});
