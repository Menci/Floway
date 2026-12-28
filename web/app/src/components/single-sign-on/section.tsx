import { EyeOffRegular, EyeRegular, PersonKey24Regular } from '@fluentui/react-icons';
import { useState } from 'react';

import { putSingleSignOn, testSingleSignOn, type SingleSignOnSettings } from '../../api/single-sign-on';
import type { ControlPlaneGroup } from '../../api/types';
import { useTranslation } from '../../i18n/translation';
import { useSiteSettingsStore } from '../../stores/site-settings-store';
import { copyOutcomeIcon, Dropdown, Input, OutcomeMessageBar, SecretInput, SettingsExpander, SettingsSwitch, TooltipIconButton, TWO_COLUMN_FORM_CLASS, useCopyLabel, useCopyToClipboard, useOutcomeToasts } from '@floway-dev/web-ui';
import { Button, Field, Option } from '@floway-dev/web-winui';

type TextSetting = 'providerName' | 'issuer' | 'clientId' | 'publicOrigin' | 'scopes';

export function SingleSignOnSection({ groups, initialSettings }: {
  groups: ReadonlyArray<Pick<ControlPlaneGroup, 'id' | 'name'>>;
  initialSettings: SingleSignOnSettings;
}) {
  const { t } = useTranslation();
  const toasts = useOutcomeToasts();
  const { copy, outcomeFor } = useCopyToClipboard();
  const copyLabel = useCopyLabel();
  const refreshSiteSettings = useSiteSettingsStore(state => state.refresh);
  const [draft, setDraft] = useState<SingleSignOnSettings>({
    ...initialSettings,
    publicOrigin: initialSettings.publicOrigin || window.location.origin,
  });
  const [secretVisible, setSecretVisible] = useState(false);
  const [busy, setBusy] = useState(false);
  const [outcome, setOutcome] = useState<{ intent: 'error' | 'success'; message: string } | null>(null);

  const patch = (changes: Partial<SingleSignOnSettings>) => setDraft(current => ({ ...current, ...changes }));
  const redirectUri = `${draft.publicOrigin.trim().replace(/\/$/, '')}/login/callback`;
  const defaultGroup = groups.find(group => group.id === draft.defaultGroupId);

  const save = async () => {
    setBusy(true);
    setOutcome(null);
    const result = await putSingleSignOn(draft);
    setBusy(false);
    if (result.error) {
      setOutcome({ intent: 'error', message: result.error.message });
      return;
    }
    setDraft(result.data);
    toasts.succeed(t('settings.singleSignOn.saved'));
    // Signing out leads to the sign-in page without loading the app again.
    await refreshSiteSettings();
  };

  const test = async () => {
    setBusy(true);
    setOutcome(null);
    const result = await testSingleSignOn(draft.issuer);
    setBusy(false);
    setOutcome(result.error
      ? { intent: 'error', message: result.error.message }
      : { intent: 'success', message: t('settings.singleSignOn.testSucceeded') });
  };

  const textField = (name: TextSetting, hint?: string) => <Field hint={hint} label={t(`settings.singleSignOn.${name}`)}>
    <Input onChange={(_, data) => patch({ [name]: data.value })} value={draft[name]} />
  </Field>;

  return <>
    <SettingsExpander
      action={<SettingsSwitch checked={draft.enabled} label={t('settings.singleSignOn.title')} onChange={enabled => patch({ enabled })} />}
      defaultOpen={draft.enabled}
      description={t('settings.singleSignOn.description')}
      header={t('settings.singleSignOn.title')}
      icon={<PersonKey24Regular />}
      toggledOn={draft.enabled}
    >
      <div className={`${TWO_COLUMN_FORM_CLASS} gap-3`}>
        {textField('providerName', t('settings.singleSignOn.providerNameHint'))}
        {textField('issuer', t('settings.singleSignOn.issuerHint'))}
        {textField('clientId')}
        <Field label={t('settings.singleSignOn.clientSecret')}>
          <SecretInput
            contentAfter={<TooltipIconButton
              icon={secretVisible ? <EyeOffRegular /> : <EyeRegular />}
              label={t(secretVisible ? 'settings.singleSignOn.hideSecret' : 'settings.singleSignOn.showSecret')}
              onClick={() => setSecretVisible(value => !value)}
            />}
            onChange={(_, data) => patch({ clientSecret: data.value })}
            revealed={secretVisible}
            value={draft.clientSecret}
          />
        </Field>
        {textField('publicOrigin', t('settings.singleSignOn.publicOriginHint'))}
        <Field hint={t('settings.singleSignOn.redirectUriHint')} label={t('settings.singleSignOn.redirectUri')}>
          <Input
            contentAfter={<TooltipIconButton icon={copyOutcomeIcon(outcomeFor())} label={copyLabel(outcomeFor(), t('ui.copy.action'))} onClick={() => copy(redirectUri)} />}
            readOnly
            value={redirectUri}
          />
        </Field>
        <Field hint={t('settings.singleSignOn.defaultGroupHint')} label={t('settings.singleSignOn.defaultGroup')}>
          <Dropdown
            disabled={groups.length === 0}
            onOptionSelect={(_, data) => patch({ defaultGroupId: Number(data.optionValue) })}
            placeholder={t(groups.length === 0 ? 'directory.groups.empty' : 'settings.singleSignOn.chooseGroup')}
            selectedOptions={defaultGroup ? [String(defaultGroup.id)] : []}
            value={defaultGroup?.name ?? ''}
          >
            {groups.map(group => <Option key={group.id} text={group.name} value={String(group.id)}>{group.name}</Option>)}
          </Dropdown>
        </Field>
        <Field hint={t('settings.singleSignOn.sessionTtlHoursHint')} label={t('settings.singleSignOn.sessionTtlHours')}>
          <Input
            inputMode="numeric"
            min={1}
            onChange={(_, data) => patch({ sessionTtlHours: Number(data.value) })}
            type="number"
            value={draft.sessionTtlHours === 0 ? '' : String(draft.sessionTtlHours)}
          />
        </Field>
        {textField('scopes', t('settings.singleSignOn.scopesHint'))}
      </div>
    </SettingsExpander>

    {outcome && <OutcomeMessageBar intent={outcome.intent} onDismiss={() => setOutcome(null)}>{outcome.message}</OutcomeMessageBar>}

    <div className="flex flex-wrap gap-2 mt-3">
      <Button appearance="primary" disabledFocusable={busy} onClick={() => void save()}>{t('settings.singleSignOn.save')}</Button>
      <Button disabled={draft.issuer.trim() === ''} disabledFocusable={busy} onClick={() => void test()}>{t('settings.singleSignOn.test')}</Button>
    </div>
  </>;
}
