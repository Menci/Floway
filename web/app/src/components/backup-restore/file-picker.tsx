import type { DragEventHandler, ReactNode } from 'react';

import { TIGHT_STACK_CLASS } from '@floway-dev/web-ui';
import { fluentComponents } from '@floway-dev/web-winui';

const { Text, makeStyles, mergeClasses } = fluentComponents;

// Full-bleed interactive secondary dropzone band seated directly inside an
// OperationSurface: shares the secondary card fill and 1px top card stroke
// with no nested inner border box, and takes SubtleButtonStyle's pointer wash.
// WinUI wires brush transitions only while UISettings.AnimationsEnabled is on,
// stated here as prefers-reduced-motion.
// https://github.com/microsoft/microsoft-ui-xaml/blob/188f602b27cdb47572b28c380e9c087b02e1ccee/controls/dev/Expander/Expander_themeresources.xaml#L25-L26
// https://github.com/CommunityToolkit/Windows/blob/c076d3dd722e43204ffbeb16057090f8498c8166/components/SettingsControls/src/SettingsExpander/SettingsExpander.xaml#L17
// https://github.com/microsoft/microsoft-ui-xaml/blob/188f602b27cdb47572b28c380e9c087b02e1ccee/controls/dev/CommonStyles/Button_themeresources.xaml#L297-L303
// https://github.com/microsoft/microsoft-ui-xaml/blob/188f602b27cdb47572b28c380e9c087b02e1ccee/controls/dev/CommonStyles/Button_themeresources.xaml#L17-L28
// https://github.com/microsoft/microsoft-ui-xaml/blob/188f602b27cdb47572b28c380e9c087b02e1ccee/dxaml/xcp/core/core/elements/panel.cpp#L68-L76
const useStyles = makeStyles({
  picker: {
    alignItems: 'center',
    appearance: 'none',
    backgroundColor: 'var(--winui-card-background-fill-secondary)',
    borderBottomStyle: 'none',
    borderBottomWidth: 0,
    borderLeftStyle: 'none',
    borderLeftWidth: 0,
    borderRadius: 0,
    borderRightStyle: 'none',
    borderRightWidth: 0,
    borderTopColor: 'var(--winui-card-stroke-default)',
    borderTopStyle: 'solid',
    borderTopWidth: '1px',
    boxSizing: 'border-box',
    color: 'var(--winui-text-fill-primary)',
    cursor: 'pointer',
    display: 'flex',
    flexDirection: 'column',
    font: 'inherit',
    gap: '8px',
    justifyContent: 'center',
    minHeight: '108px',
    padding: '16px',
    textAlign: 'center',
    transitionDuration: 'var(--winui-control-faster-animation-duration)',
    transitionProperty: 'background-color, color',
    transitionTimingFunction: 'var(--winui-control-fast-out-slow-in-easing)',
    width: '100%',
    '@media (prefers-reduced-motion: reduce)': { transitionDuration: '0.01ms' },
    ':hover': { backgroundColor: 'var(--winui-subtle-fill-secondary)' },
    ':active': {
      backgroundColor: 'var(--winui-subtle-fill-tertiary)',
      color: 'var(--winui-text-fill-secondary)',
    },
  },
  // During a drag the user agent matches :hover on nothing at all, so the
  // accepting state has to assert the wash the pointer would have drawn.
  // https://html.spec.whatwg.org/multipage/dnd.html#drag-and-drop-processing-model
  accepting: { backgroundColor: 'var(--winui-subtle-fill-secondary)' },
});

export interface FileDropHandlers {
  onDragLeave: DragEventHandler;
  onDragOver: DragEventHandler;
  onDrop: DragEventHandler;
}

export function BackupFilePicker({ accepting, drop, glyph, onClick, prompt }: {
  accepting: boolean;
  drop?: FileDropHandlers | undefined;
  glyph: ReactNode;
  onClick: () => void;
  prompt: string;
}) {
  const styles = useStyles();
  return <button
    className={mergeClasses('winui-focus-rect', styles.picker, accepting && styles.accepting)}
    onClick={onClick}
    type="button"
    {...drop}
  >
    {glyph}
    <Text>{prompt}</Text>
  </button>;
}

export function BackupFileSummary({ action, exportedAt, name }: {
  action: ReactNode;
  exportedAt?: string | undefined;
  name: string;
}) {
  return <div className="flex items-center gap-3 flex-wrap min-w-0">
    <div className="min-w-0 flex-1 grid">
      <Text block>{name}</Text>
      {exportedAt !== undefined && <Text block size={200} className="text-fui-fg2 tabular-nums">{exportedAt}</Text>}
    </div>
    {action}
  </div>;
}

// Windows ships no stat or readout control, so the two type steps are the ones
// the Gallery's own tiles pair: body strong over caption in the secondary fill.
// The figure is not enlarged beyond that.
// https://github.com/microsoft/WinUI-Gallery/blob/f4dc3eb367f4bcecac1793829d9a221e924e5bfb/WinUIGallery/Controls/HomePage/Tile.xaml#L69-L82
// https://github.com/microsoft/microsoft-ui-xaml/blob/188f602b27cdb47572b28c380e9c087b02e1ccee/controls/dev/CommonStyles/TextBlock_themeresources.xaml#L19-L26
//
// Name above figure is the order the Gallery's properties pane reads a value
// out in; the strong step lands on the figure because that is what is read.
// https://github.com/microsoft/WinUI-Gallery/blob/f4dc3eb367f4bcecac1793829d9a221e924e5bfb/WinUIGallery/Samples/Iconography/IconographyPage.xaml#L131-L231
//
// Eight between one readout and the next: the step Windows names for the space
// between two controls.
// https://github.com/microsoft/WinUI-Gallery/blob/f4dc3eb367f4bcecac1793829d9a221e924e5bfb/WinUIGallery/Samples/Spacing/SpacingPage.xaml#L137-L180
// https://github.com/microsoft/WinUI-Gallery/blob/f4dc3eb367f4bcecac1793829d9a221e924e5bfb/WinUIGallery/Samples/Iconography/IconographyPage.xaml#L124-L127
//
// Every entity is listed, zeros included: Windows clears a badge at zero, but
// that is a rule about un-actioned notifications, and a readout of what a file
// holds has to be able to answer that it holds none of something.
// https://learn.microsoft.com/en-us/windows/apps/develop/notifications/badges
export function BackupFileStats({ items }: {
  items: { key: string; label: string; value: string }[];
}) {
  return <dl className="m-0 py-1 grid gap-2 grid-cols-4 max-[560px]:grid-cols-2">
    {items.map(item => <div className={mergeClasses(TIGHT_STACK_CLASS, 'min-w-0')} key={item.key}>
      <dt><Text size={200} className="text-fui-fg2">{item.label}</Text></dt>
      <dd className="m-0"><Text size={300} weight="semibold" className="tabular-nums">{item.value}</Text></dd>
    </div>)}
  </dl>;
}
