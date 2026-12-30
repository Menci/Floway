import { defineConfig } from 'oxlint';

import { isOxlintCliRun, requireNamedLintFiles } from './tools/repo/src/verification-scope.ts';
import { discoverWorkspaceTsconfigs } from './tools/repo/src/workspace.ts';

// Local work lints the files it touched; a repository-wide walk belongs to CI.
if (isOxlintCliRun()) requireNamedLintFiles();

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

const TOOLS_ONLY_IMPORT_RESTRICTION = {
  group: [
    '@floway-dev/tools',
    '@floway-dev/tools/**',
    '@floway-dev/plugin-sdk',
    '@floway-dev/plugin-sdk/**',
  ],
  message: 'Production code cannot import tooling packages under tools/*.',
};

const BASE_RESTRICTED_IMPORT_PATTERNS = [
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
];

const RESTRICTED_IMPORT_PATTERNS = [
  ...BASE_RESTRICTED_IMPORT_PATTERNS,
  TEST_ONLY_IMPORT_RESTRICTION,
  TOOLS_ONLY_IMPORT_RESTRICTION,
];

const packageAndSubpaths = (packages: readonly string[]) =>
  packages.flatMap(pkg => [pkg, `${pkg}/*`]);

const LIBS_LAYER_PATTERNS = [
  {
    group: [
      '@floway-dev/upstream',
      '@floway-dev/upstream/*',
      '@floway-dev/upstream-*',
      '@floway-dev/gateway',
      '@floway-dev/gateway/*',
      '@floway-dev/gateway-*',
      '@floway-dev/web',
      '@floway-dev/web/*',
      '@floway-dev/web-*',
    ],
    message: 'libs/* and libs/*/* packages cannot import upstreams/*, gateway/*, web/*, or platforms/*.',
  },
];

const UPSTREAM_WEB_IMPORT_GROUPS = [
  '@floway-dev/upstream-web',
  '@floway-dev/upstream-web/*',
  '@floway-dev/upstream-*-web',
  '@floway-dev/upstream-*-web/*',
] as const;

const UPSTREAMS_LAYER_PATTERNS = [
  {
    group: [
      '@floway-dev/gateway',
      '@floway-dev/gateway/*',
      '@floway-dev/gateway-*',
      '@floway-dev/web',
      '@floway-dev/web/*',
      '@floway-dev/web-*',
      ...UPSTREAM_WEB_IMPORT_GROUPS,
    ],
    message: 'upstreams/*/{runtime,shared} packages cannot import gateway/*, web/*, upstreams/*/web, or platforms/*.',
  },
];

const UPSTREAMS_CONTROL_PLANE_LAYER_PATTERNS = [
  {
    group: [
      '@floway-dev/gateway',
      '@floway-dev/gateway/*',
      '@floway-dev/gateway-*',
      '!@floway-dev/gateway-contracts',
      '!@floway-dev/gateway-contracts/*',
      '!@floway-dev/gateway-dial',
      '!@floway-dev/gateway-dial/*',
      '!@floway-dev/gateway-repo',
      '!@floway-dev/gateway-repo/*',
      '!@floway-dev/gateway-runtime',
      '!@floway-dev/gateway-runtime/*',
    ],
    message: 'upstreams/*/control-plane packages may only import gateway/{contracts,dial,repo,runtime} from gateway/*.',
  },
  {
    group: [
      '@floway-dev/web',
      '@floway-dev/web/*',
      '@floway-dev/web-*',
      ...UPSTREAM_WEB_IMPORT_GROUPS,
    ],
    message: 'upstreams/*/control-plane packages cannot import web/*, upstreams/*/web, or platforms/*.',
  },
];

const GATEWAY_LAYER_PATTERNS = [
  {
    group: [
      '@floway-dev/web',
      '@floway-dev/web/*',
      '@floway-dev/web-*',
      ...UPSTREAM_WEB_IMPORT_GROUPS,
    ],
    message: 'gateway/* packages cannot import web/*, upstreams/*/web, or platforms/*.',
  },
];

const GATEWAY_NO_VENDOR_UPSTREAMS_PATTERN = {
  group: [
    '@floway-dev/upstream-*',
    '!@floway-dev/upstream-control-plane',
    '!@floway-dev/upstream-control-plane/*',
    '!@floway-dev/upstream-shared',
    '!@floway-dev/upstream-shared/*',
  ],
  message: 'Only gateway/app may depend on concrete vendor upstream packages; other gateway/* packages must reach upstreams through @floway-dev/upstream, @floway-dev/upstream-shared, or @floway-dev/upstream-control-plane.',
};

const GATEWAY_NO_CONTROL_PLANE_OR_VENDOR_UPSTREAMS_PATTERN = {
  group: [
    '@floway-dev/upstream-*',
    '!@floway-dev/upstream-shared',
    '!@floway-dev/upstream-shared/*',
  ],
  message: 'Gateway data-plane, catalog, and scheduled packages must have no static dependency on concrete upstream packages; read registered upstreams through upstreamRegistry in @floway-dev/upstream.',
};

const GATEWAY_ONLY_UPSTREAM_SHARED_PATTERN = {
  group: [
    '@floway-dev/upstream',
    '@floway-dev/upstream/*',
    '@floway-dev/upstream-*',
    '!@floway-dev/upstream-shared',
    '!@floway-dev/upstream-shared/*',
  ],
  message: 'gateway/repo and gateway/dial may only import @floway-dev/upstream-shared from upstream packages.',
};

const UPSTREAM_CONTROL_PLANE_PACKAGES = [
  '@floway-dev/upstream-azure-control-plane',
  '@floway-dev/upstream-chatgpt-control-plane',
  '@floway-dev/upstream-claude-code-control-plane',
  '@floway-dev/upstream-control-plane',
  '@floway-dev/upstream-copilot-control-plane',
  '@floway-dev/upstream-custom-control-plane',
  '@floway-dev/upstream-kimi-code-control-plane',
  '@floway-dev/upstream-ollama-control-plane',
  '@floway-dev/upstream-vertex-control-plane',
] as const;

const SERVER_RUNTIME_PACKAGES = [
  '@floway-dev/gateway-agent-setup',
  '@floway-dev/gateway-catalog',
  '@floway-dev/gateway-control-plane',
  '@floway-dev/gateway-data-plane',
  '@floway-dev/gateway-dial',
  '@floway-dev/gateway-dump',
  '@floway-dev/gateway-plugins',
  '@floway-dev/gateway-repo',
  '@floway-dev/gateway-runtime',
  '@floway-dev/gateway-scheduled',
  '@floway-dev/gateway-web-search',
  '@floway-dev/http',
  '@floway-dev/json',
  '@floway-dev/pipeline',
  '@floway-dev/platform',
  '@floway-dev/proxy',
  '@floway-dev/translate',
  '@floway-dev/upstream',
  '@floway-dev/upstream-azure',
  '@floway-dev/upstream-chatgpt',
  '@floway-dev/upstream-claude-code',
  '@floway-dev/upstream-copilot',
  '@floway-dev/upstream-custom',
  '@floway-dev/upstream-kimi-code',
  '@floway-dev/upstream-ollama',
  '@floway-dev/upstream-vertex',
] as const;

const BROWSER_SHARED_PATTERNS = [
  {
    group: [
      'node:*',
      'cloudflare:*',
      ...packageAndSubpaths([...SERVER_RUNTIME_PACKAGES, ...UPSTREAM_CONTROL_PLANE_PACKAGES, '@floway-dev/gateway']),
    ],
    message: 'Browser-shared packages must stay runtime-independent and cannot import node:*, cloudflare:*, or server runtime packages.',
  },
];

const WEB_REACT_I18NEXT_RESTRICTION = {
  name: 'react-i18next',
  message: 'Reach react-i18next through @floway-dev/web-i18n or the owning package\'s typed translation boundary so locale keys and interpolation values remain type-checked.',
};

const WEB_SERVER_RUNTIME_PATTERN = {
  group: packageAndSubpaths(SERVER_RUNTIME_PACKAGES),
  message: 'Web packages cannot import server runtime packages.',
};

const WEB_GATEWAY_PATTERN = {
  group: [
    '@floway-dev/gateway',
    '@floway-dev/gateway/*',
    '!@floway-dev/gateway/app-type',
  ],
  message: 'Web packages may only import types from @floway-dev/gateway/app-type.',
};

const WEB_SUPPORT_DOMAIN_PATTERN = {
  group: [
    '@floway-dev/web',
    '@floway-dev/web/*',
    '@floway-dev/gateway',
    '@floway-dev/gateway/*',
    '@floway-dev/gateway-*',
    '@floway-dev/upstream',
    '@floway-dev/upstream/*',
    '@floway-dev/upstream-*',
    '@floway-dev/proxy',
    '@floway-dev/proxy/*',
    '@floway-dev/proxy-*',
  ],
  message: 'Shared web support packages cannot import @floway-dev/web or domain packages.',
};

const WEB_CONTROL_PLANE_PATTERN = {
  group: packageAndSubpaths(UPSTREAM_CONTROL_PLANE_PACKAGES),
  message: 'web/* packages cannot import upstream control-plane packages.',
};

const UPSTREAMS_WEB_APP_PATTERN = {
  group: ['@floway-dev/web', '@floway-dev/web/*'],
  message: 'upstreams/*/web packages cannot import @floway-dev/web.',
};

const WEB_UPSTREAM_RUNTIME_PATTERN = {
  group: [
    '@floway-dev/upstream',
    '@floway-dev/upstream/*',
    '@floway-dev/upstream-*',
    '!@floway-dev/upstream-web',
    '!@floway-dev/upstream-web/*',
    '!@floway-dev/upstream-shared',
    '!@floway-dev/upstream-shared/*',
    '!@floway-dev/upstream-control-plane',
    '!@floway-dev/upstream-control-plane/*',
    '!@floway-dev/upstream-*-web',
    '!@floway-dev/upstream-*-web/*',
    '!@floway-dev/upstream-*-shared',
    '!@floway-dev/upstream-*-shared/*',
    '!@floway-dev/upstream-*-control-plane',
    '!@floway-dev/upstream-*-control-plane/*',
  ],
  message: 'Web packages cannot import server-side upstream runtime packages; use @floway-dev/upstream-shared, @floway-dev/upstream-web, or type-only imports from control-plane.',
};

const WEB_NO_VENDOR_UPSTREAMS_PATTERN = {
  group: [
    '@floway-dev/upstream-*',
    '!@floway-dev/upstream-web',
    '!@floway-dev/upstream-web/*',
    '!@floway-dev/upstream-shared',
    '!@floway-dev/upstream-shared/*',
  ],
  message: 'Web app code must have no static dependency on concrete upstream packages; register vendors in web/app/src/upstreams/ and read them through upstreamWebRegistry.',
};

const WEB_RESTRICTED_IMPORT_PATTERNS = [
  ...RESTRICTED_IMPORT_PATTERNS,
  WEB_SERVER_RUNTIME_PATTERN,
  WEB_GATEWAY_PATTERN,
  WEB_UPSTREAM_RUNTIME_PATTERN,
];

const WEB_SUPPORT_RESTRICTED_IMPORT_PATTERNS = [
  ...WEB_RESTRICTED_IMPORT_PATTERNS,
  WEB_SUPPORT_DOMAIN_PATTERN,
];

const WEB_PLUGIN_SDK_PATTERN = {
  group: [
    '@floway-dev/plugin-sdk',
    '@floway-dev/plugin-sdk/**',
  ],
  message: 'Web packages cannot import tooling packages under tools/*.',
};

const WEB_TEST_RESTRICTED_IMPORT_PATTERNS = [
  ...BASE_RESTRICTED_IMPORT_PATTERNS,
  WEB_PLUGIN_SDK_PATTERN,
  WEB_SERVER_RUNTIME_PATTERN,
  WEB_GATEWAY_PATTERN,
  WEB_UPSTREAM_RUNTIME_PATTERN,
];

const WEB_FLUENT_COMPONENTS_SYNTAX_RULE = {
  selector: 'ImportDeclaration[importKind!="type"][source.value="@fluentui/react-components"]',
  message: 'Import Fluent values through @floway-dev/web-winui so WinUI appearance, motion, and decorators reach every instance. Use `import type` when only types are needed.',
};

const WEB_FLUENT_TOAST_SYNTAX_RULE = {
  selector: 'ImportDeclaration[importKind!="type"][source.value="@fluentui/react-toast"]',
  message: 'Import Fluent toast values through @floway-dev/web-winui so the WinUI toaster owns every toast instance.',
};

// Inline type specifiers leave the declaration's importKind as value;
// require declaration-level type imports for types-only boundaries.
const WEB_COMMON_SYNTAX_RULES = [
  {
    selector: 'ImportDeclaration[importKind!="type"][source.value="@floway-dev/gateway/app-type"]',
    message: 'Web packages must use import type for @floway-dev/gateway/app-type.',
  },
  {
    selector: 'ExportNamedDeclaration[exportKind!="type"][source.value="@floway-dev/gateway/app-type"]',
    message: 'Web packages must use export type for @floway-dev/gateway/app-type.',
  },
  {
    selector: 'ImportDeclaration[importKind!="type"][source.value=/^@floway-dev\\/upstream-(?:.*-)?control-plane(?:$|\\/)/]',
    message: 'Web packages must use import type for @floway-dev/upstream-*-control-plane.',
  },
  {
    selector: 'ExportNamedDeclaration[exportKind!="type"][source.value=/^@floway-dev\\/upstream-(?:.*-)?control-plane(?:$|\\/)/]',
    message: 'Web packages must use export type for @floway-dev/upstream-*-control-plane.',
  },
  {
    // Griffel injects its sheet after the utility sheet, and `Text`'s root
    // states white-space, overflow and text-overflow while `Link`'s states
    // the latter two as `inherit`, all at one class of specificity, so the
    // utility silently loses.
    selector: 'JSXOpeningElement[name.name=/^(Text|Link)$/] > JSXAttribute[name.name="className"] Literal[value=/(^|\\s)(truncate|text-ellipsis|overflow-hidden|whitespace-(no)?wrap)(\\s|$)/]',
    message: 'This utility is dead on Text and Link: their Griffel roots already state white-space, overflow and text-overflow. Use the component\'s own props — `block truncate wrap={false}` trims — or put the box on the plain element around it.',
  },
  {
    // XAML draws a focus visual for every focusable element, so an element
    // this app makes focusable carries the app's rect rather than the user
    // agent's outline. `winui-focus-rect` is where that geometry is stated;
    // rows are exempt because the table and list stylesheets ring them
    // through Fluent's own focus-visible stamp.
    selector: 'JSXOpeningElement:not([name.name=/^(TableRow|ListItem)$/]):has(JSXAttribute[name.name="tabIndex"] > JSXExpressionContainer > Literal[value=0]):not(:has(JSXAttribute[name.name="className"] :matches(Literal[value=/winui-focus-rect/], TemplateElement[value.raw=/winui-focus-rect/])))',
    message: 'An element made focusable needs the WinUI focus rect: add `winui-focus-rect` to its className, or `winui-focus-rect-within` to a host whose focusable element the app does not render itself.',
  },
  {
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
  },
  {
    // `truncate` contributes `text-overflow: ellipsis` and nothing else.
    selector: 'JSXOpeningElement[name.name="Text"]:has(JSXAttribute[name.name="truncate"]):not(:has(JSXAttribute[name.name="wrap"]))',
    message: 'Fluent\'s `truncate` only adds the ellipsis. The single line and the clip come from `wrap={false}`, and the clip needs a block display, so a Text that trims states all three.',
  },
];

const PRODUCTION_CODE_TARGETS = [
  './libs/*/src/**',
  './libs/*/*/src/**',
  './upstreams/*/*/src/**',
  './gateway/*/src/**',
  './gateway/*/*/src/**',
  './web/*/src/**',
  './platforms/*/src/**',
  './platforms/*/entry.ts',
  './platforms/*/dev-proxy-loader.ts',
];

const SERVER_RUNTIME_DIRS = [
  './libs/http',
  './libs/json/runtime',
  './libs/pipeline',
  './libs/platform',
  './libs/proxy/runtime',
  './libs/translate',
  './gateway/agent-setup/runtime',
  './gateway/catalog',
  './gateway/control-plane',
  './gateway/data-plane',
  './gateway/dial',
  './gateway/dump',
  './gateway/plugins/runtime',
  './gateway/repo',
  './gateway/runtime',
  './gateway/scheduled',
  './gateway/web-search',
];

const BROWSER_SHARED_SRC_DIRS = [
  './libs/plugin-contracts/src',
  './libs/poly-hash/src',
  './libs/pricing/src',
  './libs/protocols/src',
  './libs/*/shared/src/**',
  './upstreams/*/shared/src/**',
  './gateway/access-control/src',
  './gateway/*/shared/src/**',
  './gateway/contracts/src',
];

const WEB_SUPPORT_SRC_DIRS = [
  './web/lib/src',
  './web/i18n/src',
  './web/winui/src',
  './web/ui/src',
  './web/charts/src',
  './web/ui-text-editor/src',
];

const WEB_FILES = [
  'web/**/*.{ts,tsx}',
  'upstreams/*/web/**/*.{ts,tsx}',
];

const WEB_SUPPORT_SRC_FILES = [
  'web/lib/src/**/*.{ts,tsx}',
  'web/i18n/src/**/*.{ts,tsx}',
  'web/winui/src/**/*.{ts,tsx}',
  'web/ui/src/**/*.{ts,tsx}',
  'web/charts/src/**/*.{ts,tsx}',
  'web/ui-text-editor/src/**/*.{ts,tsx}',
];

const projectList = discoverWorkspaceTsconfigs();

export default defineConfig({
  options: {
    typeAware: true,
  },
  categories: {
    correctness: 'off',
  },
  plugins: ['eslint', 'typescript', 'import'],
  jsPlugins: [
    { name: 'stylistic', specifier: '@stylistic/eslint-plugin' },
    { name: 'import-js', specifier: 'eslint-plugin-import-x' },
    { name: 'eslint-js', specifier: 'oxlint-plugin-eslint' },
  ],
  ignorePatterns: [
    '**/node_modules/**',
    '**/.wrangler/**',
    '**/.worktrees/**',
    '**/.agents/**',
    '**/.claude/**',
    '**/dist/**',
    '**/.react-router/**',
    '**/build/**',
    '**/coverage/**',
    // .js files are embedded installer/skill scripts outside the TypeScript
    // workspace; .mjs installer helpers remain linted.
    '**/*.{js,cjs,jsx}',
    'oxlint.config.ts',
    'vitest.config.ts',
  ],
  settings: {
    'import-x/internal-regex': '^@floway-dev/',
    'import-x/resolver': {
      typescript: {
        project: projectList,
        noWarnOnMultipleProjects: true,
      },
    },
    react: {
      version: '19.3',
    },
  },
  rules: {
    'import-js/order': [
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

    // Belt-and-suspenders alongside `no-restricted-imports`: relative imports
    // bypass package-specifier patterns, so enforce platform isolation and
    // architectural layer boundaries at the filesystem level too.
    'import-js/no-restricted-paths': ['error', {
      basePath: import.meta.dirname,
      zones: [
        { target: './platforms/cloudflare', from: './platforms/node', message: 'Platform-target apps cannot import each other; share via libs/ or gateway/.' },
        { target: './platforms/node', from: './platforms/cloudflare', message: 'Platform-target apps cannot import each other; share via libs/ or gateway/.' },
        { target: './libs', from: ['./upstreams', './gateway', './web', './platforms'], message: 'libs/* and libs/*/* packages cannot import upstreams/*, gateway/*, web/*, or platforms/*.' },
        { target: ['./upstreams/*/runtime/**', './upstreams/*/shared/**'], from: ['./gateway', './web', './platforms'], message: 'upstreams/*/{runtime,shared} packages cannot import gateway/*, web/*, or platforms/*.' },
        { target: ['./upstreams/*/runtime/**', './upstreams/*/shared/**'], from: './upstreams/*/web/**', message: 'upstreams/*/{runtime,shared} packages cannot import upstreams/*/web.' },
        { target: './upstreams/*/control-plane/**', from: ['./web', './platforms'], message: 'upstreams/*/control-plane packages cannot import web/* or platforms/*.' },
        { target: './upstreams/*/control-plane/**', from: './upstreams/*/web/**', message: 'upstreams/*/control-plane packages cannot import upstreams/*/web.' },
        { target: './upstreams/*/control-plane/**', from: './gateway', except: ['./contracts', './dial', './repo', './runtime'], message: 'upstreams/*/control-plane packages may only import gateway/{contracts,dial,repo,runtime} from gateway/*.' },
        { target: './gateway', from: ['./web', './platforms'], message: 'gateway/* packages cannot import web/* or platforms/*.' },
        { target: './gateway/!(app)/**', from: './upstreams', except: ['./core'], message: 'Only gateway/app may import concrete vendor upstream packages; other gateway/* packages must reach upstreams through upstreams/core.' },
        { target: ['./gateway/repo/src/**', './gateway/dial/src/**'], from: './upstreams/core', except: ['./shared'], message: 'gateway/repo and gateway/dial may only import upstreams/core/shared from upstreams/core.' },
        { target: './gateway', from: './upstreams/*/web/**', message: 'gateway/* packages cannot import upstreams/*/web.' },
        { target: PRODUCTION_CODE_TARGETS, from: './tools', message: 'Production packages cannot import tooling packages under tools/*.' },
        { target: ['./web', './upstreams/*/web/**'], from: './tools/plugin-sdk', message: 'Web packages cannot import tooling packages under tools/*.' },
        { target: ['./web', './upstreams/*/web/**'], from: ['./platforms', './libs/test-utils', ...SERVER_RUNTIME_DIRS], message: 'Web packages cannot import server runtime packages.' },
        { target: './upstreams/*/web/**', from: './web/app', message: 'upstreams/*/web packages cannot import web/app.' },
        { target: './web', from: ['./libs/*/runtime/**', './upstreams/*/runtime/**', './upstreams/*/control-plane/**', './gateway/*/runtime/**'], message: 'Web packages cannot import runtime or upstream control-plane packages.' },
        { target: './upstreams/*/web/**', from: ['./libs/*/runtime/**', './upstreams/*/runtime/**', './gateway/*/runtime/**'], message: 'upstreams/*/web packages cannot import runtime packages.' },
        { target: ['./web', './upstreams/*/web/**'], from: './gateway/app', except: ['./src/app-type.ts'], message: 'Web packages may only import types from @floway-dev/gateway/app-type.' },
        { target: WEB_SUPPORT_SRC_DIRS, from: ['./web/app', './gateway', './upstreams', './libs/proxy'], message: 'Shared web support packages cannot import web/app or domain packages.' },
        { target: BROWSER_SHARED_SRC_DIRS, from: [...SERVER_RUNTIME_DIRS, './gateway/app'], message: 'Browser-shared packages cannot import server runtime packages.' },
        { target: BROWSER_SHARED_SRC_DIRS, from: ['./libs/*/runtime/**', './upstreams/*/runtime/**', './upstreams/*/control-plane/**', './upstreams/*/web/**', './gateway/*/runtime/**'], message: 'Browser-shared packages cannot import runtime, upstream control-plane, or web packages.' },
      ],
    }],

    'no-unused-vars': ['error', {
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

    'typescript/prefer-optional-chain': 'error',
    'typescript/prefer-nullish-coalescing': 'error',
    'typescript/return-await': ['error', 'always'],
    'typescript/no-floating-promises': 'error',
    'typescript/await-thenable': 'error',
    'typescript/no-misused-promises': 'error',
    'typescript/prefer-as-const': 'error',
    'typescript/prefer-for-of': 'error',
    'typescript/prefer-includes': 'error',
    'typescript/prefer-string-starts-ends-with': 'error',
    'typescript/consistent-type-imports': ['error', { disallowTypeAnnotations: false }],

    'stylistic/indent': ['error', 2, {
      SwitchCase: 0,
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
  overrides: [
    {
      // Server-side production sources only. `web/*` runs in a browser, where
      // Blob is the ordinary way to hand bytes to a download, and tests construct
      // Blobs deliberately as fixtures for code that must accept a caller-supplied
      // one — the hazard is retention across a long-lived process.
      files: [
        'libs/**/*.ts',
        'upstreams/*/shared/**/*.ts',
        'upstreams/*/runtime/**/*.ts',
        'upstreams/*/control-plane/**/*.ts',
        'gateway/**/*.ts',
        'platforms/**/*.ts',
        'tools/**/*.ts',
        'scripts/**/*.ts',
      ],
      excludeFiles: ['**/__tests__/**'],
      rules: {
        'eslint-js/no-restricted-syntax': ['error', {
          selector: 'NewExpression[callee.name="Blob"]',
          message: 'Blob is a Node BaseObject rooted in the realm, and Blob.prototype.stream() never releases the source buffer, so the bytes are retained for the process lifetime and stay invisible to heapUsed. Build a ReadableStream directly — libs/platform/src/gzip.ts shows the shape. https://github.com/nodejs/node/issues/63574',
        }],
      },
    },
    {
      files: ['**/*.{ts,tsx}'],
      excludeFiles: [
        '**/__tests__/**',
        'libs/test-utils/**',
        'tools/**',
      ],
      jsPlugins: [
        { name: 'pipeline', specifier: './tools/repo/src/eslint-pipeline.ts' },
      ],
      rules: {
        'pipeline/define-space-allowlist': 'error',
        'pipeline/compile-allowlist': 'error',
        'pipeline/pure-space-values': 'error',
        'pipeline/dial-started-at-allowlist': 'error',
        'pipeline/stage-discipline': 'error',
      },
    },
    {
      // Server-side production sources run under pipeline StageScope where
      // `scope.signal.aborted` is the sole cancellation authority; browser web
      // packages use native fetch + AbortController directly.
      files: ['**/*.{ts,tsx}'],
      excludeFiles: [
        '**/__tests__/**',
        'libs/test-utils/**',
        'tools/**',
        ...WEB_FILES,
      ],
      jsPlugins: [
        { name: 'pipeline', specifier: './tools/repo/src/eslint-pipeline.ts' },
      ],
      rules: {
        'pipeline/no-is-abort-error': 'error',
      },
    },
    {
      files: [
        'gateway/data-plane/src/pipelines/common/**/*.ts',
        'upstreams/core/runtime/src/http/**/*.ts',
      ],
      excludeFiles: ['**/__tests__/**'],
      jsPlugins: [
        { name: 'pipeline', specifier: './tools/repo/src/eslint-pipeline.ts' },
      ],
      rules: {
        'pipeline/no-common-protocol-hardcoding': 'error',
      },
    },
    {
      files: ['libs/**/*.ts'],
      rules: {
        'no-restricted-imports': ['error', {
          patterns: [
            ...RESTRICTED_IMPORT_PATTERNS,
            ...LIBS_LAYER_PATTERNS,
          ],
        }],
      },
    },
    {
      files: ['libs/pipeline/src/core/*.ts'],
      rules: {
        'no-restricted-imports': ['error', {
          patterns: [
            ...RESTRICTED_IMPORT_PATTERNS,
            ...LIBS_LAYER_PATTERNS,
            {
              group: ['../*', '@floway-dev/pipeline'],
              message: 'libs/pipeline/src/core/ must remain a pure kernel with no imports from outer pipeline primitives (host, log redaction, result, secret, stream, headers).',
            },
          ],
        }],
      },
    },
    {
      files: ['libs/pipeline/src/core/*/*.ts'],
      rules: {
        'no-restricted-imports': ['error', {
          patterns: [
            ...RESTRICTED_IMPORT_PATTERNS,
            ...LIBS_LAYER_PATTERNS,
            {
              group: ['../../*', '@floway-dev/pipeline'],
              message: 'libs/pipeline/src/core/ must remain a pure kernel with no imports from outer pipeline primitives (host, log redaction, result, secret, stream, headers).',
            },
          ],
        }],
      },
    },
    {
      files: [
        'libs/plugin-contracts/src/**/*.ts',
        'libs/poly-hash/src/**/*.ts',
        'libs/pricing/src/**/*.ts',
        'libs/protocols/src/**/*.ts',
        'libs/*/shared/src/**/*.ts',
      ],
      rules: {
        'no-restricted-imports': ['error', {
          patterns: [
            ...RESTRICTED_IMPORT_PATTERNS,
            ...LIBS_LAYER_PATTERNS,
            ...BROWSER_SHARED_PATTERNS,
          ],
        }],
      },
    },
    {
      files: [
        'upstreams/*/runtime/**/*.ts',
        'upstreams/*/shared/**/*.ts',
      ],
      rules: {
        'no-restricted-imports': ['error', {
          patterns: [
            ...RESTRICTED_IMPORT_PATTERNS,
            ...UPSTREAMS_LAYER_PATTERNS,
          ],
        }],
      },
    },
    {
      files: ['upstreams/*/control-plane/**/*.ts'],
      rules: {
        'no-restricted-imports': ['error', {
          patterns: [
            ...RESTRICTED_IMPORT_PATTERNS,
            ...UPSTREAMS_CONTROL_PLANE_LAYER_PATTERNS,
          ],
        }],
      },
    },
    {
      files: ['upstreams/*/shared/src/**/*.ts'],
      rules: {
        'no-restricted-imports': ['error', {
          patterns: [
            ...RESTRICTED_IMPORT_PATTERNS,
            ...UPSTREAMS_LAYER_PATTERNS,
            ...BROWSER_SHARED_PATTERNS,
          ],
        }],
      },
    },
    {
      files: ['gateway/**/*.ts'],
      rules: {
        'no-restricted-imports': ['error', {
          patterns: [
            ...RESTRICTED_IMPORT_PATTERNS,
            ...GATEWAY_LAYER_PATTERNS,
          ],
        }],
      },
    },
    {
      files: ['gateway/**/*.ts'],
      excludeFiles: ['gateway/app/**'],
      rules: {
        'no-restricted-imports': ['error', {
          patterns: [
            ...RESTRICTED_IMPORT_PATTERNS,
            ...GATEWAY_LAYER_PATTERNS,
            GATEWAY_NO_VENDOR_UPSTREAMS_PATTERN,
          ],
        }],
      },
    },
    {
      files: [
        'gateway/access-control/src/**/*.ts',
        'gateway/*/shared/src/**/*.ts',
        'gateway/contracts/src/**/*.ts',
      ],
      rules: {
        'no-restricted-imports': ['error', {
          patterns: [
            ...RESTRICTED_IMPORT_PATTERNS,
            ...GATEWAY_LAYER_PATTERNS,
            ...BROWSER_SHARED_PATTERNS,
            GATEWAY_NO_VENDOR_UPSTREAMS_PATTERN,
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
            ...GATEWAY_LAYER_PATTERNS,
            GATEWAY_NO_CONTROL_PLANE_OR_VENDOR_UPSTREAMS_PATTERN,
          ],
        }],
      },
    },
    {
      files: [
        'gateway/repo/src/**/*.ts',
        'gateway/dial/src/**/*.ts',
      ],
      rules: {
        'no-restricted-imports': ['error', {
          patterns: [
            ...RESTRICTED_IMPORT_PATTERNS,
            ...GATEWAY_LAYER_PATTERNS,
            GATEWAY_ONLY_UPSTREAM_SHARED_PATTERN,
          ],
        }],
      },
    },
    {
      // Custom hooks live in plain .ts files, so scoping the React rules to .tsx
      // would leave rules-of-hooks unenforced exactly where it matters most.
      files: WEB_FILES,
      plugins: ['eslint', 'typescript', 'import', 'react'],
      jsPlugins: [
        { name: 'floway', specifier: './tools/repo/src/eslint-floway/index.ts' },
      ],
      rules: {
        'react/rules-of-hooks': 'error',
        'react/exhaustive-deps': 'warn',
        'react/error-boundaries': 'error',
        'react/globals': 'error',
        'react/immutability': 'error',
        'react/incompatible-library': 'warn',
        'react/preserve-manual-memoization': 'error',
        'react/purity': 'error',
        'react/refs': 'error',
        'react/set-state-in-effect': 'error',
        'react/set-state-in-render': 'error',
        'react/static-components': 'error',
        'react/unsupported-syntax': 'warn',
        'react/use-memo': 'error',
        'floway/monospace-sizing': 'error',
        'react/jsx-key': 'error',
        'react/jsx-no-target-blank': 'error',
        'react/no-danger-with-children': 'error',
      },
    },
    {
      // Middle dots are forbidden across production UI code and localized copy;
      // tests remain outside this override so negative assertions and external
      // fixtures can mention the character.
      files: WEB_FILES,
      excludeFiles: ['**/__tests__/**'],
      jsPlugins: [
        { name: 'floway', specifier: './tools/repo/src/eslint-floway/index.ts' },
      ],
      rules: {
        'floway/no-middle-dot': 'error',
        'floway/settings-row-contract': 'error',
      },
    },
    {
      // User-facing timestamps in app, editor, and upstream UI packages route
      // through <AdaptiveTime>, adaptiveTime/adaptiveTimeParts, or shortDateRange.
      files: [
        'web/app/src/**/*.{ts,tsx}',
        'web/ui-text-editor/src/**/*.{ts,tsx}',
        'upstreams/*/web/src/**/*.{ts,tsx}',
      ],
      excludeFiles: ['**/__tests__/**'],
      jsPlugins: [
        { name: 'floway', specifier: './tools/repo/src/eslint-floway/index.ts' },
      ],
      rules: {
        'floway/adaptive-time-contract': 'error',
      },
    },
    {
      // Overrides replace each rule's complete options, so web restrictions
      // repeat the shared import patterns.
      files: WEB_FILES,
      rules: {
        'no-restricted-imports': ['error', {
          paths: [WEB_REACT_I18NEXT_RESTRICTION],
          patterns: WEB_RESTRICTED_IMPORT_PATTERNS,
        }],
        'eslint-js/no-restricted-syntax': [
          'error',
          ...WEB_COMMON_SYNTAX_RULES,
          WEB_FLUENT_COMPONENTS_SYNTAX_RULE,
          WEB_FLUENT_TOAST_SYNTAX_RULE,
        ],
      },
    },
    {
      files: ['web/**/*.{ts,tsx}'],
      rules: {
        'no-restricted-imports': ['error', {
          paths: [WEB_REACT_I18NEXT_RESTRICTION],
          patterns: [
            ...WEB_RESTRICTED_IMPORT_PATTERNS,
            WEB_CONTROL_PLANE_PATTERN,
          ],
        }],
      },
    },
    {
      files: ['upstreams/*/web/**/*.{ts,tsx}'],
      rules: {
        'no-restricted-imports': ['error', {
          paths: [WEB_REACT_I18NEXT_RESTRICTION],
          patterns: [
            ...WEB_RESTRICTED_IMPORT_PATTERNS,
            UPSTREAMS_WEB_APP_PATTERN,
          ],
        }],
      },
    },
    {
      files: WEB_SUPPORT_SRC_FILES,
      rules: {
        'no-restricted-imports': ['error', {
          paths: [WEB_REACT_I18NEXT_RESTRICTION],
          patterns: WEB_SUPPORT_RESTRICTED_IMPORT_PATTERNS,
        }],
      },
    },
    {
      files: ['web/app/src/**/*.{ts,tsx}'],
      excludeFiles: ['web/app/src/upstreams/**'],
      rules: {
        'no-restricted-imports': ['error', {
          paths: [WEB_REACT_I18NEXT_RESTRICTION],
          patterns: [
            ...WEB_RESTRICTED_IMPORT_PATTERNS,
            WEB_CONTROL_PLANE_PATTERN,
            WEB_NO_VENDOR_UPSTREAMS_PATTERN,
          ],
        }],
      },
    },
    {
      files: [
        'web/winui/src/font-stacks.ts',
        'web/winui/src/theme.ts',
        'web/winui/src/monospace-scale.ts',
        'web/winui/src/monospace.ts',
        'web/winui/src/winui/controls/monospace.css.ts',
        'web/winui/__tests__/monospace_test.tsx',
        'web/app/__tests__/stylesheet-composition_test.ts',
      ],
      rules: {
        'floway/monospace-sizing': 'off',
      },
    },
    {
      // HTTP method/status badges are the one intentional exception to the -1px
      // monospace ramp: they keep the badge's own 12px Caption size inside the
      // 24px pill (see web/ui/src/http-badge.tsx).
      files: ['web/ui/src/http-badge.tsx'],
      rules: {
        'floway/monospace-sizing': 'off',
      },
    },
    {
      files: [
        'web/winui/src/fluent*.ts',
        'web/winui/src/gallery.ts',
        'web/winui/src/theme.ts',
        'web/winui/src/winui/appearance.ts',
        'web/winui/src/winui/dropdown.tsx',
        'web/winui/src/winui/presence.ts',
        'web/winui/src/winui/switch-drag.tsx',
      ],
      rules: {
        'eslint-js/no-restricted-syntax': [
          'error',
          ...WEB_COMMON_SYNTAX_RULES,
          WEB_FLUENT_TOAST_SYNTAX_RULE,
        ],
      },
    },
    {
      files: ['web/winui/src/winui/toaster.tsx'],
      rules: {
        'eslint-js/no-restricted-syntax': [
          'error',
          ...WEB_COMMON_SYNTAX_RULES,
        ],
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
          patterns: WEB_SUPPORT_RESTRICTED_IMPORT_PATTERNS,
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
          patterns: WEB_SUPPORT_RESTRICTED_IMPORT_PATTERNS,
        }],
      },
    },
    {
      files: ['tools/**/*.ts', 'scripts/**/*.ts'],
      excludeFiles: ['**/__tests__/**'],
      rules: {
        'no-restricted-imports': ['error', {
          patterns: [
            ...BASE_RESTRICTED_IMPORT_PATTERNS,
            TEST_ONLY_IMPORT_RESTRICTION,
          ],
        }],
      },
    },
    {
      files: ['**/__tests__/**/*.{ts,tsx}'],
      rules: {
        'no-restricted-imports': ['error', {
          patterns: BASE_RESTRICTED_IMPORT_PATTERNS,
        }],
      },
    },
    {
      files: [
        'libs/*/__tests__/**/*.ts',
        'libs/*/*/__tests__/**/*.ts',
        'libs/test-utils/**/*.ts',
      ],
      rules: {
        'no-restricted-imports': ['error', {
          patterns: [
            ...BASE_RESTRICTED_IMPORT_PATTERNS,
            ...LIBS_LAYER_PATTERNS,
          ],
        }],
      },
    },
    {
      files: [
        'upstreams/*/runtime/__tests__/**/*.ts',
        'upstreams/*/shared/__tests__/**/*.ts',
      ],
      rules: {
        'no-restricted-imports': ['error', {
          patterns: [
            ...BASE_RESTRICTED_IMPORT_PATTERNS,
            ...UPSTREAMS_LAYER_PATTERNS,
          ],
        }],
      },
    },
    {
      files: ['upstreams/*/control-plane/__tests__/**/*.ts'],
      rules: {
        'no-restricted-imports': ['error', {
          patterns: [
            ...BASE_RESTRICTED_IMPORT_PATTERNS,
            ...UPSTREAMS_CONTROL_PLANE_LAYER_PATTERNS,
          ],
        }],
      },
    },
    {
      files: [
        'gateway/*/__tests__/**/*.ts',
        'gateway/*/*/__tests__/**/*.ts',
      ],
      rules: {
        'no-restricted-imports': ['error', {
          patterns: [
            ...BASE_RESTRICTED_IMPORT_PATTERNS,
            ...GATEWAY_LAYER_PATTERNS,
          ],
        }],
      },
    },
    {
      files: [
        'gateway/*/__tests__/**/*.ts',
        'gateway/*/*/__tests__/**/*.ts',
      ],
      excludeFiles: ['gateway/app/**'],
      rules: {
        'no-restricted-imports': ['error', {
          patterns: [
            ...BASE_RESTRICTED_IMPORT_PATTERNS,
            ...GATEWAY_LAYER_PATTERNS,
            GATEWAY_NO_VENDOR_UPSTREAMS_PATTERN,
          ],
        }],
      },
    },
    {
      files: ['web/*/__tests__/**/*.{ts,tsx}'],
      rules: {
        'no-restricted-imports': ['error', {
          paths: [WEB_REACT_I18NEXT_RESTRICTION],
          patterns: [
            ...WEB_TEST_RESTRICTED_IMPORT_PATTERNS,
            WEB_CONTROL_PLANE_PATTERN,
          ],
        }],
      },
    },
    {
      files: ['web/app/__tests__/**/*.{ts,tsx}'],
      rules: {
        'no-restricted-imports': ['error', {
          paths: [WEB_REACT_I18NEXT_RESTRICTION],
          patterns: [
            ...WEB_TEST_RESTRICTED_IMPORT_PATTERNS,
            WEB_CONTROL_PLANE_PATTERN,
            WEB_NO_VENDOR_UPSTREAMS_PATTERN,
          ],
        }],
      },
    },
    {
      files: ['upstreams/*/web/__tests__/**/*.{ts,tsx}'],
      rules: {
        'no-restricted-imports': ['error', {
          paths: [WEB_REACT_I18NEXT_RESTRICTION],
          patterns: [
            ...WEB_TEST_RESTRICTED_IMPORT_PATTERNS,
            UPSTREAMS_WEB_APP_PATTERN,
          ],
        }],
      },
    },
  ],
});
