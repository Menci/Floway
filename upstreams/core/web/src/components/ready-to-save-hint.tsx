import { useTranslation } from '../translation';
import { upstreamKindLabel } from './upstream-kind-icon';
import type { UpstreamKind } from '@floway-dev/upstream-shared';
import { OutcomeMessageBar } from '@floway-dev/web-ui';

export function ReadyToSaveHint({ kind }: { kind: UpstreamKind }) {
  const { t } = useTranslation();
  return <OutcomeMessageBar intent="info" title={t('upstreamWeb.editor.readyToSave.title')}>
    {t('upstreamWeb.editor.readyToSave.description', { kind: upstreamKindLabel(kind) })}
  </OutcomeMessageBar>;
}
