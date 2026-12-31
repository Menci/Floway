import {
  ChevronDownRegular,
  ChevronUpRegular,
  DeleteRegular,
  DismissRegular,
  EditRegular,
  SettingsRegular,
} from '@fluentui/react-icons';
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { api, callApi } from '../api/client';
import type { ApiKey, ControlPlaneModel } from '../api/types';
import { indexCatalog } from '../components/models/catalog-index';
import { ModelInfoBadges } from '../components/models/info-badges';
import { reachableModels } from '../components/models/reachability';
import { bingAccentForeground, bingAccentForegroundHover } from '../components/playground/bing-chat-tokens';
import { PlaygroundComposer } from '../components/playground/composer';
import { PlaygroundEditDialog, type PlaygroundMessageDraft } from '../components/playground/edit-dialog';
import { PlaygroundMarkdown } from '../components/playground/markdown';
import { PlaygroundMessageBubble } from '../components/playground/message-bubble';
import {
  createWireFetch,
  defaultMaxOutputTokens,
  generationOptions,
  parseCustomJson,
  playgroundApis,
  playgroundApisFor,
  supportsImageInput,
  type PlaygroundApi,
  type PlaygroundMessage,
} from '../components/playground/request';
import { streamPlaygroundText } from '../components/playground/stream';
import { useTranslation } from '../i18n/translation';
import { ensureUpstreamKindsResolved } from '../upstreams';
import type { Route } from './+types/dashboard-playground';
import { dashboardWorkspaceHandle } from './dashboard-route-handle';
import { requireDashboardSession } from './guards';
import { sortApiKeysByName } from '@floway-dev/gateway-contracts';
import { errorMessage, isAbortError, useMediaQuery } from '@floway-dev/web-lib';
import {
  PageHeader,
  EmptyState,
  EmptyStateLine,
  Combobox,
  Dropdown,
  Textarea,
  PANE_GAP_CLASS,
  OutcomeMessageBar,
  Panel,
  SectionHeader,
  TooltipIconButton,
  useDialogInvocation,
} from '@floway-dev/web-ui';
import { ScrollArea } from '@floway-dev/web-ui/scroll-area';
import {
  Button,
  DrawerBody,
  DrawerHeader,
  DrawerHeaderTitle,
  Field,
  Option,
  OverlayDrawer,
  buttonClassNames,
  makeStyles,
  tokens,
} from '@floway-dev/web-winui';

export const handle = dashboardWorkspaceHandle;

// Fluent paints a Button's icon slot from a descendant rule of its own once the
// pointer is on it, so a colour stated on the root reaches the label and leaves
// the glyph.
const ICON = `& .${buttonClassNames.icon}`;

// Fluent states a disabled button's foreground on a single class, which a colour
// stated here outranks; a disabled button that stays focusable carries
// `aria-disabled` rather than `:disabled`.
const ENABLED = '&:not(:disabled):not([aria-disabled="true"])';
const HOVER = `${ENABLED}:hover`;
// Fluent's own pair: a press that began under the pointer, and a keyboard press.
const PRESSED = `${ENABLED}:hover:active, ${ENABLED}:active:focus-visible`;

// Important because ../winui/controls/button.css.ts states a subtle button's
// rest foreground as TextFillColorPrimary and its pressed one as
// TextFillColorSecondary, both on a doubled class name that a single Griffel
// class does not outrank. The transcript's actions belong to Bing's palette, so
// they take those two rules back.
const takenBack = (color: string) => `${color} !important`;

const reachedPaint = (color: string) => ({ color: takenBack(color), [ICON]: { color: takenBack(color) } });

// `null` is a fetch that failed, distinct from an empty list -- which would tell
// the operator to create a key.
interface LoaderData { keys: ApiKey[] | null; models: ControlPlaneModel[] | null; error: string | null }

export async function clientLoader({ request }: Route.ClientLoaderArgs): Promise<LoaderData> {
  requireDashboardSession(request);
  const [keys, models] = await Promise.all([
    callApi(() => api.api.keys.$get()),
    callApi(() => api.api.models.$get({ query: {} })),
  ]);
  const loadedModels = models.data?.data ?? null;
  if (loadedModels !== null) {
    await ensureUpstreamKindsResolved(loadedModels.flatMap(model => model.upstreams.map(upstream => upstream.kind)));
  }
  return {
    keys: keys.data ? sortApiKeysByName(keys.data) : null,
    models: loadedModels,
    error: keys.error?.message ?? models.error?.message ?? null,
  };
}

const useStyles = makeStyles({
  // No third foreground step exists upstream, so the hover accent is held
  // through the press. Fluent clears forced-color-adjust on a reached button,
  // so the forced-colours Highlight pairing has to be restated here.
  //
  // The scheme reaches the paint as a custom property rather than as a second
  // set of painting rules: Griffel groups every media query into one bucket and
  // orders that bucket's sheets by comparing the conditions as strings, so a
  // `prefers-color-scheme` rule sorts after `forced-colors` and, painting the
  // same property on the same selector with the same `!important`, would take
  // the Highlight pairing back on a high-contrast dark theme.
  // https://github.com/microsoft/griffel/blob/fd8b4efb6b788e7844012740df4fc1227f621305/packages/core/src/renderer/createDOMRenderer.ts#L60
  // https://github.com/microsoft/griffel/blob/fd8b4efb6b788e7844012740df4fc1227f621305/packages/core/src/types.ts#L75-L104
  brandIconAction: {
    '--floway-playground-accent': bingAccentForeground.light,
    '--floway-playground-accent-reached': bingAccentForegroundHover.light,
    '@media (prefers-color-scheme: dark)': {
      '--floway-playground-accent': bingAccentForeground.dark,
      '--floway-playground-accent-reached': bingAccentForegroundHover.dark,
    },
    [ENABLED]: { color: takenBack('var(--floway-playground-accent)') },
    [HOVER]: reachedPaint('var(--floway-playground-accent-reached)'),
    [PRESSED]: reachedPaint('var(--floway-playground-accent-reached)'),
    '@media (forced-colors: active)': {
      [HOVER]: reachedPaint('Highlight'),
      [PRESSED]: reachedPaint('Highlight'),
    },
  },
  messageActions: {
    opacity: 0,
    transitionProperty: 'opacity',
    transitionDuration: tokens.durationFaster,
    '@media (hover: none)': { opacity: 1 },
    '@media (prefers-reduced-motion: reduce)': { transitionDuration: '0.01ms' },
  },
  messageRow: { '&:hover .playground-message-actions, &:focus-within .playground-message-actions': { opacity: 1 } },
});

const randomId = () => crypto.randomUUID();
const EMPTY_EFFORT_OPTIONS: readonly string[] = [];
const STICKY_BOTTOM_THRESHOLD_PX = 24;
const MemoPlaygroundComposer = memo(PlaygroundComposer);

const isAtBottom = (element: HTMLElement): boolean =>
  element.scrollHeight - element.scrollTop - element.clientHeight <= STICKY_BOTTOM_THRESHOLD_PX;

interface PlaygroundSettingsProps {
  cap: readonly string[] | null;
  catalog: ReturnType<typeof indexCatalog>;
  customDraft: string;
  customError: string | null;
  effortOptions: readonly string[];
  keyId: string;
  matchingModels: readonly ControlPlaneModel[];
  modelQuery: string | null;
  onApiChange: (api: PlaygroundApi) => void;
  onCustomDraftChange: (value: string) => void;
  onKeyChange: (keyId: string) => void;
  onModelQueryChange: (query: string | null) => void;
  onModelSelect: (modelId: string) => void;
  onReasoningEffortChange: (value: string) => void;
  playgroundApi: PlaygroundApi;
  reasoningEffort: string;
  selectedKey: ApiKey | null;
  selectedModel: ControlPlaneModel | null;
  sortedKeys: readonly ApiKey[] | null;
}

const PlaygroundSettings = memo(function PlaygroundSettings({
  cap,
  catalog,
  customDraft,
  customError,
  effortOptions,
  keyId,
  matchingModels,
  modelQuery,
  onApiChange,
  onCustomDraftChange,
  onKeyChange,
  onModelQueryChange,
  onModelSelect,
  onReasoningEffortChange,
  playgroundApi,
  reasoningEffort,
  selectedKey,
  selectedModel,
  sortedKeys,
}: PlaygroundSettingsProps) {
  const { t } = useTranslation();

  return (
    <ScrollArea axes="vertical" className="h-full min-h-0" contentClassName="p-4 grid content-start gap-5" noTabIndex>
      <SettingsSection title={t('playground.settings.connection')}>
        <Field
          hint={sortedKeys?.length === 0 ? t('playground.noKey') : undefined}
          label={t('playground.key')}
        >
          <Dropdown
            disabled={!sortedKeys?.length}
            selectedOptions={[keyId]}
            value={selectedKey ? `${selectedKey.name} (${selectedKey.key.slice(-4)})` : t('playground.noKeyOption')}
            onOptionSelect={(_, data) => data.optionValue !== undefined && onKeyChange(data.optionValue)}
          >
            {sortedKeys?.map(key => <Option key={key.id} text={`${key.name} (${key.key.slice(-4)})`} value={key.id}>{key.name} ({key.key.slice(-4)})</Option>)}
          </Dropdown>
        </Field>
        <Field label={t('playground.api')}>
          <Dropdown
            selectedOptions={[playgroundApi]}
            value={t(`playground.apis.${playgroundApi}`)}
            onOptionSelect={(_, data) => data.optionValue !== undefined && onApiChange(data.optionValue as PlaygroundApi)}
          >
            {playgroundApis.map(value => <Option key={value} value={value}>{t(`playground.apis.${value}`)}</Option>)}
          </Dropdown>
        </Field>
        <Field label={t('playground.model')}>
          <Combobox
            value={modelQuery ?? selectedModel?.display_name ?? ''}
            selectedOptions={selectedModel ? [selectedModel.id] : []}
            placeholder={t('playground.modelPlaceholder')}
            onChange={event => onModelQueryChange(event.target.value)}
            onOptionSelect={(_, data) => {
              if (!data.optionValue) return;
              onModelSelect(data.optionValue);
            }}
            onOpenChange={(_, data) => onModelQueryChange(data.open ? '' : null)}
          >
            {matchingModels.map(model => <Option key={model.id} value={model.id} text={model.display_name}><div className="min-w-0 grid gap-1"><div className="truncate leading-[var(--lineHeightBase300)]">{model.display_name}</div><div className="text-fui-fg2 truncate font-mono">{model.id}</div></div></Option>)}
          </Combobox>
        </Field>
        {selectedModel && <ModelInfoBadges cap={cap} catalog={catalog} model={selectedModel} />}
      </SettingsSection>
      <SettingsSection title={t('playground.settings.generation')}>
        <Field label={t('playground.generation.reasoningEffort')}>
          <Combobox freeform placeholder={t('playground.generation.upstreamDefault')} value={reasoningEffort} onChange={event => onReasoningEffortChange(event.target.value)} onOptionSelect={(_, data) => onReasoningEffortChange(data.optionText ?? '')}>
            {effortOptions.map(effort => <Option key={effort}>{effort}</Option>)}
          </Combobox>
        </Field>
      </SettingsSection>
      <SettingsSection title={t('playground.settings.customJson')}>
        <Field validationState={customError ? 'error' : 'none'} validationMessage={customError ?? undefined} hint={t('playground.customJsonHint')}>
          <Textarea aria-label={t('playground.settings.customJson')} className="font-mono" rows={9} value={customDraft} onChange={(_, data) => onCustomDraftChange(data.value)} />
        </Field>
      </SettingsSection>
    </ScrollArea>
  );
});

interface PlaygroundMessageRowProps {
  brandIconActionClassName: string;
  message: PlaygroundMessage;
  messageActionsClassName: string;
  messageRowClassName: string;
  onDelete: (id: string) => void;
  onEdit: (message: PlaygroundMessage) => void;
  streaming: boolean;
}

const PlaygroundMessageRow = memo(function PlaygroundMessageRow({
  brandIconActionClassName,
  message,
  messageActionsClassName,
  messageRowClassName,
  onDelete,
  onEdit,
  streaming,
}: PlaygroundMessageRowProps) {
  const { t } = useTranslation();

  return (
    <div className={`flex min-w-0 ${message.role === 'user' ? 'justify-end' : 'justify-start'} ${messageRowClassName}`}>
      <div className="max-w-[78%] min-w-0">
        <PlaygroundMessageBubble role={message.role}>
          {message.imageUrl && <a className={`block text-fui-base200 break-all mb-2 ${message.role === 'user' ? 'text-inherit' : 'text-fui-fg2'}`} href={message.imageUrl} target="_blank" rel="noopener noreferrer">{message.imageUrl}</a>}
          {message.role === 'assistant'
            ? <PlaygroundMarkdown content={message.text} streaming={streaming} />
            : <span className="whitespace-pre-wrap break-words">{message.text}</span>}
        </PlaygroundMessageBubble>
        <div className={`playground-message-actions flex justify-end gap-1 mt-1 ${messageActionsClassName}`}>
          <TooltipIconButton className={brandIconActionClassName} label={t('playground.actions.edit')} icon={<EditRegular />} onClick={() => onEdit(message)} />
          <TooltipIconButton className={brandIconActionClassName} label={t('playground.actions.delete')} icon={<DeleteRegular />} onClick={() => onDelete(message.id)} />
        </div>
      </div>
    </div>
  );
});

export default function DashboardPlayground({ loaderData }: Route.ComponentProps) {
  const { t } = useTranslation();
  const s = useStyles();
  const sortedKeys = useMemo(
    () => (loaderData.keys ? sortApiKeysByName(loaderData.keys) : null),
    [loaderData.keys],
  );
  const [playgroundApi, setPlaygroundApi] = useState<PlaygroundApi>('openaiResponses');
  const [keyId, setKeyId] = useState(sortedKeys?.[0]?.id ?? '');
  const [publicModelId, setPublicModelId] = useState('');
  // `null` shows the selection; a string is a live search term. Opening the list
  // clears the field so the first keystroke starts a query.
  const [modelQuery, setModelQuery] = useState<string | null>(null);
  const [messages, setMessages] = useState<PlaygroundMessage[]>([]);
  const [system, setSystem] = useState('');
  const [showSystem, setShowSystem] = useState(false);
  const [draft, setDraft] = useState('');
  const [imageUrl, setImageUrl] = useState('');
  const [showImage, setShowImage] = useState(false);
  const [sending, setSending] = useState(false);
  const [loadError, setLoadError] = useState(loaderData.error);
  const [requestError, setRequestError] = useState<string | null>(null);
  const [customDraft, setCustomDraft] = useState('{}');
  const [customError, setCustomError] = useState<string | null>(null);
  const [reasoningEffort, setReasoningEffort] = useState('');
  const [settingsOpen, setSettingsOpen] = useState(false);
  const editDialog = useDialogInvocation<PlaygroundMessage>();
  const { close: closeEditDialog, open: openEditDialog } = editDialog;
  const abortRef = useRef<AbortController | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const stickyBottomRef = useRef(true);
  const lastScrollTopRef = useRef(0);
  const narrow = useMediaQuery('(max-width: 1100px)');

  const selectedKey = useMemo(
    () => sortedKeys?.find(key => key.id === keyId) ?? null,
    [keyId, sortedKeys],
  );
  const cap = selectedKey?.upstream_ids ?? null;
  const catalog = useMemo(() => indexCatalog(loaderData.models), [loaderData.models]);
  const models = useMemo(
    () => reachableModels(loaderData.models ?? [], cap, model => playgroundApisFor(model).length > 0),
    [cap, loaderData.models],
  );
  const selectedModel = useMemo(
    () => models.find(model => model.id === publicModelId) ?? models[0] ?? null,
    [models, publicModelId],
  );
  const imageEnabled = supportsImageInput(selectedModel);
  const effortOptions = useMemo(() => {
    const reasoning = selectedModel?.generation?.reasoning;
    if (!reasoning) return EMPTY_EFFORT_OPTIONS;
    const options = [
      ...(reasoning.can_disable === true ? ['none'] : []),
      ...(reasoning.effort?.supported ?? []),
    ];
    return options.length > 0 ? options : EMPTY_EFFORT_OPTIONS;
  }, [selectedModel]);
  const matchingModels = useMemo(() => {
    const query = (modelQuery ?? '').trim().toLowerCase();
    if (!query) return models;
    return models.filter(model => model.id.toLowerCase().includes(query) || model.display_name.toLowerCase().includes(query));
  }, [modelQuery, models]);
  const sendTarget = selectedKey && selectedModel && (draft.trim() || imageUrl.trim())
    ? { apiKey: selectedKey, model: selectedModel }
    : null;

  const stop = useCallback(() => abortRef.current?.abort(), []);

  // Reconciled during render so the picker's id and the catalog cannot disagree
  // for a frame.
  const resolvedPublicModelId = selectedModel?.id ?? '';
  if (resolvedPublicModelId !== publicModelId) setPublicModelId(resolvedPublicModelId);

  // Reconciled during render so the composer never paints a stale attachment.
  if (!imageEnabled && (showImage || imageUrl !== '')) {
    setShowImage(false);
    setImageUrl('');
  }

  useEffect(() => {
    const element = scrollRef.current;
    if (!element) return;
    const onScroll = () => {
      const currentTop = element.scrollTop;
      if (isAtBottom(element)) stickyBottomRef.current = true;
      else if (currentTop < lastScrollTopRef.current) stickyBottomRef.current = false;
      lastScrollTopRef.current = currentTop;
    };
    element.addEventListener('scroll', onScroll, { passive: true });
    return () => element.removeEventListener('scroll', onScroll);
  }, []);

  useEffect(() => {
    const element = scrollRef.current;
    if (!element || !stickyBottomRef.current) return;
    element.scrollTop = element.scrollHeight;
    lastScrollTopRef.current = element.scrollTop;
  }, [messages, sending]);

  useEffect(() => () => abortRef.current?.abort(), []);

  const changeContext = useCallback((change: () => void) => {
    stop();
    setRequestError(null);
    setCustomError(null);
    change();
  }, [stop]);

  const handleKeyChange = useCallback((nextKeyId: string) => {
    changeContext(() => setKeyId(nextKeyId));
  }, [changeContext]);

  const handleApiChange = useCallback((nextApi: PlaygroundApi) => {
    changeContext(() => setPlaygroundApi(nextApi));
  }, [changeContext]);

  const handleModelSelect = useCallback((nextModelId: string) => {
    changeContext(() => {
      stickyBottomRef.current = true;
      setPublicModelId(nextModelId);
      setModelQuery(null);
      setMessages([]);
      closeEditDialog();
    });
  }, [changeContext, closeEditDialog]);

  const handleCustomDraftChange = useCallback((value: string) => {
    setCustomDraft(value);
    setCustomError(null);
  }, []);

  const send = async () => {
    const text = draft.trim();
    const image = imageUrl.trim();
    if (sending || !sendTarget) return;
    if (image && !imageEnabled) {
      setRequestError(t('playground.errors.imageUnsupported'));
      return;
    }
    if (image) {
      try { new URL(image); } catch {
        setRequestError(t('playground.errors.imageUrl'));
        return;
      }
    }
    const customResult = parseCustomJson(playgroundApi, customDraft);
    if (customResult.error) {
      const message = customResult.error === 'reserved'
        ? t('playground.errors.customReserved', { fields: customResult.fields.join(', ') })
        : t(customResult.error === 'invalid'
            ? 'playground.errors.customInvalid'
            : 'playground.errors.customObject');
      setCustomError(message);
      return;
    }

    stickyBottomRef.current = true;
    const userMessage: PlaygroundMessage = { id: randomId(), role: 'user', text, ...(image && { imageUrl: image }) };
    const context = [...messages, userMessage];
    setMessages(context);
    setDraft('');
    setImageUrl('');
    setShowImage(false);
    setSending(true);
    setRequestError(null);
    setCustomError(null);
    const controller = new AbortController();
    abortRef.current = controller;

    try {
      const wireFetch = createWireFetch(customResult.value, playgroundApi);

      const assistantId = randomId();
      let assistantText = '';
      let renderFrame: number | null = null;
      const commitAssistantText = () => {
        renderFrame = null;
        const text = assistantText;
        setMessages(current => {
          const existing = current.findIndex(message => message.id === assistantId);
          if (existing < 0) return [...current, { id: assistantId, role: 'assistant', text }];
          return current.map(message => message.id === assistantId ? { ...message, text } : message);
        });
      };
      const stream = streamPlaygroundText({
        api: playgroundApi,
        apiKey: sendTarget.apiKey.key,
        model: sendTarget.model.id,
        system: system.trim(),
        messages: context,
        options: generationOptions(playgroundApi, reasoningEffort || undefined, defaultMaxOutputTokens(sendTarget.model)),
        signal: controller.signal,
        fetchImpl: wireFetch,
      });
      let assistantOutput: PlaygroundMessage['assistantOutput'];
      while (true) {
        const next = await stream.next();
        if (next.done) {
          assistantOutput = next.value ?? undefined;
          break;
        }
        assistantText += next.value;
        renderFrame ??= requestAnimationFrame(commitAssistantText);
      }
      if (renderFrame !== null) cancelAnimationFrame(renderFrame);
      if (!controller.signal.aborted) {
        const text = assistantText || t('playground.emptyResponse');
        setMessages(current => {
          const existing = current.findIndex(message => message.id === assistantId);
          const assistantMessage: PlaygroundMessage = { id: assistantId, role: 'assistant', text, ...(assistantOutput && { assistantOutput }) };
          if (existing < 0) return [...current, assistantMessage];
          return current.map(message => message.id === assistantId ? assistantMessage : message);
        });
      }
    } catch (error) {
      if (!isAbortError(error) && !controller.signal.aborted) {
        setRequestError(errorMessage(error));
      }
    } finally {
      if (abortRef.current === controller) {
        abortRef.current = null;
        setSending(false);
      }
    }
  };

  const sendRef = useRef(send);
  useEffect(() => {
    sendRef.current = send;
  });
  const handleSend = useCallback(() => {
    void sendRef.current();
  }, []);

  const clearMessages = useCallback(() => {
    stop();
    stickyBottomRef.current = true;
    setMessages([]);
    closeEditDialog();
    setRequestError(null);
  }, [closeEditDialog, stop]);

  const beginEdit = useCallback((message: PlaygroundMessage) => {
    stop();
    openEditDialog(message);
  }, [openEditDialog, stop]);

  const saveEdit = useCallback((id: string, draft: PlaygroundMessageDraft) => {
    setMessages(current => {
      const index = current.findIndex(message => message.id === id);
      if (index < 0) return current;
      return current.slice(0, index + 1).map(message => {
        if (message.id !== id) return message;
        const { assistantOutput: _assistantOutput, imageUrl: _imageUrl, ...kept } = message;
        const imageUrl = message.role === 'user' ? draft.imageUrl.trim() : '';
        return { ...kept, text: draft.text.trim(), ...(imageUrl ? { imageUrl } : {}) };
      });
    });
    closeEditDialog();
  }, [closeEditDialog]);

  const removeMessage = useCallback((id: string) => {
    stop();
    setMessages(current => current.slice(0, current.findIndex(message => message.id === id)));
    closeEditDialog();
  }, [closeEditDialog, stop]);

  const handleToggleImage = useCallback(() => {
    if (showImage) setImageUrl('');
    setShowImage(value => !value);
  }, [showImage]);

  const lastMessageId = messages.length === 0 ? null : messages[messages.length - 1]!.id;

  const settingsContent = (
    <PlaygroundSettings
      cap={cap}
      catalog={catalog}
      customDraft={customDraft}
      customError={customError}
      effortOptions={effortOptions}
      keyId={keyId}
      matchingModels={matchingModels}
      modelQuery={modelQuery}
      onApiChange={handleApiChange}
      onCustomDraftChange={handleCustomDraftChange}
      onKeyChange={handleKeyChange}
      onModelQueryChange={setModelQuery}
      onModelSelect={handleModelSelect}
      onReasoningEffortChange={setReasoningEffort}
      playgroundApi={playgroundApi}
      reasoningEffort={reasoningEffort}
      selectedKey={selectedKey}
      selectedModel={selectedModel}
      sortedKeys={sortedKeys}
    />
  );

  return (
    <>
      <PageHeader
        actions={narrow ? <Button appearance="subtle" aria-label={t('playground.settings.title')} icon={<SettingsRegular />} onClick={() => setSettingsOpen(true)} /> : undefined}
        title={t('playground.title')}
      />
      <section className={`h-full min-h-[560px] min-w-0 grid grid-cols-[minmax(0,1fr)_320px] ${PANE_GAP_CLASS} max-[1100px]:grid-cols-1`}>
        <div className="min-h-0 min-w-0 grid grid-rows-[auto_minmax(0,1fr)_auto] gap-3">
          <div className="grid gap-2">
            <Button
              appearance="subtle"
              aria-expanded={showSystem}
              className="w-fit !min-w-0"
              icon={showSystem ? <ChevronUpRegular /> : <ChevronDownRegular />}
              iconPosition="after"
              onClick={() => setShowSystem(value => !value)}
            >
              {t('playground.system')}
            </Button>
            {showSystem && (
              <Textarea
                aria-label={t('playground.system')}
                rows={2}
                value={system}
                placeholder={t('playground.systemPlaceholder')}
                onChange={(_, data) => setSystem(data.value)}
              />
            )}
          </div>
          <ScrollArea ref={scrollRef} axes="vertical" className="min-h-0 -m-1.5" contentClassName="flex min-h-full flex-col" noTabIndex viewportClassName="p-1.5">
            {loadError && <OutcomeMessageBar className="!mb-3" onDismiss={() => setLoadError(null)}>{loadError}</OutcomeMessageBar>}
            {requestError && <OutcomeMessageBar className="!mb-3" onDismiss={() => setRequestError(null)}>{requestError}</OutcomeMessageBar>}
            {loaderData.keys === null || loaderData.models === null
              ? <EmptyState className="flex-1 px-6" title={t('common.errors.viewUnavailable')} />
              : messages.length === 0 && !sending
                ? <div className="flex flex-1 items-center justify-center px-6"><EmptyStateLine>{t('playground.empty')}</EmptyStateLine></div>
                : null}
            <div className="mt-auto grid gap-3">
              {messages.map(message => (
                <PlaygroundMessageRow
                  key={message.id}
                  brandIconActionClassName={s.brandIconAction}
                  message={message}
                  messageActionsClassName={s.messageActions}
                  messageRowClassName={s.messageRow}
                  onDelete={removeMessage}
                  onEdit={beginEdit}
                  streaming={sending && message.role === 'assistant' && message.id === lastMessageId}
                />
              ))}
            </div>
          </ScrollArea>
          <MemoPlaygroundComposer
            canSend={sendTarget !== null}
            cancelLabel={t('ui.cancel')}
            draft={draft}
            imageEnabled={imageEnabled}
            imageLabel={t('playground.actions.image')}
            imagePlaceholder={t('playground.imagePlaceholder')}
            imageUnsupportedLabel={t('playground.errors.imageUnsupported')}
            imageUrl={imageUrl}
            newTopicDisabled={!messages.length && !sending}
            newTopicLabel={t('playground.actions.newTopic')}
            placeholder={t('playground.messagePlaceholder')}
            sendLabel={t('playground.actions.send')}
            sending={sending}
            showImage={showImage}
            stopLabel={t('playground.actions.stop')}
            onDraftChange={setDraft}
            onImageUrlChange={setImageUrl}
            onNewTopic={clearMessages}
            onSend={handleSend}
            onStop={stop}
            onToggleImage={handleToggleImage}
          />
        </div>

        {narrow ? <OverlayDrawer onOpenChange={(_, data) => setSettingsOpen(data.open)} open={settingsOpen} position="end" size="medium">
          <DrawerHeader><DrawerHeaderTitle action={<Button appearance="subtle" aria-label={t('playground.settings.close')} icon={<DismissRegular />} onClick={() => setSettingsOpen(false)} />}>{t('playground.settings.title')}</DrawerHeaderTitle></DrawerHeader>
          <DrawerBody className="!p-0 min-h-0">{settingsContent}</DrawerBody>
        </OverlayDrawer> : <Panel className="min-h-0 min-w-0 overflow-hidden" padding="flush">{settingsContent}</Panel>}
      </section>

      {editDialog.invocation && <PlaygroundEditDialog
        key={editDialog.invocation.key}
        imageEnabled={imageEnabled}
        message={editDialog.invocation.value}
        open={editDialog.isOpen}
        onOpenChange={open => { if (!open) closeEditDialog(); }}
        onSave={draft => saveEdit(editDialog.invocation!.value.id, draft)}
      />}
    </>
  );
}

function SettingsSection({ children, title }: { children: React.ReactNode; title: string }) {
  return <section className="grid gap-3 min-w-0"><SectionHeader level={2} title={title} />{children}</section>;
}
