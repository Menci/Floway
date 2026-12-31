import { hueForSeriesSlot, OTHER_SERIES_COLOR } from './palette';
import { withUniqueSeriesLegends, type ChartSeries, type SeriesLegendEntry } from './series-legends';

// Caps folded charts at 9 individual series plus neutral Other so a folded
// plot fits within one `SERIES_HUES` pass on the baseline ranking.
const TOP_SERIES_LIMIT = 9;
const MIN_OTHER_SHARE_PERCENT = 1;

// Plot-internal id for the aggregated Other series. Never stored in `hidden` or
// written to the URL; visibility state lives on individual member ids.
export const OTHER_SERIES_ID = '\u0000other';

type OtherSeriesMember = Pick<SeriesLegendEntry, 'id' | 'label' | 'members'>;

export interface ChartSectionOther {
  color: string;
  members: readonly OtherSeriesMember[];
}

export const otherSeriesGroup = (items: readonly OtherSeriesMember[]): ChartSectionOther | undefined =>
  items.length > 0
    ? {
        color: OTHER_SERIES_COLOR,
        members: items.map(({ id, label, members }) => ({ id, label, members })),
      }
    : undefined;

// Assigns palette slots from a metric-independent baseline so switching metrics
// or toggling Other never recolours surviving series.
export const stableSeriesHues = (
  ids: readonly string[],
  baselineWeights: ReadonlyMap<string, number>,
  explicitHues?: ReadonlyMap<string, number>,
): Map<string, number> => {
  const ordered = [...new Set(ids)].sort((left, right) =>
    (baselineWeights.get(right) ?? 0) - (baselineWeights.get(left) ?? 0)
    || left.localeCompare(right));
  return new Map(ordered.map((id, slot) => [id, explicitHues?.get(id) ?? hueForSeriesSlot(slot)]));
};

export const partitionSeriesForOther = <T extends { id: string }>(
  items: readonly T[],
  activeWeights: ReadonlyMap<string, number>,
  foldSmall: boolean,
): { top: T[]; other: T[] } => {
  const weightOf = (id: string) => activeWeights.get(id) ?? 0;
  const ranked = items.toSorted((left, right) => weightOf(right.id) - weightOf(left.id));
  if (!foldSmall) return { top: ranked, other: [] };

  const total = ranked.reduce((sum, item) => sum + weightOf(item.id), 0);
  if (total <= 0) return { top: ranked, other: [] };

  const major: T[] = [];
  const minor: T[] = [];
  for (const item of ranked) {
    const share = (weightOf(item.id) / total) * 100;
    if (major.length < TOP_SERIES_LIMIT && share >= MIN_OTHER_SHARE_PERCENT) major.push(item);
    else minor.push(item);
  }
  // Folding a single minor series into Other would merely rename it.
  if (minor.length < 2) return { top: ranked, other: [] };
  return { top: major, other: minor };
};

// Preserves the input's metric-independent series order for stacking while
// computing baseline-stable hues, active-weight Top-9/Other folding, and an
// optional Other plot entry only when at least one folded member stays visible.
export const foldChartSeries = <T extends { id: string; label: string; members?: readonly string[] | undefined }>({
  items,
  baselineWeights,
  activeWeights = baselineWeights,
  explicitHues,
  foldSmallSeries,
  hidden,
  otherLabel,
  includeEmptyOther = false,
}: {
  items: readonly T[];
  baselineWeights: ReadonlyMap<string, number>;
  activeWeights?: ReadonlyMap<string, number> | undefined;
  explicitHues?: ReadonlyMap<string, number> | undefined;
  foldSmallSeries: boolean;
  hidden: ReadonlySet<string>;
  otherLabel: string;
  includeEmptyOther?: boolean | undefined;
}): {
  entries: ChartSeries[];
  other: ChartSectionOther | undefined;
  otherIds: Set<string>;
  hasVisibleOther: boolean;
} => {
  const hues = stableSeriesHues(items.map(item => item.id), baselineWeights, explicitHues);
  const { top, other: otherItems } = partitionSeriesForOther(items, activeWeights, foldSmallSeries);
  const topIds = new Set(top.map(item => item.id));
  const otherIds = new Set(otherItems.map(item => item.id));
  const hasVisibleOther = otherItems.some(item => !hidden.has(item.id));
  const preservedTop: SeriesLegendEntry[] = items
    .filter(item => topIds.has(item.id))
    .map(item => {
      const hue = hues.get(item.id);
      if (hue === undefined) throw new RangeError(`Series hue is missing for ${item.id}`);
      return { id: item.id, label: item.label, hue, members: item.members };
    });
  const entries = withUniqueSeriesLegends(
    otherItems.length > 0 && (hasVisibleOther || includeEmptyOther)
      ? [...preservedTop, { id: OTHER_SERIES_ID, label: otherLabel, hue: 0, color: OTHER_SERIES_COLOR }]
      : preservedTop,
  );
  return { entries, other: otherSeriesGroup(otherItems), otherIds, hasVisibleOther };
};
