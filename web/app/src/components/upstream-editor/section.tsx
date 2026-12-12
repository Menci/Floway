import type { InfoButtonProps } from '@fluentui/react-components';
import { useId } from 'react';
import type { ReactNode } from 'react';

import { useDangerTextClass, SECTION_STACK_CLASS, SectionHeader } from '@floway-dev/web-ui';
import { fluentComponents } from '@floway-dev/web-winui';

const { Text } = fluentComponents;

// A titled block of the upstream editor. What it holds -- a hue rail, a
// credential flow, a proxy list, a row of endpoint checkboxes -- is a composite
// no single Fluent Field can speak for, so the block names itself as a group
// instead.
export function EditorSection({ children, description, error, hint, info, inline = false, level = 2, title }: {
  children: ReactNode;
  description?: string | undefined;
  error?: ReactNode | undefined;
  hint?: string | undefined;
  info?: InfoButtonProps['info'] | undefined;
  inline?: boolean | undefined;
  level?: 2 | 3 | undefined;
  title: string;
}) {
  const dangerText = useDangerTextClass();
  const id = useId();
  const layout = inline
    ? 'grid grid-cols-[minmax(0,1fr)_auto] items-center gap-4'
    : level === 2 ? 'grid gap-4' : SECTION_STACK_CLASS;
  return <section
    aria-describedby={hint ? `${id}-hint` : undefined}
    aria-labelledby={`${id}-title`}
    className={layout}
    role="group"
  >
    <SectionHeader description={description} info={info} level={level} title={title} titleId={`${id}-title`} />
    {children}
    {hint && <Text id={`${id}-hint`} size={200} className="text-fui-fg2">{hint}</Text>}
    {error && <Text className={`${dangerText} ${inline ? 'col-span-2' : ''}`} role="alert" size={200}>{error}</Text>}
  </section>;
}
