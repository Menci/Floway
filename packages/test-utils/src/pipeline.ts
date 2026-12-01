import { testFetcher } from './mock-fetch.ts';
import { defineFacts, optional, required, type FactSpace } from '@floway-dev/pipeline';
import type { Fetcher, UpstreamServices } from '@floway-dev/upstream';

export const RESPONSE_CANARY_KEY = '__floway_pipeline_response_canary__' as const;

export interface ResponseCanaryFacts {
  readonly [RESPONSE_CANARY_KEY]: symbol;
}

const emptySide = { needs: {}, provides: {}, consumes: [] } as const;
const canarySpace = defineFacts<object, ResponseCanaryFacts>();

export const injectResponseCanary = <T extends object>(
  response: T,
  token: symbol,
): T & ResponseCanaryFacts => ({
  ...response,
  [RESPONSE_CANARY_KEY]: token,
});

export const assertResponseCanary = (
  response: object,
  token: symbol,
): void => {
  const value = Object.hasOwn(response, RESPONSE_CANARY_KEY)
    ? (response as Readonly<Record<string, unknown>>)[RESPONSE_CANARY_KEY]
    : undefined;
  if (!Object.hasOwn(response, RESPONSE_CANARY_KEY) || !Object.is(value, token)) {
    throw new Error(`Expected response to preserve canary key "${RESPONSE_CANARY_KEY}"`);
  }
};

export const createResponseCanary = <Rq extends object, Rs extends object, S extends object = object>(
  base: FactSpace<Rq, Rs, S>,
  description = 'floway-response-canary',
) => {
  const token = Symbol(description);
  const space = base.extend<object, ResponseCanaryFacts, S>();

  const inject = canarySpace.defineStage({
    name: 'canary.inject',
    through: {
      request: emptySide,
      response: { needs: {}, provides: { [RESPONSE_CANARY_KEY]: required<symbol>() }, consumes: [] },
    },
    execute: async (facts, scope) => ({
      ...(await scope.next(facts)),
      [RESPONSE_CANARY_KEY]: token,
    }),
  });

  const strip = canarySpace.defineStage({
    name: 'canary.strip',
    through: {
      request: emptySide,
      response: {
        needs: { [RESPONSE_CANARY_KEY]: optional<symbol>() },
        provides: {},
        consumes: [RESPONSE_CANARY_KEY],
      },
    },
    execute: async (facts, scope) => {
      const response = await scope.next(facts);
      const { [RESPONSE_CANARY_KEY]: value, ...rest } = response;
      if (Object.hasOwn(response, RESPONSE_CANARY_KEY) && !Object.is(value, token)) {
        throw new Error(`Expected response to preserve canary key "${RESPONSE_CANARY_KEY}"`);
      }
      return rest;
    },
  });

  const assert = canarySpace.defineStage({
    name: 'canary.assert',
    through: {
      request: emptySide,
      response: {
        needs: { [RESPONSE_CANARY_KEY]: required<symbol>() },
        provides: {},
        consumes: [RESPONSE_CANARY_KEY],
      },
    },
    execute: async (facts, scope) => {
      const response = await scope.next(facts);
      assertResponseCanary(response, token);
      const { [RESPONSE_CANARY_KEY]: _, ...rest } = response;
      return rest;
    },
  });

  return Object.freeze({ key: RESPONSE_CANARY_KEY, token, space, inject, strip, assert });
};

export const createTestUpstreamServices = (fetcher: Fetcher = testFetcher): UpstreamServices => ({
  fetcher: () => Promise.resolve(fetcher),
});
