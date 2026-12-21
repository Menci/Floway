import EditorWorker from 'monaco-editor/editor/editor.worker.js?worker';
import JsonWorker from 'monaco-editor/language/json/json.worker.js?worker';

const workers = new Map<string, () => Worker>([
  ['json', () => new JsonWorker()],
]);

// Language workers implement methods absent from the base editor worker.
// monaco-editor 0.58+ maps `./*.js` to `./esm/vs/*.js` via package.json `exports`.
// https://github.com/microsoft/monaco-editor/blob/v0.58.0/package.json
(globalThis as typeof globalThis & { MonacoEnvironment: { getWorker: (moduleId: string, label: string) => Worker } }).MonacoEnvironment = {
  getWorker: (_moduleId, label) => workers.get(label)?.() ?? new EditorWorker(),
};

export const registerMonacoWorker = (label: string, create: () => Worker): void => {
  workers.set(label, create);
};
