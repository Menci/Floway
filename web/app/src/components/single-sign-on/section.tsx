import { EyeOffRegular, EyeRegular, PersonKey24Regular } from '@fluentui/react-icons';
import { useState, type ReactNode } from 'react';

import { putSingleSignOn, testSingleSignOn, type SingleSignOnSettings } from '../../api/single-sign-on';
import type { ControlPlaneGroup } from '../../api/types';
import { useTranslation } from '../../i18n/translation';
import { useSiteSettingsStore } from '../../stores/site-settings-store';
import { copyOutcomeIcon, Dropdown, Input, OutcomeMessageBar, SecretInput, SettingsExpander, SettingsExpanderItem, SettingsSwitch, TooltipIconButton, useCopyLabel, useCopyToClipboard, useOutcomeToasts } from '@floway-dev/web-ui';
import { Button, Option } from '@floway-dev/web-winui';

type TextSetting = 'providerName' | 'issuer' | 'clientId' | 'publicOrigin' | 'scopes';
type RowName = TextSetting | 'clientSecret' | 'redirectUri' | 'defaultGroup' | 'sessionTtlHours';

export function SingleSignOnSection({ groups, initialSettings }: {
  groups: ReadonlyArray<Pick<ControlPlaneGroup, 'id' | 'name'>>;
  initialSettings: SingleSignOnSettings;
}) {
  const { t } = useTranslation();
  const toasts = useOutcomeToasts();
  const { copy, outcomeFor } = useCopyToClipboard();
  const copyLabel = useCopyLabel();
  const refreshSiteSettings = useSiteSettingsStore(state => state.refresh);
  const [saved, setSaved] = useState<SingleSignOnSettings>({
    ...initialSettings,
    publicOrigin: initialSettings.publicOrigin || window.location.origin,
  });
  const [draft, setDraft] = useState(saved);
  const [secretVisible, setSecretVisible] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const patch = (changes: Partial<SingleSignOnSettings>) => setDraft(current => ({ ...current, ...changes }));
  const redirectUri = `${draft.publicOrigin.trim().replace(/\/$/, '')}/login/callback`;
  const dirty = (Object.keys(draft) as Array<keyof SingleSignOnSettings>).some(name => draft[name] !== saved[name]);
  const defaultGroup = groups.find(group => group.id === draft.defaultGroupId);

  const save = async () => {
    setBusy(true);
    setError(null);
    const result = await putSingleSignOn(draft);
    setBusy(false);
    if (result.error) {
      setError(result.error.message);
      return;
    }
    setSaved(result.data);
    setDraft(result.data);
    toasts.succeed(t('settings.singleSignOn.saved'));
    // Signing out leads to the sign-in page without loading the app again.
    await refreshSiteSettings();
  };

  const test = async () => {
    setBusy(true);
    setError(null);
    const result = await testSingleSignOn(draft.issuer);
    setBusy(false);
    if (result.error) setError(result.error.message);
    else toasts.succeed(t('settings.singleSignOn.testSucceeded'));
  };

  const row = (name: RowName, control: (label: string) => ReactNode, description?: string) => {
    const label = t(`settings.singleSignOn.${name}`);
    return <SettingsExpanderItem
      action={<div className="grid w-[clamp(240px,40cqi,320px)] max-w-full">{control(label)}</div>}
      description={description}
      header={label}
    />;
  };

  const textRow = (name: TextSetting, description?: string) => row(name, label => (
    <Input aria-label={label} onChange={(_, data) => patch({ [name]: data.value })} value={draft[name]} />
  ), description);

  return <>
    <SettingsExpander
      action={<SettingsSwitch checked={draft.enabled} label={t('settings.singleSignOn.title')} onChange={enabled => patch({ enabled })} />}
      contentFlush
      defaultOpen={draft.enabled}
      description={t('settings.singleSignOn.description')}
      header={t('settings.singleSignOn.title')}
      icon={<PersonKey24Regular />}
      toggledOn={draft.enabled}
    >
      {textRow('providerName', t('settings.singleSignOn.providerNameHint'))}
      {textRow('publicOrigin', t('settings.singleSignOn.publicOriginHint'))}
      {row('redirectUri', label => <Input
        aria-label={label}
        contentAfter={<TooltipIconButton icon={copyOutcomeIcon(outcomeFor())} label={copyLabel(outcomeFor(), t('ui.copy.action'))} onClick={() => copy(redirectUri)} />}
        readOnly
        value={redirectUri}
      />, t('settings.singleSignOn.redirectUriHint'))}
      {textRow('issuer', t('settings.singleSignOn.issuerHint'))}
      {textRow('clientId')}
      {row('clientSecret', label => <SecretInput
        aria-label={label}
        contentAfter={<TooltipIconButton
          icon={secretVisible ? <EyeOffRegular /> : <EyeRegular />}
          label={t(secretVisible ? 'settings.singleSignOn.hideSecret' : 'settings.singleSignOn.showSecret')}
          onClick={() => setSecretVisible(value => !value)}
        />}
        onChange={(_, data) => patch({ clientSecret: data.value })}
        revealed={secretVisible}
        value={draft.clientSecret}
      />)}
      {textRow('scopes', t('settings.singleSignOn.scopesHint'))}
      {row('defaultGroup', label => <Dropdown
        aria-label={label}
        disabled={groups.length === 0}
        onOptionSelect={(_, data) => patch({ defaultGroupId: Number(data.optionValue) })}
        placeholder={t(groups.length === 0 ? 'directory.groups.empty' : 'settings.singleSignOn.chooseGroup')}
        selectedOptions={defaultGroup ? [String(defaultGroup.id)] : []}
        value={defaultGroup?.name ?? ''}
      >
        {groups.map(group => <Option key={group.id} text={group.name} value={String(group.id)}>{group.name}</Option>)}
      </Dropdown>, t('settings.singleSignOn.defaultGroupHint'))}
      {row('sessionTtlHours', label => <Input
        aria-label={label}
        inputMode="numeric"
        min={1}
        onChange={(_, data) => patch({ sessionTtlHours: Number(data.value) })}
        type="number"
        value={draft.sessionTtlHours === 0 ? '' : String(draft.sessionTtlHours)}
      />, t('settings.singleSignOn.sessionTtlHoursHint'))}
      <SettingsExpanderItem
        action={<Button className="whitespace-nowrap" disabled={draft.issuer.trim() === ''} disabledFocusable={busy} onClick={() => void test()}>{t('settings.singleSignOn.test')}</Button>}
        description={t('settings.singleSignOn.connectionHint')}
        header={t('settings.singleSignOn.connection')}
      />
    </SettingsExpander>

    {error && <OutcomeMessageBar onDismiss={() => setError(null)}>{error}</OutcomeMessageBar>}

    {dirty && <div className="flex justify-start mt-3">
      <Button appearance="primary" disabledFocusable={busy} onClick={() => void save()}>{t('settings.singleSignOn.save')}</Button>
    </div>}
  </>;
}
