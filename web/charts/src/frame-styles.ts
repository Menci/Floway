import { makeStyles } from '@floway-dev/web-winui';

// Axis labels use Caption, the floor of WinUI's type ramp.
// https://github.com/microsoft/microsoft-ui-xaml/blob/188f602b27cdb47572b28c380e9c087b02e1ccee/controls/dev/CommonStyles/TextBlock_themeresources.xaml#L3
// https://github.com/microsoft/microsoft-ui-xaml/blob/188f602b27cdb47572b28c380e9c087b02e1ccee/controls/dev/CommonStyles/TextBlock_themeresources.xaml#L19-L22
export const chartTickStyle = { fill: 'var(--colorNeutralForeground2)', fontSize: 'var(--fontSizeBase200)', fontWeight: 'var(--fontWeightRegular)' } as const;

// Chart callouts take ToolTipBorderPadding (9,6,9,8 in XAML's LTRB order).
// Their translucent fill and blur keep the chart visible beneath the table.
// https://github.com/microsoft/microsoft-ui-xaml/blob/188f602b27cdb47572b28c380e9c087b02e1ccee/controls/dev/CommonStyles/ToolTip_themeresources.xaml#L50
// https://github.com/microsoft/microsoft-ui-xaml/blob/188f602b27cdb47572b28c380e9c087b02e1ccee/controls/dev/CommonStyles/ToolTip_themeresources.xaml#L76
export const chartCalloutStyle = {
  backdropFilter: 'blur(8px)',
  backgroundColor: 'rgba(var(--winui-acrylic-in-app-fill-default-rgb), 0.86)',
  padding: '6px 9px 8px 9px',
  pointerEvents: 'none',
  width: 'max-content',
  maxWidth: 'none',
} as const;

export const chartCalloutSurfaceStyle = {
  ...chartCalloutStyle,
  border: '1px solid var(--winui-surface-stroke-flyout)',
  borderRadius: 'var(--borderRadiusMedium)',
  boxShadow: 'var(--shadow16)',
} as const;

// Fluent renders the callout of a focused point as an absolutely positioned
// popover inside the chart's own root rather than through a portal, and treats
// the nearest clipping ancestor as the popover's overflow boundary.
export const useChartFrame = makeStyles({
  root: {
    overflow: 'visible',
    // Axis readings are a column of values, and the one an axis ticks into
    // changes width as the range moves; tabular figures keep the labels on
    // their gridlines instead of letting a narrower `1` drift them.
    '& .tick text': {
      fontVariantNumeric: 'tabular-nums',
      fontSize: chartTickStyle.fontSize,
      fontWeight: chartTickStyle.fontWeight,
    },
    // Fluent Charts centres its outermost X ticks on the plot edges; anchoring
    // them inward keeps the labels inside the frame, matching TimeSeriesPlot.
    '& .fui-cart__xAxis .tick:first-of-type text': { textAnchor: 'start' },
    '& .fui-cart__xAxis .tick:last-of-type text': { textAnchor: 'end' },
    // Fluent answers a null custom callout by falling back to its own built-in
    // stack callout rather than by closing the popover. Our callouts are
    // tables, so the absence of one identifies that fallback.
    '& .fui-PopoverSurface:not(:has(table))': { display: 'none' },
    '& .fui-PopoverSurface': {
      ...chartCalloutStyle,
    },
    // The marker of ./point-markers.tsx, over its inline size and opacity, filled
    // with the surface as Fluent fills its own active point.
    // https://github.com/microsoft/fluentui/blob/4aa1084999a8c1ac7245724ad6c76210fe80acf6/packages/charts/react-charts/library/src/components/AreaChart/AreaChart.tsx#L643-L652
    '& circle[data-chart-point-active]': {
      fill: 'var(--colorNeutralBackground1)',
      opacity: '1 !important',
      r: '2px !important',
      strokeWidth: '1.5px !important',
    },
  },
});
