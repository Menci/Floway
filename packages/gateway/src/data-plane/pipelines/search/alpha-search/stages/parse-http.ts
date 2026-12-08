import { gatewayHttpSpaces } from '../../../common/index.ts';
import { alphaSearchRequestSchema } from '../lib/schema.ts';
import { required } from '@floway-dev/pipeline';

export const parseAlphaSearchHttpStage = gatewayHttpSpaces.alphaSearch.stage.step({
  name: 'gateway:alpha-search:parse-http',
  request: {
    needs: {
      'http.url': required,
      'http.method': required,
      'http.body': required,
    },
    consumes: ['http.url', 'http.method', 'http.body'],
    provides: {
      payload: required,
    },
  },
  shortCircuit: {
    'http.head': required,
    'http.body': required,
  },
  execute: async (req, scope) => {
    const { 'http.url': _url, 'http.method': _method, 'http.body': rawBody, ...rest } = req;
    const invalid = (message: string) => {
      scope.services.dump?.error('gateway');
      return {
        'http.head': {
          status: 400,
          headers: [['content-type', 'application/json']] as [string, string][],
        },
        'http.body': { kind: 'json' as const, value: { error: message } },
      };
    };

    if (rawBody.kind !== 'json') {
      return invalid('Malformed JSON in request body');
    }

    const validated = alphaSearchRequestSchema.safeParse(rawBody.value);
    if (!validated.success) {
      const issue = validated.error.issues[0];
      return invalid(issue?.message ?? 'Invalid input');
    }

    return await scope.next({
      ...rest,
      payload: validated.data,
    });
  },
});
