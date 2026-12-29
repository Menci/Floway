import { AddRegular, Info16Regular, SearchRegular } from '@fluentui/react-icons';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { useSearchParams } from 'react-router';
import type { ShouldRevalidateFunctionArgs } from 'react-router';

import { abortOptions, api, callApi } from '../api/client';
import { mergeResults } from '../api/partial-results';
import type { ControlPlaneGroup, ControlPlaneUser, ControlPlaneUserDirectory } from '../api/types';
import { GroupDialog } from '../components/groups/dialog';
import { GroupsMasterDetail } from '../components/groups/master-detail';
import { UserDialog } from '../components/users/dialog';
import { indexUserDirectory, type DirectoryGroupOption } from '../components/users/directory';
import { PasswordDialog } from '../components/users/password-dialog';
import { RemovedUsersTable, type RemovedExternalUser } from '../components/users/removed-table';
import { UsersTable } from '../components/users/table';
import { useTranslation } from '../i18n/translation';
import { useAuthStore } from '../stores/auth-store';
import type { Route } from './+types/dashboard-admin-users';
import { useDashboardOutletContext } from './dashboard-context';
import { requireDashboardAdmin } from './guards';
import { ConfirmDialog, PageHeader, EmptyStateLine, Input, OutcomeMessageBar, useOutcomeToasts, Panel, ResourceListActions, ResourceListPanel, SECTION_STACK_CLASS, SectionHeader, useDialogInvocation, useRefresh } from '@floway-dev/web-ui';
import { Button, Tab, TabList, Text, Tooltip } from '@floway-dev/web-winui';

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
  const editorDialog = useDialogInvocation<({ kind: 'create' } | { kind: 'edit'; user: ControlPlaneUser; groupIds: readonly number[] }) & { groups: readonly DirectoryGroupOption[] }>();
  const passwordDialog = useDialogInvocation<ControlPlaneUser>();
  const deleteDialog = useDialogInvocation<ControlPlaneUser>();
  const releaseDialog = useDialogInvocation<RemovedExternalUser>();
  const groupDialog = useDialogInvocation<{ group?: ControlPlaneGroup }>();
  const deleteGroupDialog = useDialogInvocation<ControlPlaneGroup>();

  // The error belongs to its attempt, so opening another user's dialog clears it.
  const openDeleteDialog = (target: ControlPlaneUser) => {
    setDeleteError(null);
    deleteDialog.open(target);
  };
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [releasing, setReleasing] = useState(false);
  const [releaseError, setReleaseError] = useState<string | null>(null);
  const [deletingGroup, setDeletingGroup] = useState(false);
  const [deleteGroupError, setDeleteGroupError] = useState<string | null>(null);

  const reload = useCallback(async (signal: AbortSignal) => {
    const next = await loadPageData(data, signal);
    if (signal.aborted) return;
    setData(next);
    setPageError(next.error);
  }, [data]);
  const { refresh, refreshing } = useRefresh(reload);
  const busy = refreshing || deleting || releasing || deletingGroup || changingMember;

  const afterSaved = async (savedId?: number) => {
    await refresh();
    if (savedId !== actor.id) return;

    const refreshed = await refreshAuth();
    if (!refreshed) {
      const error = useAuthStore.getState().error;
      if (error) setPageError(error.message);
    }
  };

  const deleteUser = async (target: ControlPlaneUser) => {
    setDeleting(true);
    setDeleteError(null);
    const handle = toasts.start(t('directory.users.toast.delete.pending', { username: target.username }));
    const result = await callApi(() =>
      api.api.users[':id'].$delete({ param: { id: String(target.id) } }));
    setDeleting(false);
    if (result.error) {
      handle.settle();
      setDeleteError(result.error.message);
      return;
    }
    deleteDialog.close();
    handle.succeed(t('directory.users.toast.delete.success', { username: target.username }));
    await refresh();
  };

  const releaseUser = async (target: RemovedExternalUser) => {
    setReleasing(true);
    setReleaseError(null);
    const handle = toasts.start(t('directory.users.toast.release.pending', { username: target.username }));
    const result = await callApi(() =>
      api.api.users[':id']['external-identity'].$delete({ param: { id: String(target.id) } }));
    setReleasing(false);
    if (result.error) {
      handle.settle();
      setReleaseError(result.error.message);
      return;
    }
    releaseDialog.close();
    handle.succeed(t('directory.users.toast.release.success', { username: target.username }));
    await refresh();
  };

  const deleteGroup = async (target: ControlPlaneGroup) => {
    setDeletingGroup(true);
    setDeleteGroupError(null);
    const handle = toasts.start(t('directory.groups.toast.delete.pending', { name: target.name }));
    const result = await callApi(() => api.api.groups[':id'].$delete({ param: { id: String(target.id) } }));
    setDeletingGroup(false);
    if (result.error) {
      handle.settle();
      setDeleteGroupError(result.error.message);
      return;
    }
    deleteGroupDialog.close();
    handle.succeed(t('directory.groups.toast.delete.success', { name: target.name }));
    await refresh();
  };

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
  const visibleRemovedUsers = directory?.removedExternalUsers.filter(user => matchesUser(user.username, user.email, user.providerUsername)) ?? [];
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
          disabled={deleting || releasing || deletingGroup || changingMember}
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
          onDelete={openDeleteDialog}
          onEdit={user => editorDialog.open({ kind: 'edit', user, groupIds: directoryIndex!.groupsByUser.get(user.id)!.map(group => group.id), groups: directoryIndex!.groupOptions })}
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
          onDelete={group => { setDeleteGroupError(null); deleteGroupDialog.open(group); }}
          onEdit={group => groupDialog.open({ group })}
        />}

        {tab === 'users' && visibleRemovedUsers.length > 0 && (
          <section className={`mt-4 ${SECTION_STACK_CLASS} min-w-0`}>
            <div className="inline-flex items-center gap-1 min-w-0">
              <SectionHeader level={4} title={t('directory.users.removed.title')} />
              <Tooltip
                content={t('directory.users.removed.description')}
                positioning={{ position: 'after', align: 'top' }}
                relationship="description"
              >
                <Button
                  appearance="subtle"
                  aria-label={t('directory.users.removed.title')}
                  className="!-my-0.5 !text-[var(--winui-text-fill-secondary)] flex-none"
                  icon={<Info16Regular />}
                  size="small"
                  type="button"
                />
              </Tooltip>
            </div>
            <ResourceListPanel><RemovedUsersTable
              disabled={busy}
              onRelease={target => { setReleaseError(null); releaseDialog.open(target); }}
              users={visibleRemovedUsers}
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
        {deleteDialog.invocation && <ConfirmDialog
          open={deleteDialog.isOpen}
          actionLabel={t('directory.users.actions.delete')}
          busy={deleting}
          error={deleteError}
          key={deleteDialog.invocation.key}
          message={t(deleteDialog.invocation.value.externalIdentity === null ? 'directory.users.delete.message' : 'directory.users.delete.singleSignOnMessage', {
            username: deleteDialog.invocation.value.username,
          })}
          onConfirm={() => void deleteUser(deleteDialog.invocation!.value)}
          onDismissError={() => setDeleteError(null)}
          onOpenChange={open => { if (!open) deleteDialog.close(); }}
          title={t('directory.users.delete.title')}
        />}
        {releaseDialog.invocation && <ConfirmDialog
          actionIntent="primary"
          actionLabel={t('directory.users.removed.release')}
          busy={releasing}
          error={releaseError}
          key={releaseDialog.invocation.key}
          message={t('directory.users.removed.message', {
            providerUsername: releaseDialog.invocation.value.providerUsername,
            username: releaseDialog.invocation.value.username,
          })}
          onConfirm={() => void releaseUser(releaseDialog.invocation!.value)}
          onDismissError={() => setReleaseError(null)}
          onOpenChange={open => { if (!open) releaseDialog.close(); }}
          open={releaseDialog.isOpen}
          title={t('directory.users.removed.releaseTitle')}
        />}
        {deleteGroupDialog.invocation && <ConfirmDialog
          actionLabel={t('directory.groups.actions.delete')}
          busy={deletingGroup}
          error={deleteGroupError}
          message={t('directory.groups.delete.message', { name: deleteGroupDialog.invocation.value.name })}
          onConfirm={() => void deleteGroup(deleteGroupDialog.invocation!.value)}
          onDismissError={() => setDeleteGroupError(null)}
          onOpenChange={open => { if (!open) deleteGroupDialog.close(); }}
          open={deleteGroupDialog.isOpen}
          title={t('directory.groups.delete.title')}
        />}
      </>}
    </section>
  );
}
