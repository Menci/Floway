import { PuzzlePieceRegular, ServerRegular } from '@fluentui/react-icons';
import { useSyncExternalStore } from 'react';

import { upstreamWebRegistry } from '../registration';
import type { UpstreamKind } from '@floway-dev/upstream-shared';
import { MaskedIcon } from '@floway-dev/web-ui';
import { fluentComponents } from '@floway-dev/web-winui';

const { makeStyles } = fluentComponents;

const subscribeRegistry = (listener: () => void): (() => void) => upstreamWebRegistry.subscribe(listener);
const getRegistryVersion = (): number => upstreamWebRegistry.getVersion();

const useStyles = makeStyles({
  // A mask over a background-color disappears under forced colours; opting the
  // mask box out keeps the `currentColor` the chip already resolved.
  // https://drafts.csswg.org/css-color-adjust-1/#forced-colors-properties
  maskedGlyph: {
    '@media (forced-colors: active)': {
      forcedColorAdjust: 'none',
    },
  },
});

export const upstreamKindLabel = (kind: UpstreamKind): string =>
  upstreamWebRegistry.find(kind)?.displayName ?? kind;

export function UpstreamKindIcon({
  kind,
  className,
}: {
  kind: UpstreamKind | null;
  className: string;
}) {
  useSyncExternalStore(subscribeRegistry, getRegistryVersion);
  const styles = useStyles();
  if (kind === null) {
    return <ServerRegular className={`block flex-none ${className}`} />;
  }
  const registration = upstreamWebRegistry.find(kind);
  if (registration === undefined) {
    return <PuzzlePieceRegular className={`block flex-none ${className}`} />;
  }
  const { icon } = registration;
  if (icon.kind === 'component') {
    const IconComponent = icon.Component;
    return <IconComponent className={`block flex-none ${className}`} />;
  }
  return (
    <MaskedIcon
      className={`${className} ${styles.maskedGlyph}`}
      maskSize={icon.maskSize}
      url={icon.url}
    />
  );
}
