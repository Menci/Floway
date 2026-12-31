import { useTranslation } from '../../i18n/translation';
import {
  DEFAULT_DIAL_TIMEOUT_SECONDS,
  defaultsFor,
  FORM_KINDS,
  formKindFromConfig,
  formKindLabelKey,
  parseProxyInput,
  proxyUrlPlaceholder,
  SS2022_METHOD_OPTIONS,
  SS_METHOD_OPTIONS,
  type ProxyDraftIssues,
  type ProxyFormValues,
} from './config';
import type { ProxyConfig } from '@floway-dev/proxy-shared';
import { useIssueText } from '@floway-dev/web-i18n';
import { applyFieldPatch, type FieldPatch } from '@floway-dev/web-lib';
import { Dropdown, Input, SecretInput, Switch } from '@floway-dev/web-ui';
import { Field, Option } from '@floway-dev/web-winui';

export function ProxyForm({ values, url, issues, submitted, onChange }: {
  values: ProxyFormValues;
  url: string;
  issues: ProxyDraftIssues;
  submitted: boolean;
  onChange: (patch: Partial<ProxyFormValues>) => void;
}) {
  const { t } = useTranslation();
  const issueText = useIssueText();
  const { config } = values;
  const kind = formKindFromConfig(config);
  const errors = submitted ? issues.config : {};
  const validation = (issue: string | undefined) => ({
    validationMessage: issueText(issue),
    validationState: issue === undefined ? 'none' as const : 'error' as const,
  });

  const structured = (next: ProxyConfig) => onChange({ config: next, url: null });
  const patch = (update: FieldPatch<ProxyConfig>) => structured(applyFieldPatch(config, update));
  const changeUrl = (raw: string) => {
    const text = raw.trim();
    const parsed = text ? parseProxyInput(text).config : null;
    onChange(parsed ? { url: raw, config: parsed } : { url: raw });
  };

  const textField = (
    label: string,
    value: string,
    change: (value: string) => void,
    placeholder?: string,
    issue?: string,
  ) => (
    <Field label={label} {...validation(issue)}>
      <Input value={value} placeholder={placeholder} onChange={(_, data) => change(data.value)} />
    </Field>
  );

  const protocolFields = () => {
    switch (config.kind) {
    case 'http': case 'socks5':
      return <>
        {textField(t('proxies.form.username'), config.username ?? '', username => patch({ username: username || undefined }))}
        <Field label={t('proxies.form.password')}>
          <SecretInput value={config.password ?? ''} onChange={(_, data) => patch({ password: data.value || undefined })} />
        </Field>
      </>;
    case 'ss': case 'ss2022': case 'trojan': {
      const methods = config.kind === 'ss' ? SS_METHOD_OPTIONS : SS2022_METHOD_OPTIONS;
      const psk = config.kind === 'ss2022';
      return <>
        {config.kind !== 'trojan' && <Field label={t('proxies.form.method')}>
          <Dropdown
            selectedOptions={[config.method]}
            value={config.method}
            onOptionSelect={(_, data) => {
              const method = methods.find(value => value === data.optionValue);
              if (method !== undefined) patch({ method });
            }}
          >
            {methods.map(method => <Option key={method} value={method}>{method}</Option>)}
          </Dropdown>
        </Field>}
        <Field
          label={psk ? t('proxies.form.psk') : t('proxies.form.passwordLabel')}
          {...validation(psk ? errors.passwordBase64 : errors.password)}
        >
          <SecretInput
            value={psk ? config.passwordBase64 : config.password}
            onChange={(_, data) => patch(psk ? { passwordBase64: data.value } : { password: data.value })}
          />
        </Field>
        {config.kind === 'trojan' && <>
          {textField(t('proxies.form.sni'), config.sni ?? '', sni => patch({ sni: sni || undefined }), t('proxies.form.sniPlaceholder'))}
          <Switch
            checked={config.allowInsecure ?? false}
            label={t('proxies.form.allowInsecure')}
            onChange={(_, data) => patch({ allowInsecure: data.checked || undefined })}
          />
        </>}
      </>;
    }
    case 'vless-tcp': case 'vless-ws': case 'reality':
      return <>
        {textField(t('proxies.form.uuid'), config.uuid, uuid => patch({ uuid }), t('proxies.form.uuidPlaceholder'), errors.uuid)}
        {config.kind === 'vless-ws' && <>
          {textField(t('proxies.form.wsPath'), config.path, path => patch({ path }), t('proxies.form.wsPathPlaceholder'), errors.path)}
          {textField(t('proxies.form.wsHost'), config.wsHost ?? '', wsHost => patch({ wsHost: wsHost || undefined }), t('proxies.form.wsHostPlaceholder'))}
        </>}
        {config.kind === 'reality' && <>
          {textField(t('proxies.form.serverName'), config.serverName, serverName => patch({ serverName }), t('proxies.form.serverNamePlaceholder'), errors.serverName)}
          {textField(t('proxies.form.publicKey'), config.publicKey, publicKey => patch({ publicKey }), t('proxies.form.publicKeyPlaceholder'), errors.publicKey)}
          {textField(t('proxies.form.shortId'), config.shortId ?? '', shortId => patch({ shortId: shortId || undefined }), t('proxies.form.shortIdPlaceholder'))}
        </>}
      </>;
    }
  };

  return (
    <div className="grid gap-4 min-w-0">
      {textField(t('proxies.form.name'), values.name, name => onChange({ name }), t('proxies.form.namePlaceholder'), submitted ? issues.name : undefined)}
      <Field label={t('proxies.form.url')} {...validation(submitted || values.url?.trim() ? issues.url : undefined)}>
        <Input className="font-mono" value={url} placeholder={proxyUrlPlaceholder(config)} onChange={(_, data) => changeUrl(data.value)} />
      </Field>
      <Field label={t('proxies.form.protocol')}>
        <Dropdown
          selectedOptions={[kind]}
          value={t(formKindLabelKey(kind))}
          onOptionSelect={(_, data) => {
            const next = FORM_KINDS.find(value => value === data.optionValue);
            if (next) structured(defaultsFor(next, config));
          }}
        >
          {FORM_KINDS.map(value => <Option key={value} value={value}>{t(formKindLabelKey(value))}</Option>)}
        </Dropdown>
      </Field>
      <div className="grid grid-cols-1 items-start gap-[12px] sm:grid-cols-[1fr_8rem]">
        {textField(t('proxies.form.host'), config.host, host => patch({ host }), t('proxies.form.hostPlaceholder'), errors.host)}
        <Field label={t('proxies.form.port')} {...validation(errors.port)}>
          <Input
            inputMode="numeric"
            min={1}
            type="number"
            value={String(config.port)}
            onChange={(_, data) => {
              const port = Number(data.value);
              patch({ port: Number.isFinite(port) ? port : 0 });
            }}
          />
        </Field>
      </div>
      <div className="grid grid-cols-1 gap-[12px]" key={config.kind}>{protocolFields()}</div>
      <Field label={t('proxies.form.timeout')} {...validation(issues.dialTimeout)}>
        <Input
          inputMode="numeric"
          min={1}
          type="number"
          value={values.dialTimeout}
          placeholder={t('proxies.form.timeoutPlaceholder', { seconds: DEFAULT_DIAL_TIMEOUT_SECONDS })}
          onChange={(_, data) => onChange({ dialTimeout: data.value })}
        />
      </Field>
    </div>
  );
}
