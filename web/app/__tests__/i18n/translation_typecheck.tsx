import { Trans, type TFunction } from '../../src/i18n/translation';

declare const t: TFunction;

t('ui.cancel');
t('search.unavailable', { id: 'provider-id' });
t('proxies.form.timeoutPlaceholder', { seconds: 30 });
t('models.badges.aliasOfCount', { count: 2 });

declare const dynamicKey: string;
t(dynamicKey, { upstreamValue: true });

declare const upstreamKind: string;
t(`upstreamVendors.${upstreamKind}.kind.label`);
t(`upstreamVendors.${upstreamKind}.kind.label`, 'Fallback');
// @ts-expect-error -- An open template key whose static parts match no catalogue entry is rejected as a typo.
t(`upstreamVendors.${upstreamKind}.kind.labell`);
// @ts-expect-error -- An open template key still rejects values when none of its matching catalogue entries take placeholders.
t(`upstreamVendors.${upstreamKind}.kind.label`, {});

declare const mixedInterpolationKey: 'ui.cancel' | 'apiKeys.delete.message';
t(mixedInterpolationKey, { name: 'key' });

// @ts-expect-error -- A string without placeholders does not accept a values object.
t('ui.cancel', {});
// @ts-expect-error -- A bare placeholder requires its string value.
t('search.unavailable');
// @ts-expect-error -- A bare placeholder cannot receive a number.
t('search.unavailable', { id: 1 });
// @ts-expect-error -- A formatted placeholder requires its number value.
t('proxies.form.timeoutPlaceholder');
// @ts-expect-error -- A numeric format cannot receive a string.
t('proxies.form.timeoutPlaceholder', { seconds: '30' });
// @ts-expect-error -- A plural base requires the count that selects its form.
t('models.badges.aliasOfCount');
// @ts-expect-error -- Plural selection requires a numeric count.
t('models.badges.aliasOfCount', { count: '2' });
// @ts-expect-error -- A literal absent from the catalogue is a typo, not a dynamic key.
t('ui.cacnel');
// @ts-expect-error -- Every member of a union must belong to the catalogue.
t('ui.cancel' as 'ui.cancel' | 'ui.cacnel');
// @ts-expect-error -- Values must satisfy every possible member of a union key.
t(mixedInterpolationKey);

void <Trans i18nKey="apiKeys.delete.message" values={{ name: 'key' }} />;
void <Trans count={2} i18nKey="models.badges.aliasOfCount" />;

// @ts-expect-error -- Trans uses the same string interpolation contract as t.
void <Trans i18nKey="apiKeys.delete.message" values={{ name: 1 }} />;
// @ts-expect-error -- A plural Trans requires the count that selects its form.
void <Trans i18nKey="models.badges.aliasOfCount" />;
// @ts-expect-error -- Trans plural selection requires a numeric count.
void <Trans count="2" i18nKey="models.badges.aliasOfCount" />;
// @ts-expect-error -- The count prop owns plural interpolation; values must not duplicate it.
void <Trans count={2} i18nKey="models.badges.aliasOfCount" values={{ count: 2 }} />;
// @ts-expect-error -- Trans accepts catalogue keys only.
void <Trans i18nKey="ui.cacnel" />;
