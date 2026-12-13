import { isPersisted, previewRecord } from './data';
import type { UpstreamRecord } from '../../api/types';
import { upstreamWebRegistry } from '../../upstreams';

export function UpstreamKindConfigSection({
  readOnly = false,
  record,
  onPatch,
}: {
  readOnly?: boolean | undefined;
  record: UpstreamRecord;
  onPatch: (patch: { config?: unknown; state?: unknown }, persisted?: boolean) => void;
}) {
  const ConfigSection = upstreamWebRegistry.get(record.kind).ConfigSection;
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
  const Section = upstreamWebRegistry.get(record.kind).ApiPathsSection;
  return Section === undefined ? null : <Section readOnly={readOnly} />;
}
