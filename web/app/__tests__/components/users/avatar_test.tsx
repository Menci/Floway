import { createHash } from 'node:crypto';

import { fireEvent } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { UserAvatar } from '../../../src/components/users/avatar';
import { sha256Hex, weavatarUrl } from '../../../src/components/users/weavatar';
import { renderInApp } from '@floway-dev/web-winui/testing';

describe('weavatar SHA-256 and URL formatting', () => {
  it.each([
    '',
    'abc',
    'MyEmailAddress@example.com',
    'a'.repeat(55),
    'a'.repeat(56),
    'a'.repeat(64),
    '用户@example.com',
  ])('matches node:crypto sha256 for %j', input => {
    const expected = createHash('sha256').update(input, 'utf8').digest('hex');
    expect(sha256Hex(input)).toBe(expected);
  });

  it('trims, lowercases, and builds a d=404 WeAvatar URL', () => {
    const hash = createHash('sha256').update('beau@dentedreality.com.au').digest('hex');
    expect(weavatarUrl('  Beau@DentedReality.com.au  ', 24)).toBe(`https://weavatar.com/avatar/${hash}?s=64&d=404`);
  });
});

describe('UserAvatar', () => {
  it('renders initials without an image when email is unset', () => {
    const { container } = renderInApp(<UserAvatar email={null} username="alice" />);
    expect(container.querySelector('img')).toBeNull();
    expect(container.textContent).toContain('A');
  });

  it('renders the WeAvatar image and falls back to initials after 404, remembering the miss', () => {
    const missingEmail = 'missing-404-fallback@example.invalid';
    const expectedUrl = weavatarUrl(missingEmail, 24);
    const view = renderInApp(<UserAvatar email={missingEmail} username="alice" />);

    const img = view.container.querySelector('img');
    expect(img).not.toBeNull();
    expect(img!.getAttribute('src')).toBe(expectedUrl);
    expect(img!.getAttribute('referrerpolicy')).toBe('no-referrer');

    fireEvent.error(img!);
    expect(view.container.querySelector('img')).toBeNull();
    expect(view.container.textContent).toContain('A');

    // Remounting with the same email at another size or casing stays on the initials fallback.
    const remount = renderInApp(<UserAvatar email={missingEmail.toUpperCase()} size={92} username="alice" />);
    expect(remount.container.querySelector('img')).toBeNull();

    // Switching to another email attempts loading the new avatar URL.
    const nextEmail = 'fresh-email-after-miss@example.com';
    view.rerender(<UserAvatar email={nextEmail} username="alice" />);
    expect(view.container.querySelector('img')?.getAttribute('src')).toBe(weavatarUrl(nextEmail, 24));
  });

  it('supports the 92px Windows 11 account header size with a 2x avatar URL', () => {
    const email = 'hero-92-size@example.com';
    const { container } = renderInApp(<UserAvatar email={email} size={92} username="alice" />);
    const avatar = container.querySelector<HTMLElement>('.fui-Avatar');
    expect(avatar?.style.getPropertyValue('--floway-person-picture-size')).toBe('92px');
    expect(container.querySelector('img')?.getAttribute('src')).toBe(weavatarUrl(email, 92));
  });

  it('marks the avatar image as loaded only after onLoad fires', () => {
    const email = 'loaded-transparent@example.com';
    const { container } = renderInApp(<UserAvatar email={email} username="alice" />);
    const avatar = container.querySelector<HTMLElement>('.fui-Avatar')!;
    const img = container.querySelector<HTMLImageElement>('img')!;

    expect(avatar.hasAttribute('data-winui-avatar-image-loaded')).toBe(false);
    fireEvent.load(img);
    expect(avatar.hasAttribute('data-winui-avatar-image-loaded')).toBe(true);
  });
});
