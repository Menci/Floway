// Register only the Monaco editor features Floway's JSON, YAML, and payload
// views use instead of importing the full `monaco-editor` barrel. Package
// exports map `./*` to `./esm/vs/*.js`:
// https://github.com/microsoft/monaco-editor/blob/v0.58.0/package.json
import 'monaco-editor/editor/browser/coreCommands';
// `features/suggest/register` only registers `suggestInlineCompletions`; the
// completion popup controller itself lives in `suggestController`.
import 'monaco-editor/editor/contrib/suggest/browser/suggestController';
import 'monaco-editor/features/bracketMatching/register';
import 'monaco-editor/features/clipboard/register';
import 'monaco-editor/features/codeEditor/register';
import 'monaco-editor/features/codicon/register';
import 'monaco-editor/features/comment/register';
import 'monaco-editor/features/contextmenu/register';
import 'monaco-editor/features/find/register';
import 'monaco-editor/features/folding/register';
import 'monaco-editor/features/format/register';
import 'monaco-editor/features/gotoError/register';
import 'monaco-editor/features/hover/register';
import 'monaco-editor/features/indentation/register';
import 'monaco-editor/features/linesOperations/register';
import 'monaco-editor/features/multicursor/register';
import 'monaco-editor/features/readOnlyMessage/register';
import 'monaco-editor/features/wordHighlighter/register';
import 'monaco-editor/features/wordOperations/register';

import './monaco-workers';

export * from 'monaco-editor/editor/editor.api';
