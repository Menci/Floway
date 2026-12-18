import type { UpstreamRecord } from '../../api/types';
import { useRequiredUpstreamWebRegistration } from '../../upstreams';
import { isPersisted, previewRecord } from './data';

export function UpstreamKindConfigSection({
  readOnly = false,
  record,
  onPatch,
}: {
  readOnly?: boolean | undefined;
  record: UpstreamRecord;
  onPatch: (patch: { config?: unknown; state?: unknown }, persisted?: boolean) => void;
}) {
  const registration = useRequiredUpstreamWebRegistration(record.kind);
  const ConfigSection = registration.ConfigSection;
  return (
    <ConfigSection
      buildPreviewRecord={values => previewRecord(record, values)}
      isPersisted={isPersisted(record)}
      onPatch={onPatch}
      readOnly={readOnly}
      record={record}
    />
  );
}

export function ApiPathsSection({ readOnly, record }: { readOnly: boolean; record: UpstreamRecord }) {
  const registration = useRequiredUpstreamWebRegistration(record.kind);
  const Section = registration.ApiPathsSection;
  return Section === undefined ? null : <Section readOnly={readOnly} />;
}
