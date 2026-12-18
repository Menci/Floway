import type { UpstreamRecord } from '../../api/types';
import { PluginErrorBoundary } from '../../plugins/error-boundary';
import { useUpstreamWebRegistryVersion } from '../../plugins/use-upstream-web-registry';
import { upstreamWebRegistry } from '../../upstreams';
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
  useUpstreamWebRegistryVersion();
  const ConfigSection = upstreamWebRegistry.get(record.kind).ConfigSection;
  const pluginOwner = upstreamWebRegistry.getPluginOwner(record.kind);
  const content = (
    <ConfigSection
      buildPreviewRecord={values => previewRecord(record, values)}
      isPersisted={isPersisted(record)}
      onPatch={onPatch}
      readOnly={readOnly}
      record={record}
    />
  );

  if (pluginOwner === null) return content;

  return (
    <PluginErrorBoundary
      config={record.config}
      key={`${pluginOwner}:${record.kind}:${record.id}`}
      kind={record.kind}
      pluginId={pluginOwner}
      section="config"
    >
      {content}
    </PluginErrorBoundary>
  );
}

export function ApiPathsSection({ readOnly, record }: { readOnly: boolean; record: UpstreamRecord }) {
  useUpstreamWebRegistryVersion();
  const Section = upstreamWebRegistry.get(record.kind).ApiPathsSection;
  if (Section === undefined) return null;
  const pluginOwner = upstreamWebRegistry.getPluginOwner(record.kind);
  const content = <Section readOnly={readOnly} />;

  if (pluginOwner === null) return content;

  return (
    <PluginErrorBoundary
      config={record.config}
      key={`${pluginOwner}:${record.kind}:${record.id}:api-paths`}
      kind={record.kind}
      pluginId={pluginOwner}
      section="apiPaths"
    >
      {content}
    </PluginErrorBoundary>
  );
}
