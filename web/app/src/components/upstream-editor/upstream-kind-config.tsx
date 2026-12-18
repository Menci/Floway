import type { ReactNode } from 'react';

import type { UpstreamRecord } from '../../api/types';
import { useWebPluginClientState } from '../../plugins/client-state';
import { upstreamWebRegistry, useUpstreamWebRegistration } from '../../upstreams';
import { DegradedConfigView } from '../plugins/degraded-upstream';
import { PluginErrorBoundary } from '../plugins/error-boundary';
import { isPersisted, previewRecord } from './data';

const wrapPluginSection = (
  record: UpstreamRecord,
  sectionKey: string,
  pluginSha256: string,
  content: ReactNode,
  configPreview?: unknown,
): ReactNode => {
  const pluginOwner = upstreamWebRegistry.getPluginOwner(record.kind);
  if (pluginOwner === null) return content;

  return (
    <PluginErrorBoundary
      configPreview={configPreview}
      key={`${pluginOwner}:${pluginSha256}:${record.kind}:${record.id}:${sectionKey}`}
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
  const registration = useUpstreamWebRegistration(record.kind) ?? upstreamWebRegistry.get(record.kind);
  const clientState = useWebPluginClientState();
  const pluginOwner = upstreamWebRegistry.getPluginOwner(record.kind);
  const clientEntry = pluginOwner !== null ? clientState.plugins[pluginOwner] : undefined;

  if (record.pluginUnavailable === true && !upstreamWebRegistry.isDegraded(record.kind)) {
    return (
      <DegradedConfigView
        config={record.config}
        diagnostics={clientEntry?.diagnostics ?? []}
        displayName={registration.displayName}
        serverUnavailable
      />
    );
  }

  const ConfigSection = registration.ConfigSection;
  return wrapPluginSection(
    record,
    'config',
    clientEntry?.sha256 ?? '',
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
  const registration = useUpstreamWebRegistration(record.kind) ?? upstreamWebRegistry.get(record.kind);
  const clientState = useWebPluginClientState();
  const Section = registration.ApiPathsSection;
  if (Section === undefined) return null;
  const pluginOwner = upstreamWebRegistry.getPluginOwner(record.kind);
  const pluginSha256 = pluginOwner !== null ? (clientState.plugins[pluginOwner]?.sha256 ?? '') : '';
  return wrapPluginSection(record, 'api-paths', pluginSha256, <Section readOnly={readOnly} />);
}
