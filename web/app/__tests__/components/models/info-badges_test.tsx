import { describe, expect, it } from 'vitest';

import { indexCatalog } from '../../../src/components/models/catalog-index';
import { ModelInfoBadges } from '../../../src/components/models/info-badges';
import { catalogModel } from '../../api/model-fixture';
import { renderInApp } from '@floway-dev/web-winui/testing';

describe('ModelInfoBadges', () => {
  it('renders serving upstreams and exceptional alias states as chips and static limits as borderless text without middle dots', () => {
    const targetA = catalogModel('target-a', { upstreams: ['up-a'] });
    const targetB = catalogModel('target-b', { upstreams: ['up-b'] });
    const alias = catalogModel('smart-chat', {
      limits: { max_context_window_tokens: 128_000, max_output_tokens: 16_384 },
      aliasedFrom: {
        selection: 'first-available',
        targets: [
          { target_model_id: 'target-a', rules: { reasoning: { effort: 'high' }, serviceTier: 'fast' } },
          { target_model_id: 'target-b', rules: { reasoning: { effort: 'high' }, serviceTier: 'flex' } },
        ],
      },
    });
    const catalog = indexCatalog([targetA, targetB, alias]);
    const { container } = renderInApp(<ModelInfoBadges cap={null} catalog={catalog} model={alias} />);

    // Two UpstreamBadges + one locked reasoning.effort chip; limits, aliasOfCount,
    // and varying serviceTier stay borderless text, and default first-available is omitted.
    const tags = container.querySelectorAll('.fui-Tag');
    expect(tags).toHaveLength(3);
    expect(container.textContent).toContain('128k');
    expect(container.textContent).toContain('16.4k');
    expect(container.textContent).not.toContain('·');
    expect(container.textContent).not.toContain('First available');
  });
});
