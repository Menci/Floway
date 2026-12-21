import type * as FluentNamespace from '@fluentui/react-components';

import * as basicControls from './fluent-basic-controls';
import * as controls from './fluent-controls';
import * as overlays from './fluent-overlays';
import * as primitives from './fluent-primitives';
import * as switchControl from './fluent-switch';
import * as toast from './fluent-toast';
import * as tooltip from './fluent-tooltip';

type CuratedFluentSymbol =
  | keyof typeof primitives
  | keyof typeof basicControls
  | keyof typeof controls
  | keyof typeof overlays
  | keyof typeof switchControl
  | keyof typeof toast
  | keyof typeof tooltip;

// Explicit Pick against `@fluentui/react-components` so `.d.ts` emission for
// the self-hosted Plugin SDK stays portable without leaking pnpm internal
// paths from `@griffel/core` or `@fluentui/tokens`.
export type FluentComponents = Pick<typeof FluentNamespace, CuratedFluentSymbol>;

// Curated namespace kept in its own leaf module for external `.flwplg`
// host-module consumers so app routes importing individual components never
// pull the full Fluent set through a shared module.
export const fluentComponents: FluentComponents = {
  ...primitives,
  ...basicControls,
  ...controls,
  ...overlays,
  ...switchControl,
  ...toast,
  ...tooltip,
};
