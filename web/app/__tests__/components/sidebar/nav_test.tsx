import { fireEvent, screen, waitFor } from '@testing-library/react';
import { useState } from 'react';
import { createMemoryRouter, RouterProvider } from 'react-router';
import { expect, test, vi } from 'vitest';

import { Sidebar } from '../../../src/components/sidebar/nav';
import { testSessionUser } from '../../test-session';
import { renderInApp } from '@floway-dev/web-winui/testing';

const renderSidebar = (
  canViewUpstreams: boolean,
  canViewPermissions: boolean,
  props: { collapsed?: boolean; onToggleCollapse?: () => void } = {},
) => renderInApp(<RouterProvider router={createMemoryRouter([{
  path: '/',
  Component: () => (
    <Sidebar
      {...props}
      user={testSessionUser({ id: 2, username: 'operator', isAdmin: false, canViewPermissions, canViewUpstreams })}
    />
  ),
}], { initialEntries: ['/'] })} />);

test('shows capability-gated management pages independently', () => {
  const hidden = renderSidebar(false, false);
  expect(screen.queryByRole('link', { name: 'Upstreams' })).toBeNull();
  expect(screen.queryByRole('link', { name: 'Permissions' })).toBeNull();
  expect(screen.getByRole('link', { name: 'Quotas' }).getAttribute('href')).toBe('/dashboard/admin/quotas');
  hidden.unmount();

  renderSidebar(true, true);
  expect(screen.getByRole('link', { name: 'Upstreams' })).toBeTruthy();
  expect(screen.getByRole('link', { name: 'Permissions' })).toBeTruthy();
  expect(screen.queryByRole('link', { name: 'Users' })).toBeNull();
});

test('supports desktop collapse toggle with icon-only mode and hover tooltips', async () => {
  const onToggleCollapse = vi.fn();
  const expanded = renderSidebar(true, false, { collapsed: false, onToggleCollapse });

  const collapseButton = screen.getByRole('button', { name: 'Collapse sidebar' });
  expect(collapseButton.getAttribute('aria-expanded')).toBe('true');
  expect(screen.getByText('Upstreams')).toBeTruthy();
  fireEvent.click(collapseButton);
  expect(onToggleCollapse).toHaveBeenCalledTimes(1);
  expanded.unmount();

  renderSidebar(true, false, { collapsed: true, onToggleCollapse });
  const expandButton = screen.getByRole('button', { name: 'Expand sidebar' });
  expect(expandButton.getAttribute('aria-expanded')).toBe('false');
  // Collapsed rail hides text labels and section headers for smooth transitions while preserving accessible link names.
  expect(screen.getByText('Upstreams').getAttribute('aria-hidden')).toBe('true');
  expect(screen.getByText('Providers').closest('[aria-hidden="true"]')).toBeTruthy();

  const upstreamsLink = screen.getByRole('link', { name: 'Upstreams' });
  fireEvent.pointerEnter(upstreamsLink);
  fireEvent.mouseOver(upstreamsLink);
  await waitFor(() => {
    expect(screen.getByRole('tooltip').textContent).toBe('Upstreams');
  });
});

test('keeps the same links through a collapse, so that their labels fade instead of being drawn anew', () => {
  const CollapsibleSidebar = () => {
    const [collapsed, setCollapsed] = useState(false);
    return (
      <Sidebar
        collapsed={collapsed}
        onToggleCollapse={() => setCollapsed(value => !value)}
        user={testSessionUser({ id: 2, username: 'operator', isAdmin: false, canViewPermissions: false })}
      />
    );
  };
  renderInApp(<RouterProvider router={createMemoryRouter([{ path: '/', Component: CollapsibleSidebar }])} />);

  const link = screen.getByRole('link', { name: 'Upstreams' });
  fireEvent.click(screen.getByRole('button', { name: 'Collapse sidebar' }));
  expect(screen.getByRole('link', { name: 'Upstreams' })).toBe(link);
  fireEvent.click(screen.getByRole('button', { name: 'Expand sidebar' }));
  expect(screen.getByRole('link', { name: 'Upstreams' })).toBe(link);
});

test('renders the footer account avatar at 22px inside the 24px icon slot', () => {
  renderSidebar(false, false);
  const accountLink = screen.getByRole('link', { name: 'operator' });
  const avatar = accountLink.querySelector<HTMLElement>('.fui-Avatar');
  expect(avatar).not.toBeNull();
  expect(avatar!.style.getPropertyValue('--floway-person-picture-size')).toBe('22px');
});
