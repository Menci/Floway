import type { SlotRenderFunction } from '@fluentui/react-components';
import { zodResolver } from '@hookform/resolvers/zod';
import { lazy, Suspense, useCallback, useMemo, useState } from 'react';
import type { ComponentProps } from 'react';
import { Controller, useForm, useWatch } from 'react-hook-form';
import { z } from 'zod';

import { api, callApi } from '../../api/client';
import type { AccessRecord } from '../../api/types';
import { useTranslation, type TFunction } from '../../i18n/translation';
import { PermissionFields } from './permission-fields';
import { PrincipalPicker } from './principal';
import { parsePrincipal, principalKey } from './principals';
import { resolveAccess } from './resolution';
import { ScopeEditor, type ScopeExpressionData } from './scope-expression';
import { filterScopeValues, scopePermissions } from './values';
import { accessScopeSchema, type AccessPrincipal, type AccessScope, type AccessValues } from '@floway-dev/gateway-access-control';
import { DialogShell, OutcomeMessageBar, useOutcomeToasts, useDiscardGuard } from '@floway-dev/web-ui';
import { Button, DialogActions, DialogTitle, Field, type Label, Spinner, Tab, TabList } from '@floway-dev/web-winui';

const JsonEditor = lazy(() => import('@floway-dev/web-ui/json-editor'));

interface FormValues { principal: string }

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
  const [scope, setScope] = useState<AccessScope | null>(record?.scope ?? initialScope ?? null);
  const [scopeMode, setScopeMode] = useState<'visual' | 'json'>('visual');
  const [jsonTabMounted, setJsonTabMounted] = useState(false);
  const [scopeJson, setScopeJson] = useState(() => JSON.stringify(record?.scope ?? initialScope ?? null, null, 2));
  const [scopeError, setScopeError] = useState<string | null>(null);
  const [values, setValues] = useState<AccessValues>(record?.values ?? {});
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const defaultUser = principalData.users.find(user => !user.isAdmin) ?? principalData.users[0];
  const defaultPrincipal = record?.principal ?? initialPrincipal ?? (defaultUser ? { kind: 'user' as const, id: defaultUser.id } : principalData.groups[0] ? { kind: 'group' as const, id: principalData.groups[0].id } : null);
  const { control, handleSubmit } = useForm<FormValues>({
    resolver: zodResolver(z.object({ principal: z.string().min(1) })),
    defaultValues: {
      principal: defaultPrincipal === null ? '' : principalKey(defaultPrincipal),
    },
  });

  const formValues = useWatch({ control }) as FormValues;
  const selectedPrincipal = formValues.principal;
  const principal = useMemo(() => parsePrincipal(selectedPrincipal), [selectedPrincipal]);
  const inherited = useMemo(
    () => resolveAccess({ data, excludeRecordId: record?.id, principal, records, scope })?.values,
    [data, principal, record?.id, records, scope],
  );
  const administratorBypass = principal?.kind === 'user' && data.users.some(user => user.id === principal.id && user.isAdmin);
  const close = useCallback(() => onOpenChange(false), [onOpenChange]);
  const { discardConfirmation, requestClose } = useDiscardGuard({
    onClose: close,
    values: { formValues, scope, scopeJson, values },
  });
  const permissions = useMemo(() => scopePermissions(scope), [scope]);
  const applyScope = (next: AccessScope | null) => {
    setScope(next);
    setValues(current => filterScopeValues(next, current));
  };
  const changeScope = (next: AccessScope | null) => {
    applyScope(next);
    setScopeJson(JSON.stringify(next, null, 2));
    setScopeError(null);
  };
  const changeScopeJson = (next: string) => {
    setScopeJson(next);
    const parsed = accessScopeSchema.nullable().safeParse(parseJson(next));
    if (!parsed.success) return;
    applyScope(parsed.data);
    setScopeError(null);
  };

  const parseJsonScope = (): { scope: AccessScope | null } | null => {
    try {
      const parsed = accessScopeSchema.nullable().parse(JSON.parse(scopeJson));
      changeScope(parsed);
      setScopeError(null);
      return { scope: parsed };
    } catch (cause) {
      if (cause instanceof SyntaxError) {
        setScopeError(t('permissions.validation.invalidJson'));
        return null;
      }
      if (cause instanceof z.ZodError) {
        setScopeError(formatScopeValidationError(cause, t));
        return null;
      }
      throw cause;
    }
  };
  const selectMode = (mode: 'visual' | 'json') => {
    if (mode === 'visual' && scopeMode === 'json' && parseJsonScope() === null) return;
    if (mode === 'json') {
      setScopeJson(JSON.stringify(scope, null, 2));
      setJsonTabMounted(true);
    }
    setScopeMode(mode);
  };

  const save = async (form: FormValues) => {
    if (saving) return;
    const parsed = scopeMode === 'json' ? parseJsonScope() : { scope };
    if (parsed === null) return;
    const finalScope = validateVisualScope(parsed.scope, setScopeError, t);
    if (finalScope === null) return;
    const finalValues = filterScopeValues(finalScope, values);
    if (Object.keys(finalValues).length === 0) {
      setError(t('permissions.validation.emptyRecord'));
      return;
    }
    const finalPrincipal = parsePrincipal(form.principal);
    if (finalPrincipal === null) return;
    setSaving(true);
    setError(null);
    const sameModelBoundary = record?.scope.kind === 'upstreamModel' && finalScope.kind === 'upstreamModel'
      && record.scope.upstreamId === finalScope.upstreamId && principalKey(record.principal) === principalKey(finalPrincipal);
    const sortOrder = record && (finalScope.kind !== 'upstreamModel' || sameModelBoundary) ? record.sortOrder : suggestedSortOrder;
    const payload = { principal: finalPrincipal, scope: finalScope, sortOrder, values: finalValues };
    const handle = toasts.start(t(`permissions.toast.${record ? 'edit' : 'create'}.pending`));
    const result = record
      ? await callApi(() => api.api['access-records'][':id'].$put({ param: { id: String(record.id) }, json: payload }))
      : await callApi(() => api.api['access-records'].$post({ json: payload }));
    setSaving(false);
    if (result.error) {
      handle.settle();
      setError(result.error.message);
      return;
    }
    handle.succeed(t(`permissions.toast.${record ? 'edit' : 'create'}.success`));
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
      <Button appearance="primary" disabledFocusable={saving} type="submit">{t('permissions.actions.save')}</Button>
    </DialogActions>}
    onOpenChange={(_, event) => !event.open && !saving && requestClose()}
    onSubmit={() => void handleSubmit(save)()}
    open={open}
    title={<DialogTitle>{t(record ? 'permissions.dialog.editTitle' : 'permissions.dialog.createTitle')}</DialogTitle>}
    width="editor"
  >
    <Controller control={control} name="principal" render={({ field }) => <Field className="min-w-0" label={t('permissions.fields.principal')}>
      <PrincipalPicker data={principalData} disabled={saving} label={t('permissions.fields.principal')} onChange={principal => { if (principal !== null) field.onChange(principalKey(principal)); }} value={parsePrincipal(field.value)} />
    </Field>} />
    {administratorBypass && <OutcomeMessageBar intent="info">{t('permissions.administratorBypass')}</OutcomeMessageBar>}

    <Field className="min-w-0" label={{ children: renderScopeHeader }} validationMessage={scopeError ?? undefined} validationState={scopeError ? 'error' : 'none'}>
      <div className="min-w-0" hidden={scopeMode !== 'visual'}><ScopeEditor className="!w-full" data={data} onChange={changeScope} readOnly={saving} value={scope} /></div>
      {jsonTabMounted && <div className="min-w-0" hidden={scopeMode !== 'json'}>
        <Suspense fallback={<div className="flex h-[240px] min-w-0 items-center justify-center border border-solid border-fui-divider rounded"><Spinner label={t('common.loading')} /></div>}>
          <JsonEditor active={scopeMode === 'json'} invalid={scopeError !== null} label={t('permissions.scope.json')} onChange={changeScopeJson} readOnly={saving} value={scopeJson} />
        </Suspense>
      </div>}
    </Field>

    {permissions.length > 0 && <PermissionFields
      disabled={saving}
      inherited={inherited}
      onChange={(permission, value) => setValues(current => {
        if (value !== undefined) return { ...current, [permission]: value };
        const next = { ...current };
        delete next[permission];
        return next;
      })}
      permissions={permissions}
      values={values}
    />}
    {error && <OutcomeMessageBar onDismiss={() => setError(null)}>{error}</OutcomeMessageBar>}
  </DialogShell></>;
}

const formatScopeValidationError = (error: z.ZodError, t: TFunction): string => {
  const regexIssue = error.issues.find(issue => issue.code === 'custom' && issue.path.length === 1 && issue.path[0] === 'model');
  if (regexIssue) return t('permissions.validation.invalidModelRegex', { error: regexIssue.message });
  return t('permissions.validation.invalidScope');
};

const validateVisualScope = (scope: AccessScope | null, setError: (message: string) => void, t: TFunction): AccessScope | null => {
  if (scope === null) {
    setError(t('permissions.validation.scopeRequired'));
    return null;
  }
  const parsed = accessScopeSchema.safeParse(scope);
  if (parsed.success) return parsed.data;
  setError(formatScopeValidationError(parsed.error, t));
  return null;
};

const parseJson = (value: string): unknown => {
  try {
    return JSON.parse(value);
  } catch {
    return undefined;
  }
};
