import { MoreHorizontalRegular, SearchRegular } from '@fluentui/react-icons';
import 'monaco-editor/languages/features/json/register';
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';

import {
  bodyEditorLanguageFor,
  bodyEditorOptionsFor,
  isLargeBody,
  READONLY_JSON_LANGUAGE,
} from './body-editor-config';
import { EmptyStateLine } from './empty-state';
import * as monaco from './monaco';
import { PANEL_BAND_CLASS } from './panel';
import { TooltipIconButton } from './tooltip-icon-button';
import { useTranslation } from './translation';
import { copyOutcomeIcon, useCopyLabel, useCopyToClipboard } from './use-copy-to-clipboard';
import { DARK_SCHEME_QUERY, useMediaQuery } from '@floway-dev/web-lib';
import {
  Button,
  Menu,
  MenuItem,
  MenuItemCheckbox,
  MenuList,
  MenuPopover,
  MenuTrigger,
  Spinner,
  monoEditorFont,
} from '@floway-dev/web-winui';

let readonlyJsonRegistered = false;

const ensureReadonlyJsonLanguage = (): void => {
  if (readonlyJsonRegistered) return;
  readonlyJsonRegistered = true;
  // Separate language ID so large read-only bodies keep JSON syntax
  // highlighting via Monaco's line tokenizer without mirroring megabytes into
  // json.worker or disabling JSON diagnostics for the editable JsonEditor.
  monaco.languages.register({ id: READONLY_JSON_LANGUAGE });
  monaco.languages.setMonarchTokensProvider(READONLY_JSON_LANGUAGE, {
    tokenizer: {
      root: [
        [/[ \t\r\n]+/, 'white'],
        [/"[^"\\]*(?:\\.[^"\\]*)*"(?=\s*:)/, 'string.key.json'],
        [/"[^"\\]*(?:\\.[^"\\]*)*"/, 'string.value.json'],
        [/-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/, 'number.json'],
        [/\b(?:true|false|null)\b/, 'keyword.json'],
        [/[{}[\],:]/, 'delimiter'],
      ],
    },
  });
};

export function BodyEditor({
  text,
  json,
  label,
  toolbarStart,
  emptyText,
  loading = false,
}: {
  text: string;
  json: boolean;
  label: string;
  toolbarStart?: ReactNode | undefined;
  emptyText?: string | undefined;
  loading?: boolean | undefined;
}) {
  const { t } = useTranslation();
  const large = useMemo(() => isLargeBody(text), [text]);
  const [wrapOverride, setWrapOverride] = useState<{ text: string; enabled: boolean } | null>(null);
  const wrap = wrapOverride?.text === text ? wrapOverride.enabled : !large;
  const { copy, outcomeFor } = useCopyToClipboard();
  const copyLabel = useCopyLabel();
  const containerRef = useRef<HTMLDivElement>(null);
  const editorRef = useRef<monaco.editor.IStandaloneCodeEditor | null>(null);
  const dark = useMediaQuery(DARK_SCHEME_QUERY);
  const initialDarkRef = useRef(dark);
  const initialOptionsRef = useRef({ label, large, wrap });

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    ensureReadonlyJsonLanguage();
    // Reuse the owning monospace tokens; Monaco virtualizes long lines and documents.
    // https://microsoft.github.io/monaco-editor/typedoc/interfaces/editor.IStandaloneEditorConstructionOptions.html
    const style = getComputedStyle(container);
    const editor = monaco.editor.create(container, {
      automaticLayout: true,
      codeLens: false,
      detectIndentation: false,
      ...monoEditorFont(300),
      ...bodyEditorOptionsFor(initialOptionsRef.current),
      largeFileOptimizations: true,
      padding: { top: Number.parseFloat(style.getPropertyValue('--spacingVerticalS')), bottom: Number.parseFloat(style.getPropertyValue('--spacingVerticalS')) },
      minimap: { enabled: false },
      readOnly: true,
      domReadOnly: true,
      scrollBeyondLastLine: false,
      tabSize: 2,
      theme: initialDarkRef.current ? 'vs-dark' : 'vs',
      model: monaco.editor.createModel('', 'plaintext'),
    });
    editorRef.current = editor;
    return () => {
      const model = editor.getModel();
      editor.dispose();
      model?.dispose();
      editorRef.current = null;
    };
  }, []);

  // Apply large-body editor options before swapping the model so transitioning
  // from a small wrapped document to a multi-megabyte document never triggers
  // word wrapping, folding, or bracket-tree passes on the incoming model.
  useEffect(() => {
    editorRef.current?.updateOptions(bodyEditorOptionsFor({ label, large, wrap }));
  }, [label, large, wrap]);

  useEffect(() => {
    const editor = editorRef.current;
    if (!editor) return;
    const language = bodyEditorLanguageFor(json, large);
    const previous = editor.getModel();
    // Swap in a fresh model and dispose the old one rather than mutating via
    // setValue so previous multi-megabyte buffers and edit histories are freed.
    const next = monaco.editor.createModel(text, language);
    editor.setModel(next);
    previous?.dispose();
    editor.setScrollTop(0);
    editor.setScrollLeft(0);
  }, [text, json, large]);

  useEffect(() => { editorRef.current?.updateOptions({ theme: dark ? 'vs-dark' : 'vs' }); }, [dark]);

  return <div className="h-full min-h-0 flex flex-col">
    <div className={`${PANEL_BAND_CLASS} flex items-center gap-2 min-w-0 shrink-0`}>
      <div className="min-w-0">{toolbarStart}</div>
      <div className="ml-auto flex items-center gap-2 shrink-0">
        <TooltipIconButton icon={<SearchRegular />} label={t('ui.bodyViewer.find')} onClick={() => void editorRef.current?.getAction('actions.find')?.run()} />
        <TooltipIconButton icon={copyOutcomeIcon(outcomeFor())} label={copyLabel(outcomeFor(), t('ui.copy.action'))} onClick={() => copy(text)} />
        <Menu checkedValues={{ wrap: wrap ? ['on'] : [] }} onCheckedValueChange={(_, data) => {
          const enabled = data.checkedItems.includes('on');
          setWrapOverride({ text, enabled });
        }}>
          <MenuTrigger disableButtonEnhancement><Button size="small" appearance="subtle" icon={<MoreHorizontalRegular />} aria-label={t('ui.bodyViewer.options')} /></MenuTrigger>
          <MenuPopover><MenuList>
            {json && !large && <MenuItem onClick={() => void editorRef.current?.getAction('editor.foldLevel2')?.run()}>{t('ui.bodyViewer.fold')}</MenuItem>}
            {json && !large && <MenuItem onClick={() => void editorRef.current?.getAction('editor.unfoldAll')?.run()}>{t('ui.bodyViewer.unfold')}</MenuItem>}
            <MenuItemCheckbox name="wrap" value="on">{t('ui.bodyViewer.wrap')}</MenuItemCheckbox>
          </MenuList></MenuPopover>
        </Menu>
      </div>
    </div>
    {!loading && !text && emptyText && <EmptyStateLine className="p-4">{emptyText}</EmptyStateLine>}
    <div className="relative flex-1 min-h-0 min-w-0">
      <div className="h-full w-full" ref={containerRef} />
      {loading && <div aria-busy="true" className="absolute inset-0 flex items-center justify-center bg-[var(--colorNeutralBackground1)]/75">
        <Spinner />
      </div>}
    </div>
  </div>;
}

export default BodyEditor;
