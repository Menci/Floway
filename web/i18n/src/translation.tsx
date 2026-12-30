import type { i18n as I18n } from 'i18next';
import type { ComponentProps, ReactElement } from 'react';
import { Trans as I18nextTrans, useTranslation as useI18nextTranslation } from 'react-i18next';

import type { NumberFormat } from './number-format';

// React consumers reach react-i18next's hooks and component through a typed
// catalog factory derived from their English locale slice. `alwaysFormat` sends
// every interpolation through ./number-format, which throws on a number that
// names no format. That throw happens during render, so a bare `{{seconds}}`
// handed a number takes the whole route down to the error boundary.
// react-i18next types interpolation values as `unknown`, so deriving placeholder
// contracts from the `as const` English strings keeps every string and its call
// site checked at compile time.

export type TransComponents =
  | readonly ReactElement[]
  | { readonly [tagName: string]: ReactElement };

// The locale is a tree of nested objects; a key is the path to a string in it.
// Carrying the string alongside its key is what lets the map below recover it
// without walking the tree a second time.
type Leaf<T, Prefix extends string = ''> = {
  [K in keyof T & string]: T[K] extends string
    ? { key: `${Prefix}${K}`; text: T[K] }
    : Leaf<T[K], `${Prefix}${K}.`>;
}[keyof T & string];

// Flattening the union into one object type up front is what keeps this
// affordable: every later lookup is an indexed access into a resolved map
// rather than re-walking the nested tree at every call site.
export type FlattenCatalog<Translation> = {
  [E in Leaf<Translation> as E extends { key: infer K extends string } ? K : never]: E extends { text: infer V extends string } ? V : never;
};

// i18next resolves `foo` to `foo_one` / `foo_other` from `count`, so the base
// is a key the dashboard may ask for even though no string is stored under it.
// The `other` form is the one every language has, and the parity suite requires
// it, so it is the form the values are read from.
// https://www.unicode.org/reports/tr35/tr35-numbers.html#Language_Plural_Rules
type PluralBase<K> = K extends `${infer Base}_other` ? Base : never;

type PluralKeyOfTexts<Texts extends Record<string, string>> = PluralBase<keyof Texts>;

export type CatalogTranslationKey<
  Texts extends Record<string, string>,
  PluralKey extends string = PluralKeyOfTexts<Texts>,
> = (keyof Texts & string) | PluralKey;

// One entry per `{{…}}` in the string. The scan is left to right: the head
// swallows everything up to the first `{{`, the body runs to the first `}}`,
// and the tail is scanned again.
type Interpolations<S> = S extends `${string}{{${infer Body}}}${infer Rest}`
  ? Interpolation<Body> | Interpolations<Rest>
  : never;

type Interpolation<Body extends string> = Body extends `${infer Name}, ${infer Format}`
  ? { name: Name; value: Format extends NumberFormat ? number : never }
  : { name: Body; value: string };

type ValuesOf<S> = { [E in Interpolations<S> as E['name']]: E['value'] };

type ValuesForTexts<Texts extends Record<string, string>, K> = K extends keyof Texts
  ? ValuesOf<Texts[K]>
  : `${K & string}_other` extends keyof Texts
    ? ValuesOf<Texts[`${K & string}_other`]> & { count: number }
    : never;

// Schema and server messages can carry a key whose type is only `string`. Its
// resource and values are unknowable here, so that genuinely dynamic boundary
// remains permissive. Template-literal keys with an open string segment (such
// as `section.${string}.label`) are accepted when every member of `K` matches
// at least one catalogue entry, with their placeholder contract checked across
// every matching entry. A non-catalogue literal or mismatched template is
// still rejected as a typo.
type IsDynamicKey<K> = string extends K ? true : false;
type AcceptedKey<AllKeys extends string, K extends string> = K extends AllKeys
  ? K
  : IsDynamicKey<K> extends true
    ? K
    : [Extract<AllKeys, K>] extends [never] ? never : K;

type UnionToIntersection<U> = (
  U extends unknown ? (value: U) => void : never
) extends (value: infer I) => void ? I : never;

type MatchedKeys<AllKeys extends string, K> = K extends AllKeys ? K : Extract<AllKeys, K>;

// A template key whose expression is a union of literals or an open segment
// resolves to the matching catalogue keys, and the strings behind them need not
// agree on what they interpolate. A caller cannot correlate two separate
// function arguments, so the values object satisfies every possible member. A
// branch with no placeholders adds an empty object; incompatible requirements
// correctly make the call impossible until the caller narrows the key.
type ValuesArgument<Texts extends Record<string, string>, AllKeys extends string, K> =
  UnionToIntersection<ValuesForTexts<Texts, MatchedKeys<AllKeys, K>>>;
type RequiresValues<Texts extends Record<string, string>, AllKeys extends string, K> =
  keyof ValuesArgument<Texts, AllKeys, K> extends never ? false : true;

// i18next also accepts a plain string second argument as the fallback text for
// a key with no string behind it. It is only offered where the key needs no
// values, since the two cannot be passed together.
type Arguments<Texts extends Record<string, string>, AllKeys extends string, K> = IsDynamicKey<K> extends true
  ? [values?: Record<string, unknown> | string]
  : RequiresValues<Texts, AllKeys, K> extends true
    ? [values: ValuesArgument<Texts, AllKeys, K>]
    : [values?: string];

export interface CatalogTFunction<
  Texts extends Record<string, string>,
  AllKeys extends string = CatalogTranslationKey<Texts>,
> {
  <const K extends string>(key: AcceptedKey<AllKeys, K>, ...values: Arguments<Texts, AllKeys, K>): string;
}

type TransMemberValues<Texts extends Record<string, string>, PluralKey extends string, K> =
  K extends PluralKey
    ? Omit<ValuesForTexts<Texts, K>, 'count'>
    : ValuesForTexts<Texts, K>;
type TransValues<Texts extends Record<string, string>, PluralKey extends string, K> =
  [UnionToIntersection<K extends unknown ? TransMemberValues<Texts, PluralKey, K> : never>] extends [infer V]
    ? keyof V extends never ? { values?: undefined } : { values: V }
    : never;

type TransCount<PluralKey extends string, K> =
  true extends (K extends unknown ? (K extends PluralKey ? true : false) : never)
    ? { count: number }
    : { count?: never };

export type CatalogTransProps<
  Texts extends Record<string, string>,
  K extends string,
  PluralKey extends string = PluralKeyOfTexts<Texts>,
  AllKeys extends string = (keyof Texts & string) | PluralKey,
> = {
  i18nKey: K extends AllKeys ? K : never;
  components?: TransComponents;
} & TransCount<PluralKey, K> & TransValues<Texts, PluralKey, K>;

export interface TypedTranslation<
  Texts extends Record<string, string>,
  PluralKey extends string = PluralKeyOfTexts<Texts>,
  AllKeys extends string = (keyof Texts & string) | PluralKey,
> {
  useTranslation: () => { t: CatalogTFunction<Texts, AllKeys>; i18n: I18n };
  Trans: <const K extends string>(props: CatalogTransProps<Texts, K, PluralKey, AllKeys>) => ReactElement;
}

export const createTypedTranslation = <Texts extends Record<string, string>>(
  ns?: string,
): TypedTranslation<Texts> => {
  // react-i18next types `t` from its own resource declarations, which the
  // dashboard does not register; the two signatures describe the same runtime
  // function and are not assignable in either direction.
  const useTranslation = (): { t: CatalogTFunction<Texts>; i18n: I18n } => {
    const { t, i18n } = useI18nextTranslation(ns);
    return { t: t as unknown as CatalogTFunction<Texts>, i18n };
  };

  const Trans = <const K extends string>(
    props: CatalogTransProps<Texts, K>,
  ): ReactElement => {
    const { t } = useI18nextTranslation(ns);
    return (
      <I18nextTrans
        {...(ns !== undefined ? { ns } : {})}
        t={t}
        {...props as ComponentProps<typeof I18nextTrans>}
      />
    );
  };

  return { useTranslation, Trans } as TypedTranslation<Texts>;
};

export const pluginLocaleNamespace = (pluginId: string): string => `plugin:${pluginId}`;

export type NamespaceTFunction = (
  key: string,
  values?: Record<string, unknown> | string,
) => string;

export const useNamespaceTranslation = (
  ns: string,
): { readonly t: NamespaceTFunction; readonly i18n: I18n } => {
  const { t, i18n } = useI18nextTranslation(ns);
  return { t: t as unknown as NamespaceTFunction, i18n };
};
