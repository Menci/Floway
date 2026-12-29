import { useState, type CSSProperties } from 'react';

import { weavatarUrl } from './weavatar';
import { IdentityAvatar } from '@floway-dev/web-ui';
import { makeStyles } from '@floway-dev/web-winui';

// Remember URLs that returned 404 (or failed to load) so remounts and tab
// switches render the initials fallback immediately without repeating doomed
// requests.
const failedAvatarUrls = new Set<string>();

// Fluent's AvatarSize steps skip 22 (16 | 20 | 24); Griffel's mergeClasses
// replaces the size=24 width/height atoms while keeping its 10px initials step.
const useStyles = makeStyles({
  size22: {
    height: '22px',
    width: '22px',
  },
});

const SIZE_22_STYLE = { '--floway-person-picture-size': '22px' } as CSSProperties;

// Identity pictures intentionally use Fluent Web's username-derived palette
// and typography rather than WinUI PersonPicture's neutral appearance.
// https://github.com/microsoft/fluentui/blob/4aa1084999a8c1ac7245724ad6c76210fe80acf6/packages/react-components/react-avatar/library/src/components/Avatar/useAvatar.tsx#L35-L39
export function UserAvatar({ email, size = 24, username }: {
  email?: string | null | undefined;
  size?: 22 | 24 | 32 | undefined;
  username: string;
}) {
  const styles = useStyles();
  const normalized = email?.trim() ?? '';
  const src = normalized === '' ? undefined : weavatarUrl(normalized, size);
  const [failedUrl, setFailedUrl] = useState<string | null>(null);
  const showImage = src !== undefined && !failedAvatarUrls.has(src) && failedUrl !== src;

  return (
    <IdentityAvatar
      aria-hidden
      className={size === 22 ? styles.size22 : undefined}
      color="colorful"
      idForColor={username}
      image={showImage ? {
        decoding: 'async',
        onError: () => {
          failedAvatarUrls.add(src);
          setFailedUrl(src);
        },
        referrerPolicy: 'no-referrer',
        src,
      } : undefined}
      name={username}
      size={size === 22 ? 24 : size}
      style={size === 22 ? SIZE_22_STYLE : undefined}
    />
  );
}
