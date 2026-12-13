import { useLayoutEffect, useMemo, useRef, type FocusEventHandler, type InputHTMLAttributes, type Ref } from 'react';

import { highlight, prismTokenStyles } from './prism';
import { fluentComponents } from '@floway-dev/web-winui';

const { makeStyles, mergeClasses, shorthands, useFieldControlProps_unstable, useMergedRefs } = fluentComponents;

// WinUI 3 TextBox surface with a Prism regex highlight layer aligned behind a
// transparent native `<input>`. Both layers share identical monospace metrics
// with ligatures disabled so caret positions stay locked to rendered glyphs,
// including across horizontal scroll.
// https://github.com/microsoft/microsoft-ui-xaml/blob/188f602b27cdb47572b28c380e9c087b02e1ccee/controls/dev/CommonStyles/TextBox_themeresources.xaml#L23-L30
// https://github.com/microsoft/microsoft-ui-xaml/blob/188f602b27cdb47572b28c380e9c087b02e1ccee/controls/dev/CommonStyles/TextBox_themeresources.xaml#L48-L65
const useStyles = makeStyles({
  root: {
    alignItems: 'center',
    backgroundColor: 'var(--winui-control-fill-default)',
    ...shorthands.border('1px', 'solid', 'var(--winui-control-stroke-default)'),
    borderBottomColor: 'var(--winui-control-strong-stroke-default)',
    borderRadius: 'var(--winui-control-corner-radius)',
    boxSizing: 'border-box',
    cursor: 'text',
    display: 'flex',
    minHeight: '34px',
    minWidth: 0,
    position: 'relative',
    width: '100%',
    '&:hover:not(:focus-within):not([data-disabled])': {
      backgroundColor: 'var(--winui-control-fill-secondary)',
    },
    '&:focus-within:not([data-disabled])': {
      backgroundColor: 'var(--winui-control-fill-input-active)',
      ...shorthands.borderColor('var(--winui-control-stroke-default)'),
    },
    '&:focus-within:not([data-disabled])::after': {
      borderBottomColor: 'var(--winui-accent-base)',
      borderBottomStyle: 'solid',
      borderBottomWidth: '2px',
      borderRadius: 'inherit',
      content: '""',
      inset: '-1px',
      pointerEvents: 'none',
      position: 'absolute',
    },
    '&[data-disabled]': {
      backgroundColor: 'var(--winui-control-fill-disabled)',
      ...shorthands.borderColor('var(--winui-control-stroke-default)'),
      cursor: 'default',
    },
  },
  stage: {
    flexGrow: 1,
    flexShrink: 1,
    height: '32px',
    minWidth: 0,
    overflow: 'hidden',
    position: 'relative',
  },
  textMetrics: {
    boxSizing: 'border-box',
    fontFamily: 'var(--fontFamilyMonospace)',
    fontSize: 'var(--fontSizeBase300)',
    fontVariantLigatures: 'none',
    fontWeight: 'var(--fontWeightRegular)',
    letterSpacing: '0px',
    lineHeight: '32px',
    paddingInline: '11px',
    whiteSpace: 'pre',
  },
  backdrop: {
    alignItems: 'center',
    display: 'flex',
    inset: 0,
    overflow: 'hidden',
    pointerEvents: 'none',
    position: 'absolute',
  },
  backdropInner: {
    display: 'inline-block',
    whiteSpace: 'pre',
    ...prismTokenStyles,
  },
  input: {
    backgroundColor: 'transparent',
    ...shorthands.borderWidth(0),
    color: 'var(--winui-text-fill-primary)',
    display: 'block',
    height: '100%',
    margin: 0,
    minWidth: 0,
    outlineStyle: 'none',
    position: 'relative',
    width: '100%',
    zIndex: 1,
    '&::placeholder': {
      color: 'var(--winui-text-fill-secondary)',
      opacity: 1,
    },
    '&:disabled': {
      color: 'var(--winui-temporary-text-fill-disabled)',
    },
  },
  highlightedInput: {
    caretColor: 'var(--winui-text-fill-primary)',
    color: 'transparent',
    '&::selection': {
      backgroundColor: 'color-mix(in srgb, var(--winui-accent-base) 26%, transparent)',
      color: 'transparent',
    },
  },
});

export interface RegexInputProps {
  'aria-label'?: string | undefined;
  autoComplete?: InputHTMLAttributes<HTMLInputElement>['autoComplete'] | undefined;
  className?: string | undefined;
  disabled?: boolean | undefined;
  inputRef?: Ref<HTMLInputElement> | undefined;
  onBlur?: FocusEventHandler<HTMLInputElement> | undefined;
  onChange: (value: string) => void;
  placeholder?: string | undefined;
  value: string;
}

export function RegexInput({
  'aria-label': ariaLabel,
  autoComplete = 'off',
  className,
  disabled = false,
  inputRef,
  onBlur,
  onChange,
  placeholder,
  value,
}: RegexInputProps) {
  const styles = useStyles();
  const fieldProps = useFieldControlProps_unstable(
    {},
    { supportsLabelFor: true, supportsSize: false },
  );
  const localInputRef = useRef<HTMLInputElement>(null);
  const mergedInputRef = useMergedRefs(localInputRef, inputRef);
  const backdropInnerRef = useRef<HTMLSpanElement>(null);

  const highlightedHtml = useMemo(
    () => (value === '' ? '' : highlight(value, 'regex')),
    [value],
  );

  const syncScroll = () => {
    const input = localInputRef.current;
    const mirror = backdropInnerRef.current;
    if (input === null || mirror === null) return;
    mirror.style.transform = `translateX(${-input.scrollLeft}px)`;
  };

  useLayoutEffect(() => {
    syncScroll();
  }, [value]);

  const showHighlight = value !== '' && !disabled;

  return (
    <div
      className={mergeClasses(styles.root, className)}
      data-disabled={disabled ? '' : undefined}
      onMouseDown={event => {
        if (disabled || event.target === localInputRef.current) return;
        event.preventDefault();
        localInputRef.current?.focus();
      }}
    >
      <div className={styles.stage}>
        {showHighlight && (
          <div aria-hidden="true" className={mergeClasses(styles.backdrop, styles.textMetrics)}>
            <span
              className={styles.backdropInner}
              ref={backdropInnerRef}
              translate="no"
            >
              <span
                className="token regex"
                dangerouslySetInnerHTML={{ __html: highlightedHtml }}
              />
            </span>
          </div>
        )}
        <input
          {...fieldProps}
          aria-label={ariaLabel}
          autoComplete={autoComplete}
          className={mergeClasses(styles.input, styles.textMetrics, showHighlight && styles.highlightedInput)}
          disabled={disabled}
          onBlur={onBlur}
          onChange={event => onChange(event.target.value)}
          onClick={syncScroll}
          onInput={syncScroll}
          onKeyUp={syncScroll}
          onScroll={syncScroll}
          onSelect={syncScroll}
          placeholder={placeholder}
          ref={mergedInputRef}
          spellCheck={false}
          type="text"
          value={value}
        />
      </div>
    </div>
  );
}
