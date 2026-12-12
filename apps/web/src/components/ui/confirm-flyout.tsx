import type { PositioningShorthand } from '@fluentui/react-components';
import { useId, useState, type ReactElement, type Ref } from 'react';

import { OutcomeMessageBar } from './outcome-message-bar';
import { fluentComponents } from '../../fluent';
import { useTranslation } from '../../i18n/translation';

const { Button, Popover, PopoverSurface, PopoverTrigger, Text, Tooltip } = fluentComponents;

// Shared confirmation flyout body so every delete confirmation across tables,
// overflow menus, and settings cards carries identical geometry, spacing, and
// button order.
function ConfirmFlyoutContent({
  actionLabel,
  busy,
  disabled,
  error,
  message,
  onCancel,
  onConfirm,
  title,
  titleId,
}: {
  actionLabel: string;
  busy: boolean;
  disabled: boolean;
  error: string | null;
  message: string;
  onCancel: () => void;
  onConfirm: () => void;
  title: string;
  titleId: string;
}) {
  const { t } = useTranslation();
  return <PopoverSurface aria-labelledby={titleId} className="w-[min(320px,calc(100vw-32px))] grid gap-3 [overflow-wrap:anywhere]">
    <Text id={titleId} weight="semibold">{title}</Text>
    <Text>{message}</Text>
    {error && <OutcomeMessageBar>{error}</OutcomeMessageBar>}
    <div className="flex justify-end gap-2">
      <Button autoFocus disabled={busy} onClick={onCancel}>{t('common.cancel')}</Button>
      <Button appearance="primary" disabledFocusable={busy || disabled} onClick={onConfirm}>{actionLabel}</Button>
    </div>
  </PopoverSurface>;
}

export function ConfirmFlyoutPopover({
  actionLabel,
  children,
  disabled = false,
  message,
  onConfirm,
  onOpenChange,
  open,
  positioning = { position: 'below', align: 'end' },
  title,
}: {
  actionLabel: string;
  children?: ReactElement | undefined;
  disabled?: boolean | undefined;
  message: string;
  onConfirm: () => Promise<string | null>;
  onOpenChange: (open: boolean) => void;
  open: boolean;
  positioning?: PositioningShorthand | undefined;
  title: string;
}) {
  const titleId = useId();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const close = () => {
    if (busy) return;
    setError(null);
    onOpenChange(false);
  };
  const confirm = async () => {
    if (busy || disabled) return;
    setBusy(true);
    setError(null);
    try {
      const failure = await onConfirm();
      if (failure !== null) setError(failure);
      else onOpenChange(false);
    } finally {
      setBusy(false);
    }
  };
  const surface = <ConfirmFlyoutContent
    actionLabel={actionLabel}
    busy={busy}
    disabled={disabled}
    error={error}
    message={message}
    onCancel={close}
    onConfirm={() => void confirm()}
    title={title}
    titleId={titleId}
  />;
  return children
    ? <Popover
        onOpenChange={(_, data) => {
          if (busy) return;
          if (!data.open) setError(null);
          onOpenChange(data.open);
        }}
        open={open}
        positioning={positioning}
        trapFocus
      >
        <PopoverTrigger disableButtonEnhancement>{children}</PopoverTrigger>
        {surface}
      </Popover>
    : <Popover
        onOpenChange={(_, data) => {
          if (busy) return;
          if (!data.open) setError(null);
          onOpenChange(data.open);
        }}
        open={open}
        positioning={positioning}
        trapFocus
      >
        {surface}
      </Popover>;
}

export function ConfirmFlyout({ actionLabel, disabled = false, icon, message, onConfirm, title, triggerLabel }: {
  actionLabel: string;
  disabled?: boolean | undefined;
  icon: ReactElement;
  message: string;
  onConfirm: () => Promise<string | null>;
  title: string;
  triggerLabel: string;
}) {
  const titleId = useId();
  const [open, setOpen] = useState(false);
  const [tooltipVisible, setTooltipVisible] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const confirm = async () => {
    if (busy || disabled) return;
    setBusy(true);
    setError(null);
    try {
      const failure = await onConfirm();
      if (failure !== null) setError(failure);
      else setOpen(false);
    } finally {
      setBusy(false);
    }
  };
  return <Popover
    onOpenChange={(_, data) => { if (!busy) { setOpen(data.open); setTooltipVisible(false); setError(null); } }}
    open={open}
    positioning={{ position: 'below', align: 'end' }}
    trapFocus
  >
    <PopoverTrigger disableButtonEnhancement>{props => <Tooltip
      content={triggerLabel}
      onVisibleChange={(_, data) => setTooltipVisible(!open && data.visible)}
      relationship="label"
      visible={!open && tooltipVisible}
    >
      <Button {...props} as="button" appearance="subtle" aria-label={triggerLabel} disabled={disabled} icon={icon} ref={props.ref as Ref<HTMLButtonElement>} size="small" />
    </Tooltip>}</PopoverTrigger>
    <ConfirmFlyoutContent
      actionLabel={actionLabel}
      busy={busy}
      disabled={disabled}
      error={error}
      message={message}
      onCancel={() => setOpen(false)}
      onConfirm={() => void confirm()}
      title={title}
      titleId={titleId}
    />
  </Popover>;
}
