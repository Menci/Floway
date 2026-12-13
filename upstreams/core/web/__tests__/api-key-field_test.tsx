import { fireEvent, screen } from '@testing-library/react';
import { FormProvider, useForm } from 'react-hook-form';
import { describe, expect, it } from 'vitest';

import { ApiKeySecretField } from '../src/components/secret-field';
import { withApiKeyField } from '../src/lib/form-helpers';
import { upstreamWebEn } from '../src/locales/en';
import { renderInApp } from '@floway-dev/web-winui/testing';

const apiKeyLabel = upstreamWebEn.editor.fields.apiKey;
const showLabel = upstreamWebEn.editor.actions.showSecret;
const hideLabel = upstreamWebEn.editor.actions.hideSecret;

function ApiKeyHarness({ apiKey }: { apiKey: string }) {
  const form = useForm({ defaultValues: { config: withApiKeyField({ apiKey }) } });
  return (
    <FormProvider {...form}>
      <ApiKeySecretField readOnly={false} />
    </FormProvider>
  );
}

const keyInput = () => screen.getByLabelText(apiKeyLabel) as HTMLInputElement;

describe('the API key field', () => {
  it('opens on the stored key, masked, and reveals it on demand', () => {
    renderInApp(<ApiKeyHarness apiKey="sk-live-key" />);

    const input = keyInput();
    expect(input.value).toBe('sk-live-key');
    expect(input.type).toBe('password');

    fireEvent.click(screen.getByRole('button', { name: showLabel }));
    expect(keyInput().type).toBe('text');
    expect(keyInput().value).toBe('sk-live-key');

    fireEvent.click(screen.getByRole('button', { name: hideLabel }));
    expect(keyInput().type).toBe('password');
  });
});
