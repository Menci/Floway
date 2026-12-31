import {
  DEFAULT_DIAL_DEADLINE_MS,
  type ProxyConfig,
  type Ss2022Method,
  type SsMethod,
  formatProxyUri,
  parseProxyUri,
} from '@floway-dev/proxy-shared';
import { errorMessage } from '@floway-dev/web-lib';

export const DEFAULT_DIAL_TIMEOUT_SECONDS = Math.floor(DEFAULT_DIAL_DEADLINE_MS / 1000);

export const FORM_KINDS = [
  'http', 'https',
  'socks5',
  'ss', 'ss2022',
  'trojan',
  'vless-tcp', 'vless-ws',
  'reality',
] as const satisfies readonly (ProxyConfig['kind'] | 'https')[];

export type FormKind = typeof FORM_KINDS[number];

export const formKindLabelKey = <K extends FormKind>(kind: K): `proxies.form.protocolOptions.${K}` =>
  `proxies.form.protocolOptions.${kind}`;

export const SS_METHOD_OPTIONS: readonly SsMethod[] = ['aes-128-gcm', 'aes-256-gcm', 'chacha20-ietf-poly1305'];
export const SS2022_METHOD_OPTIONS: readonly Ss2022Method[] = [
  '2022-blake3-aes-128-gcm',
  '2022-blake3-aes-256-gcm',
  '2022-blake3-chacha20-poly1305',
];

export const defaultsFor = (
  kind: FormKind,
  ctx: { host: string; port: number; name: string },
): ProxyConfig => {
  const base = (defaultPort: number) => ({
    host: ctx.host,
    port: ctx.port > 0 ? ctx.port : defaultPort,
    name: ctx.name,
  });
  switch (kind) {
  case 'http': case 'https': return { kind: 'http', tls: kind === 'https', ...base(kind === 'https' ? 443 : 8080) };
  case 'socks5': return { kind: 'socks5', ...base(1080) };
  case 'ss': return { kind: 'ss', method: 'aes-256-gcm', password: '', ...base(8388) };
  case 'ss2022': return { kind: 'ss2022', method: '2022-blake3-aes-128-gcm', passwordBase64: '', ...base(8388) };
  case 'trojan': return { kind: 'trojan', password: '', ...base(443) };
  case 'vless-tcp': return { kind: 'vless-tcp', uuid: '', ...base(443) };
  case 'vless-ws': return { kind: 'vless-ws', uuid: '', path: '/', ...base(443) };
  case 'reality': return { kind: 'reality', uuid: '', publicKey: '', serverName: '', ...base(443) };
  }
};

export const formKindFromConfig = (c: ProxyConfig): FormKind => {
  if (c.kind === 'http') return c.tls ? 'https' : 'http';
  return c.kind;
};

const isValidPort = (n: number): boolean =>
  Number.isInteger(n) && n >= 1 && n <= 65535;

const isValidUuid = (s: string): boolean => {
  const hex = s.replace(/-/g, '');
  return hex.length === 32 && /^[0-9a-fA-F]+$/.test(hex);
};

export interface ProxyFormValues {
  config: ProxyConfig;
  dialTimeout: string;
  name: string;
  // Null until the operator types a URL; the field then shows the URI the
  // structured inputs build.
  url: string | null;
}

// The structured inputs and the URI field are two views of one proxy, so the URI
// the form validates and submits is whichever of them the operator last touched.
const proxyDraftUrl = (values: ProxyFormValues): string =>
  values.url ?? (values.config.host.trim()
    ? formatProxyUri({ ...values.config, name: values.name.trim() })
    : '');

type ProxyConfigIssueField = 'host' | 'port' | 'uuid' | 'password' | 'passwordBase64' | 'path' | 'serverName' | 'publicKey';

export interface ProxyDraftIssues {
  config: Partial<Record<ProxyConfigIssueField, string>>;
  dialTimeout?: string;
  name?: string;
  url?: string;
}

export const evaluateProxyDraft = (values: ProxyFormValues) => {
  const { config } = values;
  const required = 'proxies.validation.required';
  const issues: ProxyDraftIssues = { config: {} };
  const urlInput = proxyDraftUrl(values);
  const url = urlInput.trim();
  if (!values.name.trim()) issues.name = 'proxies.validation.nameRequired';
  // A parse failure outranks the draft's "still empty": there is text in the
  // field, and what is wrong is the text.
  if (!url) issues.url = 'proxies.validation.urlRequired';
  else {
    const { error } = parseProxyInput(url);
    if (error !== null) issues.url = error;
  }
  if (!config.host.trim()) issues.config.host = 'proxies.validation.hostRequired';
  if (!isValidPort(config.port)) issues.config.port = 'proxies.validation.portInvalid';
  if ('uuid' in config && !isValidUuid(config.uuid)) issues.config.uuid = 'proxies.validation.uuidInvalid';
  if ((config.kind === 'ss' || config.kind === 'trojan') && config.password === '') issues.config.password = required;
  if (config.kind === 'ss2022' && config.passwordBase64 === '') issues.config.passwordBase64 = required;
  if (config.kind === 'vless-ws' && config.path === '') issues.config.path = required;
  if (config.kind === 'reality') {
    if (config.serverName === '') issues.config.serverName = required;
    if (config.publicKey === '') issues.config.publicKey = required;
  }
  const timeout = parseDialTimeoutInput(values.dialTimeout);
  if (timeout.error) issues.dialTimeout = `proxies.validation.timeout.${timeout.error}`;
  // A connection test only needs the address and timeout. Saving also
  // validates the display name and every protocol-specific input.
  const canTest = !issues.url && !issues.dialTimeout && !issues.config.host && !issues.config.port;
  return {
    issues,
    urlInput,
    url,
    timeout: timeout.value,
    canTest,
    canSave: canTest && !issues.name && Object.keys(issues.config).length === 0,
  };
};

export type ProxyUrlParseResult =
  | { config: ProxyConfig; error: null }
  | { config: null; error: string };

export const parseProxyInput = (url: string): ProxyUrlParseResult => {
  try {
    return { config: parseProxyUri(url), error: null };
  } catch (error) {
    return { config: null, error: errorMessage(error) };
  }
};

const parseSavedUrl = (url: string): ProxyConfig | null =>
  parseProxyInput(url).config;

export type DialTimeoutResult =
  | { value: number | null; error: null }
  | { value: null; error: 'positive' | 'maximum' };

export const parseDialTimeoutInput = (raw: string): DialTimeoutResult => {
  const trimmed = raw.trim();
  if (trimmed === '') return { value: null, error: null };
  if (!/^[1-9][0-9]*$/.test(trimmed)) return { value: null, error: 'positive' };
  const value = Number(trimmed);
  return value <= 600
    ? { value, error: null }
    : { value: null, error: 'maximum' };
};

export const proxyUrlPlaceholder = (config: ProxyConfig): string => {
  switch (formKindFromConfig(config)) {
  case 'http': return 'http://user:pass@host:8080';
  case 'https': return 'https://user:pass@host:443';
  case 'socks5': return 'socks5://user:pass@host:1080';
  case 'ss': return 'ss://method:password@host:8388';
  case 'ss2022': return 'ss://2022-blake3-aes-128-gcm:base64-key@host:8388';
  case 'trojan': return 'trojan://password@host:443?sni=server.example.com';
  case 'vless-tcp': return 'vless://uuid@host:443?type=tcp&security=tls&sni=server.example.com';
  case 'vless-ws': return 'vless://uuid@host:443?type=ws&security=tls&sni=server.example.com&path=/ws';
  case 'reality': return 'vless://uuid@host:443?type=tcp&security=reality&pbk=...&sni=...&sid=...';
  }
};

// Never expose proxy credentials in list labels. A stored URL therefore either
// reduces to an address -- the parsed host and port, or the authority minus its
// userinfo for a scheme this build cannot parse -- or it gets no label at all,
// because every remaining rendering of it carries the password it was written
// with.
export const hostPortLabel = (url: string): string | null => {
  const parsed = parseSavedUrl(url);
  if (parsed) return `${parsed.host}:${parsed.port}`;
  try {
    const { host } = new URL(url);
    return host === '' ? null : host;
  } catch {
    return null;
  }
};

// Schemes sharing a transport share a hue; the values are Fluent's palette anchors.
export const KIND_HUES: Record<string, string> = {
  HTTP: '#0f6cbd',
  HTTPS: '#0f6cbd',
  SOCKS5: '#107c10',
  SS: '#8764b8',
  'SS-2022': '#8764b8',
  TROJAN: '#8764b8',
  VLESS: '#038387',
  'VLESS-WS': '#038387',
  REALITY: '#038387',
};
