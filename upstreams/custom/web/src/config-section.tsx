import { ChevronDown12Regular } from '@fluentui/react-icons';
import { Controller, useFormContext, useWatch } from 'react-hook-form';

import { CustomIngressHeaderRules } from './ingress-header-rules';
import { CustomMetadataProvidersField } from './metadata-providers';
import { PATH_OVERRIDE_OPTIONS } from './path-override-options';
import { useTranslation } from './translation';
import type { CustomDashboardUpstreamRecord } from '@floway-dev/upstream-custom-control-plane';
import {
  CUSTOM_OPENAI_RESPONSES_RETENTION_MAX_SECONDS,
  defaultCustomModelsFetchEndpoint,
} from '@floway-dev/upstream-custom-shared';
import { CLIENT_PROFILES } from '@floway-dev/upstream-shared';
import {
  ApiKeySecretField,
  EditorSection,
  endpointOptionsFor,
  GENERATION_ENDPOINT_KEYS,
  type UpstreamConfigSectionProps,
  type UpstreamEditorValues,
} from '@floway-dev/upstream-web';
import {
  CHECKBOX_LIST_CLASS,
  Dropdown,
  infoLabelSlot,
  Input,
  RetentionDurationControl,
  Switch,
  SwitchSetting,
  TruncationTooltip,
  TWO_COLUMN_FORM_CLASS,
  type RetentionValue,
} from '@floway-dev/web-ui';
import {
  Checkbox,
  Field,
  Menu,
  MenuItemRadio,
  MenuList,
  MenuPopover,
  MenuTrigger,
  MessageBar,
  MessageBarBody,
  Option,
} from '@floway-dev/web-winui';

const CUSTOM_OPENAI_RESPONSES_RETENTION_PRESETS = [
  { seconds: 3600 },
  { seconds: 24 * 3600 },
  { seconds: 7 * 86400 },
  { seconds: 30 * 86400 },
] as const;

type CustomEditorConfig = Omit<CustomDashboardUpstreamRecord['config'], 'openaiResponsesRetentionSeconds'> & {
  openaiResponsesRetentionSeconds: Exclude<RetentionValue, null>;
};

type CustomFormValues = UpstreamEditorValues<CustomEditorConfig, CustomDashboardUpstreamRecord['state']>;

function InlineCodeText({ children }: { children: string }) {
  return (
    <>
      {children.split(/`([^`]+)`/g).map((part, index) => (
        index % 2 === 1 ? <code key={index}>{part}</code> : part
      ))}
    </>
  );
}

export function CustomConfig({ readOnly }: UpstreamConfigSectionProps<CustomDashboardUpstreamRecord>) {
  const { t } = useTranslation();
  const { control } = useFormContext<CustomFormValues>();
  const fetchesCatalog = useWatch({ control, name: 'config.modelsFetch.enabled' });
  const modelsFetchAuthStyleLabel = (value: CustomDashboardUpstreamRecord['config']['modelsFetch']['authStyle']) => {
    switch (value) {
    case 'bearer': return t('upstreamVendors.custom.editor.auth.bearer');
    case 'x-api-key': return 'x-api-key';
    case 'x-goog-api-key': return 'x-goog-api-key';
    }
  };
  const modelsFetchAuthStyle = useWatch({ control, name: 'config.modelsFetch.authStyle' });
  const clientProfile = useWatch({ control, name: 'config.clientProfile' });
  const endpoints = useWatch({ control, name: 'config.endpoints' });
  return (
    <div className="grid gap-4">
      <Field label={t('upstreamWeb.editor.fields.baseUrl')}>
        <Controller
          control={control}
          name="config.baseUrl"
          render={({ field }) => (
            <Input
              className="font-mono"
              name={field.name}
              onBlur={field.onBlur}
              onChange={(_, data) => field.onChange(data.value)}
              placeholder="https://api.openai.com"
              readOnly={readOnly}
              ref={field.ref}
              value={field.value}
            />
          )}
        />
      </Field>
      <ApiKeySecretField readOnly={readOnly} />
      <Field label={t('upstreamVendors.custom.editor.fields.clientProfile')}>
        <Controller control={control} name="config.clientProfile" render={({ field }) => (
          <Dropdown aria-label={t('upstreamVendors.custom.editor.fields.clientProfile')} readOnly={readOnly} selectedOptions={[field.value ?? '']} value={field.value === 'claude-code' ? t('upstreamVendors.custom.editor.clientProfileClaudeCode') : t('upstreamVendors.custom.editor.clientProfileNone')} onOptionSelect={(_, data) => {
            if (data.optionValue === '') field.onChange(null);
            else if (CLIENT_PROFILES.some(profile => profile === data.optionValue)) field.onChange(data.optionValue);
          }}>
            <Option value="">{t('upstreamVendors.custom.editor.clientProfileNone')}</Option>
            <Option value="claude-code">{t('upstreamVendors.custom.editor.clientProfileClaudeCode')}</Option>
          </Dropdown>
        )} />
      </Field>
      {clientProfile === 'claude-code' && endpoints.anthropicMessages === undefined && <MessageBar intent="warning"><MessageBarBody>{t('upstreamVendors.custom.editor.clientProfileEndpointWarning')}</MessageBarBody></MessageBar>}
      <Controller control={control} name="config.modelsFetch.enabled" render={({ field }) => (
        <Switch
          checked={field.value}
          label={t('upstreamVendors.custom.editor.fields.fetchModels')}
          readOnly={readOnly}
          onChange={(_, data) => field.onChange(data.checked)}
        />
      )} />
      {fetchesCatalog && (
        <Field label={{
          className: '!w-full !max-w-full',
          children: <span className="flex w-full min-w-0 items-center justify-between gap-3">
            <span className="floway-control-label truncate">{t('upstreamVendors.custom.editor.fields.catalogPath')}</span>
            <Controller control={control} name="config.modelsFetch.authStyle" render={({ field }) => (
              <Menu
                // The trigger sits at the right edge of the field's label row,
                // so the menu opens from that edge rather than the left one.
                positioning={{ position: 'below', align: 'end' }}
                checkedValues={{ authStyle: [field.value] }}
                onCheckedValueChange={(_, data) => {
                  if (!readOnly && data.checkedItems[0] !== undefined) field.onChange(data.checkedItems[0]);
                }}
              >
                <MenuTrigger disableButtonEnhancement>
                  <button
                    aria-label={t('upstreamVendors.custom.editor.fields.fetchModelsAuthStyle')}
                    className="winui-focus-rect floway-control-label inline-flex flex-none items-center gap-1.5 border-0 bg-transparent p-0 text-fui-fg1"
                    disabled={readOnly}
                    type="button"
                  >
                    <span>{modelsFetchAuthStyleLabel(field.value)}</span>
                    <ChevronDown12Regular aria-hidden className="block flex-none" />
                  </button>
                </MenuTrigger>
                <MenuPopover>
                  <MenuList>
                    <MenuItemRadio name="authStyle" value="bearer">{t('upstreamVendors.custom.editor.auth.bearer')}</MenuItemRadio>
                    <MenuItemRadio name="authStyle" value="x-api-key">x-api-key</MenuItemRadio>
                    <MenuItemRadio name="authStyle" value="x-goog-api-key">x-goog-api-key</MenuItemRadio>
                  </MenuList>
                </MenuPopover>
              </Menu>
            )} />
          </span>,
        }}>
          <Controller control={control} name="config.modelsFetch.endpoint" render={({ field }) => <Input className="font-mono" name={field.name} onBlur={field.onBlur} onChange={(_, data) => field.onChange(data.value)} placeholder={defaultCustomModelsFetchEndpoint(modelsFetchAuthStyle)} readOnly={readOnly} ref={field.ref} value={field.value ?? ''} />} />
        </Field>
      )}
      <CustomMetadataProvidersField readOnly={readOnly} />
      <Controller
        control={control}
        name="config.openaiResponsesRetentionSeconds"
        render={({ field }) => {
          const invalid = field.value === 'invalid';
          return (
            <Field
              label={{
                children: infoLabelSlot(
                  t('upstreamVendors.custom.editor.fields.openaiResponsesRetention'),
                  <InlineCodeText>{t('upstreamVendors.custom.editor.openaiResponsesRetentionHint')}</InlineCodeText>,
                ),
              }}
              {...(invalid ? { validationMessage: t('ui.retention.invalid'), validationState: 'error' as const } : {})}
            >
              <RetentionDurationControl
                align="start"
                className="!w-full"
                defaultUnit="d"
                disabled={readOnly}
                label={t('upstreamVendors.custom.editor.fields.openaiResponsesRetention')}
                maximumSeconds={CUSTOM_OPENAI_RESPONSES_RETENTION_MAX_SECONDS}
                minimumSeconds={1}
                offLabel={t('upstreamVendors.custom.editor.openaiResponsesRetentionOff')}
                offValue={0}
                presets={CUSTOM_OPENAI_RESPONSES_RETENTION_PRESETS}
                value={field.value}
                onChange={field.onChange}
              />
            </Field>
          );
        }}
      />
      <Controller
        control={control}
        name="config.openaiResponsesWebSocket"
        render={({ field }) => (
          <SwitchSetting
            checked={field.value}
            description={t('upstreamVendors.custom.editor.openaiResponsesWebSocketHint')}
            disabled={readOnly}
            label={t('upstreamVendors.custom.editor.fields.openaiResponsesWebSocket')}
            onChange={field.onChange}
          />
        )}
      />
      <CustomIngressHeaderRules readOnly={readOnly} />
    </div>
  );
}

const endpointOptions = endpointOptionsFor(GENERATION_ENDPOINT_KEYS);

function EndpointPicker({ readOnly }: { readOnly: boolean }) {
  const { t } = useTranslation();
  const { control, getValues, setValue } = useFormContext<CustomFormValues>();
  const config = useWatch({ control, name: 'config' });
  const value = config.endpoints;
  return <EditorSection level={3} title={t('upstreamVendors.custom.editor.fields.defaultEndpoints')}>
    <div className={`grid ${CHECKBOX_LIST_CLASS}`}>
      {endpointOptions.map(({ key, label }) => {
        const selected = value[key] !== undefined;
        return <Checkbox
          key={key}
          checked={selected}
          label={label}
          readOnly={readOnly}
          onChange={(_, data) => {
            const latestConfig = getValues('config');
            const next = { ...latestConfig.endpoints };
            if (data.checked) next[key] = {}; else delete next[key];
            setValue('config', { ...latestConfig, endpoints: next }, { shouldDirty: true });
          }} />;
      })}
    </div>
  </EditorSection>;
}

export function CustomApiPaths({ readOnly }: { readOnly: boolean }) {
  const { t } = useTranslation();
  const { control } = useFormContext<CustomFormValues>();
  return (
    <div className="grid gap-4">
      <EndpointPicker readOnly={readOnly} />
      <EditorSection
        hint={t('upstreamVendors.custom.editor.pathOverridesHint')}
        level={3}
        title={t('upstreamVendors.custom.editor.fields.pathOverrides')}
      >
        <div className={`${TWO_COLUMN_FORM_CLASS} gap-3`}>
          {PATH_OVERRIDE_OPTIONS.map(({ label, path, defaultPath }) => (
            <Controller
              control={control}
              key={path}
              name={`config.pathOverrides.${path}`}
              render={({ field }) => (
                <Field
                  className="min-w-0"
                  label={{
                    children: (
                      <TruncationTooltip content={label} relationship="label">
                        {ref => <span className="block truncate" ref={ref}>{label}</span>}
                      </TruncationTooltip>
                    ),
                  }}
                >
                  <Input
                    className="!w-full font-mono"
                    name={field.name}
                    onBlur={field.onBlur}
                    onChange={(_, data) => field.onChange(data.value)}
                    placeholder={defaultPath}
                    readOnly={readOnly}
                    ref={field.ref}
                    value={field.value ?? ''}
                  />
                </Field>
              )}
            />
          ))}
        </div>
      </EditorSection>
    </div>
  );
}
