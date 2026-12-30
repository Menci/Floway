import { fireEvent } from '@testing-library/react';
import postcss from 'postcss';
import { createRef } from 'react';
import { describe, expect, it, vi } from 'vitest';

import { Avatar } from '../../src/fluent';
import { avatarCss } from '../../src/winui/controls/avatar.css';
import { renderInApp } from '../testing/render';

const rulesDeclaring = (css: string, prop: string): Array<{ selector: string; value: string }> => {
  const root = postcss.parse(css);
  const matches: Array<{ selector: string; value: string }> = [];
  root.walkRules(rule => {
    if (rule.parent !== root) return;
    rule.walkDecls(prop, decl => {
      matches.push({
        selector: rule.selector.replace(/\s+/gu, ' ').trim(),
        value: decl.value,
      });
    });
  });
  return matches;
};

describe('Avatar loaded image surface', () => {
  it('keeps initials visible while loading, then composites loaded images over white inside a single-pass clipping frame', () => {
    const frameOverflowRule = rulesDeclaring(avatarCss, 'overflow').find(
      rule => rule.selector.includes('[data-winui-avatar-image-frame]'),
    );
    const frameBgRule = rulesDeclaring(avatarCss, 'background-color').find(
      rule => rule.selector.includes('[data-winui-avatar-image-frame]') && !rule.selector.includes('.fui-Avatar__image'),
    );
    const pendingFrameOpacityRule = rulesDeclaring(avatarCss, 'opacity').find(
      rule => rule.selector.includes(':not([data-winui-avatar-image-loaded])') && rule.selector.includes('[data-winui-avatar-image-frame]'),
    );
    const imgRadiusRule = rulesDeclaring(avatarCss, 'border-radius').find(
      rule => rule.selector.includes('.fui-Avatar__image'),
    );
    const imgTransformRule = rulesDeclaring(avatarCss, 'transform').find(
      rule => rule.selector.includes('.fui-Avatar__image'),
    );
    const loadedBgRule = rulesDeclaring(avatarCss, 'background-color').find(
      rule => rule.selector.includes('[data-winui-avatar-image-loaded]') && rule.selector.includes('.fui-Avatar__image'),
    );
    const hideFallbackRule = rulesDeclaring(avatarCss, 'visibility').find(
      rule => rule.selector.includes('[data-winui-avatar-image-loaded]') && rule.selector.includes('.fui-Avatar__initials'),
    );

    expect(frameOverflowRule?.value).toBe('hidden');
    expect(frameBgRule?.value).toBe('transparent');
    expect(pendingFrameOpacityRule?.value).toBe('0');
    expect(imgRadiusRule?.value).toBe('0');
    expect(imgTransformRule?.value).toBe('translateZ(0)');
    expect(loadedBgRule?.value).toBe('#ffffff');
    expect(hideFallbackRule?.value).toBe('hidden');

    const imgRef = createRef<HTMLImageElement>();
    const onLoad = vi.fn();
    const onError = vi.fn();

    const view = renderInApp(
      <Avatar
        color="colorful"
        data-testid="avatar"
        image={{ onError, onLoad, ref: imgRef, src: 'https://example.com/a.png' }}
        name="Alice"
      />,
    );

    const avatar = view.getByTestId('avatar');
    const frame = avatar.querySelector<HTMLElement>('[data-winui-avatar-image-frame]')!;
    const img = avatar.querySelector<HTMLImageElement>('.fui-Avatar__image')!;
    const initials = avatar.querySelector<HTMLElement>('.fui-Avatar__initials')!;

    expect(avatar.querySelectorAll('.fui-Avatar__image')).toHaveLength(1);
    expect(img.tagName).toBe('IMG');
    expect(imgRef.current).toBe(img);
    expect(avatar.hasAttribute('data-winui-avatar-image-loaded')).toBe(false);
    expect(frame.matches(frameOverflowRule!.selector)).toBe(true);
    expect(frame.matches(pendingFrameOpacityRule!.selector)).toBe(true);
    expect(img.matches(imgRadiusRule!.selector)).toBe(true);
    expect(img.matches(loadedBgRule!.selector)).toBe(false);
    expect(initials.matches(hideFallbackRule!.selector)).toBe(false);

    fireEvent.load(img);
    expect(onLoad).toHaveBeenCalledTimes(1);
    expect(avatar.hasAttribute('data-winui-avatar-image-loaded')).toBe(true);
    expect(frame.matches(pendingFrameOpacityRule!.selector)).toBe(false);
    expect(img.matches(loadedBgRule!.selector)).toBe(true);
    expect(initials.matches(hideFallbackRule!.selector)).toBe(true);

    // Switching A (loaded) -> B (pending) -> A resets loaded state so A waits to load again.
    view.rerender(
      <Avatar
        color="colorful"
        data-testid="avatar"
        image={{ onError, onLoad, ref: imgRef, src: 'https://example.com/b.png' }}
        name="Alice"
      />,
    );
    expect(avatar.hasAttribute('data-winui-avatar-image-loaded')).toBe(false);

    view.rerender(
      <Avatar
        color="colorful"
        data-testid="avatar"
        image={{ onError, onLoad, ref: imgRef, src: 'https://example.com/a.png' }}
        name="Alice"
      />,
    );
    expect(avatar.hasAttribute('data-winui-avatar-image-loaded')).toBe(false);

    // Switching A (loaded) -> B (error, leaving img.hidden = true) -> A keeps initials visible until A loads.
    fireEvent.load(img);
    expect(avatar.hasAttribute('data-winui-avatar-image-loaded')).toBe(true);

    view.rerender(
      <Avatar
        color="colorful"
        data-testid="avatar"
        image={{ onError, onLoad, ref: imgRef, src: 'https://example.com/b.png' }}
        name="Alice"
      />,
    );
    fireEvent.error(img);
    expect(onError).toHaveBeenCalledTimes(1);
    expect(frame.hidden).toBe(true);
    expect(img.hidden).toBe(true);
    expect(avatar.hasAttribute('data-winui-avatar-image-loaded')).toBe(false);

    view.rerender(
      <Avatar
        color="colorful"
        data-testid="avatar"
        image={{ onError, onLoad, ref: imgRef, src: 'https://example.com/a.png' }}
        name="Alice"
      />,
    );
    expect(avatar.hasAttribute('data-winui-avatar-image-loaded')).toBe(false);

    fireEvent.load(img);
    expect(frame.hidden).toBe(false);
    expect(img.hidden).toBe(false);
    expect(avatar.hasAttribute('data-winui-avatar-image-loaded')).toBe(true);

    // Clearing the image resets loaded state so reusing the earlier URL waits for load again.
    view.rerender(<Avatar color="colorful" data-testid="avatar" name="Alice" />);
    expect(avatar.hasAttribute('data-winui-avatar-image-loaded')).toBe(false);
    view.rerender(
      <Avatar
        color="colorful"
        data-testid="avatar"
        image={{ src: 'https://example.com/a.png' }}
        name="Alice"
      />,
    );
    expect(avatar.hasAttribute('data-winui-avatar-image-loaded')).toBe(false);
  });

  it('marks cached images as loaded synchronously only when not hidden and complete with non-zero dimensions', () => {
    const completeDescriptor = Object.getOwnPropertyDescriptor(HTMLImageElement.prototype, 'complete');
    const widthDescriptor = Object.getOwnPropertyDescriptor(HTMLImageElement.prototype, 'naturalWidth');
    let mockedWidth = 64;

    Object.defineProperty(HTMLImageElement.prototype, 'complete', { configurable: true, get: () => true });
    Object.defineProperty(HTMLImageElement.prototype, 'naturalWidth', { configurable: true, get: () => mockedWidth });

    try {
      const loadedView = renderInApp(
        <Avatar color="colorful" data-testid="cached" image={{ src: 'https://example.com/cached.png' }} name="Alice" />,
      );
      expect(loadedView.getByTestId('cached').hasAttribute('data-winui-avatar-image-loaded')).toBe(true);

      // After an error hides the image in Fluent, switching to a cached URL does not hide initials while img.hidden is still true.
      const cachedImg = loadedView.getByTestId('cached').querySelector<HTMLImageElement>('.fui-Avatar__image')!;
      fireEvent.error(cachedImg);
      expect(cachedImg.hidden).toBe(true);
      expect(loadedView.getByTestId('cached').hasAttribute('data-winui-avatar-image-loaded')).toBe(false);

      loadedView.rerender(
        <Avatar color="colorful" data-testid="cached" image={{ src: 'https://example.com/cached-2.png' }} name="Alice" />,
      );
      expect(cachedImg.hidden).toBe(true);
      expect(loadedView.getByTestId('cached').hasAttribute('data-winui-avatar-image-loaded')).toBe(false);

      fireEvent.load(cachedImg);
      expect(cachedImg.hidden).toBe(false);
      expect(loadedView.getByTestId('cached').hasAttribute('data-winui-avatar-image-loaded')).toBe(true);

      mockedWidth = 0;
      const brokenView = renderInApp(
        <Avatar color="colorful" data-testid="broken" image={{ src: 'https://example.com/broken.png' }} name="Alice" />,
      );
      expect(brokenView.getByTestId('broken').hasAttribute('data-winui-avatar-image-loaded')).toBe(false);
    } finally {
      if (completeDescriptor) Object.defineProperty(HTMLImageElement.prototype, 'complete', completeDescriptor);
      if (widthDescriptor) Object.defineProperty(HTMLImageElement.prototype, 'naturalWidth', widthDescriptor);
    }
  });
});
