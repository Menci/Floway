import { useLayoutEffect, useState } from 'react';

import { whenLayoutRests } from '@floway-dev/web-lib';

export interface ElementSize {
  width: number;
  height: number;
}

export const useElementSize = (element: HTMLElement | null): ElementSize => {
  const [size, setSize] = useState({ width: 0, height: 0 });
  useLayoutEffect(() => {
    if (!element) return;
    const update = () => {
      const rect = element.getBoundingClientRect();
      const width = Math.max(0, Math.floor(rect.width));
      const height = Math.max(0, Math.floor(rect.height));
      setSize(prev => (prev.width === width && prev.height === height ? prev : { width, height }));
    };
    update();
    let dropUpdate = () => {};
    const observer = new ResizeObserver(() => {
      dropUpdate();
      dropUpdate = whenLayoutRests(update);
    });
    observer.observe(element);
    return () => {
      dropUpdate();
      observer.disconnect();
    };
  }, [element]);
  return size;
};
