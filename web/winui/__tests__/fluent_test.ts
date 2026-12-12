import { beforeEach, describe, expect, it, vi } from 'vitest';

const baseProvider = () => null;
const baseTooltip = () => null;

vi.mock('@fluentui/react-components', () => ({
  FluentProvider: baseProvider,
  Tooltip: baseTooltip,
}));
vi.mock('../src/winui/appearance', () => ({ withWinuiAppearance: <T>(c: T) => c }));
vi.mock('../src/winui/presence', () => ({ withWinuiMotion: <T>(c: T) => c }));
vi.mock('../src/winui/switch-drag', () => ({ withWinuiDrag: <T>(c: T) => c }));
vi.mock('../src/winui/text-trim', () => ({ withTextTrim: <T>(c: T) => c }));
vi.mock('../src/winui/toaster', () => ({ withWinuiToaster: <T>(c: T) => c }));

describe('configureFluentComponents', () => {
  beforeEach(() => {
    vi.resetModules();
  });

  it('returns the base Tooltip component directly when no decorator is registered', async () => {
    const { fluentComponents } = await import('../src/fluent');

    expect(fluentComponents.Tooltip).toBe(baseTooltip);
  });

  it('applies a decorator registered before first read', async () => {
    const { configureFluentComponents, fluentComponents } = await import('../src/fluent');
    const decoratedTooltip = (() => null) as unknown as typeof fluentComponents.Tooltip;
    const decorate = vi.fn((components: typeof fluentComponents) => ({
      ...components,
      Tooltip: decoratedTooltip,
    }));

    configureFluentComponents(decorate);

    expect(fluentComponents.Tooltip).toBe(decoratedTooltip);
    expect(fluentComponents.Tooltip).toBe(decoratedTooltip);
    expect(decorate).toHaveBeenCalledTimes(1);
    expect(decorate.mock.calls[0]?.[0].Tooltip).toBe(baseTooltip);
  });

  it('throws when called after fluentComponents has already been read', async () => {
    const { configureFluentComponents, fluentComponents } = await import('../src/fluent');

    void fluentComponents.Tooltip;

    expect(() => configureFluentComponents(components => components))
      .toThrow(/before fluentComponents is first read/);
  });
});
