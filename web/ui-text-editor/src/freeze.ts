import { createFluentFreezeController } from './adapters/fluent-freeze';
import { defaultKeyMarkerChannel } from './core/markers';
import { isUiTextEditorEnabled } from './mirror';
import { registerFluentOverrides } from '@floway-dev/web-winui';

const freezeController = createFluentFreezeController(defaultKeyMarkerChannel);

export const setUiTextEditorFreezeActive = freezeController.setFreezeActive;
export const UiTextEditorInternalContext = freezeController.InternalContext;

export const installUiTextEditorFluentFreeze = (): void => {
  if (!isUiTextEditorEnabled()) return;
  registerFluentOverrides(base => freezeController.wrapComponents(base, true));
};
