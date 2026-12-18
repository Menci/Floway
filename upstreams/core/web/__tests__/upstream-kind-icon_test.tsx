import { act, cleanup } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';

import { UpstreamKindIcon, upstreamKindLabel } from '../src/components/upstream-kind-icon';
import { upstreamWebRegistry } from '../src/registration';
import { createMockUpstreamWebRegistration, withMockUpstreamWebRegistrations } from './testing';
import { renderInApp } from '@floway-dev/web-winui/testing';

afterEach(() => {
  cleanup();
});

describe('UpstreamKindIcon', () => {
  it('renders a fallback icon for unregistered kinds and re-renders once a plugin registers that kind', () => {
    withMockUpstreamWebRegistrations([], () => {
      expect(upstreamKindLabel('unloaded-acme')).toBe('unloaded-acme');

      const { container } = renderInApp(<UpstreamKindIcon className="h-4 w-4" kind="unloaded-acme" />);
      expect(container.querySelector('svg')).not.toBeNull();

      act(() => {
        upstreamWebRegistry.setPluginOverlay('acme-plugin', [
          createMockUpstreamWebRegistration('unloaded-acme', {
            displayName: 'Acme AI',
            icon: {
              kind: 'component',
              Component: ({ className }) => <span className={className} data-testid="acme-icon" />,
            },
          }),
        ]);
      });

      expect(container.querySelector('[data-testid="acme-icon"]')).not.toBeNull();
      expect(upstreamKindLabel('unloaded-acme')).toBe('Acme AI');
    });
  });
});
