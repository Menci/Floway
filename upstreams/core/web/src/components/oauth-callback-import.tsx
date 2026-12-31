import { CheckmarkCircleRegular } from '@fluentui/react-icons';
import { useEffect, useEffectEvent, useState } from 'react';

import { clearPkce, generatePkce, parseCallbackPaste, recallPkce, stashPkce } from '../lib/pkce';
import { useTranslation } from '../translation';
import type { UpstreamKind } from '@floway-dev/upstream-shared';
import { type ApiResult, errorMessage } from '@floway-dev/web-lib';
import { Textarea, OpenLinkLabel, OutcomeMessageBar, TooltipIconButton, copyOutcomeIcon, useCopyLabel, useCopyToClipboard } from '@floway-dev/web-ui';
import { Button, Field, Link, Spinner, Text } from '@floway-dev/web-winui';

export interface OAuthCallbackImportProps {
  readonly kind: UpstreamKind;
  readonly flowKind: string;
  readonly hasAccount: boolean;
  readonly hint?: string;
  readonly prepareKey?: string;
  readonly requestAuthorizeUrl: (params: { challenge: string; state: string }) => Promise<ApiResult<{ authorize_url: string }>>;
  readonly exchangeCallback: (params: { code: string; verifier: string; state: string }) => Promise<ApiResult<{ patch: { config?: unknown; state?: unknown } }>>;
  readonly onImported: (patch: { config?: unknown; state?: unknown }) => void;
}

export function OAuthCallbackImport({
  kind,
  flowKind,
  hasAccount,
  hint,
  prepareKey,
  requestAuthorizeUrl,
  exchangeCallback,
  onImported,
}: OAuthCallbackImportProps) {
  const identity = JSON.stringify([kind, flowKind, prepareKey]);
  return <CallbackForm
    key={identity}
    kind={kind}
    flowKind={flowKind}
    hasAccount={hasAccount}
    {...(hint === undefined ? {} : { hint })}
    requestAuthorizeUrl={requestAuthorizeUrl}
    exchangeCallback={exchangeCallback}
    onImported={onImported}
  />;
}

function CallbackForm({
  kind,
  flowKind,
  hasAccount,
  hint,
  requestAuthorizeUrl,
  exchangeCallback,
  onImported,
}: OAuthCallbackImportProps) {
  const { t } = useTranslation();
  const { copy, outcomeFor } = useCopyToClipboard();
  const copyLabel = useCopyLabel();
  const [callback, setCallback] = useState('');
  const [prepared, setPrepared] = useState<ApiResult<{ authorize_url: string }> | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const request = useEffectEvent(requestAuthorizeUrl);
  const authorizeUrl = prepared?.data?.authorize_url;

  useEffect(() => {
    if (prepared) return;
    let active = true;
    const prepare = async () => {
      const { challenge, state, verifier } = await generatePkce();
      // Either await can outlive a tab switch. Only the current flow may
      // store its verifier and publish the corresponding URL.
      if (!active) return;
      stashPkce(kind, flowKind, { verifier, state });
      const result = await request({ challenge, state });
      if (!active) return;
      setPrepared(result);
      if (result.error) setError(result.error.message);
    };
    void prepare();
    return () => { active = false; };
  }, [kind, flowKind, prepared]);

  const submit = async () => {
    setBusy(true); setError(null);
    let parsed: { code: string; state: string };
    let recalled: { verifier: string; state: string };
    try {
      parsed = parseCallbackPaste(callback);
      const found = recallPkce(kind, flowKind, parsed.state);
      if (!found) throw new Error(t('upstreamWeb.editor.oauth.unrecognized'));
      recalled = found;
    } catch (err) {
      setBusy(false); setError(errorMessage(err)); return;
    }
    const result = await exchangeCallback({ code: parsed.code, verifier: recalled.verifier, state: parsed.state });
    setBusy(false);
    if (result.error) { setError(result.error.message); return; }
    clearPkce(kind, flowKind);
    setCallback(''); setPrepared(null);
    onImported(result.data.patch);
  };

  return <div className="grid gap-3">
    {hint !== undefined && <Text size={200} className="text-fui-fg2">{hint}</Text>}
    <div className="flex items-center gap-2 min-w-0" aria-busy={!prepared}>
      <Link
        as="a"
        disabled={!authorizeUrl}
        href={authorizeUrl}
        target="_blank"
        rel="noopener noreferrer"
        aria-description={prepared ? undefined : t('upstreamWeb.editor.oauth.preparing')}
      >
        <OpenLinkLabel>{t('upstreamWeb.editor.oauth.openAuthorize')}</OpenLinkLabel>
      </Link>
      <TooltipIconButton
        disabled={!authorizeUrl}
        icon={copyOutcomeIcon(outcomeFor())}
        label={copyLabel(outcomeFor(), t('upstreamWeb.editor.oauth.copy'))}
        onClick={() => { if (authorizeUrl) copy(authorizeUrl); }}
      />
    </div>
    <Field label={t('upstreamWeb.editor.oauth.callback')}>
      <Textarea className="font-mono" rows={3} value={callback} onChange={(_, data) => setCallback(data.value)} />
    </Field>
    {error && <OutcomeMessageBar onDismiss={() => setError(null)}>{error}</OutcomeMessageBar>}
    <Button appearance="primary" disabledFocusable={busy || !prepared} icon={busy ? <Spinner size="tiny" /> : <CheckmarkCircleRegular />} onClick={() => void submit()}>
      {hasAccount ? t('upstreamWeb.editor.oauth.reimport') : t('upstreamWeb.editor.oauth.import')}
    </Button>
  </div>;
}
