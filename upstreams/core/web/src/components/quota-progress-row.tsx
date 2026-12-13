import type { ReactNode } from 'react';

import { quotaBarColor } from '../lib/subscription-quota';
import { useTranslation } from '../translation';
import type { QuotaDisplay } from '@floway-dev/protocols/common';
import { clampPercent, percentText } from '@floway-dev/web-lib';
import { fluentComponents } from '@floway-dev/web-winui';

const { ProgressBar, Text } = fluentComponents;

export function QuotaProgressRow({ footer, label, percent, quotaDisplay, right }: {
  footer?: ReactNode | undefined;
  label: ReactNode;
  /** Used percent as the upstream reports it. */
  percent: number;
  quotaDisplay: QuotaDisplay;
  right?: ReactNode | undefined;
}) {
  const { t } = useTranslation();
  const used = clampPercent(percent);
  const shown = used === null ? null : quotaDisplay === 'used' ? used : 100 - used;

  return <div className="grid gap-1">
    <div className="flex items-baseline justify-between gap-3">
      <Text size={200}>{label}</Text>
      <div className="flex items-baseline gap-2">
        <Text size={200} className="text-fui-fg2 tabular-nums">
          {shown === null ? percentText(shown) : t(quotaDisplay === 'used' ? 'upstreamWeb.editor.quotaUsedPercent' : 'upstreamWeb.editor.quotaRemainingPercent', { percent: shown })}
        </Text>
        {right}
      </div>
    </div>
    <ProgressBar color={quotaBarColor(used)} max={100} thickness="large" {...(shown === null ? {} : { value: shown })} />
    {footer}
  </div>;
}
