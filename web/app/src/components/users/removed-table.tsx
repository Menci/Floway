import { PersonArrowBackRegular } from '@fluentui/react-icons';

import type { ControlPlaneUserDirectory } from '../../api/types';
import { useTranslation } from '../../i18n/translation';
import { UserIdentity } from './identity';
import { useLocale } from '@floway-dev/web-i18n';
import { dateTime, shortDate } from '@floway-dev/web-lib';
import { TABLE_ACTIONS_WIDTH, TableActions, TableActionsHeader, TableColumns, TooltipIconButton } from '@floway-dev/web-ui';
import { ScrollArea } from '@floway-dev/web-ui/scroll-area';
import { Table, TableBody, TableCell, TableHeader, TableHeaderCell, TableRow, Tooltip } from '@floway-dev/web-winui';

export type RemovedExternalUser = ControlPlaneUserDirectory['removedExternalUsers'][number];

export function RemovedUsersTable({ disabled, onRelease, users }: {
  disabled: boolean;
  onRelease: (user: RemovedExternalUser) => void;
  users: readonly RemovedExternalUser[];
}) {
  const { t } = useTranslation();
  const locale = useLocale();

  return (
    <ScrollArea axes="horizontal" className="min-w-0">
      <Table aria-label={t('directory.users.removed.title')} className="min-w-[820px]" style={{ tableLayout: 'auto' }}>
        {/* The widths of the users table above, so that the columns line up. */}
        <TableColumns widths={['22%', null, '50%', TABLE_ACTIONS_WIDTH]} />
        <TableHeader>
          <TableRow>
            <TableHeaderCell>{t('directory.users.table.username')}</TableHeaderCell>
            <TableHeaderCell className="whitespace-nowrap">{t('directory.users.removed.deleted')}</TableHeaderCell>
            <TableHeaderCell>{t('directory.users.removed.providerUsername')}</TableHeaderCell>
            <TableActionsHeader />
          </TableRow>
        </TableHeader>
        <TableBody>
          {users.map(user => (
            <TableRow key={user.id}>
              <TableCell><UserIdentity isAdmin={false} username={user.username} /></TableCell>
              <TableCell className="whitespace-nowrap">
                <Tooltip content={dateTime(user.deletedAt, locale)} relationship="description">
                  <time className="winui-focus-rect floway-control-label whitespace-nowrap" dateTime={user.deletedAt} tabIndex={0}>{shortDate(user.deletedAt, locale)}</time>
                </Tooltip>
              </TableCell>
              <TableCell className="break-all">{user.providerUsername}</TableCell>
              <TableCell>
                <TableActions>
                  <TooltipIconButton
                    disabled={disabled}
                    icon={<PersonArrowBackRegular />}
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
