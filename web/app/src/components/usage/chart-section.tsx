import type { ReactNode } from 'react';

import { UsageChart } from './chart';
import type { UsageChartModel } from './types';
import { ChartSection, type ChartSectionOther } from '@floway-dev/web-charts';

export function UsageChartSection({
  actions,
  chart,
  detailsLabel,
  hidden,
  onHiddenChange,
  other,
  title,
  valueFormatter,
}: {
  actions?: ReactNode;
  chart: UsageChartModel;
  detailsLabel: string;
  hidden: Set<string>;
  onHiddenChange: (next: Set<string>) => void;
  other?: ChartSectionOther | undefined;
  title: string;
  valueFormatter: (value: number) => string;
}) {
  return (
    <ChartSection
      actions={actions}
      controlsLabel={detailsLabel}
      entries={chart.entries}
      hidden={hidden}
      onHiddenChange={onHiddenChange}
      other={other}
      title={title}
      weights={chart.weights}
    >
      <UsageChart chart={chart} hidden={hidden} valueFormatter={valueFormatter} />
    </ChartSection>
  );
}
