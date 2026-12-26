import { ChevronDownRegular, ChevronUpRegular, PlayRegular, StopRegular } from '@fluentui/react-icons';
import { memo, useEffect, useMemo, useState } from 'react';

import { listTrialModels, type TrialUpstream } from '../../api/upstream-trials';
import { useTranslation } from '../../i18n/translation';
import { UpstreamBadge } from '../upstreams/upstream-kind-badge';
import { isPending, useTrialStore, type TrialTarget } from './store';
import { canTry, cheapKeys, matchesSearch, representative, tally, trialGroups, type TrialGroup, type TrialScope } from './targets';
import { useLocale } from '@floway-dev/web-i18n';
import { dateTime, formatDuration } from '@floway-dev/web-lib';
import {
  Checkbox,
  DialogShell,
  EmptyStateLine,
  Input,
  OutcomeMessageBar,
  StatusBadge,
  TooltipIconButton,
  useDangerTextClass,
} from '@floway-dev/web-ui';
import { Button, DialogActions, DialogTitle, Spinner, Text, Tooltip } from '@floway-dev/web-winui';

function TrialStatus({ trialKey }: { trialKey: string }) {
  const { t } = useTranslation();
  const locale = useLocale();
  const state = useTrialStore(store => store.states[trialKey]);
  if (state === undefined) return null;
  if (state.phase === 'queued') return <Text className="text-fui-fg3" size={200}>{t('upstreams.trial.queued')}</Text>;
  if (state.phase === 'running') return <Spinner label={t('upstreams.trial.running')} size="extra-tiny" />;
  const { durationMs, ok } = state.trial;
  return <Tooltip content={t('upstreams.trial.testedAt', { time: dateTime(state.at, locale) })} relationship="description">
    <span className="inline-flex items-center gap-2">
      <Text className="tabular-nums text-fui-fg2" size={200}>{formatDuration(durationMs, locale)}</Text>
      <StatusBadge tone={ok ? 'success' : 'danger'}>{t(ok ? 'upstreams.trial.ok' : 'upstreams.trial.failed')}</StatusBadge>
    </span>
  </Tooltip>;
}

const TrialRow = memo(function TrialRow({ onSelect, selected, target }: {
  /** Leaves out the checkbox where there is nothing to choose from. */
  onSelect: ((key: string, selected: boolean) => void) | null;
  selected: boolean;
  target: TrialTarget;
}) {
  const { t } = useTranslation();
  const dangerText = useDangerTextClass();
  const state = useTrialStore(store => store.states[target.key]);
  const run = useTrialStore(store => store.run);
  const { displayName, enabled, id, kind, trial } = target.model;
  const name = displayName ?? id;
  const failure = state?.phase === 'done' && !state.trial.ok ? state.trial : null;
  const about = [
    displayName !== null && displayName !== id ? id : null,
    kind === 'generation' ? null : t(`models.editor.kindValue.${kind}`),
    trial === null ? t('upstreams.trial.untestable') : trial === 'image' ? t('upstreams.trial.makesImage') : null,
    enabled ? null : t('upstreams.trial.disabled'),
  ].filter(part => part !== null).join(' · ');
  return <div className="flex min-h-11 items-center gap-2 border-0 border-t border-solid border-fui-divider py-1.5 [contain-intrinsic-height:auto_44px] [content-visibility:auto]" role="listitem">
    {onSelect !== null && <Checkbox
      aria-label={t('upstreams.trial.select', { name })}
      checked={selected}
      className="flex-none"
      disabled={trial === null}
      onChange={(_, data) => onSelect(target.key, data.checked === true)}
    />}
    <div className="grid min-w-0 flex-1 gap-0.5">
      <Text block size={300}>{name}</Text>
      {about !== '' && <Text block className="text-fui-fg3" size={200}>{about}</Text>}
      {failure !== null && <Text block className={`${dangerText} whitespace-pre-wrap`} size={200}>
        {[failure.status === null ? null : `HTTP ${failure.status}`, failure.error].filter(part => part !== null).join(' · ')}
      </Text>}
    </div>
    <span className="flex-none"><TrialStatus trialKey={target.key} /></span>
    <TooltipIconButton
      className="flex-none"
      disabled={trial === null}
      disabledFocusable={isPending(state)}
      icon={<PlayRegular />}
      label={t('upstreams.trial.testNamed', { name })}
      onClick={() => run([target])}
    />
  </div>;
});

function TrialGroupSection({ expanded, filtered, group, onExpand, onSelect, selected, single }: {
  expanded: boolean;
  /** Whether `group` holds only what the operator searched for. */
  filtered: boolean;
  group: TrialGroup;
  onExpand: (upstreamId: string, expanded: boolean) => void;
  onSelect: (keys: readonly string[], selected: boolean) => void;
  selected: ReadonlySet<string>;
  single: boolean;
}) {
  const { t } = useTranslation();
  const states = useTrialStore(store => store.states);
  const { targets, upstream } = group;
  const selectOne = useMemo(() => (key: string, isSelected: boolean) => onSelect([key], isSelected), [onSelect]);
  // What was chosen or tried stays in view, so a batch over many upstreams
  // reads without opening each of them.
  const isOpen = single || filtered || expanded;
  const visible = isOpen ? targets : targets.filter(({ key }) => selected.has(key) || states[key] !== undefined);
  const rows = visible.map(target => <TrialRow key={target.key} onSelect={selectOne} selected={selected.has(target.key)} target={target} />);
  if (single) return <div aria-label={upstream.name} className="grid min-w-0" role="list">{rows}</div>;

  const choosable = cheapKeys(targets);
  const chosen = targets.filter(({ key }) => selected.has(key)).length;
  return <section aria-label={upstream.name} className="grid min-w-0">
    <div className="flex min-h-11 min-w-0 items-center gap-2 border-0 border-t border-solid border-fui-divider py-1.5">
      <Checkbox
        aria-label={t('upstreams.trial.selectUpstream', { name: upstream.name })}
        checked={chosen === 0 ? false : choosable.length > 0 && choosable.every(key => selected.has(key)) ? true : 'mixed'}
        className="flex-none"
        disabled={choosable.length === 0 && chosen === 0}
        onChange={() => onSelect(chosen === 0 ? choosable : targets.map(({ key }) => key), chosen === 0)}
      />
      <span className="flex min-w-0 flex-1 items-center gap-2">
        <span className="inline-flex min-w-0"><UpstreamBadge label={upstream.name} upstream={upstream} /></span>
        {!upstream.enabled && <span className="flex-none"><StatusBadge tone="neutral">{t('upstreams.trial.disabled')}</StatusBadge></span>}
      </span>
      {filtered || targets.length === 0
        ? <Text className="flex-none text-fui-fg3" size={200}>{t('upstreams.models.count', { count: targets.length })}</Text>
        : <Button
            appearance="subtle"
            aria-expanded={expanded}
            className="flex-none"
            icon={expanded ? <ChevronUpRegular /> : <ChevronDownRegular />}
            iconPosition="after"
            onClick={() => onExpand(upstream.id, !expanded)}
            size="small"
          >
            {t('upstreams.models.count', { count: targets.length })}
          </Button>}
    </div>
    {rows.length > 0 && <div className="grid min-w-0 ps-6 max-[520px]:ps-3" role="list">{rows}</div>}
  </section>;
}

/**
 * Finds out whether upstreams answer. A scope of one upstream or one model is
 * tried as the dialog opens; everything else waits for the operator's choice.
 */
export function UpstreamTrialDialog({ onOpenChange, open, savedOnly = false, scope }: {
  onOpenChange: (open: boolean) => void;
  open: boolean;
  /** Says that what is being edited has to be saved before it is tried. */
  savedOnly?: boolean | undefined;
  scope: TrialScope;
}) {
  const { t } = useTranslation();
  const { clear, run, states, stop } = useTrialStore();
  const [upstreams, setUpstreams] = useState<TrialUpstream[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
  const [search, setSearch] = useState('');
  const [failedOnly, setFailedOnly] = useState(false);
  // The dialog is mounted per invocation, so its scope does not change.
  const [opened] = useState(scope);

  // Until the dialog closes rather than until it is gone, which may be much
  // later: nobody is there any more to stop what is still waiting.
  useEffect(() => {
    if (!open) return;
    clear();
    const controller = new AbortController();
    void listTrialModels(controller.signal).then(result => {
      if (controller.signal.aborted) return;
      if (result.error) { setError(result.error.message); return; }
      setUpstreams(result.data);
      const groups = trialGroups(result.data, opened);
      const first = opened.model === undefined
        ? groups
            .filter(({ upstream }) => upstream.enabled || opened.upstreamId !== undefined)
            .flatMap(group => representative(group) ?? [])
        : groups.flatMap(({ targets }) => targets.filter(canTry));
      setSelected(new Set(first.map(({ key }) => key)));
      if (opened.upstreamId !== undefined) run(first);
    });
    return () => { controller.abort(); stop(); };
  }, [clear, open, opened, run, stop]);

  const groups = useMemo(() => trialGroups(upstreams ?? [], opened), [opened, upstreams]);
  const all = useMemo(() => groups.flatMap(({ targets }) => targets), [groups]);
  const select = useMemo(() => (keys: readonly string[], isSelected: boolean) => setSelected(current => {
    const next = new Set(current);
    for (const key of keys) if (isSelected) next.add(key); else next.delete(key);
    return next;
  }), []);
  const expand = useMemo(() => (upstreamId: string, isExpanded: boolean) => setExpanded(current => {
    const next = new Set(current);
    if (isExpanded) next.add(upstreamId); else next.delete(upstreamId);
    return next;
  }), []);

  const count = tally(all, states);
  const hasFailed = (target: TrialTarget) => {
    const state = states[target.key];
    return state?.phase === 'done' && !state.trial.ok;
  };
  // A filter that nothing is left for would hide the list behind a control
  // that is no longer there.
  const onlyFailed = failedOnly && count.failed > 0;
  const filtered = search.trim() !== '' || onlyFailed;
  const visible = !filtered ? groups : groups
    .map(group => ({
      ...group,
      targets: group.targets.filter(target =>
        (matchesSearch(target, search) || group.upstream.name.toLowerCase().includes(search.trim().toLowerCase()))
        && (!onlyFailed || hasFailed(target))),
    }))
    .filter(({ targets }) => targets.length > 0);
  const chosen = all.filter(({ key }) => selected.has(key));
  const single = opened.upstreamId !== undefined;
  const oneModel = opened.model !== undefined;
  const name = groups[0]?.upstream.name ?? '';
  const title = oneModel
    ? t('upstreams.trial.titleModel', { name: opened.model!.id })
    : single ? t('upstreams.trial.titleUpstream', { name }) : t('upstreams.trial.title');

  return <DialogShell
    actions={<DialogActions>
      <Button onClick={() => onOpenChange(false)}>{t('upstreams.trial.close')}</Button>
      {count.pending > 0
        ? <Button icon={<StopRegular />} onClick={stop}>{t('upstreams.trial.stop')}</Button>
        : <Button
            appearance="primary"
            disabled={chosen.length === 0}
            icon={<PlayRegular />}
            onClick={() => run(chosen)}
          >
            {oneModel ? t('upstreams.trial.again') : t('upstreams.trial.testSelected', { count: chosen.length })}
          </Button>}
    </DialogActions>}
    onOpenChange={(_, data) => { if (!data.open) onOpenChange(false); }}
    open={open}
    title={<DialogTitle>{title}</DialogTitle>}
    width="editor"
  >
    <div className="grid gap-1">
      <Text block className="text-fui-fg2" size={200}>{t('upstreams.trial.hint')}</Text>
      {savedOnly && <Text block className="text-fui-fg2" size={200}>{t('upstreams.trial.savedOnly')}</Text>}
    </div>
    {error !== null && <OutcomeMessageBar>{error}</OutcomeMessageBar>}
    {upstreams === null && error === null && <Spinner className="justify-self-center" label={t('common.loading')} />}
    {upstreams !== null && all.length === 0 && <EmptyStateLine>
      {t(oneModel ? 'upstreams.trial.unknownModel' : 'upstreams.trial.empty')}
    </EmptyStateLine>}
    {all.length > 0 && !oneModel && <div className="grid gap-2">
      <Input
        aria-label={t('upstreams.trial.search')}
        onChange={(_, data) => setSearch(data.value)}
        placeholder={t('upstreams.trial.search')}
        value={search}
      />
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <Button onClick={() => setSelected(new Set(visible.flatMap(({ targets }) => cheapKeys(targets))))} size="small">{t('upstreams.trial.pickAll')}</Button>
        {!single && <Button
          onClick={() => setSelected(new Set(visible.flatMap(group => representative(group)?.key ?? [])))}
          size="small"
        >
          {t('upstreams.trial.pickOneEach')}
        </Button>}
        <Button disabled={selected.size === 0} onClick={() => setSelected(new Set())} size="small">{t('upstreams.trial.pickNone')}</Button>
        <span aria-live="polite" className="ms-auto flex flex-wrap items-center gap-x-3 text-fui-base200 text-fui-fg2">
          {count.pending > 0 && <span className="tabular-nums">{t('upstreams.trial.pending', { count: count.pending })}</span>}
          {count.ok > 0 && <span className="tabular-nums">{t('upstreams.trial.okCount', { count: count.ok })}</span>}
          {count.failed > 0 && <Checkbox
            checked={onlyFailed}
            label={t('upstreams.trial.onlyFailed', { count: count.failed })}
            onChange={(_, data) => setFailedOnly(data.checked === true)}
          />}
        </span>
      </div>
    </div>}
    {all.length > 0 && visible.length === 0 && <EmptyStateLine>{t('models.editor.noMatches')}</EmptyStateLine>}
    {oneModel
      ? all.length > 0 && <div className="grid min-w-0" role="list">
        {all.map(target => <TrialRow key={target.key} onSelect={null} selected target={target} />)}
      </div>
      : visible.length > 0 && <div className="grid min-w-0">
        {visible.map(group => <TrialGroupSection
          expanded={expanded.has(group.upstream.id)}
          filtered={filtered}
          group={group}
          key={group.upstream.id}
          onExpand={expand}
          onSelect={select}
          selected={selected}
          single={single}
        />)}
      </div>}
  </DialogShell>;
}
