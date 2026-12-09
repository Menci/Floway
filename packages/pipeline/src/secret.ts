const REDACTED = '[REDACTED]';
const INSPECT_CUSTOM = Symbol.for('nodejs.util.inspect.custom');

declare const SECRET_BRAND: unique symbol;

// Explicit type-level secret marker. Secrets are wrapped at credential-minting
// sites and redacted strictly via `isSecret` — never infer secrecy from header
// or field names (false-positive redaction violates exact-fidelity proxying).
// Keep `Secret` in `@floway-dev/pipeline`, never in `@floway-dev/http` or
// `@floway-dev/pipeline-core`.
export interface Secret<out T> {
  readonly [SECRET_BRAND]: () => T;
  toString(): string;
  toJSON(): string;
  [Symbol.toPrimitive](): string;
}

let readSecretValue!: <T>(value: SecretImpl<T>) => T;
let hasSecretField!: (value: object) => boolean;

class SecretImpl<out T> implements Secret<T> {
  declare readonly [SECRET_BRAND]: () => T;
  readonly #value: T;

  static {
    readSecretValue = <T>(instance: SecretImpl<T>): T => instance.#value;
    hasSecretField = (value: object): boolean => #value in value;
  }

  constructor(value: T) {
    this.#value = value;
    Object.freeze(this);
  }

  toString(): string {
    return REDACTED;
  }

  toJSON(): string {
    return REDACTED;
  }

  [Symbol.toPrimitive](): string {
    return REDACTED;
  }

  [INSPECT_CUSTOM](): string {
    return REDACTED;
  }
}

const isSecretImpl = <T = unknown>(value: unknown): value is SecretImpl<T> =>
  typeof value === 'object' && value !== null && hasSecretField(value);

export const secret = <T>(value: T): Secret<T> => new SecretImpl(value);

export const isSecret = (value: unknown): value is Secret<unknown> =>
  isSecretImpl(value);

export function unwrapSecret<T>(value: Secret<T>): T;
export function unwrapSecret<T>(value: T | Secret<T>): T;
export function unwrapSecret(value: unknown): unknown {
  return isSecretImpl(value) ? readSecretValue(value) : value;
}
