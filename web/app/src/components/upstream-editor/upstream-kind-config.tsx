import type { ReactNode } from 'react';

import type { UpstreamRecord } from '../../api/types';
import { PluginErrorBoundary } from '../../plugins/error-boundary';
import { upstreamWebRegistry, useUpstreamWebRegistryVersion } from '../../upstreams';
import { isPersisted, previewRecord } from './data';

const wrapPluginSection = (
  record: UpstreamRecord,
  sectionKey: string,
  content: ReactNode,
  configPreview?: unknown,
): ReactNode => {
  const pluginOwner = upstreamWebRegistry.getPluginOwner(record.kind);
  if (pluginOwner === null) return content;

  return (
    <PluginErrorBoundary
      configPreview={configPreview}
      key={`${pluginOwner}:${record.kind}:${record.id}:${sectionKey}`}
      kind={record.kind}
      pluginId={pluginOwner}
    >
      {content}
    </PluginErrorBoundary>
  );
};

export function UpstreamKindConfigSection({
  readOnly = false,
  record,
  onPatch,
}: {
  readOnly?: boolean | undefined;
  record: UpstreamRecord;
  onPatch: (patch: { config?: unknown; state?: unknown }, persisted?: boolean) => void;
}) {
  useUpstreamWebRegistryVersion();
  const ConfigSection = upstreamWebRegistry.get(record.kind).ConfigSection;
  return wrapPluginSection(
    record,
    'config',
    <ConfigSection
      buildPreviewRecord={values => previewRecord(record, values)}
      isPersisted={isPersisted(record)}
      onPatch={onPatch}
      readOnly={readOnly}
      record={record}
    />,
    record.config,
  );
}

export function ApiPathsSection({ readOnly, record }: { readOnly: boolean; record: UpstreamRecord }) {
  useUpstreamWebRegistryVersion();
  const Section = upstreamWebRegistry.get(record.kind).ApiPathsSection;
  if (Section === undefined) return null;
  return wrapPluginSection(record, 'api-paths', <Section readOnly={readOnly} />);
}
