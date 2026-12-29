import postcss from 'postcss';
import type { CSSProperties } from 'react';
import { describe, expect, it } from 'vitest';

import { Avatar } from '../../src/fluent';
import { avatarCss } from '../../src/winui/controls/avatar.css';
import { renderInApp } from '../testing/render';

const rulesDeclaring = (css: string, prop: string): Array<{ selector: string; value: string }> => {
  const root = postcss.parse(css);
  const matches: Array<{ selector: string; value: string }> = [];
  root.walkRules(rule => {
    if (rule.parent !== root) return;
    rule.walkDecls(prop, decl => {
      matches.push({
        selector: rule.selector.replace(/\s+/gu, ' ').trim(),
        value: decl.value,
      });
    });
  });
  return matches;
};

describe('Avatar initials scaling', () => {
  it('scales initials proportionally from --floway-person-picture-size for neutral, colorful, and named-color avatars', () => {
    const initialsRules = rulesDeclaring(avatarCss, 'font-size').filter(rule => rule.selector.includes('.fui-Avatar__initials'));
    expect(initialsRules).toEqual([
      {
        selector: '.fui-Avatar .fui-Avatar__initials.fui-Avatar__initials',
        value: 'max(1px, calc(var(--floway-person-picture-size) * 0.42))',
      },
    ]);
    const initialsSelector = initialsRules[0]!.selector;

    const neutralColorRules = rulesDeclaring(avatarCss, 'background-color').filter(rule => rule.selector.includes('.fui-Avatar__initials'));
    expect(neutralColorRules).toHaveLength(1);
    const neutralColorSelector = neutralColorRules[0]!.selector;

    const customSizeStyle = { '--floway-person-picture-size': '92px' } as CSSProperties;
    const view = renderInApp(
      <>
        <Avatar data-testid="neutral" name="Alice" size={96} />
        <Avatar color="colorful" data-testid="colorful" name="Alice" size={96} style={customSizeStyle} />
        <Avatar color="blue" data-testid="named" name="Alice" size={24} />
      </>,
    );

    const neutral = view.getByTestId('neutral');
    const colorful = view.getByTestId('colorful');
    const named = view.getByTestId('named');

    expect(neutral.style.getPropertyValue('--floway-person-picture-size')).toBe('96px');
    expect(colorful.style.getPropertyValue('--floway-person-picture-size')).toBe('92px');
    expect(named.style.getPropertyValue('--floway-person-picture-size')).toBe('24px');

    const neutralInitials = neutral.querySelector<HTMLElement>('.fui-Avatar__initials')!;
    const colorfulInitials = colorful.querySelector<HTMLElement>('.fui-Avatar__initials')!;
    const namedInitials = named.querySelector<HTMLElement>('.fui-Avatar__initials')!;

    expect(neutralInitials.matches(initialsSelector)).toBe(true);
    expect(colorfulInitials.matches(initialsSelector)).toBe(true);
    expect(namedInitials.matches(initialsSelector)).toBe(true);

    expect(neutralInitials.matches(neutralColorSelector)).toBe(true);
    expect(colorfulInitials.matches(neutralColorSelector)).toBe(false);
    expect(namedInitials.matches(neutralColorSelector)).toBe(false);
  });
});
