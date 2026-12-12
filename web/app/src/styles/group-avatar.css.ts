export const groupAvatarCss = `
/* Group pictures use Fluent's Medium square-Avatar radius, one step above
   the native size-24 Small radius. Their painted surface is inset 2% on every
   edge to balance circular user pictures without scaling the initials.
   https://github.com/microsoft/fluentui/blob/4aa1084999a8c1ac7245724ad6c76210fe80acf6/packages/react-components/react-avatar/library/src/components/Avatar/useAvatarStyles.styles.ts#L119-L122
   https://github.com/microsoft/fluentui/blob/4aa1084999a8c1ac7245724ad6c76210fe80acf6/packages/react-components/react-avatar/library/src/components/Avatar/useAvatarStyles.styles.ts#L513-L519 */
.floway-group-avatar.fui-Avatar {
  border-radius: var(--borderRadiusMedium);
}

.floway-group-avatar .fui-Avatar__initials,
.floway-group-avatar .fui-Avatar__icon {
  inset: 2%;
  width: 96%;
  height: 96%;
}
`;
