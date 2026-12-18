import { hexToOklchHue } from '@floway-dev/web-lib';

// Choose a chromatic Avatar color by OKLCH hue, retaining Fluent's light-theme
// `colorPalette*Background2` hex values directly without pulling `webLightTheme`.
// https://github.com/microsoft/fluentui/blob/4aa1084999a8c1ac7245724ad6c76210fe80acf6/packages/react-components/react-avatar/library/src/components/Avatar/useAvatarStyles.styles.ts#L265-L363
// https://github.com/microsoft/fluentui/blob/3e77c7d37f628ab997da534ff1cdd8a71d583eda/packages/tokens/src/themes/light/colorPalette.ts
const palette = [
  ['dark-red', '#d69ca5'],
  ['cranberry', '#eeacb2'],
  ['red', '#f1bbbc'],
  ['pumpkin', '#efc4ad'],
  ['peach', '#ffddb3'],
  ['marigold', '#f9e2ae'],
  ['gold', '#ecdfa5'],
  ['brass', '#e0cea2'],
  ['forest', '#bdd99b'],
  ['seafoam', '#a8f0cd'],
  ['dark-green', '#9ad29a'],
  ['light-teal', '#a6e9ed'],
  ['teal', '#9bd9db'],
  ['steel', '#94c8d4'],
  ['blue', '#a9d3f2'],
  ['royal-blue', '#9abfdc'],
  ['cornflower', '#c8d1fa'],
  ['navy', '#a3b2e8'],
  ['lavender', '#d2ccf8'],
  ['purple', '#c6b1de'],
  ['grape', '#d9a7e0'],
  ['lilac', '#e6bfed'],
  ['pink', '#f7c0e3'],
  ['magenta', '#eca5d1'],
  ['plum', '#d696c0'],
] as const;

const colors = palette.map(([color, hex]) => {
  const hue = hexToOklchHue(hex);
  if (hue === undefined) throw new Error(`Fluent Avatar color ${color} has no hue`);
  return { color, hue };
});

export const avatarColorForHue = (hue: number): typeof colors[number]['color'] => {
  const distance = (candidate: typeof colors[number]) => Math.abs(((hue - candidate.hue + 540) % 360) - 180);
  return colors.reduce((closest, candidate) => distance(candidate) < distance(closest) ? candidate : closest).color;
};
