import postcss from 'postcss';
import { describe, expect, it } from 'vitest';

import { selectCss } from '../../src/winui/controls/select.css';

const declarationsFor = (selector: string): Map<string, string> => {
  const root = postcss.parse(selectCss);
  const declarations = new Map<string, string>();
  root.walkRules(rule => {
    if (rule.parent !== root || rule.selector.trim() !== selector) return;
    rule.walkDecls(decl => {
      declarations.set(decl.prop, decl.value);
    });
  });
  return declarations;
};

// A surface whose placeholder carries a value rather than a hint restates the
// rest fill through the seam; the pressed and disabled steps are WinUI's own.
describe('WinUI combobox placeholder fill', () => {
  it('reads the rest fill from the seam and keeps the pressed and disabled steps', () => {
    expect(declarationsFor('.fui-Combobox__input.fui-Combobox__input::placeholder').get('color'))
      .toBe('var(--floway-select-placeholder, var(--winui-text-fill-secondary))');
    expect(declarationsFor('.fui-Combobox:active .fui-Combobox__input.fui-Combobox__input:enabled::placeholder').get('color'))
      .toBe('var(--winui-text-fill-tertiary)');
    expect(declarationsFor('.fui-Combobox__input.fui-Combobox__input:disabled::placeholder').get('color'))
      .toBe('var(--winui-text-fill-disabled)');
  });
});
