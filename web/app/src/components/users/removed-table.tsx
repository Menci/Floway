import { LockOpenRegular } from '@fluentui/react-icons';

import type { RemovedExternalUser } from '../../api/types';
import { useTranslation } from '../../i18n/translation';
import { UserIdentity } from './identity';
import { USER_DIRECTORY_TABLE_WIDTHS } from './table';
import { AdaptiveTime, TableActions, TableActionsHeader, TableColumns, TooltipIconButton, TruncationTooltip } from '@floway-dev/web-ui';
import { ScrollArea } from '@floway-dev/web-ui/scroll-area';
import { Table, TableBody, TableCell, TableHeader, TableHeaderCell, TableRow, Text } from '@floway-dev/web-winui';

export function RemovedUsersTable({ disabled, onRelease, users }: {
  disabled: boolean;
  onRelease: (user: RemovedExternalUser) => void;
  users: readonly RemovedExternalUser[];
}) {
  const { t } = useTranslation();

  return (
    <ScrollArea axes="horizontal" className="min-w-0">
      <Table aria-label={t('directory.users.removed.title')} className="min-w-[920px]" style={{ tableLayout: 'auto' }}>
        <TableColumns widths={USER_DIRECTORY_TABLE_WIDTHS} />
        <TableHeader>
          <TableRow>
            <TableHeaderCell>{t('directory.users.removed.formerUsername')}</TableHeaderCell>
            <TableHeaderCell>{t('directory.users.table.email')}</TableHeaderCell>
            <TableHeaderCell className="whitespace-nowrap">{t('directory.users.removed.deleted')}</TableHeaderCell>
            <TableHeaderCell>{t('directory.users.removed.providerUsername')}</TableHeaderCell>
            <TableActionsHeader />
          </TableRow>
        </TableHeader>
        <TableBody>
          {users.map(user => (
            <TableRow key={user.id}>
              <TableCell className="overflow-x-clip"><UserIdentity email={user.email} isAdmin={false} username={user.username} /></TableCell>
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
                <AdaptiveTime className="floway-control-label whitespace-nowrap" value={user.deletedAt} />
              </TableCell>
              <TableCell className="break-all">{user.providerUsername}</TableCell>
              <TableCell>
                <TableActions>
                  <TooltipIconButton
                    disabled={disabled}
                    icon={<LockOpenRegular />}
                    label={t('directory.users.removed.releaseNamed', { name: user.username })}
                    onClick={() => onRelease(user)}
                  />
                </TableActions>
              </TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </ScrollArea>
  );
}
