const REDACTED = '[REDACTED]';
const INSPECT_CUSTOM = Symbol.for('nodejs.util.inspect.custom');

declare const SECRET_BRAND: unique symbol;

export interface Secret<out T> {
  readonly [SECRET_BRAND]: () => T;
  toString(): string;
  toJSON(): string;
  [Symbol.toPrimitive](): string;
}

let readSecretValue!: <T>(value: SecretImpl<T>) => T;
let hasSecretField!: (value: object) => boolean;

class SecretImpl<out T> {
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

export const secret = <T>(value: T): Secret<T> => new SecretImpl(value) as unknown as Secret<T>;

export const isSecret = (value: unknown): value is Secret<unknown> =>
  typeof value === 'object' && value !== null && hasSecretField(value);

export function unwrapSecret<T>(value: Secret<T>): T;
export function unwrapSecret<T>(value: T | Secret<T>): T;
export function unwrapSecret<T>(value: T | Secret<T>): T {
  return isSecret(value) ? readSecretValue(value as unknown as SecretImpl<T>) : value;
}
