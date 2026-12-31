import { CubeRegular, MoreHorizontal16Regular, PeopleRegular, PersonRegular, TextAsteriskRegular } from '@fluentui/react-icons';
import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { ComponentProps, ReactNode, RefObject } from 'react';

import type { ControlPlaneModel, PermissionsGroup, PermissionsUser, UpstreamOption } from '../../api/types';
import { type TFunction, useTranslation } from '../../i18n/translation';
import { GroupIdentity } from '../groups/identity';
import { UpstreamBadge } from '../upstreams/upstream-kind-badge';
import { UserIdentity } from '../users/identity';
import { collectionScope, hasUpstreamInstance, scopeKind, scopeResourceId, scopeResourceName, type ScopeKind } from './scope';
import type { AccessScope } from '@floway-dev/gateway-access-control';
import { FieldClearIcon, InlineCombobox, TooltipIconButton } from '@floway-dev/web-ui';
import { highlight, prismTokenStyles } from '@floway-dev/web-ui/prism';
import { Option, Tooltip, makeStyles, mergeClasses } from '@floway-dev/web-winui';

type Part = 'kind' | 'instance' | 'model';
type InstanceKind = Exclude<ScopeKind, 'self'>;

const useStyles = makeStyles({ regex: prismTokenStyles });
const NAVIGATION_KEYS = new Set(['ArrowDown', 'ArrowUp', 'Home', 'End', 'PageDown', 'PageUp']);

export interface ScopeExpressionData {
  groups: PermissionsGroup[];
  models: ControlPlaneModel[];
  upstreams: UpstreamOption[];
  users: PermissionsUser[];
}

export function ScopeEditor(props: Omit<ComponentProps<typeof ScopeExpression>, 'framed'>) {
  return <ScopeExpression {...props} framed />;
}

export function ScopeExpression({ className, data, framed = false, onChange, onNavigate, purpose = 'scope', readOnly = false, value }: {
  className?: string | undefined;
  data: ScopeExpressionData;
  framed?: boolean | undefined;
  onChange?: ((value: AccessScope | null) => void) | undefined;
  onNavigate?: ((value: AccessScope | null) => void) | undefined;
  purpose?: 'scope' | 'filter' | undefined;
  readOnly?: boolean | undefined;
  value: AccessScope | null;
}) {
  const { t } = useTranslation();
  const expressionRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const [draft, setDraft] = useState<{ part: Part; query: string; dirty: boolean } | null>(null);
  const [pendingKind, setPendingKind] = useState<ScopeKind | null>(null);
  const keyboardNavigatedRef = useRef(false);
  if (readOnly && draft) setDraft(null);
  const active = draft?.part ?? null;
  const query = draft?.query ?? '';
  const kind = (purpose === 'scope' ? pendingKind : null) ?? scopeKind(value);
  const interactive = !readOnly || onNavigate !== undefined;

  const resetInput = (part: Part | null, nextQuery = '') => {
    keyboardNavigatedRef.current = false;
    setDraft(part && { part, query: nextQuery, dirty: false });
  };
  const closeInput = () => {
    resetInput(null);
    if (value !== null) setPendingKind(null);
  };
  const activate = (part: Part) => {
    if (onNavigate) {
      onNavigate(part === 'kind'
        ? collectionScope(kind)
        : part === 'instance' && hasUpstreamInstance(value)
          ? { kind: 'upstream', upstreamId: value.upstreamId }
          : value);
      return;
    }
    if (readOnly) return;
    if (active === part) inputRef.current?.focus();
    else resetInput(part, partValue(part, kind, value, data, t));
  };
  const commitOption = (part: Part, option: string, advance = true) => {
    if (part === 'kind') {
      const nextKind = option as ScopeKind;
      if (nextKind !== scopeKind(value) || purpose === 'filter') onChange?.(collectionScope(nextKind));
      const next = advance && nextKind !== 'self' ? nextKind : null;
      setPendingKind(next);
      resetInput(next && 'instance');
      return;
    }
    if (part === 'instance') {
      if (kind !== null && kind !== 'self') onChange?.(RESOURCES[kind].toScope(option, value, purpose));
      setPendingKind(null);
      resetInput(kind === 'upstream' && advance ? 'model' : null);
      return;
    }
    if (!hasUpstreamInstance(value)) return;
    const model = { kind: option.startsWith('regex:') ? 'regex' : 'exact', value: option.slice(6) } as const;
    onChange?.({ kind: 'upstreamModel', upstreamId: value.upstreamId, model });
    closeInput();
  };

  const options = useMemo(() => optionsFor(active, kind, query, value, data, t), [active, data, kind, query, t, value]);
  const defaultOption = options.find(option => option.matched) ?? null;
  const commitBlur = () => {
    if (draft?.dirty && query.trim() && defaultOption && defaultOption.value !== currentOptionValue(active, kind, value)) {
      commitOption(draft.part, defaultOption.value, false);
    } else closeInput();
  };
  const onInputBlur: NonNullable<ComponentProps<typeof InlineCombobox>['onBlur']> = event => {
    const input = inputRef.current;
    if (!input || input !== event.target) return;
    const next = event.relatedTarget;
    // A submit click reads the parent's scope after focus leaves this editor.
    // Internal focus and option selection must still be able to replace a draft.
    if (next instanceof HTMLElement && !next.closest('[role="listbox"]') && !expressionRef.current?.contains(next)) {
      commitBlur();
      return;
    }
    // A replaced editor, even for the same segment, must not commit its predecessor's draft.
    window.setTimeout(() => {
      if (inputRef.current === input && document.activeElement !== input) commitBlur();
    });
  };
  const commitEnter = () => {
    if (active === null) return;
    const candidate = query.trim() === '' ? (options[0] ?? null) : defaultOption;
    if (candidate !== null) commitOption(active, candidate.value);
    else closeInput();
  };

  const model = active === 'model';
  const ModelIcon = value?.kind === 'upstreamModel' && value.model.kind === 'regex' ? TextAsteriskRegular : CubeRegular;
  const input = active === null ? null : <span className={mergeClasses('floway-scope-expression-part', active === 'kind' && 'floway-scope-expression-kind')}>
    {model && <ModelIcon className="floway-scope-expression-model-icon" />}
    <InlineCombobox
      aria-label={t(`permissions.scope.${active}`)}
      autoComplete="off"
      autoFocus
      className={model ? 'font-mono' : undefined}
      defaultOpen
      // Unmatched resources remain visible, but must not become an automatic
      // Tab completion just because they are first in the open list.
      // https://github.com/microsoft/fluentui/blob/4aa1084999a8c1ac7245724ad6c76210fe80acf6/packages/react-components/react-combobox/library/src/components/Listbox/useListbox.ts#L169-L183
      // https://github.com/microsoft/fluentui/blob/4aa1084999a8c1ac7245724ad6c76210fe80acf6/packages/react-components/react-combobox/library/src/utils/useTriggerSlot.ts#L216-L218
      disableAutoFocus={!model}
      emptyMessage={t('permissions.scope.noMatches')}
      freeform={model}
      name={`scope-${active}`}
      onBlur={onInputBlur}
      onChange={event => {
        keyboardNavigatedRef.current = false;
        const nextQuery = model && purpose === 'scope' ? event.target.value.replace(/^\//, '').replace(/\/$/, '') : event.target.value;
        setDraft({ part: active, query: nextQuery, dirty: true });
      }}
      onOptionSelect={(_, option) => option.optionValue && commitOption(active, option.optionValue)}
      ref={inputRef}
      spellCheck={false}
      value={query}
    >
      {options.map(option => <Option key={option.key} text={option.text} value={option.value}>
        <span className={mergeClasses('floway-scope-expression-option', option.dimmed && 'floway-scope-expression-dimmed')}>{option.content}</span>
      </Option>)}
    </InlineCombobox>
  </span>;

  const hasInstance = kind !== null && kind !== 'self' && RESOURCES[kind].hasInstance(value);
  const showInstance = kind !== null && kind !== 'self' && (active === 'instance' || hasInstance || (!readOnly && active === null));
  const showModel = kind === 'upstream' && hasUpstreamInstance(value) && (active === 'model' || value.kind === 'upstreamModel' || (!readOnly && active === null));
  const lastPart: Part = showModel ? 'model' : showInstance ? 'instance' : 'kind';
  const editable = !readOnly && !onNavigate;
  const deepestPart: Part | null = value?.kind === 'upstreamModel' || active === 'model'
    ? 'model'
    : hasInstance || active === 'instance'
      ? 'instance'
      : kind !== null || active === 'kind' ? 'kind' : null;
  const discardSegment = (part: Part, reason: 'remove' | 'backspace') => {
    setPendingKind(null);
    if (part === 'kind') {
      resetInput(reason === 'backspace' ? 'kind' : null);
      if (value !== null) onChange?.(null);
      return;
    }
    const previous: Part = part === 'model' ? 'instance' : 'kind';
    const next = part === 'model'
      ? (value?.kind === 'upstreamModel' ? { kind: 'upstream' as const, upstreamId: value.upstreamId } : value)
      : (hasInstance ? collectionScope(kind) : value);
    resetInput(previous, partValue(previous, kind, next, data, t));
    if (next !== value) onChange?.(next);
    inputRef.current?.focus();
  };
  const segment = (part: Part, empty: boolean) => ({
    part,
    input,
    interactive,
    keyboardNavigatedRef,
    active: active === part,
    dirty: draft?.dirty === true,
    onActivate: () => activate(part),
    onBackspace: editable && empty ? () => discardSegment(part, 'backspace') : undefined,
    onCancel: closeInput,
    onEnter: commitEnter,
  });

  const instanceToken = showInstance && hasInstance && value !== null ? RESOURCES[kind].token(scopeResourceId(value), data, t) : null;
  const expression = <div
    aria-label={interactive ? t('permissions.fields.scope') : undefined}
    className={mergeClasses('floway-scope-expression', !framed && className)}
    onMouseDown={onNavigate ? event => event.preventDefault() : undefined}
    ref={expressionRef}
    role={interactive ? 'group' : undefined}
  >
    <Segment {...segment('kind', active === 'kind' && query === '' && value !== null)} token={kind === null
      ? (readOnly ? null : { append: true, label: t('permissions.scope.kind') })
      : { className: 'floway-scope-expression-kind', content: kindLabel(kind, t) }} />
    {showInstance && <Segment {...segment('instance', active === 'instance' ? query === '' : !hasInstance)} token={instanceToken
      ? (instanceToken.found
          ? { content: instanceToken.content }
          : { className: 'floway-scope-expression-dimmed', content: <>{instanceToken.icon}<span className="floway-control-label">{t('permissions.scope.unknownLabel')}</span></>, tooltip: instanceToken.description })
      : { append: true, label: t('permissions.scope.instance') }} />}
    {showModel && <Segment {...segment('model', active === 'model' ? query === '' : value.kind !== 'upstreamModel')} token={value.kind === 'upstreamModel'
      ? { content: <ModelContent kind={value.model.kind} pattern={value.model.value} /> }
      : { append: true, label: t('permissions.scope.model') }} />}
  </div>;

  if (!framed) return expression;
  const isWhitespace = (target: EventTarget, root: HTMLElement) => target === root || target === expressionRef.current;
  return <div
    aria-disabled={readOnly ? true : undefined}
    className={mergeClasses('floway-scope-editor', className)}
    onClick={event => { if (!readOnly && isWhitespace(event.target, event.currentTarget)) activate(lastPart); }}
    onMouseDown={event => {
      if (!readOnly && (isWhitespace(event.target, event.currentTarget)
        || (event.target instanceof Element && !expressionRef.current?.contains(event.target)))) {
        event.preventDefault();
      }
    }}
  >
    {expression}
    {kind !== null && deepestPart !== null && <TooltipIconButton
      disabled={readOnly}
      icon={<FieldClearIcon />}
      label={t('permissions.actions.removeScopeSegment')}
      onClick={() => discardSegment(deepestPart, 'remove')}
    />}
  </div>;
}

interface TokenSpec {
  append?: boolean;
  className?: string;
  content?: ReactNode;
  label?: string;
  tooltip?: string;
}

function Segment({ active, dirty, input, interactive, keyboardNavigatedRef, onActivate, onBackspace, onCancel, onEnter, part, token }: {
  active: boolean;
  dirty: boolean;
  input: ReactNode;
  interactive: boolean;
  keyboardNavigatedRef: RefObject<boolean>;
  onActivate: () => void;
  onBackspace?: (() => void) | undefined;
  onCancel: () => void;
  onEnter: () => void;
  part: Part;
  token: TokenSpec | null;
}) {
  const triggerRef = useRef<HTMLButtonElement>(null);
  const restoreFocus = useRef(false);
  useLayoutEffect(() => {
    if (!active && restoreFocus.current) {
      restoreFocus.current = false;
      triggerRef.current?.focus();
    }
  }, [active]);
  const readOnly = active || !interactive;
  let children: ReactNode = null;
  if (token !== null) {
    const classes = mergeClasses('floway-scope-expression-part', token.append && 'floway-scope-expression-append', token.className);
    const body = token.append ? <MoreHorizontal16Regular /> : typeof token.content === 'string' ? <span className="floway-control-label">{token.content}</span> : token.content;
    const node = readOnly
      ? <span className={classes}>{body}</span>
      : <button aria-label={token.label} className={classes} onClick={onActivate} ref={triggerRef} type="button">{body}</button>;
    children = token.tooltip
      ? <Tooltip content={token.tooltip} relationship="description">
          <span className="winui-focus-rect inline-flex max-w-full" tabIndex={readOnly ? 0 : undefined}>{node}</span>
        </Tooltip>
      : node;
  }
  return <span className="floway-scope-expression-segment" data-scope-part={part} onKeyDownCapture={event => {
    if (event.nativeEvent.isComposing) return;
    const modified = event.altKey || event.ctrlKey || event.metaKey;
    const key = event.key;
    let handle: (() => void) | undefined;
    if (active && NAVIGATION_KEYS.has(key)) {
      keyboardNavigatedRef.current = true;
    } else if (active && key === 'Escape') {
      restoreFocus.current = true;
      handle = onCancel;
    } else if (!modified && key === 'Backspace') {
      handle = onBackspace;
    } else if (active && !modified && key === 'Enter') {
      if (keyboardNavigatedRef.current && event.target instanceof HTMLElement && event.target.getAttribute('aria-activedescendant')) return;
      handle = onEnter;
    }
    if (!handle) return;
    event.preventDefault();
    event.stopPropagation();
    handle();
  }}>
    <span aria-hidden="true" className="floway-scope-expression-slash" onClick={interactive ? onActivate : undefined} onMouseDown={interactive ? event => event.preventDefault() : undefined}><span className="floway-control-label">/</span></span>
    {active
      ? <span className="floway-scope-expression-part-editor" data-pristine={!dirty ? true : undefined}>
          {!dirty && <span aria-hidden className="floway-scope-expression-part-preview" inert>{children}</span>}
          <span className="floway-scope-expression-part-control">{input}</span>
        </span>
      : children}
  </span>;
}

function ModelContent({ kind, pattern }: { kind: 'exact' | 'regex'; pattern: string }) {
  const styles = useStyles();
  return kind === 'exact'
    ? <><CubeRegular className="floway-scope-expression-model-icon" /><span className="floway-control-label font-mono" translate="no">{pattern}</span></>
    : <><TextAsteriskRegular className="floway-scope-expression-model-icon" /><span className={mergeClasses('floway-control-label font-mono floway-scope-expression-regex', styles.regex)} translate="no"><span className="token regex">/<span dangerouslySetInnerHTML={{ __html: highlight(pattern, 'regex') }} />/</span></span></>;
}

interface ScopeOption { key: string; value: string; text: string; content: ReactNode; dimmed?: boolean; matched: boolean }

type InstanceToken = { found: true; content: ReactNode } | { found: false; description: string; icon?: ReactNode };

interface ResourceDescriptor {
  hasInstance: (scope: AccessScope | null) => boolean;
  toScope: (id: string, current: AccessScope | null, purpose: 'scope' | 'filter') => AccessScope;
  options: (data: ScopeExpressionData, needle: string) => ScopeOption[];
  token: (id: string, data: ScopeExpressionData, t: TFunction) => InstanceToken;
}

const RESOURCES: Record<InstanceKind, ResourceDescriptor> = {
  upstream: {
    hasInstance: hasUpstreamInstance,
    toScope: (id, current, purpose) => current?.kind === 'upstreamModel' && purpose !== 'filter'
      ? { ...current, upstreamId: id }
      : { kind: 'upstream', upstreamId: id },
    options: (data, needle) => data.upstreams.map(upstream => ({
      key: upstream.id,
      value: upstream.id,
      text: upstream.name,
      content: <UpstreamBadge label={upstream.name} upstream={upstream} />,
      matched: upstream.name.toLowerCase().includes(needle) || upstream.id.toLowerCase().includes(needle),
    })),
    token: (id, data, t) => {
      const upstream = data.upstreams.find(candidate => candidate.id === id);
      return upstream
        ? { found: true, content: <UpstreamBadge label={upstream.name} upstream={upstream} /> }
        : { found: false, description: t('permissions.scope.unknownUpstreamId', { id }) };
    },
  },
  user: {
    hasInstance: scope => scope?.kind === 'user',
    toScope: id => ({ kind: 'user', userId: Number(id) }),
    options: (data, needle) => data.users.map(user => ({
      key: String(user.id),
      value: String(user.id),
      text: user.username,
      content: <UserIdentity email={user.email} isAdmin={user.isAdmin} username={user.username} />,
      matched: user.username.toLowerCase().includes(needle),
    })),
    token: (id, data, t) => {
      const user = data.users.find(candidate => candidate.id === Number(id));
      return user
        ? { found: true, content: <UserIdentity email={user.email} isAdmin={user.isAdmin} username={user.username} /> }
        : { found: false, description: t('permissions.scope.unknownUserId', { id }), icon: <PersonRegular /> };
    },
  },
  group: {
    hasInstance: scope => scope?.kind === 'group',
    toScope: id => ({ kind: 'group', groupId: Number(id) }),
    options: (data, needle) => data.groups.map(group => ({
      key: String(group.id),
      value: String(group.id),
      text: group.name,
      content: <GroupIdentity group={group} />,
      matched: group.name.toLowerCase().includes(needle),
    })),
    token: (id, data, t) => {
      const group = data.groups.find(candidate => candidate.id === Number(id));
      return group
        ? { found: true, content: <GroupIdentity group={group} /> }
        : { found: false, description: t('permissions.scope.unknownGroupId', { id }), icon: <PeopleRegular /> };
    },
  },
};

const currentOptionValue = (part: Part | null, kind: ScopeKind | null, value: AccessScope | null): string | null => {
  if (part === 'kind') return kind;
  if (part === 'instance' && value !== null && kind !== null && kind !== 'self' && RESOURCES[kind].hasInstance(value)) {
    return scopeResourceId(value);
  }
  return part === 'model' && value?.kind === 'upstreamModel' ? `${value.model.kind}:${value.model.value}` : null;
};

const partitionMatched = (items: ScopeOption[]): ScopeOption[] => [
  ...items.filter(item => item.matched),
  ...items.filter(item => !item.matched),
];

const optionsFor = (
  active: Part | null,
  kind: ScopeKind | null,
  query: string,
  value: AccessScope | null,
  data: ScopeExpressionData,
  t: TFunction,
): ScopeOption[] => {
  const trimmed = query.trim();
  const needle = trimmed.toLowerCase();
  let preferred: ScopeOption[] = [];
  let ordered: ScopeOption[] = [];

  if (active === 'kind') {
    ordered = partitionMatched((['self', 'user', 'upstream', 'group'] as const).map(candidate => {
      const label = kindLabel(candidate, t);
      return {
        key: candidate,
        value: candidate,
        text: label,
        content: label,
        matched: candidate.startsWith(needle) || label.toLowerCase().startsWith(needle),
      };
    }));
  } else if (active === 'instance' && kind !== null && kind !== 'self') {
    ordered = partitionMatched(RESOURCES[kind].options(data, needle));
  } else if (active === 'model' && hasUpstreamInstance(value)) {
    const ids = [...new Set(data.models.filter(model => model.upstreams.some(upstream => upstream.id === value.upstreamId)).map(model => model.id))]
      .sort((a, b) => a.localeCompare(b));
    let pattern: RegExp | null = null;
    if (trimmed) {
      try { pattern = new RegExp(trimmed); } catch (error) {
        if (!(error instanceof SyntaxError)) throw error;
      }
    }
    const base = ids.map((id): ScopeOption => ({
      key: id,
      value: `exact:${id}`,
      text: id,
      content: <ModelContent kind="exact" pattern={id} />,
      matched: id.toLowerCase().includes(needle) || pattern?.test(id) === true,
    }));
    const custom: ScopeOption[] = [];
    if (trimmed && !ids.includes(trimmed)) {
      custom.push({ key: `literal:${trimmed}`, value: `exact:${trimmed}`, text: trimmed, content: <ModelContent kind="exact" pattern={trimmed} />, dimmed: true, matched: true });
    }
    if (pattern !== null) {
      const regexOption: ScopeOption = { key: `regex:${trimmed}`, value: `regex:${trimmed}`, text: `/${trimmed}/`, content: <ModelContent kind="regex" pattern={trimmed} />, matched: true };
      if (value.kind === 'upstreamModel' && value.model.kind === 'regex') preferred = [regexOption];
      else custom.push(regexOption);
    }
    ordered = [...preferred, ...base.filter(item => item.matched), ...custom, ...base.filter(item => !item.matched)];
  }

  // Exact text matches (preferring the current selection when names collide)
  // sit at the top so Enter, clicking the first candidate, and blur resolve
  // identically.
  if (trimmed !== '' && preferred.length === 0) {
    const current = currentOptionValue(active, kind, value);
    const exactCurrent = current === null
      ? -1
      : ordered.findIndex(option => option.matched && option.value === current && option.text.toLowerCase() === needle);
    const promotedIndex = exactCurrent >= 0
      ? exactCurrent
      : ordered.findIndex(option => option.matched && !option.dimmed && option.text.toLowerCase() === needle);
    if (promotedIndex > 0) {
      const [promoted] = ordered.splice(promotedIndex, 1);
      if (promoted) ordered.unshift(promoted);
    }
  }
  return ordered;
};

const kindLabel = (kind: ScopeKind, t: TFunction) => t(`permissions.scope.kinds.${kind}`);
const partValue = (part: Part, kind: ScopeKind | null, value: AccessScope | null, data: ScopeExpressionData, t: TFunction): string => {
  if (part === 'kind' && kind !== null) return kindLabel(kind, t);
  if (part === 'model' && value?.kind === 'upstreamModel') return value.model.value;
  if (part === 'instance' && value !== null) return scopeResourceName(value, data) ?? scopeResourceId(value);
  return '';
};
