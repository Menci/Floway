import type { UpstreamRecord } from '../../api/types';
import { upstreamWebRegistry, useUpstreamWebRegistration } from '../../upstreams';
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
  const registration = useUpstreamWebRegistration(record.kind) ?? upstreamWebRegistry.get(record.kind);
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
  const registration = useUpstreamWebRegistration(record.kind) ?? upstreamWebRegistry.get(record.kind);
  const Section = registration.ApiPathsSection;
  return Section === undefined ? null : <Section readOnly={readOnly} />;
}
