import { describe, expect, it } from 'vitest';

import { defaultsFor, evaluateProxyDraft, parseDialTimeoutInput, type ProxyFormValues } from '../../../src/components/proxy/config';

describe('proxy draft', () => {
  const draft: ProxyFormValues = {
    name: '',
    config: defaultsFor('https', { name: '', host: 'relay.invalid', port: 0 }),
    dialTimeout: '',
    url: null,
  };

  it('tests a connection before naming the proxy but requires a name to save', () => {
    expect(evaluateProxyDraft(draft)).toMatchObject({ canTest: true, canSave: false, timeout: null });
    expect(evaluateProxyDraft({ ...draft, name: 'Relay', dialTimeout: '600' })).toMatchObject({
      canTest: true, canSave: true, timeout: 600, url: 'https://relay.invalid:443#Relay',
    });
  });

  it('validates the last edited representation and blocks both actions for an invalid URL or timeout', () => {
    const named = { ...draft, name: 'Relay' };
    expect(evaluateProxyDraft({ ...named, url: '  http://other.invalid:80  ' })).toMatchObject({
      url: 'http://other.invalid:80', canSave: true,
    });
    for (const change of [{ url: '' }, { url: 'broken' }, { dialTimeout: '601' }]) {
      expect(evaluateProxyDraft({ ...named, ...change })).toMatchObject({ canTest: false, canSave: false });
    }
  });
});

describe('proxy dial timeout', () => {
  it('distinguishes the default, malformed values, and the upper bound', () => {
    expect(parseDialTimeoutInput('')).toEqual({ value: null, error: null });
    expect(parseDialTimeoutInput('1.5')).toEqual({ value: null, error: 'positive' });
    expect(parseDialTimeoutInput('601')).toEqual({ value: null, error: 'maximum' });
    expect(parseDialTimeoutInput('600')).toEqual({ value: 600, error: null });
  });
});
