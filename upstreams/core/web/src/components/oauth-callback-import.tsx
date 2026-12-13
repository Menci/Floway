import { CheckmarkCircleRegular } from '@fluentui/react-icons';
import { useCallback, useEffect, useRef, useState } from 'react';

import { clearPkce, generatePkce, parseCallbackPaste, recallPkce, stashPkce } from '../lib/pkce';
import { useTranslation } from '../translation';
import type { UpstreamKind } from '@floway-dev/upstream-shared';
import { type ApiResult, errorMessage } from '@floway-dev/web-lib';
import { Textarea, OpenLinkLabel, OutcomeMessageBar, TooltipIconButton, copyOutcomeIcon, useCopyLabel, useCopyToClipboard } from '@floway-dev/web-ui';
import { fluentComponents } from '@floway-dev/web-winui';

const { Button, Field, Link, Spinner, Text } = fluentComponents;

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
  const { t } = useTranslation();
  const { copy, outcomeFor } = useCopyToClipboard();
  const copyLabel = useCopyLabel();
  const [callback, setCallback] = useState('');
  const [authorizeUrl, setAuthorizeUrl] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const requestRef = useRef(requestAuthorizeUrl);
  // eslint-disable-next-line react-hooks/refs -- Keep the latest request callback without tearing down an in-flight prepare pass on unrelated parent renders.
  requestRef.current = requestAuthorizeUrl;

  // Two authorize-url requests can be outstanding at once — a tab switch
  // supersedes one, and the effect below re-fires on record identity changes.
  // The generation is taken before the stash as well as before the URL,
  // because a round trip separates them and an older call could otherwise stash
  // last, leaving a verifier that does not belong to the URL that was opened.
  const generation = useRef(0);
  const prepare = useCallback(async () => {
    const mine = ++generation.current;
    setBusy(true); setError(null);
    const pkce = await generatePkce();
    if (generation.current !== mine) return;
    stashPkce(kind, flowKind, { verifier: pkce.verifier, state: pkce.state });
    const result = await requestRef.current({ challenge: pkce.challenge, state: pkce.state });
    if (generation.current !== mine) return;
    setBusy(false);
    if (result.error) { setError(result.error.message); return; }
    setAuthorizeUrl(result.data.authorize_url);
  }, [flowKind, kind]);

  // Switching flow kinds (e.g. OAuth vs Setup Token) or record identities must
  // not leave the previous run's authorize URL behind — the URL and stashed
  // verifier must come from the same run.
  // eslint-disable-next-line react-hooks/set-state-in-effect -- Clearing the superseded URL is the reset that lets the next prepare run start clean.
  useEffect(() => { setAuthorizeUrl(null); }, [flowKind, prepareKey]);
  // eslint-disable-next-line react-hooks/set-state-in-effect -- Opening the tab starts an authorize-url request; the pending flag is the start of that work.
  useEffect(() => { if (!authorizeUrl) void prepare(); }, [authorizeUrl, prepare]);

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
    setCallback(''); setAuthorizeUrl(null);
    onImported(result.data.patch);
  };

  return <div className="grid gap-3">
    {hint !== undefined && <Text size={200} className="text-fui-fg2">{hint}</Text>}
    {busy && !authorizeUrl
      ? <Spinner label={t('upstreamWeb.editor.oauth.preparing')} />
      : authorizeUrl && <div className="flex items-center gap-2 min-w-0">
        <Link href={authorizeUrl} target="_blank" rel="noopener noreferrer"><OpenLinkLabel>{t('upstreamWeb.editor.oauth.openAuthorize')}</OpenLinkLabel></Link>
        <TooltipIconButton icon={copyOutcomeIcon(outcomeFor())} label={copyLabel(outcomeFor(), t('upstreamWeb.editor.oauth.copy'))} onClick={() => copy(authorizeUrl)} />
      </div>}
    <Field label={t('upstreamWeb.editor.oauth.callback')}>
      <Textarea className="font-mono" rows={3} value={callback} onChange={(_, data) => setCallback(data.value)} />
    </Field>
    {error && <OutcomeMessageBar onDismiss={() => setError(null)}>{error}</OutcomeMessageBar>}
    <Button appearance="primary" disabledFocusable={busy} icon={busy ? <Spinner size="tiny" /> : <CheckmarkCircleRegular />} onClick={() => void submit()}>
      {hasAccount ? t('upstreamWeb.editor.oauth.reimport') : t('upstreamWeb.editor.oauth.import')}
    </Button>
  </div>;
}
