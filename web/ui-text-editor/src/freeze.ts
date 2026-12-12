import { freezeController } from './freeze-controller';
import { isUiTextEditorEnabled } from './mirror';
import { configureFluentComponents } from '@floway-dev/web-winui';

export const installUiTextEditorFluentFreeze = (): void => {
  if (!isUiTextEditorEnabled()) return;
  configureFluentComponents(base => freezeController.wrapComponents(base));
};
