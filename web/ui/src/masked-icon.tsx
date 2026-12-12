import type { CSSProperties } from 'react';

import { fluentComponents } from '@floway-dev/web-winui';

const { mergeClasses } = fluentComponents;

export function MaskedIcon({ className, maskSize = 'contain', url }: { className?: string | undefined; maskSize?: string | undefined; url: string }) {
  const style: CSSProperties = {
    backgroundColor: 'currentColor',
    maskImage: `url(${url})`,
    WebkitMaskImage: `url(${url})`,
    maskSize,
    WebkitMaskSize: maskSize,
    maskRepeat: 'no-repeat',
    WebkitMaskRepeat: 'no-repeat',
    maskPosition: 'center',
    WebkitMaskPosition: 'center',
  };
  return <span aria-hidden className={mergeClasses('block flex-none', className)} style={style} />;
}
