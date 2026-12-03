import { isObject } from './facts.ts';

declare const factSpaceBrand: unique symbol;

export interface FactSpaceRef<Rq, Rs, S = object> {
  readonly [factSpaceBrand]: {
    readonly request: (rq: Rq) => Rq;
    readonly response: (rs: Rs) => Rs;
    readonly services: (services: S) => S;
  };
}

export interface SpaceLineage {
  readonly parent: SpaceLineage | undefined;
}

const lineages = new WeakMap<object, SpaceLineage>();

export const createSpaceLineage = (parent?: SpaceLineage): SpaceLineage =>
  Object.freeze({ parent });

export const registerFactSpace = (space: object, lineage: SpaceLineage): void => {
  lineages.set(space, lineage);
};

export const spaceLineageOf = (value: unknown): SpaceLineage | undefined =>
  isObject(value) ? lineages.get(value) : undefined;

export const isFactSpace = (value: unknown): value is FactSpaceRef<unknown, unknown, unknown> =>
  spaceLineageOf(value) !== undefined;

const isAncestorOrSame = (ancestor: SpaceLineage, descendant: SpaceLineage): boolean => {
  let current: SpaceLineage | undefined = descendant;
  while (current !== undefined) {
    if (current === ancestor) return true;
    current = current.parent;
  }
  return false;
};

export const sharesLineage = (left: SpaceLineage, right: SpaceLineage): boolean =>
  isAncestorOrSame(left, right) || isAncestorOrSame(right, left);
