import { Key24Regular } from '@fluentui/react-icons';
import { useId } from 'react';

// Composes Fluent System Icons' Key24Regular path with the standard 5.5px-radius
// bottom-right Prohibited badge (matching EditProhibited24Regular /
// FolderProhibited24Regular) and a 1px knockout ring (r = 6.5) over the empty
// bottom-right quadrant of the 24x24 grid.
// https://unpkg.com/@fluentui/react-icons@2.0.334/lib/sizedIcons/chunk-23.js
// https://unpkg.com/@fluentui/react-icons@2.0.334/lib/sizedIcons/chunk-28.js
const KEY_24_REGULAR_PATH = 'M18.25 7a1.25 1.25 0 1 1-2.5 0 1.25 1.25 0 0 1 2.5 0ZM15.5 2.05A6.55 6.55 0 0 0 9.06 9.7c.02.1-.02.2-.07.25l-6.24 6.23c-.51.52-.8 1.22-.8 1.95v2.17c0 .97.78 1.75 1.75 1.75h2.5c.97 0 1.75-.78 1.75-1.75v-1.25H9.7c.69 0 1.25-.56 1.25-1.25v-1.75h1.75c.67 0 1.22-.54 1.25-1.2a6.55 6.55 0 0 0 8.1-6.35 6.47 6.47 0 0 0-6.55-6.45ZM10.45 8.6a5.05 5.05 0 0 1 5.05-5.05c2.8 0 5.05 2.18 5.05 4.95a5.05 5.05 0 0 1-7.06 4.61.75.75 0 0 0-1.04.69v.75H10.7c-.7 0-1.25.56-1.25 1.25v1.75H7.7c-.7 0-1.25.56-1.25 1.25v1.5c0 .14-.11.25-.25.25H3.7a.25.25 0 0 1-.25-.25v-2.17c0-.33.13-.65.37-.89l6.23-6.23c.42-.42.58-1 .49-1.57-.06-.3-.1-.58-.1-.84Z';
const PROHIBITED_BADGE_24_REGULAR_PATH = 'M23 17.5a5.5 5.5 0 1 1-11 0 5.5 5.5 0 0 1 11 0Zm-9.5 0c0 .83.26 1.6.7 2.25l5.55-5.56a4 4 0 0 0-6.25 3.3Zm4 4a4 4 0 0 0 3.3-6.25l-5.55 5.56c.64.44 1.42.69 2.25.69Z';

export function KeyProhibited24Icon({
  className,
  size = 24,
}: {
  className?: string | undefined;
  size?: 16 | 24 | undefined;
}) {
  const maskId = `key-prohibited-mask-${useId().replace(/[^a-zA-Z0-9]/g, '')}`;
  return <svg
    aria-hidden
    className={className}
    fill="currentColor"
    height={size}
    viewBox="0 0 24 24"
    width={size}
  >
    <defs>
      <mask id={maskId}>
        <rect fill="white" height="24" width="24" x="0" y="0" />
        <circle cx="17.5" cy="17.5" fill="black" r="6.5" />
      </mask>
    </defs>
    <path d={KEY_24_REGULAR_PATH} mask={`url(#${maskId})`} />
    <path d={PROHIBITED_BADGE_24_REGULAR_PATH} />
  </svg>;
}

export function KeyIcon({
  className,
  enabled,
  size = 24,
}: {
  className?: string | undefined;
  enabled: boolean;
  size?: 16 | 24 | undefined;
}) {
  return enabled
    ? <Key24Regular
        aria-hidden
        {...(className !== undefined ? { className } : {})}
        {...(size !== 24 ? { style: { height: size, width: size } } : {})}
      />
    : <KeyProhibited24Icon className={className} size={size} />;
}
