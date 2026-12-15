import { describe, expect, it } from 'vitest';

import { changeMonitoringFilter, changeMonitoringGroupBy } from '../../../src/components/monitoring/filter-state';

const filters = { model: ['gpt-5'], upstream: ['up-1'], userId: ['2'], keyId: ['key-1'] };
const context = { currentUserId: '1', fallbackGroup: 'model' as const, userDimensionAvailable: true };

describe('monitoring filter state', () => {
  it('sets API key grouping and filtering to the current user scope', () => {
    expect(changeMonitoringGroupBy({ groupBy: 'model', filters }, 'keyId', context)).toEqual({
      groupBy: 'keyId',
      filters: { model: ['gpt-5'], upstream: ['up-1'], userId: ['1'], keyId: [] },
    });
    expect(changeMonitoringFilter({ groupBy: 'model', filters: { ...filters, userId: ['2'], keyId: [] } }, 'keyId', ['key-2'], context)).toEqual({
      groupBy: 'model',
      filters: { model: [], upstream: ['up-1'], userId: ['1'], keyId: ['key-2'] },
    });
  });

  it('leaves API key grouping and clears key filters when another user is selected', () => {
    expect(changeMonitoringFilter({
      groupBy: 'keyId',
      filters: { ...filters, userId: ['1'], keyId: [] },
    }, 'userId', ['2'], context)).toEqual({
      groupBy: 'model',
      filters: { model: [], upstream: ['up-1'], userId: ['2'], keyId: [] },
    });
  });
});
