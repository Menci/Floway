import { screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { PricingEditor } from '../../../src/components/upstream-editor/pricing-editor';
import { i18n } from '../../../src/i18n';
import { renderInApp } from '@floway-dev/web-winui/testing';

describe('PricingEditor', () => {
  it('omits editing instructions when read-only and keeps rule rows single-line', () => {
    const empty = renderInApp(<PricingEditor hasImageEndpoint={false} kind="generation" onChange={vi.fn()} readOnly supportsImageOutput={false} value={undefined} />);
    expect(screen.getByText(i18n.t('models.editor.noPricingEntries'))).toBeTruthy();
    expect(screen.queryByRole('button', { name: i18n.t('models.editor.setupPricing') })).toBeNull();
    empty.unmount();

    const populated = renderInApp(
      <PricingEditor
        hasImageEndpoint={false}
        kind="generation"
        onChange={vi.fn()}
        readOnly
        supportsImageOutput={false}
        value={{
          entries: [
            { rates: { input_tokens: '0.000001' } },
            { selector: { serviceTier: 'priority' }, rates: { input_tokens: '0.000002' } },
          ],
        }}
      />,
    );
    expect(screen.queryByText(i18n.t('models.editor.pricingConditionsHint'))).toBeNull();
    expect(screen.queryByText(i18n.t('models.editor.pricingRatesHint'))).toBeNull();
    expect(screen.getByText(i18n.t('models.editor.pricingBase'))).toBeTruthy();
    expect(screen.getByText('priority')).toBeTruthy();
    populated.unmount();

    renderInApp(
      <PricingEditor
        hasImageEndpoint={false}
        kind="generation"
        onChange={vi.fn()}
        readOnly={false}
        supportsImageOutput={false}
        value={{ entries: [{ rates: { input_tokens: '0.000001' } }] }}
      />,
    );
    expect(screen.getByText(i18n.t('models.editor.pricingConditionsHint'))).toBeTruthy();
    expect(screen.getByText(i18n.t('models.editor.pricingRatesHint'))).toBeTruthy();
  });
});
