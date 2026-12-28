import { PersonRibbon16Regular } from '@fluentui/react-icons';

import { useTranslation } from '../../i18n/translation';
import { UserAvatar } from './avatar';
import { TruncationTooltip } from '@floway-dev/web-ui';
import { Tooltip } from '@floway-dev/web-winui';

export function UserIdentity({ isAdmin, username }: { isAdmin: boolean; username: string }) {
  const { t } = useTranslation();
  return <span className="floway-identity">
    <UserAvatar username={username} />
    <TruncationTooltip content={username} relationship="label">{ref => <span className="floway-identity-name min-w-0 overflow-x-clip overflow-y-visible text-ellipsis whitespace-nowrap" ref={ref}>{username}</span>}</TruncationTooltip>
    {isAdmin && <Tooltip content={t('directory.users.role.admin')} relationship="label">
      <span aria-label={t('directory.users.role.admin')} className="floway-admin-indicator inline-flex flex-none text-fui-fg2" role="img"><PersonRibbon16Regular aria-hidden style={{ width: 16, height: 16 }} /></span>
    </Tooltip>}
  </span>;
}
