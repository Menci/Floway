import postcss from 'postcss';
import { describe, expect, it } from 'vitest';

import {
  Badge,
  Button,
  Combobox,
  Dropdown,
  Input,
  Tag,
  Text,
  Textarea,
} from '../src/fluent';
import {
  Body1,
  Caption1,
  Caption2,
  Select,
  Subtitle1,
  Title3,
} from '../src/gallery';
import { monoCss, monoEditorFont, monoTextStyle } from '../src/monospace';
import { MONO_RAMP, MONO_TYPE_STEPS, monoFontSizeVar, monoLineHeightVar } from '../src/monospace-scale';
import { winuiFontAttribute, winuiTextSizeAttribute } from '../src/winui/appearance';
import { winuiCss } from '../src/winui/index';
import { winuiDarkTheme, winuiLightTheme } from '../src/winui/theme';
import { renderInApp } from './testing/render';

const themeTokenValue = (theme: Record<string, string | number>, cssVar: string): number => {
  const key = cssVar.replace(/^--/, '');
  const raw = theme[key];
  if (typeof raw !== 'string') throw new Error(`Missing theme token ${key}`);
  return Number.parseFloat(raw);
};

describe('monospace-minus-1px ramp', () => {
  it('keeps MONO_RAMP exactly 1px below every light and dark theme proportional step with matching line heights', () => {
    for (const step of MONO_TYPE_STEPS) {
      const entry = MONO_RAMP[step];
      for (const theme of [winuiLightTheme, winuiDarkTheme]) {
        const proportionalPx = themeTokenValue(theme as unknown as Record<string, string | number>, entry.baseFontSizeToken);
        const proportionalLineHeightPx = themeTokenValue(theme as unknown as Record<string, string | number>, entry.baseLineHeightToken);
        expect(entry.fontSizePx, `step ${step} font size`).toBe(proportionalPx - 1);
        expect(entry.lineHeightPx, `step ${step} line height`).toBe(proportionalLineHeightPx);
      }
    }
  });

  it('produces paired -1px font declarations from monoTextStyle, monoEditorFont, and monoCss', () => {
    expect(monoTextStyle(200)).toEqual({
      fontFamily: 'var(--fontFamilyMonospace)',
      fontSize: 'var(--floway-font-size-mono-200)',
      lineHeight: 'var(--floway-line-height-mono-200)',
    });

    expect(monoEditorFont(300)).toEqual({
      fontFamily: winuiLightTheme.fontFamilyMonospace,
      fontSize: 13,
      lineHeight: 20,
    });

    expect(monoCss(100)).toContain('font-family: var(--fontFamilyMonospace);');
    expect(monoCss(100)).toContain('font-size: var(--floway-font-size-mono-100);');
    expect(monoCss(100)).toContain('line-height: var(--floway-line-height-mono-100);');
  });

  it('stamps data-winui-text-size and data-winui-font across Fluent typography and sized controls', () => {
    const view = renderInApp(
      <div>
        <Text data-testid="text-default">a</Text>
        <Text data-testid="text-100" size={100}>b</Text>
        <Text data-testid="text-200-mono" font="monospace" size={200}>c</Text>
        <Caption2 data-testid="caption2">d</Caption2>
        <Caption1 data-testid="caption1" className="font-mono">e</Caption1>
        <Body1 data-testid="body1">f</Body1>
        <Subtitle1 data-testid="subtitle1">g</Subtitle1>
        <Title3 data-testid="title3">h</Title3>
        <Input data-testid="input-default" />
        <Input data-testid="input-small" size="small" />
        <Textarea data-testid="textarea-large" size="large" />
        <Select data-testid="select-small" size="small"><option>x</option></Select>
        <Combobox data-testid="combobox-default" />
        <Dropdown data-testid="dropdown-large" size="large" />
        <Button data-testid="button-small" size="small">go</Button>
        <Button data-testid="button-default">go</Button>
        <Button data-testid="button-large" size="large">go</Button>
        <Badge data-testid="badge-small" size="small">1</Badge>
        <Badge data-testid="badge-large" size="large">2</Badge>
        <Tag data-testid="tag-small" size="small">chip</Tag>
        <Tag data-testid="tag-default">chip</Tag>
      </div>,
    );

    const byId = (id: string) => view.getByTestId(id);

    expect(byId('text-default').getAttribute(winuiTextSizeAttribute)).toBe('300');
    expect(byId('text-default').getAttribute(winuiFontAttribute)).toBeNull();
    expect(byId('text-100').getAttribute(winuiTextSizeAttribute)).toBe('100');
    expect(byId('text-200-mono').getAttribute(winuiTextSizeAttribute)).toBe('200');
    expect(byId('text-200-mono').getAttribute(winuiFontAttribute)).toBe('monospace');
    expect(byId('caption2').getAttribute(winuiTextSizeAttribute)).toBe('100');
    expect(byId('caption1').getAttribute(winuiTextSizeAttribute)).toBe('200');
    expect(byId('caption1').className).toContain('font-mono');
    expect(byId('body1').getAttribute(winuiTextSizeAttribute)).toBe('300');
    expect(byId('subtitle1').getAttribute(winuiTextSizeAttribute)).toBe('500');
    expect(byId('title3').getAttribute(winuiTextSizeAttribute)).toBe('600');

    expect(byId('input-default').getAttribute(winuiTextSizeAttribute)).toBe('300');
    expect(byId('input-default').closest('.fui-Input')?.getAttribute(winuiTextSizeAttribute)).toBe('300');
    expect(byId('input-small').getAttribute(winuiTextSizeAttribute)).toBe('200');
    expect(byId('input-small').closest('.fui-Input')?.getAttribute(winuiTextSizeAttribute)).toBe('200');
    expect(byId('textarea-large').getAttribute(winuiTextSizeAttribute)).toBe('400');
    expect(byId('textarea-large').closest('.fui-Textarea')?.getAttribute(winuiTextSizeAttribute)).toBe('400');
    expect(byId('select-small').getAttribute(winuiTextSizeAttribute)).toBe('200');
    expect(byId('select-small').closest('.fui-Select')?.getAttribute(winuiTextSizeAttribute)).toBe('200');
    expect(byId('combobox-default').getAttribute(winuiTextSizeAttribute)).toBe('300');
    expect(byId('combobox-default').closest('.fui-Combobox')?.getAttribute(winuiTextSizeAttribute)).toBe('300');
    expect(byId('dropdown-large').getAttribute(winuiTextSizeAttribute)).toBe('400');
    expect(byId('dropdown-large').closest('.fui-Dropdown')?.getAttribute(winuiTextSizeAttribute)).toBe('400');

    expect(byId('button-small').getAttribute(winuiTextSizeAttribute)).toBe('200');
    expect(byId('button-default').getAttribute(winuiTextSizeAttribute)).toBe('300');
    expect(byId('button-large').getAttribute(winuiTextSizeAttribute)).toBe('400');

    expect(byId('badge-small').getAttribute(winuiTextSizeAttribute)).toBe('100');
    expect(byId('badge-large').getAttribute(winuiTextSizeAttribute)).toBe('200');

    expect(byId('tag-small').getAttribute(winuiTextSizeAttribute)).toBe('200');
    expect(byId('tag-small').querySelector('.fui-Tag__primaryText')?.getAttribute(winuiTextSizeAttribute)).toBe('200');
    expect(byId('tag-small').textContent).toBe('chip');
    expect(byId('tag-default').getAttribute(winuiTextSizeAttribute)).toBe('300');
    expect(byId('tag-default').textContent).toBe('chip');
  });

  it('ships every -1px token, relative calc(1em - 1px) rule, nested inherit guard, and stamped step rule in winuiCss', () => {
    const root = postcss.parse(winuiCss);
    const rootCustomProps = new Map<string, string>();
    const providerCustomProps = new Map<string, string>();
    let hasRelativeCalcRule = false;
    let hasNestedInheritGuard = false;
    const stampedSteps = new Set<number>();

    root.walkRules(rule => {
      if (rule.selector === ':root') {
        rule.walkDecls(decl => {
          if (decl.prop.startsWith('--floway-')) rootCustomProps.set(decl.prop, decl.value);
        });
      }
      if (rule.selector === '.fui-FluentProvider') {
        rule.walkDecls(decl => {
          if (decl.prop.startsWith('--floway-')) providerCustomProps.set(decl.prop, decl.value);
        });
      }

      let fontSize: { value: string; important: boolean } | null = null;
      rule.walkDecls('font-size', decl => {
        fontSize = { value: decl.value.trim(), important: decl.important === true };
      });
      if (!fontSize) return;
      const { value, important } = fontSize as { value: string; important: boolean };

      if (important && value === 'calc(1em - 1px)' && rule.selectors.includes('.font-mono')) {
        hasRelativeCalcRule = true;
      }
      if (important && value === 'inherit' && rule.selectors.some(sel => sel.includes('pre :where(code'))) {
        hasNestedInheritGuard = true;
      }
      for (const step of MONO_TYPE_STEPS) {
        const prefix = `[data-winui-text-size='${step}']`;
        const matchesStep = rule.selectors.some(sel => {
          if (!sel.startsWith(`${prefix}:is(`) || !sel.endsWith(')')) return false;
          const inner = sel.slice(`${prefix}:is(`.length, -1).split(',').map(part => part.trim());
          return inner.includes('.font-mono')
            && inner.includes(`[data-winui-font='monospace']`)
            && inner.includes('code')
            && inner.includes('kbd')
            && inner.includes('pre')
            && inner.includes('samp');
        });
        if (important && value === `var(${monoFontSizeVar(step)})` && matchesStep) {
          stampedSteps.add(step);
        }
      }
    });

    for (const step of MONO_TYPE_STEPS) {
      expect(rootCustomProps.get(monoFontSizeVar(step))).toBe(`${MONO_RAMP[step].fontSizePx}px`);
      expect(rootCustomProps.get(monoLineHeightVar(step))).toBe(`${MONO_RAMP[step].lineHeightPx}px`);
      expect(providerCustomProps.get(monoFontSizeVar(step))).toBe(`calc(var(${MONO_RAMP[step].baseFontSizeToken}) - 1px)`);
      expect(providerCustomProps.get(monoLineHeightVar(step))).toBe(`var(${MONO_RAMP[step].baseLineHeightToken})`);
      expect(stampedSteps.has(step), `missing stamped rule for step ${step}`).toBe(true);
    }
    expect(hasRelativeCalcRule).toBe(true);
    expect(hasNestedInheritGuard).toBe(true);
  });
});
