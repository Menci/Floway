import type { RefCallback } from 'react';
import { Link } from 'react-router';

import { useTranslation } from '../../i18n/translation';
import { useUpstreamWebRegistration } from '../../upstreams';
import type { UpstreamKind } from '@floway-dev/upstream-shared';
import { UpstreamKindIcon, upstreamKindLabel } from '@floway-dev/upstream-web';
import { hueBadgeTone, pageNavigation } from '@floway-dev/web-lib';
import { Chip, TruncationTooltip, useBadgeHue } from '@floway-dev/web-ui';
import { fluentComponents } from '@floway-dev/web-winui';

const { Tooltip, makeStyles, mergeClasses } = fluentComponents;

const useStyles = makeStyles({
  // 7px outer spacing and a 6px icon-label gap, counting the 1px outline.
  // Fluent's native Tag distributes its icon and label padding asymmetrically.
  // https://github.com/microsoft/fluentui/blob/4aa1084999a8c1ac7245724ad6c76210fe80acf6/packages/react-components/react-tags/library/src/components/Tag/useTagStyles.styles.ts
  badge: {
    display: 'inline-flex',
    columnGap: '6px',
    paddingLeft: '6px',
    paddingRight: '6px',
    '& .fui-Tag__icon': { padding: 0, margin: 0, flexShrink: 0 },
    '& .fui-Tag__primaryText': { paddingLeft: 0, paddingRight: 0 },
  },
});

// WinUI states no per-upstream identity colour, so the badge is ours. Only the
// operator's hue is picked: the wash, the outline and the label all come out of
// the one badge algorithm in ../ui/badge-hue.ts, which solves the label against
// the wash for 4.5:1 rather than it being chosen and then checked.
//
// Given `to`, the badge is the row's own name and opens the record. It carries
// no underline, at rest or under the pointer: the chip is the affordance, and
// ../ui/row-title.tsx already keeps a row's name off the hyperlink treatment.
export function UpstreamBadge({ label, title, to, upstream }: {
  label?: string | undefined;
  title?: string | undefined;
  to?: string | undefined;
  upstream: { hue: number; kind: UpstreamKind | null };
}) {
  const { t } = useTranslation();
  const styles = useStyles();
  const registration = useUpstreamWebRegistration(upstream.kind);
  const hue = useBadgeHue(hueBadgeTone(upstream.hue));
  const visibleLabel = label ?? (upstream.kind === null ? '' : t(`upstreamVendors.${upstream.kind}.kind.label`, registration?.displayName ?? upstreamKindLabel(upstream.kind)));

  const chip = (measureRef?: RefCallback<HTMLElement>) => (
    <Chip
      className={mergeClasses(hue.className, styles.badge)}
      style={hue.style}
      icon={<UpstreamKindIcon kind={upstream.kind} className="h-4 w-4" />}
      textRef={measureRef}
    >
      {visibleLabel}
    </Chip>
  );

  const badge = (measureRef?: RefCallback<HTMLElement>) => to === undefined
    ? chip(measureRef)
    : <Link
        {...pageNavigation}
        className="winui-focus-rect no-underline inline-flex max-w-full min-w-0"
        to={to}
      >
        {chip(measureRef)}
      </Link>;

  // A caller-supplied title describes the badge and says more than the chip
  // shows, so it always stands; the default names the badge with the label it
  // already carries, and is worth a tooltip only where the chip clips it.
  if (title !== undefined) {
    return <Tooltip content={title} relationship="description">{badge()}</Tooltip>;
  }
  return (
    <TruncationTooltip content={visibleLabel} relationship="label">
      {measureRef => badge(measureRef)}
    </TruncationTooltip>
  );
}
