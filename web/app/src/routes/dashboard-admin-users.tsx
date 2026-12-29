import { AddRegular, SearchRegular } from '@fluentui/react-icons';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { useSearchParams } from 'react-router';
import type { ShouldRevalidateFunctionArgs } from 'react-router';

import { abortOptions, api, callApi, type ApiResult } from '../api/client';
import { mergeResults } from '../api/partial-results';
import type { ControlPlaneGroup, ControlPlaneUser, ControlPlaneUserDirectory, RemovedExternalUser } from '../api/types';
import { GroupDialog } from '../components/groups/dialog';
import type { GroupOption } from '../components/groups/field';
import { GroupsMasterDetail } from '../components/groups/master-detail';
import { UserDialog } from '../components/users/dialog';
import { indexUserDirectory } from '../components/users/directory';
import { PasswordDialog } from '../components/users/password-dialog';
import { RemovedUsersTable } from '../components/users/removed-table';
import { UsersTable } from '../components/users/table';
import { useTranslation } from '../i18n/translation';
import { useAuthStore } from '../stores/auth-store';
import type { Route } from './+types/dashboard-admin-users';
import { useDashboardOutletContext } from './dashboard-context';
import { requireDashboardAdmin } from './guards';
import { ConfirmDialog, PageHeader, EmptyStateLine, InfoTooltipButton, Input, OutcomeMessageBar, useOutcomeToasts, Panel, ResourceListActions, ResourceListPanel, SECTION_STACK_CLASS, SectionHeader, useDialogInvocation, useRefresh } from '@floway-dev/web-ui';
import { Button, Tab, TabList, Text } from '@floway-dev/web-winui';

interface ConfirmedAction {
  actionIntent?: 'danger' | 'primary';
  actionLabel: string;
  execute: () => Promise<ApiResult<unknown>>;
  message: string;
  pendingToast: string;
  successToast: string;
  title: string;
}

// `null` is a failed fetch, not an empty deployment: a gateway always has a user.
interface LoaderData {
  directory: ControlPlaneUserDirectory | null;
  error: string | null;
}

const loadPageData = async (
  current: Pick<LoaderData, 'directory'>,
  signal?: AbortSignal,
): Promise<LoaderData> => {
  const directoryResult = await callApi(() => api.api['user-directory'].$get(undefined, abortOptions(signal)));
  const { values, error } = mergeResults(current, {
    directory: directoryResult,
  });
  return { ...values, error };
};

const unloadedPageData: Pick<LoaderData, 'directory'> = {
  directory: null,
};

export async function clientLoader(): Promise<LoaderData> {
  await requireDashboardAdmin();
  return await loadPageData(unloadedPageData);
}

export const shouldRevalidate = ({ currentUrl, nextUrl, defaultShouldRevalidate }: ShouldRevalidateFunctionArgs) =>
  currentUrl.pathname !== nextUrl.pathname && defaultShouldRevalidate;

export default function DashboardAdminUsers({ loaderData }: Route.ComponentProps) {
  const { t } = useTranslation();
  const { user: actor } = useDashboardOutletContext();
  const refreshAuth = useAuthStore(state => state.refresh);
  const toasts = useOutcomeToasts();
  const [data, setData] = useState<LoaderData>(loaderData);
  const [pageError, setPageError] = useState<string | null>(loaderData.error);
  const [searchParams, setSearchParams] = useSearchParams();
  const selectedGroupId = searchParams.has('group') ? Number(searchParams.get('group')) : null;
  const [changingMember, setChangingMember] = useState(false);
  const tab = searchParams.get('tab') === 'groups' ? 'groups' : 'users';
  const [search, setSearch] = useState<{ tab: 'users' | 'groups'; query: string }>({ tab, query: '' });
  const query = search.tab === tab ? search.query : '';
  const setQuery = (query: string) => setSearch({ tab, query });
  const setTab = (next: 'users' | 'groups') => setSearchParams(current => {
    const params = new URLSearchParams(current);
    if (next === 'users') params.delete('tab'); else params.set('tab', 'groups');
    return params;
  });
  const setSelectedGroupId = (id: number) => setSearchParams(current => {
    const params = new URLSearchParams(current);
    params.set('tab', 'groups');
    params.set('group', String(id));
    return params;
  });
  const editorDialog = useDialogInvocation<({ kind: 'create' } | { kind: 'edit'; user: ControlPlaneUser; groupIds: readonly number[] }) & { groups: readonly GroupOption[] }>();
  const passwordDialog = useDialogInvocation<ControlPlaneUser>();
  const confirmDialog = useDialogInvocation<ConfirmedAction>();
  const groupDialog = useDialogInvocation<{ group?: ControlPlaneGroup }>();

  // The error belongs to its attempt, so opening another confirmation clears it.
  const openConfirm = (action: ConfirmedAction) => {
    setConfirmError(null);
    confirmDialog.open(action);
  };
  const [confirming, setConfirming] = useState(false);
  const [confirmError, setConfirmError] = useState<string | null>(null);

  const reload = useCallback(async (signal: AbortSignal) => {
    const next = await loadPageData(data, signal);
    if (signal.aborted) return;
    setData(next);
    setPageError(next.error);
  }, [data]);
  const { refresh, refreshing } = useRefresh(reload);
  const busy = refreshing || confirming || changingMember;

  const afterSaved = async (savedId?: number) => {
    await refresh();
    if (savedId !== actor.id) return;

    const refreshed = await refreshAuth();
    if (!refreshed) {
      const error = useAuthStore.getState().error;
      if (error) setPageError(error.message);
    }
  };

  const runConfirm = async (action: ConfirmedAction) => {
    setConfirming(true);
    setConfirmError(null);
    const handle = toasts.start(action.pendingToast);
    const result = await action.execute();
    setConfirming(false);
    if (result.error) {
      handle.settle();
      setConfirmError(result.error.message);
      return;
    }
    confirmDialog.close();
    handle.succeed(action.successToast);
    await refresh();
  };

  const openRemovePasskeys = (target: ControlPlaneUser) => openConfirm({
    actionLabel: t('directory.users.passkeys.removeConfirmAction'),
    execute: () => callApi(() => api.api.users[':id'].$patch({ param: { id: String(target.id) }, json: { removePasskeys: true } })),
    message: t('directory.users.passkeys.removeConfirmMessage', { count: target.passkeyCount, username: target.username }),
    pendingToast: t('directory.users.toast.removePasskeys.pending', { username: target.username }),
    successToast: t('directory.users.toast.removePasskeys.success', { username: target.username }),
    title: t('directory.users.passkeys.removeConfirmTitle', { username: target.username }),
  });

  const openDeleteUser = (target: ControlPlaneUser) => openConfirm({
    actionLabel: t('directory.users.actions.delete'),
    execute: () => callApi(() => api.api.users[':id'].$delete({ param: { id: String(target.id) } })),
    message: t(target.externalIdentity === null ? 'directory.users.delete.message' : 'directory.users.delete.singleSignOnMessage', { username: target.username }),
    pendingToast: t('directory.users.toast.delete.pending', { username: target.username }),
    successToast: t('directory.users.toast.delete.success', { username: target.username }),
    title: t('directory.users.delete.title'),
  });

  const openReleaseUser = (target: RemovedExternalUser) => openConfirm({
    actionIntent: 'primary',
    actionLabel: t('directory.users.removed.release'),
    execute: () => callApi(() => api.api.users[':id']['external-identity'].$delete({ param: { id: String(target.id) } })),
    message: t('directory.users.removed.message', { providerUsername: target.providerUsername, username: target.username }),
    pendingToast: t('directory.users.toast.release.pending', { username: target.username }),
    successToast: t('directory.users.toast.release.success', { username: target.username }),
    title: t('directory.users.removed.releaseTitle'),
  });

  const openDeleteGroup = (target: ControlPlaneGroup) => openConfirm({
    actionLabel: t('directory.groups.actions.delete'),
    execute: () => callApi(() => api.api.groups[':id'].$delete({ param: { id: String(target.id) } })),
    message: t('directory.groups.delete.message', { name: target.name }),
    pendingToast: t('directory.groups.toast.delete.pending', { name: target.name }),
    successToast: t('directory.groups.toast.delete.success', { name: target.name }),
    title: t('directory.groups.delete.title'),
  });

  const { directory } = data;
  const directoryIndex = useMemo(() => directory === null ? null : indexUserDirectory(directory), [directory]);
  const users = directory?.users ?? null;
  const groups = directory?.groups ?? null;
  const loaded = users !== null && groups !== null;
  const needle = query.trim().toLowerCase();
  const matchesUser = (username: string, email: string | null, providerUsername = '') =>
    username.toLowerCase().includes(needle)
    || email?.toLowerCase().includes(needle) === true
    || providerUsername.toLowerCase().includes(needle);
  const visibleUsers = users?.filter(user => matchesUser(user.username, user.email, user.externalIdentity?.providerUsername));
  const visibleRemovedUsers = directory?.removedExternalUsers.filter(user => matchesUser(user.username, user.email, user.providerUsername));
  const visibleGroups = groups?.filter(group => group.name.toLowerCase().includes(needle));
  const activeGroupId = visibleGroups?.find(group => group.id === selectedGroupId)?.id ?? visibleGroups?.[0]?.id;
  useEffect(() => {
    if (tab !== 'groups' || groups === null || (needle && activeGroupId === undefined)) return;
    const canonicalId = activeGroupId === undefined ? null : String(activeGroupId);
    if (searchParams.get('group') === canonicalId) return;
    setSearchParams(current => {
      const params = new URLSearchParams(current);
      if (canonicalId === null) params.delete('group'); else params.set('group', canonicalId);
      return params;
    }, { replace: true });
  }, [activeGroupId, groups, needle, searchParams, setSearchParams, tab]);

  const changeMember = async (group: ControlPlaneGroup, user: ControlPlaneUser, included: boolean): Promise<string | null> => {
    setChangingMember(true);
    const param = { id: String(group.id), userId: String(user.id) };
    try {
      const result = included
        ? await callApi(() => api.api.groups[':id'].members[':userId'].$put({ param }))
        : await callApi(() => api.api.groups[':id'].members[':userId'].$delete({ param }));
      if (result.error) {
        if (included) setPageError(result.error.message);
        return result.error.message;
      }
      await refresh();
      return null;
    } finally {
      setChangingMember(false);
    }
  };

  return (
    <section aria-busy={busy} className="dashboard-page">
      <PageHeader
        actions={<ResourceListActions
          disabled={confirming || changingMember}
          onRefresh={() => void refresh()}
          refreshLabel={t('directory.users.actions.refresh')}
          refreshing={refreshing}
        />}
        title={t('directory.title')}
      />

      <div className="flex items-center justify-between gap-3 flex-wrap">
        <TabList aria-label={t('directory.title')} onTabSelect={(_, event) => { setTab(event.value === 'groups' ? 'groups' : 'users'); setQuery(''); }} selectedValue={tab}>
          <Tab value="users"><span className="inline-flex items-baseline gap-1.5"><span className="floway-control-label">{t('directory.users.tabs.users')}</span>{users && <Text className="floway-control-label text-fui-fg3 proportional-nums">{users.length}</Text>}</span></Tab>
          <Tab value="groups"><span className="inline-flex items-baseline gap-1.5"><span className="floway-control-label">{t('directory.users.tabs.groups')}</span>{groups && <Text className="floway-control-label text-fui-fg3 proportional-nums">{groups.length}</Text>}</span></Tab>
        </TabList>
        <div className="flex items-center gap-2 max-w-full">
          <Input aria-label={t(tab === 'users' ? 'directory.users.search' : 'directory.groups.search')} autoComplete="off" className="w-[260px]" contentBefore={<SearchRegular />} onChange={(_, value) => setQuery(value.value)} placeholder={t(tab === 'users' ? 'directory.users.search' : 'directory.groups.search')} spellCheck={false} value={query} />
          <Button
            appearance="primary"
            className="flex-none whitespace-nowrap"
            disabled={!loaded || busy}
            icon={<AddRegular />}
            onClick={() => tab === 'users' ? editorDialog.open({ kind: 'create', groups: directoryIndex!.groupOptions }) : groupDialog.open({})}
          >{t(tab === 'users' ? 'directory.users.actions.create' : 'directory.groups.actions.create')}</Button>
        </div>
      </div>

      {pageError && (
        <OutcomeMessageBar onDismiss={() => setPageError(null)}>
          {pageError}
        </OutcomeMessageBar>
      )}

      {!loaded ? <Panel><EmptyStateLine>{t('common.errors.viewUnavailable')}</EmptyStateLine></Panel> : <>
        {tab === 'users' ? <ResourceListPanel><UsersTable
          actorId={actor.id}
          disabled={busy}
          filtered={needle !== ''}
          onDelete={openDeleteUser}
          onEdit={user => editorDialog.open({ kind: 'edit', user, groupIds: directoryIndex!.groupsByUser.get(user.id)!.map(group => group.id), groups: directoryIndex!.groupOptions })}
          onRemovePasskeys={openRemovePasskeys}
          onResetPassword={passwordDialog.open}
          users={visibleUsers!}
          groupsByUser={directoryIndex!.groupsByUser}
        /></ResourceListPanel> : needle && visibleGroups!.length === 0 ? <Panel><EmptyStateLine>{t('directory.groups.noMatches')}</EmptyStateLine></Panel> : <GroupsMasterDetail
          disabled={busy}
          groups={visibleGroups!}
          membersByGroup={directoryIndex!.membersByGroup}
          users={users}
          selectedId={activeGroupId ?? null}
          onSelect={setSelectedGroupId}
          onCreate={() => groupDialog.open({})}
          onMemberChange={changeMember}
          onDelete={openDeleteGroup}
          onEdit={group => groupDialog.open({ group })}
        />}

        {tab === 'users' && visibleRemovedUsers!.length > 0 && (
          <section className={`mt-4 ${SECTION_STACK_CLASS} min-w-0`}>
            <div className="inline-flex items-center gap-1 min-w-0">
              <SectionHeader level={4} title={t('directory.users.removed.title')} />
              <InfoTooltipButton
                content={t('directory.users.removed.description')}
                label={t('directory.users.removed.infoLabel')}
              />
            </div>
            <ResourceListPanel><RemovedUsersTable
              disabled={busy}
              onRelease={openReleaseUser}
              users={visibleRemovedUsers!}
            /></ResourceListPanel>
          </section>
        )}

        {editorDialog.invocation?.value.kind === 'create' && <UserDialog
          open={editorDialog.isOpen}
          actorId={actor.id}
          key={editorDialog.invocation.key}
          mode="create"
          groups={editorDialog.invocation.value.groups}
          onOpenChange={open => { if (!open) editorDialog.close(); }}
          onSaved={() => afterSaved()}
        />}
        {editorDialog.invocation?.value.kind === 'edit' && <UserDialog
          open={editorDialog.isOpen}
          actorId={actor.id}
          key={editorDialog.invocation.key}
          mode="edit"
          groupIds={editorDialog.invocation.value.groupIds}
          groups={editorDialog.invocation.value.groups}
          onOpenChange={open => { if (!open) editorDialog.close(); }}
          onSaved={afterSaved}
          user={editorDialog.invocation.value.user}
        />}
        {groupDialog.invocation && <GroupDialog
          group={groupDialog.invocation.value.group}
          groups={groups}
          key={groupDialog.invocation.key}
          onOpenChange={open => { if (!open) groupDialog.close(); }}
          onSaved={async id => { await refresh(); setSelectedGroupId(id); }}
          open={groupDialog.isOpen}
        />}
        {passwordDialog.invocation && <PasswordDialog
          open={passwordDialog.isOpen}
          key={passwordDialog.invocation.key}
          onOpenChange={open => { if (!open) passwordDialog.close(); }}
          onSaved={refresh}
          user={passwordDialog.invocation.value}
        />}
        {confirmDialog.invocation && <ConfirmDialog
          actionIntent={confirmDialog.invocation.value.actionIntent}
          actionLabel={confirmDialog.invocation.value.actionLabel}
          busy={confirming}
          error={confirmError}
          key={confirmDialog.invocation.key}
          message={confirmDialog.invocation.value.message}
          onConfirm={() => void runConfirm(confirmDialog.invocation!.value)}
          onDismissError={() => setConfirmError(null)}
          onOpenChange={open => { if (!open) confirmDialog.close(); }}
          open={confirmDialog.isOpen}
          title={confirmDialog.invocation.value.title}
        />}
      </>}
    </section>
  );
}
