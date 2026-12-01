import { isObject } from './facts.ts';

declare const factSpaceBrand: unique symbol;

export interface FactSpaceRef<Rq, Rs, S = object> {
  readonly [factSpaceBrand]: {
    readonly request: (rq: Rq) => Rq;
    readonly response: (rs: Rs) => Rs;
    readonly services: (services: S) => S;
  };
}

const spaces = new WeakSet<object>();

export const registerFactSpace = (space: object): void => {
  spaces.add(space);
};

export const isFactSpace = (value: unknown): value is FactSpaceRef<unknown, unknown, unknown> =>
  isObject(value) && spaces.has(value);
