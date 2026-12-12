import tsParser from '@typescript-eslint/parser';
import tsPlugin from '@typescript-eslint/eslint-plugin';
import importPlugin from 'eslint-plugin-import';
import reactPlugin from 'eslint-plugin-react';
import reactHooksPlugin from 'eslint-plugin-react-hooks';
import stylisticPlugin from '@stylistic/eslint-plugin';

import type { Linter } from 'eslint';

import { isEslintCliRun, requireNamedLintFiles } from './tools/src/verification-scope.ts';
import { discoverWorkspaceTsconfigs } from './tools/src/workspace.ts';

// Local work lints the files it touched; a repository-wide walk belongs to CI.
if (isEslintCliRun()) requireNamedLintFiles();

const TEST_ONLY_IMPORT_RESTRICTION = {
  group: [
    '@floway-dev/test-utils',
    '@floway-dev/test-utils/**',
    '@floway-dev/*/testing',
    '@floway-dev/*/testing/**',
    '**/__tests__',
    '**/__tests__/**',
  ],
  message: 'Production code cannot import test-only packages or __tests__ helpers.',
};

const RESTRICTED_IMPORT_PATTERNS = [
  {
    group: ['@floway-dev/*/src/**'],
    message: 'Cross-package deep imports are forbidden. Use the package\'s public exports map.',
  },
  {
    group: [
      '@floway-dev/platform-cloudflare',
      '@floway-dev/platform-cloudflare/*',
      '@floway-dev/platform-node',
      '@floway-dev/platform-node/*',
    ],
    message: 'Platform implementations are deployment-target apps, not libraries. They are reachable only from their own entry.ts via relative imports.',
  },
  TEST_ONLY_IMPORT_RESTRICTION,
];

const WEB_REACT_I18NEXT_RESTRICTION = {
  name: 'react-i18next',
  message: 'Reach react-i18next through @floway-dev/web-i18n or the owning package\'s typed translation boundary so locale keys and interpolation values remain type-checked.',
};

const WEB_GATEWAY_PATTERN = {
  regex: '^@floway-dev/gateway(?:$|-(?!contracts$)|/(?!app-type$))',
  message: 'Web packages may only import runtime code from @floway-dev/gateway-contracts and types from @floway-dev/gateway/app-type.',
};

const WEB_UPSTREAM_RUNTIME_PATTERN = {
  regex: '^@floway-dev/upstream(?:$|-(?!(?:web|shared|control-plane)(?:$|/)|.+-(?:web|shared|control-plane)(?:$|/)))',
  message: 'Web packages cannot import server-side upstream runtime packages; use @floway-dev/upstream-shared, @floway-dev/upstream-web, or type-only imports from control-plane.',
};

const WEB_RESTRICTED_IMPORT_PATTERNS = [
  ...RESTRICTED_IMPORT_PATTERNS,
  {
    group: ['@floway-dev/*/browser'],
    message: 'The /browser subpath pattern has been replaced by dedicated shared workspace packages.',
  },
  WEB_GATEWAY_PATTERN,
  WEB_UPSTREAM_RUNTIME_PATTERN,
];

const WEB_TEST_RESTRICTED_IMPORT_PATTERNS = [
  ...RESTRICTED_IMPORT_PATTERNS.filter(pattern => pattern !== TEST_ONLY_IMPORT_RESTRICTION),
  {
    group: ['@floway-dev/*/browser'],
    message: 'The /browser subpath pattern has been replaced by dedicated shared workspace packages.',
  },
  WEB_GATEWAY_PATTERN,
  WEB_UPSTREAM_RUNTIME_PATTERN,
];

const projectList = discoverWorkspaceTsconfigs();

const commonConfig: Linter.Config = {
  plugins: {
    import: importPlugin,
    '@typescript-eslint': tsPlugin as any,
    stylistic: stylisticPlugin,
  },
  rules: {
    'import/order': [
      'error',
      {
        groups: ['builtin', 'external', ['internal', 'parent', 'sibling', 'index']],
        'newlines-between': 'always',
        distinctGroup: false,
        alphabetize: {
          order: 'asc',
          caseInsensitive: true,
        },
      },
    ],
    'import/no-duplicates': 'error',

    'no-restricted-imports': ['error', { patterns: RESTRICTED_IMPORT_PATTERNS }],

    // Belt-and-suspenders for the package-name ban above: relative imports
    // bypass `no-restricted-imports`, so a file inside one platform-target app
    // could still reach into another via `../node/...`. Forbid that sibling
    // crossing here.
    'import/no-restricted-paths': ['error', {
      zones: [
        { target: './platforms/cloudflare', from: './platforms/node', message: 'Platform-target apps cannot import each other; share via core/ or gateway/.' },
        { target: './platforms/node', from: './platforms/cloudflare', message: 'Platform-target apps cannot import each other; share via core/ or gateway/.' },
      ],
    }],

    '@typescript-eslint/no-unused-vars': ['error', {
      argsIgnorePattern: '^_',
      caughtErrorsIgnorePattern: '^_',
      destructuredArrayIgnorePattern: '^_',
      varsIgnorePattern: '^_',
      ignoreRestSiblings: true,
    }],
    'prefer-const': 'error',
    'no-var': 'error',
    'no-debugger': 'error',
    'object-shorthand': 'error',
    'prefer-template': 'error',
    eqeqeq: ['error', 'always', { null: 'ignore' }],

    '@typescript-eslint/prefer-optional-chain': 'error',
    '@typescript-eslint/prefer-nullish-coalescing': 'error',
    '@typescript-eslint/return-await': ['error', 'always'],
    '@typescript-eslint/no-floating-promises': 'error',
    '@typescript-eslint/await-thenable': 'error',
    '@typescript-eslint/no-misused-promises': ['error'],
    '@typescript-eslint/prefer-as-const': 'error',
    '@typescript-eslint/prefer-for-of': 'error',
    '@typescript-eslint/prefer-includes': 'error',
    '@typescript-eslint/prefer-string-starts-ends-with': 'error',
    '@typescript-eslint/consistent-type-imports': ['error', { disallowTypeAnnotations: false }],

    'stylistic/indent': ['error', 2, {
      offsetTernaryExpressions: true,
    }],
    'stylistic/linebreak-style': ['error', 'unix'],
    'stylistic/semi': ['error', 'always'],
    'stylistic/quotes': ['error', 'single', {
      avoidEscape: true,
      allowTemplateLiterals: 'avoidEscape',
    }],
    'stylistic/comma-dangle': ['error', 'always-multiline'],
    'stylistic/arrow-parens': ['error', 'as-needed'],
    'stylistic/object-curly-spacing': ['error', 'always'],
    'stylistic/array-bracket-spacing': ['error', 'never'],
    'stylistic/space-before-function-paren': ['error', {
      anonymous: 'always',
      named: 'never',
      asyncArrow: 'always',
    }],
    'stylistic/space-in-parens': ['error', 'never'],
    'stylistic/comma-spacing': ['error', { before: false, after: true }],
    'stylistic/key-spacing': ['error', { beforeColon: false, afterColon: true }],
    'stylistic/keyword-spacing': ['error'],
    'stylistic/space-before-blocks': ['error', 'always'],
    'stylistic/space-infix-ops': ['error'],
    'stylistic/no-trailing-spaces': ['error'],
    'stylistic/eol-last': ['error', 'always'],
    'stylistic/no-multiple-empty-lines': ['error', { max: 1, maxBOF: 0, maxEOF: 0 }],
    'stylistic/brace-style': ['error', '1tbs', { allowSingleLine: true }],
    'stylistic/object-curly-newline': ['error', {
      ObjectExpression: { multiline: true, consistent: true },
      ObjectPattern: { multiline: true, consistent: true },
      ImportDeclaration: { multiline: true, consistent: true },
      ExportDeclaration: { multiline: true, consistent: true },
    }],
    'stylistic/array-bracket-newline': ['error', 'consistent'],
    'stylistic/function-paren-newline': ['error', 'consistent'],
    'stylistic/member-delimiter-style': ['error', {
      multiline: {
        delimiter: 'semi',
        requireLast: true,
      },
      singleline: {
        delimiter: 'semi',
        requireLast: false,
      },
    }],
    'stylistic/type-annotation-spacing': ['error'],
  },
  settings: {
    'import/internal-regex': '^@floway-dev/',
    'import/resolver': {
      typescript: {
        project: projectList,
        noWarnOnMultipleProjects: true,
      },
    },
  },
};

const parserOptions: Linter.ParserOptions = {
  parser: tsParser,
  ecmaVersion: 'latest',
  sourceType: 'module',
  project: true,
  tsconfigRootDir: import.meta.dirname,
};

const WEB_FILES = ['web/**/*.{ts,tsx}', 'upstreams/*/web/**/*.{ts,tsx}'];

const config: Linter.Config[] = [
  {
    ...commonConfig,
    // .mjs is the installers' embedded Node helper; it has no .ts counterpart.
    files: ['**/*.{ts,tsx,mjs}'],
    languageOptions: {
      parser: tsParser,
      ecmaVersion: 'latest',
      sourceType: 'module',
      parserOptions,
    },
  },
  {
    files: ['scripts/**/*.ts'],
    languageOptions: {
      parserOptions: {
        ...parserOptions,
        project: ['./tsconfig.scripts.json'],
      },
    },
  },
  {
    files: [
      'core/agent-setup/scripts/**/*.ts',
      'core/agent-setup/installers/node/*.mjs',
    ],
    languageOptions: {
      parserOptions: {
        ...parserOptions,
        project: ['./core/agent-setup/tsconfig.scripts.json'],
      },
    },
  },
  {
    // Server-side production sources only. `web/*` runs in a browser, where
    // Blob is the ordinary way to hand bytes to a download, and tests construct
    // Blobs deliberately as fixtures for code that must accept a caller-supplied
    // one — the hazard is retention across a long-lived process.
    files: [
      'core/**/*.ts',
      'upstreams/*/shared/**/*.ts',
      'upstreams/*/runtime/**/*.ts',
      'upstreams/*/control-plane/**/*.ts',
      'gateway/**/*.ts',
      'platforms/**/*.ts',
      'tools/**/*.ts',
      'scripts/**/*.ts',
    ],
    ignores: ['**/__tests__/**'],
    rules: {
      'no-restricted-syntax': ['error', {
        selector: 'NewExpression[callee.name="Blob"]',
        message: 'Blob is a Node BaseObject rooted in the realm, and Blob.prototype.stream() never releases the source buffer, so the bytes are retained for the process lifetime and stay invisible to heapUsed. Build a ReadableStream directly — gateway/contracts/src/gzip.ts shows the shape. https://github.com/nodejs/node/issues/63574',
      }],
    },
  },
  {
    files: ['core/pipeline/src/core/*.ts'],
    rules: {
      'no-restricted-imports': ['error', {
        patterns: [
          ...RESTRICTED_IMPORT_PATTERNS,
          {
            group: ['../*', '@floway-dev/pipeline'],
            message: 'core/pipeline/src/core/ must remain a pure kernel with no imports from outer pipeline primitives (host, log redaction, result, secret, stream, headers).',
          },
        ],
      }],
    },
  },
  {
    files: ['core/pipeline/src/core/*/*.ts'],
    rules: {
      'no-restricted-imports': ['error', {
        patterns: [
          ...RESTRICTED_IMPORT_PATTERNS,
          {
            group: ['../../*', '@floway-dev/pipeline'],
            message: 'core/pipeline/src/core/ must remain a pure kernel with no imports from outer pipeline primitives (host, log redaction, result, secret, stream, headers).',
          },
        ],
      }],
    },
  },
  {
    files: [
      'gateway/data-plane/src/**/*.ts',
      'gateway/catalog/src/**/*.ts',
      'gateway/scheduled/src/**/*.ts',
    ],
    rules: {
      'no-restricted-imports': ['error', {
        patterns: [
          ...RESTRICTED_IMPORT_PATTERNS,
          {
            regex: '^@floway-dev/upstream-(?!shared$)',
            message: 'Gateway data-plane, catalog, and scheduled packages must have no static dependency on concrete upstream packages; read registered upstreams through upstreamRegistry in @floway-dev/upstream.',
          },
        ],
      }],
    },
  },
  {
    files: [
      'gateway/control-plane/src/**/*.ts',
    ],
    rules: {
      'no-restricted-imports': ['error', {
        patterns: [
          ...RESTRICTED_IMPORT_PATTERNS,
          {
            regex: '^@floway-dev/upstream-(?!control-plane$|shared$)',
            message: 'Gateway control-plane must have no static dependency on concrete upstream packages; delegate vendor behavior through UpstreamControlPlanePlugin in @floway-dev/upstream-control-plane.',
          },
        ],
      }],
    },
  },
  {
    // Custom hooks live in plain .ts files, so scoping the React rules to .tsx
    // would leave rules-of-hooks unenforced exactly where it matters most.
    files: WEB_FILES,
    plugins: {
      react: reactPlugin,
      'react-hooks': reactHooksPlugin,
    },
    languageOptions: {
      parserOptions: {
        ...parserOptions,
        ecmaFeatures: { jsx: true },
      },
    },
    settings: {
      react: { version: 'detect' },
    },
    rules: {
      ...reactHooksPlugin.configs.recommended.rules,
      'react/jsx-key': 'error',
      'react/jsx-no-target-blank': 'error',
      'react/no-danger-with-children': 'error',
      // The compiler handles JSX; importing React to use it is not required.
      'react/react-in-jsx-scope': 'off',
      'react/prop-types': 'off',
    },
  },
  {
    // Flat-config replaces each rule's complete options, so web restrictions
    // repeat the shared import patterns.
    files: WEB_FILES,
    ignores: ['web/winui/**'],
    rules: {
      'no-restricted-imports': ['error', {
        paths: [WEB_REACT_I18NEXT_RESTRICTION],
        patterns: WEB_RESTRICTED_IMPORT_PATTERNS,
      }],
      // Inline type specifiers leave the declaration's importKind as value;
      // require declaration-level type imports for types-only boundaries.
      'no-restricted-syntax': ['error', {
        selector: 'ImportDeclaration[importKind!="type"][source.value="@floway-dev/gateway/app-type"]',
        message: 'Web packages must use import type for @floway-dev/gateway/app-type.',
      }, {
        selector: 'ExportNamedDeclaration[exportKind!="type"][source.value="@floway-dev/gateway/app-type"]',
        message: 'Web packages must use export type for @floway-dev/gateway/app-type.',
      }, {
        selector: 'ImportDeclaration[importKind!="type"][source.value=/^@floway-dev\\/upstream-(?:.*-)?control-plane$/]',
        message: 'Web packages must use import type for @floway-dev/upstream-*-control-plane.',
      }, {
        selector: 'ExportNamedDeclaration[exportKind!="type"][source.value=/^@floway-dev\\/upstream-(?:.*-)?control-plane$/]',
        message: 'Web packages must use export type for @floway-dev/upstream-*-control-plane.',
      }, {
        selector: 'ImportDeclaration[importKind!="type"][source.value="@fluentui/react-components"]',
        message: 'Import Fluent values through @floway-dev/web-winui (`fluentComponents`) so WinUI appearance, motion, and decorators reach every instance. Use `import type` when only types are needed.',
      }, {
        selector: 'ImportDeclaration[importKind!="type"][source.value="@fluentui/react-toast"]',
        message: 'Import Fluent toast values through @floway-dev/web-winui so the WinUI toaster owns every toast instance.',
      }, {
        // Griffel injects its sheet after the utility sheet, and `Text`'s root
        // states white-space, overflow and text-overflow while `Link`'s states
        // the latter two as `inherit`, all at one class of specificity, so the
        // utility silently loses.
        selector: 'JSXOpeningElement[name.name=/^(Text|Link)$/] > JSXAttribute[name.name="className"] Literal[value=/(^|\\s)(truncate|text-ellipsis|overflow-hidden|whitespace-(no)?wrap)(\\s|$)/]',
        message: 'This utility is dead on Text and Link: their Griffel roots already state white-space, overflow and text-overflow. Use the component\'s own props — `block truncate wrap={false}` trims — or put the box on the plain element around it.',
      }, {
        // XAML draws a focus visual for every focusable element, so an element
        // this app makes focusable carries the app's rect rather than the user
        // agent's outline. `winui-focus-rect` is where that geometry is stated;
        // rows are exempt because the table and list stylesheets ring them
        // through Fluent's own focus-visible stamp.
        selector: 'JSXOpeningElement:not([name.name=/^(TableRow|ListItem)$/]):has(JSXAttribute[name.name="tabIndex"] > JSXExpressionContainer > Literal[value=0]):not(:has(JSXAttribute[name.name="className"] :matches(Literal[value=/winui-focus-rect/], TemplateElement[value.raw=/winui-focus-rect/])))',
        message: 'An element made focusable needs the WinUI focus rect: add `winui-focus-rect` to its className, or `winui-focus-rect-within` to a host whose focusable element the app does not render itself.',
      }, {
        // A Fluent Card that takes any of these props, or a `focusMode`, or a
        // selection, becomes interactive — and an interactive Card flattens
        // every descendant `Text` to its own foreground through a two-class
        // selector no utility can outrank. So a card's secondary line silently
        // stops being secondary, while a `span` beside it carrying the same
        // utility stays dimmed: two spellings of the same intent, two results.
        //
        // CSS cannot un-set that; any counter-declaration has to name a colour,
        // which flattens to a different one. Undoing it properly means putting
        // Fluent's whole sheet in a lower cascade layer, which is a change to
        // how this app injects every Fluent style — far past what a clickable
        // card is worth. A card that answers the pointer is built as the app's
        // own button surface instead; `SettingsCard` is that shape.
        // https://github.com/microsoft/fluentui/blob/6dee27b023a2d989f032b4adacb2135d336a67fb/packages/react-components/react-card/library/src/components/Card/useCardStyles.styles.ts
        selector: 'JSXOpeningElement[name.name="Card"] > JSXAttribute[name.name=/^(focusMode|selected|onSelectionChange|onClick|onDoubleClick|onMouseUp|onMouseDown|onPointerUp|onPointerDown|onTouchStart|onTouchEnd|onDragStart|onDragEnd)$/]',
        message: 'This prop makes the Card interactive, and an interactive Card repaints every descendant Text to its own foreground — a secondary line stops reading as secondary, and no className can win it back. Build a clickable surface as the app\'s own button (see SettingsCard) instead.',
      }, {
        // `truncate` contributes `text-overflow: ellipsis` and nothing else.
        selector: 'JSXOpeningElement[name.name="Text"]:has(JSXAttribute[name.name="truncate"]):not(:has(JSXAttribute[name.name="wrap"]))',
        message: 'Fluent\'s `truncate` only adds the ellipsis. The single line and the clip come from `wrap={false}`, and the clip needs a block display, so a Text that trims states all three.',
      }],
    },
  },
  {
    files: ['web/app/src/**/*.{ts,tsx}'],
    ignores: ['web/app/src/upstreams/**'],
    rules: {
      'no-restricted-imports': ['error', {
        paths: [WEB_REACT_I18NEXT_RESTRICTION],
        patterns: [
          ...WEB_RESTRICTED_IMPORT_PATTERNS,
          {
            regex: '^@floway-dev/upstream-(?!(?:web|shared)(?:$|/))',
            message: 'Web app code must have no static dependency on concrete upstream packages; register vendors in web/app/src/upstreams/ and read them through upstreamWebRegistry.',
          },
        ],
      }],
    },
  },
  {
    files: ['web/i18n/src/runtime.ts'],
    rules: {
      'no-restricted-imports': ['error', {
        paths: [{
          name: 'react-i18next',
          allowImportNames: ['initReactI18next'],
          message: 'i18n initialization owns only the React plugin; hooks and components belong to translation.tsx.',
        }],
        patterns: WEB_RESTRICTED_IMPORT_PATTERNS,
      }],
    },
  },
  {
    files: ['web/i18n/src/translation.tsx', 'web/i18n/src/use-locale.ts', 'web/i18n/src/form-issues.ts'],
    rules: {
      'no-restricted-imports': ['error', {
        paths: [{
          name: 'react-i18next',
          allowImportNames: ['Trans', 'useTranslation'],
          message: 'The typed translation boundary owns only Trans and useTranslation.',
        }],
        patterns: WEB_RESTRICTED_IMPORT_PATTERNS,
      }],
    },
  },
  {
    files: [
      '**/__tests__/**/*.{ts,tsx}',
      'core/test-utils/**/*.ts',
      '**/src/testing/**/*.{ts,tsx}',
    ],
    rules: {
      'no-restricted-imports': ['error', {
        patterns: RESTRICTED_IMPORT_PATTERNS.filter(pattern => pattern !== TEST_ONLY_IMPORT_RESTRICTION),
      }],
    },
  },
  {
    files: ['web/*/__tests__/**/*.{ts,tsx}', 'upstreams/*/web/__tests__/**/*.{ts,tsx}'],
    ignores: ['web/winui/__tests__/**'],
    rules: {
      'no-restricted-imports': ['error', {
        paths: [WEB_REACT_I18NEXT_RESTRICTION],
        patterns: WEB_TEST_RESTRICTED_IMPORT_PATTERNS,
      }],
    },
  },
  {
    ignores: [
      '**/node_modules/**',
      '**/.wrangler/**',
      '**/.worktrees/**',
      '**/.claude/**',
      // Build output
      '**/dist/**',
      // react-router typegen output, regenerated by `pnpm run typecheck`.
      '**/.react-router/**',
      '**/build/**',
      '**/coverage/**',
      // Workspace-root configs (live outside any checked TS project).
      'eslint.config.ts',
      'vitest.config.ts',
    ],
  },
];

export default config;
