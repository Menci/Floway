import type { MaybeRaw, RawJsonNumber } from '@floway-dev/json-shared';

// Protocol enum values stay open-string so a value introduced upstream after
// the pinned snapshot is forwarded verbatim instead of being narrowed away.
// Discriminators keep their official literals so unions still narrow on them.
// Wire numbers admit `RawJsonNumber` so lossless parsed tokens keep type safety.
type OpenWireDiscriminator = 'type' | 'role';

type OpenWireLiteral<T> = string extends T ? T : T | (string & {});

export type OpenWire<T> =
  T extends RawJsonNumber ? T
    : T extends string ? OpenWireLiteral<T>
    : T extends number ? MaybeRaw<T>
    : T extends readonly (infer Element)[] ? OpenWire<Element>[]
    : T extends object ? { [Key in keyof T]: Key extends OpenWireDiscriminator ? T[Key] : OpenWire<T[Key]> }
    : T;
