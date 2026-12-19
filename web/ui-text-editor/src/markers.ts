import { createI18nextKeyMarkerPostProcessor } from './adapters/i18next';
import { defaultKeyMarkerChannel } from './core/markers';

export const setUiTextEditorTrackingActive = defaultKeyMarkerChannel.setTrackingActive;
export const withoutUiTextEditorMarkers = defaultKeyMarkerChannel.withoutMarkers;
export const stripUiTextEditorMarkers = (text: string): string =>
  defaultKeyMarkerChannel.mayContain(text) ? defaultKeyMarkerChannel.strip(text) : text;

export const UI_TEXT_EDITOR_POST_PROCESSOR_NAME = 'flowayUiTextEditor';

export const uiTextEditorPostProcessor = createI18nextKeyMarkerPostProcessor({
  name: UI_TEXT_EDITOR_POST_PROCESSOR_NAME,
  channel: defaultKeyMarkerChannel,
});
