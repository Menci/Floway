import { wrapFluent } from './wrap';
import type { FluentComponents, PropCarrier } from './wrap';

interface OptionCarrier extends PropCarrier {
  text?: string;
}

type OptionTextNormalizer = (text: string) => string;

let optionTextNormalizer: OptionTextNormalizer | null = null;

export const setOptionTextNormalizer = (normalizer: OptionTextNormalizer | null): void => {
  optionTextNormalizer = normalizer;
};

// Normalizes `Option.text` (for example, stripping invisible i18n markers) so
// keyboard typeahead still matches leading characters.
export const withOptionTextNormalization = (components: FluentComponents): FluentComponents => ({
  ...components,
  Option: wrapFluent(components.Option, (props: OptionCarrier) => {
    if (optionTextNormalizer === null || typeof props.text !== 'string') return props;
    const normalized = optionTextNormalizer(props.text);
    return normalized === props.text ? props : { ...props, text: normalized };
  }),
});
