import { act, fireEvent } from '@testing-library/react';
import { useState, type ReactNode } from 'react';
import { createMemoryRouter, RouterProvider } from 'react-router';
import { describe, expect, it, vi } from 'vitest';

import { ChoiceGroup } from '../src/choice-group';
import { documentAddress } from '../src/route-link';
import { TooltipIconButton } from '../src/tooltip-icon-button';
import { Button } from '@floway-dev/web-winui';
import { renderInApp } from '@floway-dev/web-winui/testing';

// A control that opens another page is an anchor, so the browser can act on it
// without the app: a middle click, a modified click and the context menu's own
// open-in-new-tab all need an address to read and a click the app leaves alone.
const EDITOR_PATH = '/dashboard/providers/upstreams/u1';

const renderRouter = (node: ReactNode) => {
  const router = createMemoryRouter([
    { path: '/', Component: () => node },
    { path: EDITOR_PATH, Component: () => <p>editor</p> },
  ], { initialEntries: ['/'] });
  return { router, ...renderInApp(<RouterProvider router={router} />) };
};

describe('addressed controls', () => {
  it('opens a page from an anchor and routes the plain click in place', async () => {
    const { router, getByRole } = renderRouter(
      <TooltipIconButton icon={<span />} label="Edit upstream" to={EDITOR_PATH} />,
    );

    const link = getByRole('link', { name: 'Edit upstream' });
    expect(link.getAttribute('href')).toBe(EDITOR_PATH);

    await act(async () => { fireEvent.click(link, { button: 0 }); });
    expect(router.state.location.pathname).toBe(EDITOR_PATH);
  });

  it('addresses a choice whose page owns the transition, without navigating itself', async () => {
    const onChange = vi.fn();
    const { router, getByRole } = renderRouter(<ChoiceGroup
      ariaLabel="Range"
      items={[
        { value: 'today', label: 'Today', to: '?range=today' },
        { value: '7d', label: '7 days', to: '?range=7d' },
      ]}
      onChange={onChange}
      value="today"
    />);

    const sevenDays = getByRole('radio', { name: '7 days' });
    expect(sevenDays.getAttribute('href')).toBe('/?range=7d');

    await act(async () => { fireEvent.click(sevenDays, { button: 0 }); });
    expect(onChange).toHaveBeenCalledWith('7d');
    expect(router.state.location.search).toBe('');
  });

  it('navigates on a plain click even when onNavigate disables an anchor button, and leaves modified clicks to the browser', () => {
    const startUrl = 'https://floway.example/auth/oidc/start';
    const assign = vi.spyOn(window.location, 'assign').mockImplementation(() => {});
    try {
      function RedirectButton() {
        const [busy, setBusy] = useState(false);
        return (
          <Button
            {...documentAddress(startUrl, () => setBusy(true))}
            as="a"
            disabledFocusable={busy}
          >
            Continue
          </Button>
        );
      }

      const { getByRole } = renderInApp(<RedirectButton />);
      const link = getByRole('link', { name: 'Continue' });
      expect(link.getAttribute('href')).toBe(startUrl);

      const modifiedEvent = new MouseEvent('click', { bubbles: true, cancelable: true, button: 0, metaKey: true });
      fireEvent(link, modifiedEvent);
      expect(modifiedEvent.defaultPrevented).toBe(false);
      expect(assign).not.toHaveBeenCalled();
      expect(link.getAttribute('href')).toBe(startUrl);
      expect(link.getAttribute('aria-disabled')).toBeNull();

      const plainEvent = new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 });
      fireEvent(link, plainEvent);
      expect(plainEvent.defaultPrevented).toBe(true);
      expect(assign).toHaveBeenCalledTimes(1);
      expect(assign).toHaveBeenCalledWith(startUrl);
      expect(link.getAttribute('aria-disabled')).toBe('true');
      expect(link.getAttribute('href')).toBeNull();

      fireEvent.click(link, { button: 0 });
      expect(assign).toHaveBeenCalledTimes(1);
    } finally {
      assign.mockRestore();
    }
  });
});
