import { DeleteRegular, EditRegular, KeyRegular, PersonPasskeyRegular } from '@fluentui/react-icons';

import type { ControlPlaneGroup, ControlPlaneUser } from '../../api/types';
import { useTranslation } from '../../i18n/translation';
import { usePasskeyUiVariantStore } from '../../stores/passkey-ui-variant-store';
import { GroupMemberships } from '../groups/memberships';
import { UserIdentity } from './identity';
import { useLocale } from '@floway-dev/web-i18n';
import { dateTime, shortDate } from '@floway-dev/web-lib';
import {
  ResourceListEmptyState,
  TABLE_ACTIONS_WIDTH,
  TableActions,
  TableActionsHeader,
  TableColumns,
  TooltipIconButton,
  TruncationTooltip,
} from '@floway-dev/web-ui';
import { ScrollArea } from '@floway-dev/web-ui/scroll-area';
import {
  Table,
  TableBody,
  TableCell,
  TableHeader,
  TableHeaderCell,
  TableRow,
  Text,
  Tooltip,
} from '@floway-dev/web-winui';

export const USER_DIRECTORY_TABLE_WIDTHS: (string | null)[] = ['20%', '24%', '140px', null, TABLE_ACTIONS_WIDTH];

export function UsersTable({
  actorId,
  disabled,
  filtered = false,
  onDelete,
  onEdit,
  onRemovePasskeys,
  onResetPassword,
  users,
  groupsByUser,
}: {
  actorId: number;
  disabled: boolean;
  filtered?: boolean | undefined;
  onDelete: (user: ControlPlaneUser) => void;
  onEdit: (user: ControlPlaneUser) => void;
  onRemovePasskeys: (user: ControlPlaneUser) => void;
  onResetPassword: (user: ControlPlaneUser) => void;
  users: ControlPlaneUser[];
  groupsByUser: ReadonlyMap<number, readonly ControlPlaneGroup[]>;
}) {
  const { t } = useTranslation();
  const locale = useLocale();
  const adminVariant = usePasskeyUiVariantStore(state => state.admin);

  if (users.length === 0) {
    return <ResourceListEmptyState>{t(filtered ? 'directory.users.noMatches' : 'directory.users.empty')}</ResourceListEmptyState>;
  }

  return (
    <ScrollArea axes="horizontal" className="min-w-0">
      <Table aria-label={t('directory.users.table.label')} className="min-w-[920px]" style={{ tableLayout: 'auto' }}>
        <TableColumns widths={USER_DIRECTORY_TABLE_WIDTHS} />
        <TableHeader>
          <TableRow>
            <TableHeaderCell>{t('directory.users.table.username')}</TableHeaderCell>
            <TableHeaderCell>{t('directory.users.table.email')}</TableHeaderCell>
            <TableHeaderCell className="whitespace-nowrap">{t('directory.users.table.created')}</TableHeaderCell>
            <TableHeaderCell>{t('directory.users.table.groups')}</TableHeaderCell>
            <TableActionsHeader />
          </TableRow>
        </TableHeader>
        <TableBody>
          {users.map(user => {
            const protectedUser = user.id === 1 || user.id === actorId;
            const providerUsername = user.externalIdentity?.providerUsername;
            const traits = [
              ...(user.isAdmin ? [t('directory.users.role.admin')] : []),
              ...(providerUsername === undefined ? [] : [t('directory.users.singleSignOn.description', { username: providerUsername })]),
              ...(user.passkeyCount > 0 ? [t('directory.users.passkeys.count', { count: user.passkeyCount })] : []),
            ];
            return (
              <TableRow key={user.id}>
                <TableCell className="overflow-x-clip">
                  <button
                    aria-description={traits.length === 0 ? undefined : traits.join(', ')}
                    aria-label={user.username}
                    className="winui-focus-rect floway-identity-action max-w-full"
                    disabled={disabled}
                    onClick={() => onEdit(user)}
                    type="button"
                  >
                    <UserIdentity email={user.email} isAdmin={user.isAdmin} passkeyCount={user.passkeyCount} providerUsername={providerUsername} username={user.username} />
                  </button>
                </TableCell>
                <TableCell className="overflow-x-clip">
                  {user.email !== null ? (
                    <TruncationTooltip content={user.email} relationship="label">
                      {ref => <Text block ref={ref} truncate wrap={false}>{user.email}</Text>}
                    </TruncationTooltip>
                  ) : (
                    <Text className="text-fui-fg3">—</Text>
                  )}
                </TableCell>
                <TableCell className="whitespace-nowrap">
                  <Tooltip content={dateTime(user.createdAt, locale)} relationship="description">
                    <time className="winui-focus-rect floway-control-label whitespace-nowrap" dateTime={user.createdAt} tabIndex={0}>{shortDate(user.createdAt, locale)}</time>
                  </Tooltip>
                </TableCell>
                <TableCell><GroupMemberships groups={groupsByUser.get(user.id)!} /></TableCell>
                <TableCell>
                  <TableActions>
                    {user.externalIdentity === null && adminVariant === 'table-action' && user.passkeyCount > 0 && <TooltipIconButton
                      danger
                      disabled={disabled}
                      icon={<PersonPasskeyRegular />}
                      label={t('directory.users.actions.removePasskeysNamed', { name: user.username })}
                      onClick={() => onRemovePasskeys(user)}
                    />}
                    {user.externalIdentity === null && <TooltipIconButton
                      disabled={disabled}
                      icon={<KeyRegular />}
                      label={t(adminVariant === 'table-action' ? 'directory.users.actions.resetPasswordNamed' : 'directory.users.actions.manageCredentialsNamed', { name: user.username })}
                      onClick={() => onResetPassword(user)}
                    />}
                    <TooltipIconButton
                      disabled={disabled}
                      icon={<EditRegular />}
                      label={t('directory.users.actions.editNamed', { name: user.username })}
                      onClick={() => onEdit(user)}
                    />
                    <TooltipIconButton
                      danger
                      disabled={disabled || protectedUser}
                      icon={<DeleteRegular />}
                      label={t('directory.users.actions.deleteNamed', { name: user.username })}
                      onClick={() => onDelete(user)}
                    />
                  </TableActions>
                </TableCell>
              </TableRow>
            );
          })}
        </TableBody>
      </Table>
    </ScrollArea>
  );
}
