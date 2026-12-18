import { Suspense } from 'react';

import type { UpstreamRecord } from '../../api/types';
import { useTranslation } from '../../i18n/translation';
import { useRequiredUpstreamWebRegistration } from '../../upstreams';
import { isPersisted, previewRecord } from './data';
import { ContentLoadingScreen } from '@floway-dev/web-ui';

export function UpstreamKindConfigSection({
  readOnly = false,
  record,
  onPatch,
}: {
  readOnly?: boolean | undefined;
  record: UpstreamRecord;
  onPatch: (patch: { config?: unknown; state?: unknown }, persisted?: boolean) => void;
}) {
  const { t } = useTranslation();
  const registration = useRequiredUpstreamWebRegistration(record.kind);
  const ConfigSection = registration.ConfigSection;
  return (
    <Suspense fallback={<ContentLoadingScreen label={t('common.loading')} />}>
      <ConfigSection
        buildPreviewRecord={values => previewRecord(record, values)}
        isPersisted={isPersisted(record)}
        onPatch={onPatch}
        readOnly={readOnly}
        record={record}
      />
    </Suspense>
  );
}

export function ApiPathsSection({ readOnly, record }: { readOnly: boolean; record: UpstreamRecord }) {
  const { t } = useTranslation();
  const registration = useRequiredUpstreamWebRegistration(record.kind);
  const Section = registration.ApiPathsSection;
  return Section === undefined ? null : (
    <Suspense fallback={<ContentLoadingScreen label={t('common.loading')} />}>
      <Section readOnly={readOnly} />
    </Suspense>
  );
}
