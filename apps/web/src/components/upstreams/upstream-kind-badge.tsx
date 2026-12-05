import { ServerRegular } from '@fluentui/react-icons';
import type { RefCallback } from 'react';
import { Link } from 'react-router';

import azureIconUrl from '../../assets/azure-color.svg?no-inline';
import claudeIconUrl from '../../assets/claude-color.svg?no-inline';
import githubCopilotIconUrl from '../../assets/githubcopilot.svg?no-inline';
import kimiIconUrl from '../../assets/kimi.svg?no-inline';
import ollamaIconUrl from '../../assets/ollama.svg?no-inline';
import openaiIconUrl from '../../assets/openai.svg?no-inline';
import vertexIconUrl from '../../assets/vertexai-color.svg?no-inline';
import { fluentComponents } from '../../fluent';
import { useTranslation } from '../../i18n/translation';
import { hueBadgeTone } from '../../lib/hue';
import { pageNavigation } from '../../lib/page-navigation';
import { useBadgeHue } from '../ui/badge-hue';
import { Chip } from '../ui/chip';
import { MaskedIcon } from '../ui/masked-icon';
import { TruncationTooltip } from '../ui/truncation-tooltip';
import type { UpstreamKind } from '@floway-dev/upstream/browser';

const { Tooltip, makeStyles, mergeClasses } = fluentComponents;

const upstreamKindLabels: Record<UpstreamKind, string> = {
  custom: 'Custom',
  azure: 'Azure',
  vertex: 'Vertex AI',
  copilot: 'Copilot',
  chatgpt: 'ChatGPT',
  'claude-code': 'Claude Code',
  'kimi-code': 'Kimi Code',
  ollama: 'Ollama',
};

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
  // A mask over a background-color disappears under forced colours; opting the
  // mask box out keeps the `currentColor` the chip already resolved.
  // https://drafts.csswg.org/css-color-adjust-1/#forced-colors-properties
  maskedGlyph: {
    '@media (forced-colors: active)': {
      forcedColorAdjust: 'none',
    },
  },
});

export const upstreamKindLabel = (kind: UpstreamKind) => upstreamKindLabels[kind];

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
  upstream: { hue: number; kind: UpstreamKind };
}) {
  const { t } = useTranslation();
  const styles = useStyles();
  const hue = useBadgeHue(hueBadgeTone(upstream.hue));
  const visibleLabel = label ?? t(`upstreams.kinds.${upstream.kind}.label`, upstreamKindLabel(upstream.kind));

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

// `?no-inline` because Vite inlines an asset under 4 KB as a data URI, and an
// unquoted `url(data:image/svg+xml,<svg …>)` is not a valid CSS value — the
// mask-image declaration is dropped and the mask box paints as a solid block.
// https://github.com/vitejs/vite/blob/5e7fe129a4dde4f41934083b25e490059985f4e6/docs/guide/assets.md#explicit-inline-handling
const upstreamKindIconUrls: Record<Exclude<UpstreamKind, 'custom'>, string> = {
  azure: azureIconUrl,
  vertex: vertexIconUrl,
  copilot: githubCopilotIconUrl,
  chatgpt: openaiIconUrl,
  'claude-code': claudeIconUrl,
  'kimi-code': kimiIconUrl,
  ollama: ollamaIconUrl,
};

// Normalize silhouettes with different viewBoxes and optical weights to
// ServerRegular's 16px height inside a 20px box.
const upstreamKindIconMaskSizes: Record<Exclude<UpstreamKind, 'custom'>, string> = {
  azure: '85% 85%',
  // The mark spans its whole 24-unit viewBox height, so 16/20 of the box.
  vertex: '80% 80%',
  copilot: '100% 100%',
  chatgpt: '80% 80%',
  'claude-code': '80% 80%',
  'kimi-code': '85% 85%',
  ollama: '86% 86%',
};

export function UpstreamKindIcon({
  kind,
  className,
}: {
  kind: UpstreamKind;
  className: string;
}) {
  const styles = useStyles();
  const baseClassName = `block flex-none ${className}`;
  if (kind === 'custom') return <ServerRegular className={baseClassName} />;
  return (
    <MaskedIcon
      className={`${className} ${styles.maskedGlyph}`}
      maskSize={upstreamKindIconMaskSizes[kind]}
      url={upstreamKindIconUrls[kind]}
    />
  );
}
