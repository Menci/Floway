import { PersonArrowBackRegular } from '@fluentui/react-icons';

import type { ControlPlaneUserDirectory } from '../../api/types';
import { useTranslation } from '../../i18n/translation';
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
      <Table aria-label={t('directory.users.removed.title')} className="min-w-[560px]" style={{ tableLayout: 'auto' }}>
        <TableColumns widths={['30%', '45%', null, TABLE_ACTIONS_WIDTH]} />
        <TableHeader>
          <TableRow>
            <TableHeaderCell>{t('directory.users.table.username')}</TableHeaderCell>
            <TableHeaderCell>{t('directory.users.removed.providerUsername')}</TableHeaderCell>
            <TableHeaderCell className="whitespace-nowrap">{t('directory.users.removed.deleted')}</TableHeaderCell>
            <TableActionsHeader />
          </TableRow>
        </TableHeader>
        <TableBody>
          {users.map(user => (
            <TableRow key={user.id}>
              <TableCell className="break-all">{user.username}</TableCell>
              <TableCell className="break-all">{user.providerUsername}</TableCell>
              <TableCell className="whitespace-nowrap">
                <Tooltip content={dateTime(user.deletedAt, locale)} relationship="description">
                  <time className="winui-focus-rect floway-control-label whitespace-nowrap" dateTime={user.deletedAt} tabIndex={0}>{shortDate(user.deletedAt, locale)}</time>
                </Tooltip>
              </TableCell>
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
