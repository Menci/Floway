import { createFluentFreezeController } from './adapters/fluent-freeze';
import { defaultKeyMarkerChannel } from './core/markers';

export const freezeController = createFluentFreezeController(defaultKeyMarkerChannel);
export const setUiTextEditorFreezeActive = freezeController.setFreezeActive;
export const UiTextEditorInternalContext = freezeController.InternalContext;
