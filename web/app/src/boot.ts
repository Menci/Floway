import { installUiTextEditorFluentFreeze } from '@floway-dev/web-ui-text-editor/freeze';

// Runs ahead of every route and UI import in `root.tsx` so boot-time Fluent
// decorators settle before any module destructures `fluentComponents`.
installUiTextEditorFluentFreeze();
