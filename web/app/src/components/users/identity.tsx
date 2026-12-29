import { CloudLink16Regular, PersonPasskey16Regular, PersonRibbon16Regular } from '@fluentui/react-icons';

import { useTranslation } from '../../i18n/translation';
import { UserAvatar } from './avatar';
import { TruncationTooltip } from '@floway-dev/web-ui';
import { Tooltip } from '@floway-dev/web-winui';

export function UserIdentity({ email, isAdmin, passkeyCount = 0, providerUsername, username }: {
  email?: string | null | undefined;
  isAdmin: boolean;
  passkeyCount?: number | undefined;
  providerUsername?: string | undefined;
  username: string;
}) {
  const { t } = useTranslation();
  return <span className="floway-identity">
    <UserAvatar email={email} username={username} />
    <TruncationTooltip content={username} relationship="label">{ref => <span className="floway-identity-name truncate" ref={ref}>{username}</span>}</TruncationTooltip>
    {isAdmin && <Tooltip content={t('directory.users.role.admin')} relationship="label">
      <span aria-label={t('directory.users.role.admin')} className="floway-admin-indicator inline-flex flex-none text-fui-fg2" role="img"><PersonRibbon16Regular aria-hidden style={{ width: 16, height: 16 }} /></span>
    </Tooltip>}
    {providerUsername !== undefined && <Tooltip content={t('directory.users.singleSignOn.description', { username: providerUsername })} relationship="label">
      <span aria-label={t('directory.users.singleSignOn.description', { username: providerUsername })} className="inline-flex flex-none text-fui-fg2" role="img"><CloudLink16Regular aria-hidden style={{ width: 16, height: 16 }} /></span>
    </Tooltip>}
    {passkeyCount > 0 && <Tooltip content={t('directory.users.passkeys.count', { count: passkeyCount })} relationship="label">
      <span aria-label={t('directory.users.passkeys.count', { count: passkeyCount })} className="inline-flex flex-none text-fui-fg2" role="img"><PersonPasskey16Regular aria-hidden style={{ width: 16, height: 16 }} /></span>
    </Tooltip>}
  </span>;
}
