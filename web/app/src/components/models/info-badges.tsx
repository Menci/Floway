import type { ReactNode } from 'react';

import { effectiveUpstreams, modelBadges, type ModelChipBadge, type ModelFact } from './badges';
import type { CatalogIndex } from './catalog-index';
import type { ControlPlaneModel } from '../../api/types';
import { Trans, type TFunction, useTranslation } from '../../i18n/translation';
import { UpstreamBadge } from '../upstreams/upstream-kind-badge';
import type { AliasRuleBadgeField } from '@floway-dev/protocols/common';
import { useLocale } from '@floway-dev/web-i18n';
import { Chip } from '@floway-dev/web-ui';
import { fluentComponents } from '@floway-dev/web-winui';

const { Text } = fluentComponents;

// One step under the 12px caption, so the monospace face does not out-measure
// the proportional text beside it.
const modelValueClassName = 'font-mono mono-size-xs';

// The badge builder gives this field a token count; the surrounding union is
// wide enough to hold the string-valued rules too, so the number is asserted
// rather than stringified — the interpolation has to receive a number to be
// grouped.
const budgetTokens = (value: Extract<ModelChipBadge, { kind: 'rule' }>['value']): number => {
  if (typeof value !== 'number') throw new TypeError(`Reasoning budget badge carries ${typeof value}, not a number.`);
  return value;
};

const ruleBadgeContent = (
  badge: Extract<ModelChipBadge, { kind: 'rule' }>,
  t: TFunction,
): ReactNode => {
  const components = { strong: <strong /> };
  switch (badge.field) {
  case 'reasoning.effort': return <Trans components={components} i18nKey="models.badges.rules.reasoningEffort" values={{ value: String(badge.value) }} />;
  case 'reasoning.budget_tokens': return <Trans components={components} i18nKey="models.badges.rules.reasoningBudget" values={{ value: budgetTokens(badge.value) }} />;
  case 'reasoning.adaptive':
    return badge.value === true
      ? t('models.badges.rules.adaptive')
      : t('models.badges.rules.nonAdaptive');
  case 'reasoning.summary': return <Trans components={components} i18nKey="models.badges.rules.reasoningSummary" values={{ value: String(badge.value) }} />;
  case 'verbosity': return <Trans components={components} i18nKey="models.badges.rules.verbosity" values={{ value: String(badge.value) }} />;
  case 'serviceTier': return <Trans components={components} i18nKey="models.badges.rules.serviceTier" values={{ value: String(badge.value) }} />;
  }
};

const ruleFieldLabel = (field: AliasRuleBadgeField, t: TFunction): string => {
  switch (field) {
  case 'reasoning.effort': return t('models.badges.ruleFieldLabels.effort');
  case 'reasoning.budget_tokens': return t('models.badges.ruleFieldLabels.budget');
  case 'reasoning.adaptive': return t('models.badges.ruleFieldLabels.adaptive');
  case 'reasoning.summary': return t('models.badges.ruleFieldLabels.summary');
  case 'verbosity': return t('models.badges.ruleFieldLabels.verbosity');
  case 'serviceTier': return t('models.badges.ruleFieldLabels.serviceTier');
  }
};

const chipContent = (
  chip: ModelChipBadge,
  t: TFunction,
): ReactNode => {
  const strong = { strong: <strong /> };
  switch (chip.kind) {
  case 'aliasOfPartial':
    return <Trans components={strong} i18nKey="models.badges.aliasOfPartial" values={{ reachable: chip.reachable, total: chip.total }} />;
  case 'selection':
    return <Trans
      components={strong}
      i18nKey="models.badges.selection"
      values={{ selection: t('models.badges.selectionValues.random') }}
    />;
  case 'rule':
    return ruleBadgeContent(chip, t);
  }
};

const factContent = (
  fact: ModelFact,
  t: TFunction,
  locale: string,
): ReactNode => {
  const strong = { strong: <strong /> };
  switch (fact.kind) {
  case 'limit':
    return <Trans
      components={strong}
      i18nKey={`models.badges.${fact.limit}`}
      values={{ value: fact.value }}
    />;
  case 'aliasOfModel':
    return <Trans components={{ model: <strong className={modelValueClassName} /> }} i18nKey="models.badges.aliasOfModel" values={{ target: fact.target }} />;
  case 'aliasOfCount':
    return <Trans components={strong} count={fact.count} i18nKey="models.badges.aliasOfCount" />;
  case 'ruleVaries': {
    const labels = fact.fields.map(field => ruleFieldLabel(field, t));
    const fields = new Intl.ListFormat(locale, { style: 'long', type: 'conjunction' }).format(labels);
    return t('models.badges.variesByTarget', { fields });
  }
  }
};

export function ModelInfoBadges({ cap, catalog, model }: {
  cap: readonly string[] | null;
  catalog: CatalogIndex;
  model: ControlPlaneModel;
}) {
  const { t } = useTranslation();
  const locale = useLocale();
  const upstreams = effectiveUpstreams(model, catalog, cap);
  const { chips, facts } = modelBadges(model, catalog, cap);

  if (upstreams.length === 0 && chips.length === 0 && facts.length === 0) return null;

  return (
    <div className="grid gap-1.5 min-w-0">
      {(upstreams.length > 0 || chips.length > 0) && (
        <div className="flex flex-wrap items-center gap-1.5 min-w-0">
          {upstreams.map(upstream => (
            <UpstreamBadge key={upstream.id} label={upstream.name} upstream={upstream} />
          ))}
          {chips.map(chip => (
            <Chip key={chip.key}>{chipContent(chip, t)}</Chip>
          ))}
        </div>
      )}
      {facts.length > 0 && (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 min-w-0">
          {facts.map(fact => (
            <Text key={fact.key} size={200} className="text-fui-fg2">
              {factContent(fact, t, locale)}
            </Text>
          ))}
        </div>
      )}
    </div>
  );
}
