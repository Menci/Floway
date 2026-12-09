import { parseOllamaUpstreamConfig } from '../../../config.ts';
import { ollamaBaseSpace } from '../../space.ts';
import { required } from '@floway-dev/pipeline';

export const parseOllamaConfigStage = ollamaBaseSpace.stage.step({
  name: 'ollama:parse-config',
  request: {
    needs: { upstream: required },
    provides: { 'ollama.config': required },
  },
  execute: async (req, scope) => {
    if (req.upstream.kind !== 'ollama') {
      throw new Error(`Expected ollama upstream record, got ${req.upstream.kind}`);
    }
    return await scope.next({
      ...req,
      'ollama.config': parseOllamaUpstreamConfig(req.upstream.config),
    });
  },
});
