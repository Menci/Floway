import { useState, type CSSProperties } from 'react';

import { weavatarUrl } from './weavatar';
import { IdentityAvatar } from '@floway-dev/web-ui';
import { makeStyles } from '@floway-dev/web-winui';

// Remember normalized emails that returned 404 (or failed to load) so remounts,
// tab switches, and different avatar sizes render the initials fallback
// immediately without repeating doomed requests.
const failedAvatarEmails = new Set<string>();

// Fluent's AvatarSize steps skip 22 (16 | 20 | 24) and 92 (72 | 96); Griffel's
// mergeClasses replaces the nearest step's width/height atoms while
// `--floway-person-picture-size` drives the proportional initials font size.
const useStyles = makeStyles({
  size22: {
    height: '22px',
    width: '22px',
  },
  size92: {
    height: '92px',
    width: '92px',
  },
});

const SIZE_22_STYLE = { '--floway-person-picture-size': '22px' } as CSSProperties;
const SIZE_92_STYLE = { '--floway-person-picture-size': '92px' } as CSSProperties;

// Identity pictures use Fluent Web's username-derived palette alongside WinUI
// PersonPicture's proportional initials sizing.
// https://github.com/microsoft/fluentui/blob/4aa1084999a8c1ac7245724ad6c76210fe80acf6/packages/react-components/react-avatar/library/src/components/Avatar/useAvatar.tsx#L35-L39
export function UserAvatar({ email, size = 24, username }: {
  email?: string | null | undefined;
  size?: 22 | 24 | 32 | 92 | undefined;
  username: string;
}) {
  const styles = useStyles();
  const normalized = email?.trim().toLowerCase() ?? '';
  const src = normalized === '' ? undefined : weavatarUrl(normalized, size);
  const [failedEmail, setFailedEmail] = useState<string | null>(null);
  const showImage = src !== undefined && !failedAvatarEmails.has(normalized) && failedEmail !== normalized;
  const fluentSize = size === 22 ? 24 : size === 92 ? 96 : size;
  const customClass = size === 22 ? styles.size22 : size === 92 ? styles.size92 : undefined;
  const customStyle = size === 22 ? SIZE_22_STYLE : size === 92 ? SIZE_92_STYLE : undefined;

  return (
    <IdentityAvatar
      aria-hidden
      className={customClass}
      color="colorful"
      idForColor={username}
      image={showImage ? {
        decoding: 'async',
        onError: () => {
          failedAvatarEmails.add(normalized);
          setFailedEmail(normalized);
        },
        referrerPolicy: 'no-referrer',
        src,
      } : undefined}
      key={src ?? 'initials'}
      name={username}
      size={fluentSize}
      style={customStyle}
    />
  );
}
