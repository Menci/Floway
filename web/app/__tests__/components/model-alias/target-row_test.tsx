import { fireEvent, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { AliasTargetRow } from '../../../src/components/model-alias/target-row';
import { indexCatalog } from '../../../src/components/models/catalog-index';
import { i18n } from '../../../src/i18n';
import { catalogModel } from '../../api/model-fixture';
import { renderInApp } from '@floway-dev/web-winui/testing';

describe('AliasTargetRow warnings', () => {
  it('joins all warnings for the same rule field inline without a redundant advisory bar', () => {
    const model = catalogModel('reasoner', {
      generation: {
        reasoning: {
          budget_tokens: { min: 100, max: 1000 },
        },
      },
    });
    renderInApp(
      <AliasTargetRow
        catalog={indexCatalog([model])}
        disabled={false}
        handleProps={{
          'data-reorder-handle': 'true',
          disabled: false,
          disabledFocusable: false,
          onPointerDown: vi.fn(),
        }}
        index={0}
        isSole
        itemProps={{}}
        kind="generation"
        onChange={vi.fn()}
        onRemove={vi.fn()}
        target={{
          target_model_id: 'reasoner',
          rules: {
            reasoning: {
              adaptive: true,
              budget_tokens: 5000,
            },
          },
        }}
        targetIds={['reasoner']}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: i18n.t('models.aliases.target.toggle') }));

    const expectedBudgetMessage = `${i18n.t('models.aliases.warnings.adaptiveBudgetConflict')} ${i18n.t('models.aliases.warnings.budgetAbove', { value: 1000 })}`;
    expect(screen.getByText(expectedBudgetMessage)).toBeTruthy();
    expect(screen.queryByRole('status')).toBeNull();
  });
});
