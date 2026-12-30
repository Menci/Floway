import postcss from 'postcss';
import { describe, expect, it } from 'vitest';

import { TableCellLayout, Text } from '../../src/fluent';
import { winuiTruncateAttribute, winuiWrapAttribute } from '../../src/winui/appearance';
import { tableCss } from '../../src/winui/controls/table.css';
import { textCss } from '../../src/winui/controls/text.css';
import { renderInApp } from '../testing/render';

const declarationsMatching = (css: string, predicate: (selector: string) => boolean): Map<string, string> => {
  const root = postcss.parse(css);
  const declarations = new Map<string, string>();
  root.walkRules(rule => {
    if (rule.parent !== root) return;
    if (!predicate(rule.selector.replace(/\s+/gu, ' ').trim())) return;
    rule.walkDecls(decl => {
      declarations.set(decl.prop, decl.value);
    });
  });
  return declarations;
};

describe('TableCellLayout and Text inline-only clipping', () => {
  it('stamps data-winui-truncate on TableCellLayout only when truncate is true', () => {
    const view = renderInApp(
      <>
        <TableCellLayout data-testid="plain">Plain</TableCellLayout>
        <TableCellLayout data-testid="truncated" truncate>Truncated</TableCellLayout>
      </>,
    );

    expect(view.getByTestId('plain').hasAttribute(winuiTruncateAttribute)).toBe(false);
    expect(view.getByTestId('truncated').hasAttribute(winuiTruncateAttribute)).toBe(true);
  });

  it('switches truncated TableCellLayout slots to overflow-x: clip and overflow-y: visible with zero-specificity min-width: 0', () => {
    const overflow = declarationsMatching(
      tableCss,
      selector =>
        selector.includes('.fui-TableCellLayout.fui-TableCellLayout[data-winui-truncate]')
        && selector.includes('.fui-TableCellLayout__content')
        && selector.includes('.fui-TableCellLayout__main'),
    );
    expect(overflow.get('overflow-x')).toBe('clip');
    expect(overflow.get('overflow-y')).toBe('visible');

    const minWidth = declarationsMatching(
      tableCss,
      selector => selector.startsWith(':where(') && selector.includes('.fui-TableCellLayout[data-winui-truncate]'),
    );
    expect(minWidth.get('min-width')).toBe('0');
  });

  it('stamps wrap and truncate attributes on Text and routes overflow declarations cleanly', () => {
    const view = renderInApp(
      <>
        <Text data-testid="default">Default</Text>
        <Text data-testid="nowrap" wrap={false}>No wrap</Text>
        <Text data-testid="ellipsis" truncate wrap={false}>Ellipsis</Text>
      </>,
    );

    expect(view.getByTestId('default').hasAttribute(winuiWrapAttribute)).toBe(false);
    expect(view.getByTestId('default').hasAttribute(winuiTruncateAttribute)).toBe(false);
    expect(view.getByTestId('nowrap').getAttribute(winuiWrapAttribute)).toBe('false');
    expect(view.getByTestId('nowrap').hasAttribute(winuiTruncateAttribute)).toBe(false);
    expect(view.getByTestId('ellipsis').getAttribute(winuiWrapAttribute)).toBe('false');
    expect(view.getByTestId('ellipsis').hasAttribute(winuiTruncateAttribute)).toBe(true);

    const nowrapOnly = declarationsMatching(
      textCss,
      selector => selector === ".fui-Text.fui-Text[data-winui-wrap='false']:not([data-winui-truncate])",
    );
    expect(nowrapOnly.get('overflow')).toBe('visible');

    const nowrapTruncate = declarationsMatching(
      textCss,
      selector => selector === ".fui-Text.fui-Text[data-winui-wrap='false'][data-winui-truncate]",
    );
    expect(nowrapTruncate.get('overflow-x')).toBe('clip');
    expect(nowrapTruncate.get('overflow-y')).toBe('visible');

    const nowrapTruncateMinWidth = declarationsMatching(
      textCss,
      selector => selector === ":where(.fui-Text[data-winui-wrap='false'][data-winui-truncate], .truncate)",
    );
    expect(nowrapTruncateMinWidth.get('min-width')).toBe('0');
  });
});
