import { useState } from 'react';

import { weavatarUrl } from './weavatar';
import { IdentityAvatar } from '@floway-dev/web-ui';

// Remember URLs that returned 404 (or failed to load) so remounts and tab
// switches render the initials fallback immediately without repeating doomed
// requests.
const failedAvatarUrls = new Set<string>();

// Identity pictures intentionally use Fluent Web's username-derived palette
// and typography rather than WinUI PersonPicture's neutral appearance.
// https://github.com/microsoft/fluentui/blob/4aa1084999a8c1ac7245724ad6c76210fe80acf6/packages/react-components/react-avatar/library/src/components/Avatar/useAvatar.tsx#L35-L39
export function UserAvatar({ email, size = 24, username }: {
  email?: string | null | undefined;
  size?: 20 | 24 | 32 | undefined;
  username: string;
}) {
  const normalized = email?.trim() ?? '';
  const src = normalized === '' ? undefined : weavatarUrl(normalized, size);
  const [failedUrl, setFailedUrl] = useState<string | null>(null);
  const showImage = src !== undefined && !failedAvatarUrls.has(src) && failedUrl !== src;

  return (
    <IdentityAvatar
      aria-hidden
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
      size={size}
    />
  );
}
