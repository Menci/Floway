import { AddRegular, DeleteRegular, ShieldCheckmark24Regular, TextEditStyle24Regular } from '@fluentui/react-icons';
import { zodResolver } from '@hookform/resolvers/zod';
import { useRef, useState } from 'react';
import { Controller, useFieldArray, useForm, useWatch } from 'react-hook-form';
import { z } from 'zod';

import { useTranslation } from '../i18n/translation';
import type { Route } from './+types/dashboard-admin-site-settings';
import { requireDashboardAdmin } from './guards';
import { getAdminSiteSettings, getAutoReviewPreview, putSiteSettings } from '../api/site-settings';
import { DashboardPageHeader } from '../components/ui/dashboard-page-header';
import { Input } from '../components/ui/fluent-form-controls';
import { SETTINGS_PAGE_CLASS } from '../components/ui/layout';
import { OutcomeMessageBar } from '../components/ui/outcome-message-bar';
import { useOutcomeToasts } from '../components/ui/outcome-toast';
import { ReorderHandle, useReorderList } from '../components/ui/reorder-list';
import { SettingsCard, SettingsExpander } from '../components/ui/settings-card';
import { TooltipIconButton } from '../components/ui/tooltip-icon-button';
import { fluentComponents } from '../fluent';
import { useSiteSettingsStore } from '../stores/site-settings-store';
import { codexAutoReviewFallbacksSchema, DEFAULT_CODEX_AUTO_REVIEW_FALLBACKS, selectCodexAutoReviewer } from '@floway-dev/agent-setup/browser';

const {
  Button,
  Field,
  Text,
} = fluentComponents;

// The gateway's siteSettingsBody and the site_settings column both enforce this
// bound; a client that accepted more would only surface the server's rejection
// after a round trip.
const SITE_NAME_MAX_LENGTH = 64;

interface LoaderData {
  siteName: string | null;
  codexAutoReviewFallbacks: readonly string[];
  preview: Awaited<ReturnType<typeof getAutoReviewPreview>>;
  error: string | null;
}

export async function clientLoader(): Promise<LoaderData> {
  await requireDashboardAdmin();
  const [result, preview] = await Promise.all([getAdminSiteSettings(), getAutoReviewPreview()]);
  return result.error
    ? { siteName: null, codexAutoReviewFallbacks: DEFAULT_CODEX_AUTO_REVIEW_FALLBACKS, error: result.error.message, preview }
    : { siteName: result.data.site_name, codexAutoReviewFallbacks: result.data.codex_auto_review_fallbacks, error: null, preview };
}

const fallbackPatternsSchema = z.array(z.object({ pattern: z.string() }))
  .transform(rows => rows.map(({ pattern }) => pattern))
  .pipe(codexAutoReviewFallbacksSchema);
const toPatternRows = (patterns: readonly string[]) => patterns.map(pattern => ({ pattern }));

const siteSettingsSchema = z.object({
  fallbackPatterns: fallbackPatternsSchema,
  siteName: z
    .string()
    .max(SITE_NAME_MAX_LENGTH, 'settings.site.validation.tooLong'),
});

type SiteSettingsFormValues = z.infer<typeof siteSettingsSchema>;

export default function DashboardAdminSiteSettings({ loaderData }: Route.ComponentProps) {
  const { t } = useTranslation();
  const { codexAutoReviewFallbacks, preview, siteName } = loaderData;
  const toasts = useOutcomeToasts();
  const setSiteName = useSiteSettingsStore(state => state.setSiteName);
  const [saveError, setSaveError] = useState<string | null>(null);
  const addRuleButton = useRef<HTMLButtonElement>(null);
  const {
    control,
    handleSubmit,
    setFocus,
    reset,
    formState: { defaultValues, dirtyFields, errors, isSubmitting: saving },
  } = useForm<z.input<typeof siteSettingsSchema>, unknown, SiteSettingsFormValues>({
    resolver: zodResolver(siteSettingsSchema),
    values: { siteName: siteName ?? '', fallbackPatterns: toPatternRows(codexAutoReviewFallbacks) },
  });

  const { append, fields, move, remove } = useFieldArray({ control, name: 'fallbackPatterns' });
  const reorder = useReorderList({ busy: saving, length: fields.length, onReorder: move });
  const draftPatterns = fallbackPatternsSchema.safeParse(useWatch({ control, name: 'fallbackPatterns' }));
  const invalidRows = new Set(draftPatterns.error?.issues.map(issue => issue.path[0]));
  const previewLabel = () => {
    if (!draftPatterns.success) return t('settings.site.reviewPreviewInvalid');
    if (draftPatterns.data.length === 0) return t('settings.site.reviewPreviewFallback');
    if (preview.error) return t('settings.site.reviewPreviewFailed');
    const model = selectCodexAutoReviewer(preview.data.slugs, draftPatterns.data);
    return model === null ? t('settings.site.reviewNoMatch') : t('settings.site.reviewPreview', { model });
  };

  const removeRule = (index: number) => {
    if (fields.length === 1) addRuleButton.current?.focus();
    else setFocus(`fallbackPatterns.${index + 1 < fields.length ? index + 1 : index - 1}.pattern`);
    remove(index);
  };

  const renderRule = ({ id }: { id: string }, index: number) => <li {...reorder.itemProps(index)} key={id}>
    <Controller
      control={control}
      name={`fallbackPatterns.${index}.pattern`}
      render={({ field, fieldState }) => {
        const invalid = invalidRows.has(index) && (fieldState.isTouched || field.value !== '');
        return <Field
          validationMessage={invalid
            ? t(field.value.trim() ? 'settings.site.reviewPatternsInvalid' : 'settings.site.reviewPatternEmpty')
            : undefined}
          validationState={invalid ? 'error' : 'none'}
        >
          <div className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-2">
            <Input
              {...field}
              aria-label={t('settings.site.reviewPattern', { number: index + 1 })}
              autoComplete="off"
              disabled={saving}
              input={{ className: 'font-mono' }}
              placeholder="gpt-.*-luna"
              spellCheck={false}
            />
            <div className="inline-flex">
              {fields.length > 1 && <ReorderHandle {...reorder.handleProps(index)} label={t('settings.site.reviewPatternReorder', { number: index + 1 })} />}
              <TooltipIconButton
                danger
                disabled={saving}
                icon={<DeleteRegular />}
                label={t('settings.site.reviewPatternRemove', { number: index + 1 })}
                onClick={() => removeRule(index)}
              />
            </div>
          </div>
        </Field>;
      }}
    />
  </li>;

  const submit = async (values: SiteSettingsFormValues) => {
    if (saving) return;
    setSaveError(null);
    const trimmed = values.siteName.trim();
    const original = defaultValues?.fallbackPatterns ?? [];
    const patternsChanged = values.fallbackPatterns.length !== original.length
      || values.fallbackPatterns.some((pattern, index) => pattern !== original[index]?.pattern);
    const result = await putSiteSettings({
      ...(dirtyFields.siteName && { site_name: trimmed || null }),
      ...(patternsChanged && { codex_auto_review_fallbacks: values.fallbackPatterns }),
    });
    if (result.error) {
      setSaveError(result.error.message);
      return;
    }
    // The wordmark and title read the store, so the page and the rest of the
    // dashboard agree without another round trip. The field takes the stored
    // form too: the gateway trims and maps a blank to NULL, and leaving the
    // typed whitespace there would show a value the deployment does not hold.
    setSiteName(result.data.site_name);
    reset({
      siteName: result.data.site_name ?? '',
      fallbackPatterns: toPatternRows(result.data.codex_auto_review_fallbacks),
    });
    toasts.succeed(t('settings.site.updated'));
  };

  return (
    <section className="dashboard-page max-w-[960px]">
      <DashboardPageHeader description={t('settings.site.description')} title={t('settings.site.title')} />

      {/* A failed read is not an empty setting: offering the form would let a
          save overwrite a name this page never saw. */}
      {loaderData.error
        ? <OutcomeMessageBar>{loaderData.error}</OutcomeMessageBar>
        : <form className={SETTINGS_PAGE_CLASS} onSubmit={event => void handleSubmit(submit)(event)}>
            <SettingsCard
              action={<div className="w-[240px] max-w-full">
                <Controller
                  control={control}
                  name="siteName"
                  render={({ field }) => (
                    <Field
                      validationMessage={errors.siteName?.message ? t(errors.siteName.message, { max: SITE_NAME_MAX_LENGTH }) : undefined}
                      validationState={errors.siteName ? 'error' : 'none'}
                    >
                      <Input
                        {...field}
                        aria-label={t('settings.site.name')}
                        disabled={saving}
                        maxLength={SITE_NAME_MAX_LENGTH}
                        placeholder={t('settings.site.namePlaceholder')}
                      />
                    </Field>
                  )}
                />
              </div>}
              description={t('settings.site.nameHint')}
              header={t('settings.site.name')}
              icon={<TextEditStyle24Regular />}
            />

            <SettingsExpander
              description={<span className="[overflow-wrap:anywhere]" role="status">{previewLabel()}</span>}
              header={t('settings.site.reviewModel')}
              icon={<ShieldCheckmark24Regular />}
              revealOn={!draftPatterns.success}
            >
              <div className="grid gap-2">
                {preview.error && fields.length > 0 && <OutcomeMessageBar intent="warning">{preview.error.message}</OutcomeMessageBar>}
                {fields.length > 0 && <ol aria-label={t('settings.site.reviewPatterns')} {...reorder.listProps('m-0 grid list-none gap-2 p-0')}>
                  {fields.map(renderRule)}
                </ol>}
                <Text size={200} className="text-fui-fg2">{t(fields.length === 0 ? 'settings.site.reviewEmpty' : 'settings.site.reviewPatternsHint')}</Text>
                <Button
                  disabled={saving}
                  icon={<AddRegular />}
                  onClick={() => append({ pattern: '' })}
                  ref={addRuleButton}
                  type="button"
                >
                  {t('settings.site.reviewPatternAdd')}
                </Button>
              </div>
            </SettingsExpander>

            {saveError && <OutcomeMessageBar onDismiss={() => setSaveError(null)}>{saveError}</OutcomeMessageBar>}

            <div className="flex justify-start mt-2">
              <Button appearance="primary" disabledFocusable={saving || !draftPatterns.success} type="submit">
                {t('settings.site.save')}
              </Button>
            </div>
          </form>}
    </section>
  );
}
