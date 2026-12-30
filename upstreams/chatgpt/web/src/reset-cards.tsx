import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { chatgptApi, chatgptResetCreditIsUsable, type ChatGPTRecord } from './account';
import { useTranslation } from './translation';
import type { ChatGPTRateLimitResetCredit, ChatGPTRateLimitResetCredits } from '@floway-dev/upstream-chatgpt-control-plane';
import { WALL_CLOCK_REFRESH_MS } from '@floway-dev/upstream-web';
import { callApi, useNow } from '@floway-dev/web-lib';
import { AdaptiveTime, ConfirmDialog, OutcomeMessageBar, ResourceListActions, SectionHeader, useDialogInvocation, useRefresh } from '@floway-dev/web-ui';
import { Button, Text } from '@floway-dev/web-winui';

interface RedeemInvocation {
  credit: ChatGPTRateLimitResetCredit;
  idempotencyKey: string;
}

const outcomeKey = (code: string): 'reset' | 'alreadyRedeemed' | 'nothingToReset' | 'noCredit' | 'unknown' => {
  if (code === 'reset') return 'reset';
  if (code === 'already_redeemed') return 'alreadyRedeemed';
  if (code === 'nothing_to_reset') return 'nothingToReset';
  if (code === 'no_credit') return 'noCredit';
  return 'unknown';
};

const statusKey = (status: string): 'expired' | 'redeemed' | 'redeeming' | null => {
  if (status === 'expired' || status === 'redeemed' || status === 'redeeming') return status;
  return null;
};

export function ChatGPTResetCards({ onQuotaReset, record }: {
  onQuotaReset: () => void;
  record: ChatGPTRecord;
}) {
  const { t } = useTranslation();
  const now = useNow(WALL_CLOCK_REFRESH_MS);
  const [cards, setCards] = useState<ChatGPTRateLimitResetCredits | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [outcome, setOutcome] = useState<{ code: string; warning: string | null } | null>(null);
  const [redeemError, setRedeemError] = useState<string | null>(null);
  const [redeeming, setRedeeming] = useState(false);
  const redeemingRef = useRef(false);
  const redemptionKeys = useRef(new Map<string, string>());
  const dialog = useDialogInvocation<RedeemInvocation>();
  const envelope = useMemo(() => ({
    id: record.id,
    kind: 'chatgpt' as const,
    config: record.config,
    state: record.state,
    proxy_fallback_list: record.proxy_fallback_list,
  }), [record.config, record.id, record.proxy_fallback_list, record.state]);

  const { cancel: cancelLoad, refresh: load, refreshing: loading } = useRefresh(useCallback(async (signal: AbortSignal) => {
    setLoadError(null);
    const { data, error } = await callApi(() => chatgptApi['reset-credits'].$post(
      { json: { record: envelope } },
      { init: { signal } },
    ));
    if (signal.aborted) return;
    if (error) {
      setLoadError(t('upstreamVendors.chatgpt.editor.resetCards.loadError'));
      return;
    }
    setCards(data.reset_credits);
  }, [envelope, t]));

  useEffect(() => {
    if (record.id !== '' && !redeemingRef.current) void load();
  }, [load, record.id]);

  const redeem = async () => {
    const invocation = dialog.invocation?.value;
    if (!invocation || redeemingRef.current) return;
    redeemingRef.current = true;
    cancelLoad();
    setRedeeming(true);
    setRedeemError(null);
    try {
      const { data, error } = await callApi(() => chatgptApi['reset-credits'].consume.$post({
        json: {
          record: envelope,
          credit_id: invocation.credit.id,
          idempotency_key: invocation.idempotencyKey,
        },
      }));
      if (error) {
        setRedeemError(t('upstreamVendors.chatgpt.editor.resetCards.redeemError'));
        return;
      }
      setCards(data.reset_credits);
      if (data.outcome.code === 'nothing_to_reset') redemptionKeys.current.delete(invocation.credit.id);
      if (data.outcome.code === 'reset' || data.outcome.code === 'already_redeemed') onQuotaReset();
      setOutcome({ code: data.outcome.code, warning: data.refresh_error });
      dialog.close();
    } finally {
      redeemingRef.current = false;
      setRedeeming(false);
    }
  };

  const selected = dialog.invocation?.value.credit;
  const resultKey = outcome === null ? null : outcomeKey(outcome.code);

  return <section className="grid gap-3 border-0 border-t border-solid border-fui-divider pt-4">
    <SectionHeader
      level={3}
      title={t('upstreamVendors.chatgpt.editor.resetCards.title')}
      description={cards === null ? undefined : t('upstreamVendors.chatgpt.editor.resetCards.available', { count: cards.available_count })}
      actions={<ResourceListActions
        appearance="subtle"
        disabled={record.id === '' || dialog.isOpen || redeeming}
        onRefresh={() => void load()}
        refreshLabel={t('upstreamVendors.chatgpt.editor.resetCards.refresh')}
        refreshing={loading}
      />}
    />

    {cards !== null && cards.credits.length > 0 && <ul className="m-0 min-w-0 list-none p-0">
      {cards.credits.map(credit => {
        const usable = chatgptResetCreditIsUsable(credit, now);
        const knownStatus = credit.status === 'available'
          ? credit.expires_at !== null && Date.parse(credit.expires_at) <= now
            ? 'expired'
            : 'notApplicable'
          : statusKey(credit.status);
        return <li className="grid min-w-0 gap-2 border-0 border-t border-solid border-fui-divider py-3 first:border-t-0 first:pt-0 last:pb-0" key={credit.id}>
          <div className="flex items-center justify-between gap-3">
            <div className="grid min-w-0 gap-1">
              <Text weight="semibold">{credit.title ?? t('upstreamVendors.chatgpt.editor.resetCards.defaultTitle')}</Text>
              {credit.description && <Text size={200} className="text-fui-fg2">{credit.description}</Text>}
            </div>
            <Button appearance={usable ? 'primary' : 'secondary'} className="shrink-0" disabled={!usable || loading || loadError !== null || redeeming} onClick={() => {
              cancelLoad();
              const idempotencyKey = redemptionKeys.current.get(credit.id) ?? crypto.randomUUID();
              redemptionKeys.current.set(credit.id, idempotencyKey);
              setRedeemError(null);
              dialog.open({ credit, idempotencyKey });
            }}>
              {usable
                ? t('upstreamVendors.chatgpt.editor.resetCards.useShort')
                : knownStatus === null ? credit.status : t(`upstreamVendors.chatgpt.editor.resetCards.status.${knownStatus}`)}
            </Button>
          </div>
          <div className="flex flex-wrap justify-between gap-x-4 gap-y-1">
            <Text size={200} className="text-fui-fg3">
              <AdaptiveTime
                format={({ text }) => t('upstreamVendors.chatgpt.editor.resetCards.granted', { time: text })}
                intervalMs={WALL_CLOCK_REFRESH_MS}
                value={credit.granted_at}
              />
            </Text>
            <Text size={200} className="ml-auto text-right text-fui-fg3">{credit.expires_at === null
              ? t('upstreamVendors.chatgpt.editor.resetCards.noExpiry')
              : <AdaptiveTime
                  direction="any"
                  format={({ text }) => t('upstreamVendors.chatgpt.editor.resetCards.expires', { time: text })}
                  intervalMs={WALL_CLOCK_REFRESH_MS}
                  value={credit.expires_at}
                />}</Text>
          </div>
        </li>;
      })}
    </ul>}

    {cards !== null && cards.credits.length === 0 && !loading && !loadError && <Text size={200} className="text-fui-fg3">
      {t('upstreamVendors.chatgpt.editor.resetCards.empty')}
    </Text>}
    {loadError && <OutcomeMessageBar>{loadError}</OutcomeMessageBar>}
    {outcome && resultKey && <OutcomeMessageBar
      intent={resultKey === 'reset' || resultKey === 'alreadyRedeemed' ? 'success' : 'info'}
      onDismiss={() => setOutcome(null)}
    >
      <span>{resultKey === 'unknown'
        ? t('upstreamVendors.chatgpt.editor.resetCards.result.unknown', { code: outcome.code })
        : t(`upstreamVendors.chatgpt.editor.resetCards.result.${resultKey}`)}</span>
      {outcome.warning && <span>{t('upstreamVendors.chatgpt.editor.resetCards.refreshWarning')}</span>}
    </OutcomeMessageBar>}

    {dialog.invocation && selected && <ConfirmDialog
      key={dialog.invocation.key}
      actionIntent="primary"
      actionLabel={t('upstreamVendors.chatgpt.editor.resetCards.use')}
      busy={redeeming}
      error={redeemError}
      message={t('upstreamVendors.chatgpt.editor.resetCards.confirmMessage', { title: selected.title ?? t('upstreamVendors.chatgpt.editor.resetCards.defaultTitle') })}
      onConfirm={() => void redeem()}
      onDismissError={() => setRedeemError(null)}
      onExited={() => setRedeemError(null)}
      onOpenChange={open => { if (!open) dialog.close(); }}
      open={dialog.isOpen}
      title={t('upstreamVendors.chatgpt.editor.resetCards.confirmTitle')}
    />}
  </section>;
}
