import { gatewayHttpSpaces } from '../../../common/index.ts';
import { alphaSearchRequestSchema } from '../lib/schema.ts';
import { required } from '@floway-dev/pipeline';

export const parseAlphaSearchHttpStage = gatewayHttpSpaces.alphaSearch.stage.step({
  name: 'gateway:alpha-search:parse-http',
  request: {
    needs: {
      'inbound.http.url': required,
      'inbound.http.method': required,
      'inbound.http.body': required,
    },
    consumes: ['inbound.http.url', 'inbound.http.method', 'inbound.http.body'],
    provides: {
      payload: required,
    },
  },
  shortCircuit: {
    'inbound.http.head': required,
    'inbound.http.body': required,
  },
  execute: async (req, scope) => {
    const { 'inbound.http.url': _url, 'inbound.http.method': _method, 'inbound.http.body': rawBody, ...rest } = req;
    const invalid = (message: string) => {
      scope.services.dump?.error('gateway');
      return {
        'inbound.http.head': {
          status: 400,
          headers: [['content-type', 'application/json']] as [string, string][],
        },
        'inbound.http.body': { kind: 'json' as const, value: { error: message } },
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
