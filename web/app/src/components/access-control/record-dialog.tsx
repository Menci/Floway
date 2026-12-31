import type { SlotRenderFunction } from '@fluentui/react-components';
import { lazy, Suspense, useCallback, useMemo, useState } from 'react';
import type { ComponentProps } from 'react';
import { z } from 'zod';

import { api, callApi } from '../../api/client';
import type { AccessRecord } from '../../api/types';
import { useTranslation, type TFunction } from '../../i18n/translation';
import { PermissionFields } from './permission-fields';
import { PrincipalPicker } from './principal';
import { resolveAccess } from './resolution';
import { ScopeEditor, type ScopeExpressionData } from './scope-expression';
import { filterScopeValues, type PermissionValue } from './values';
import {
  accessScopeSchema,
  permissionsForScope,
  sameModelOrderBoundary,
  type AccessPermission,
  type AccessPrincipal,
  type AccessScope,
  type AccessValues,
} from '@floway-dev/gateway-access-control';
import { DialogShell, OutcomeMessageBar, useDiscardGuard, useOutcomeToasts } from '@floway-dev/web-ui';
import { Button, DialogActions, DialogTitle, Field, type Label, Spinner, Tab, TabList } from '@floway-dev/web-winui';

const JsonEditor = lazy(() => import('@floway-dev/web-ui/json-editor'));

export function AccessRecordDialog({ data, principalData, records, initialPrincipal, initialScope, onOpenChange, onSaved, open, record, suggestedSortOrder = 0 }: {
  data: ScopeExpressionData;
  principalData: ScopeExpressionData;
  records: readonly AccessRecord[];
  initialPrincipal?: AccessPrincipal | undefined;
  initialScope?: AccessScope | undefined;
  onOpenChange: (open: boolean) => void;
  onSaved: () => Promise<void>;
  open: boolean;
  record?: AccessRecord | undefined;
  suggestedSortOrder?: number | undefined;
}) {
  const { t } = useTranslation();
  const toasts = useOutcomeToasts();
  const [draft, setDraft] = useState(() => {
    const scope = record?.scope ?? initialScope ?? null;
    const defaultUser = principalData.users.find(user => !user.isAdmin) ?? principalData.users[0];
    const principal = record?.principal ?? initialPrincipal
      ?? (defaultUser ? { kind: 'user' as const, id: defaultUser.id }
        : principalData.groups[0] ? { kind: 'group' as const, id: principalData.groups[0].id } : null);
    return { principal, scope, scopeJson: JSON.stringify(scope, null, 2), values: record?.values ?? {} };
  });
  const [scopeMode, setScopeMode] = useState<'visual' | 'json'>('visual');
  const [jsonTabMounted, setJsonTabMounted] = useState(false);
  const [scopeError, setScopeError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { principal, scope, scopeJson, values } = draft;

  const inherited = useMemo(
    () => resolveAccess({ data, excludeRecordId: record?.id, principal, records, scope })?.values,
    [data, principal, record?.id, records, scope],
  );
  const administratorBypass = principal?.kind === 'user' && data.users.some(user => user.id === principal.id && user.isAdmin);
  const close = useCallback(() => onOpenChange(false), [onOpenChange]);
  const { discardConfirmation, requestClose } = useDiscardGuard({ onClose: close, values: draft });
  const permissions = scope ? permissionsForScope(scope) : [];

  const changeScope = (next: AccessScope | null, nextJson = JSON.stringify(next, null, 2)) => {
    setDraft(current => ({ ...current, scope: next, scopeJson: nextJson, values: filterScopeValues(next, current.values) }));
    setScopeError(null);
  };
  const changeScopeJson = (nextJson: string) => {
    try {
      const parsed = accessScopeSchema.nullable().parse(JSON.parse(nextJson));
      changeScope(parsed, nextJson);
    } catch {
      setDraft(current => ({ ...current, scopeJson: nextJson }));
    }
  };
  const commitJsonScope = (): { scope: AccessScope | null } | null => {
    try {
      const parsed = accessScopeSchema.nullable().parse(JSON.parse(scopeJson));
      changeScope(parsed);
      return { scope: parsed };
    } catch (cause) {
      if (cause instanceof SyntaxError) setScopeError(t('permissions.validation.invalidJson'));
      else if (cause instanceof z.ZodError) setScopeError(formatScopeError(cause, t));
      else throw cause;
      return null;
    }
  };
  const selectMode = (mode: 'visual' | 'json') => {
    if (mode === 'visual' && scopeMode === 'json' && commitJsonScope() === null) return;
    if (mode === 'json') {
      setDraft(current => ({ ...current, scopeJson: JSON.stringify(current.scope, null, 2) }));
      setJsonTabMounted(true);
    }
    setScopeMode(mode);
  };

  const save = async () => {
    if (saving || principal === null) return;
    const parsed = scopeMode === 'json' ? commitJsonScope() : { scope };
    if (parsed === null) return;
    if (parsed.scope === null) {
      setScopeError(t('permissions.validation.scopeRequired'));
      return;
    }
    const checked = accessScopeSchema.safeParse(parsed.scope);
    if (!checked.success) {
      setScopeError(formatScopeError(checked.error, t));
      return;
    }
    const finalScope = checked.data;
    const finalValues = filterScopeValues(finalScope, values);
    if (Object.keys(finalValues).length === 0) {
      setError(t('permissions.validation.emptyRecord'));
      return;
    }
    setSaving(true);
    setError(null);
    const candidate = { principal, scope: finalScope, sortOrder: suggestedSortOrder, values: finalValues };
    const sortOrder = record && (finalScope.kind !== 'upstreamModel' || sameModelOrderBoundary(record, candidate))
      ? record.sortOrder
      : suggestedSortOrder;
    const payload = { ...candidate, sortOrder };
    const action = record ? 'edit' : 'create';
    const handle = toasts.start(t(`permissions.toast.${action}.pending`));
    const result = record
      ? await callApi(() => api.api['access-records'][':id'].$put({ param: { id: String(record.id) }, json: payload }))
      : await callApi(() => api.api['access-records'].$post({ json: payload }));
    setSaving(false);
    if (result.error) {
      handle.settle();
      setError(result.error.message);
      return;
    }
    handle.succeed(t(`permissions.toast.${action}.success`));
    onOpenChange(false);
    await onSaved();
  };

  const renderScopeHeader: SlotRenderFunction<ComponentProps<typeof Label>> = (Component, labelProps) => <div className="floway-scope-editor-header" data-scope-editor-header="">
    <Component {...labelProps} style={{ ...labelProps.style, paddingBlock: 0, margin: 0 }}>{t('permissions.fields.scope')}</Component>
    <TabList aria-label={t('permissions.fields.scope')} onTabSelect={(_, tab) => selectMode(tab.value === 'json' ? 'json' : 'visual')} selectedValue={scopeMode} size="small">
      <Tab disabled={saving} value="visual">{t('permissions.scope.visual')}</Tab>
      <Tab disabled={saving} value="json">{t('permissions.scope.json')}</Tab>
    </TabList>
  </div>;

  return <>{discardConfirmation}<DialogShell
    actions={<DialogActions>
      <Button disabled={saving} onClick={requestClose}>{t('ui.cancel')}</Button>
      <Button appearance="primary" disabledFocusable={saving} type="submit">{t('ui.save')}</Button>
    </DialogActions>}
    onOpenChange={(_, event) => !event.open && !saving && requestClose()}
    onSubmit={() => void save()}
    open={open}
    title={<DialogTitle>{t(record ? 'permissions.dialog.editTitle' : 'permissions.dialog.createTitle')}</DialogTitle>}
    width="editor"
  >
    <Field className="min-w-0" label={t('permissions.fields.principal')}>
      <PrincipalPicker data={principalData} disabled={saving} label={t('permissions.fields.principal')} onChange={next => { if (next !== null) setDraft(current => ({ ...current, principal: next })); }} value={principal} />
    </Field>
    {administratorBypass && <OutcomeMessageBar intent="info">{t('permissions.administratorBypass')}</OutcomeMessageBar>}

    <Field className="min-w-0" label={{ children: renderScopeHeader }} validationMessage={scopeError ?? undefined} validationState={scopeError ? 'error' : 'none'}>
      <div className="min-w-0" hidden={scopeMode !== 'visual'}><ScopeEditor className="!w-full" data={data} onChange={next => changeScope(next)} readOnly={saving} value={scope} /></div>
      {jsonTabMounted && <div className="min-w-0" hidden={scopeMode !== 'json'}>
        <Suspense fallback={<div className="flex h-[240px] min-w-0 items-center justify-center border border-solid border-fui-divider rounded"><Spinner label={t('common.loading')} /></div>}>
          <JsonEditor active={scopeMode === 'json'} invalid={scopeError !== null} label={t('permissions.scope.json')} onChange={changeScopeJson} readOnly={saving} value={scopeJson} />
        </Suspense>
      </div>}
    </Field>

    {permissions.length > 0 && <PermissionFields
      disabled={saving}
      inherited={inherited}
      onChange={(permission, value) => setDraft(current => ({
        ...current,
        values: setPermissionValue(current.values, permission, value),
      }))}
      permissions={permissions}
      values={values}
    />}
    {error && <OutcomeMessageBar onDismiss={() => setError(null)}>{error}</OutcomeMessageBar>}
  </DialogShell></>;
}

const setPermissionValue = (values: AccessValues, permission: AccessPermission, value: PermissionValue | undefined): AccessValues => {
  if (value === undefined) {
    const next = { ...values };
    delete next[permission];
    return next;
  }
  return permission === 'Upstream.Edit'
    ? { ...values, [permission]: value as NonNullable<AccessValues['Upstream.Edit']> }
    : { ...values, [permission]: Boolean(value) };
};

const formatScopeError = (error: z.ZodError, t: TFunction): string => {
  const regexIssue = error.issues.find(issue => issue.code === 'custom' && issue.path.length === 1 && issue.path[0] === 'model');
  return regexIssue ? t('permissions.validation.invalidModelRegex', { error: regexIssue.message }) : t('permissions.validation.invalidScope');
};
