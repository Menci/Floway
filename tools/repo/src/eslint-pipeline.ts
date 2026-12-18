// Custom ESLint plugin enforcing Floway's typed pipeline architecture
// invariants across production TypeScript sources.
//
// Typed structurally so `tools/` needs no dependency on `eslint`.

import { isAbsolute, relative, resolve } from 'node:path';

interface AstNode {
  type: string;
  parent?: AstNode;
  [key: string]: unknown;
}

interface RuleContext {
  readonly filename?: string;
  readonly cwd?: string;
  readonly getFilename?: () => string;
  readonly getCwd?: () => string;
  readonly report: (descriptor: {
    readonly node: AstNode;
    readonly messageId: string;
    readonly data?: Record<string, string>;
  }) => void;
}

interface DefineSpaceAllowlistEntry {
  readonly allowExport: boolean;
  readonly category: 'domain-infrastructure' | 'vendor-private' | 'route-local';
}

const REPO_ROOT = resolve(import.meta.dirname, '../../..');
const PIPELINE_PACKAGE = '@floway-dev/pipeline';
const DIAL_STARTED_AT_KEY = 'outbound.http.dialStartedAt';

/*
 * ============================================================================
 * STOP! READ THIS BEFORE ADDING AN ENTRY TO `DEFINE_SPACE_ALLOWLIST`.
 * ============================================================================
 *
 * `defineSpace` is intentionally locked down. Across Pipeline V1-V11 we
 * eliminated `Space.extend`, Cartesian space tables, contravariant fake base
 * spaces, and ad-hoc single-key "Lego" spaces because proliferating Spaces
 * fragments the typed graph and hides slot ownership.
 *
 * Core Space law:
 *   A Space is strictly a static domain vocabulary dictionary ("if key K
 *   appears in this domain, its type is T"). Whether K is present, optional,
 *   or absent on a specific route is governed solely by `compose({ request,
 *   response })` and verified statically by `compile()`.
 *
 * Before adding a new Space, place the new key using this decision tree:
 *   1. Crosses gateway <-> upstream for a protocol op
 *      -> `ProtocolOpMap[Op]` / `protocolOpSpaces[op]`
 *         (`upstreams/core/runtime/src/pipeline/space.ts`)
 *   2. Gateway infrastructure or route-level key
 *      -> `gatewaySpace` (`gateway/data-plane/src/pipelines/common/space.ts`)
 *   3. Vendor-private internal key
 *      -> that vendor's existing provider-private Space (`upstreams/<vendor>`)
 *   4. Item-level metadata riding on protocol payloads
 *      -> private `[Symbol]` attached via data-plane carrier helpers (see `opaque-blob-affinity.ts`)
 *   5. Model capability metadata
 *      -> read directly from `UpstreamModel`
 *   6. Per-connection/session runtime state
 *      -> connection state machine closure or `GatewayServices`
 *
 * Only add a new entry here when introducing a genuinely new top-level domain
 * or a new upstream vendor integration that requires private request/response
 * state. Never export a `route-local` Space (`allowExport: false`).
 * ============================================================================
 */
export const DEFINE_SPACE_ALLOWLIST: Readonly<Record<string, DefineSpaceAllowlistEntry>> = Object.freeze({
  // Domain infrastructure
  'gateway/data-plane/src/pipelines/common/space.ts': {
    allowExport: true,
    category: 'domain-infrastructure',
  },
  'upstreams/core/runtime/src/pipeline/space.ts': {
    allowExport: true,
    category: 'domain-infrastructure',
  },

  // Vendor-private provider spaces
  'upstreams/chatgpt/runtime/src/pipelines/index.ts': {
    allowExport: true,
    category: 'vendor-private',
  },
  'upstreams/claude-code/runtime/src/pipelines/index.ts': {
    allowExport: true,
    category: 'vendor-private',
  },
  'upstreams/copilot/runtime/src/pipelines/common/stages/authenticate-request.ts': {
    allowExport: true,
    category: 'vendor-private',
  },

  // File-local non-exported single-route spaces
  'gateway/data-plane/src/pipelines/chat/openai-chat-completions/index.ts': {
    allowExport: false,
    category: 'route-local',
  },
  'gateway/data-plane/src/pipelines/completions/openai-completions/index.ts': {
    allowExport: false,
    category: 'route-local',
  },
  'gateway/data-plane/src/pipelines/decision/index.ts': {
    allowExport: false,
    category: 'route-local',
  },
  'gateway/data-plane/src/pipelines/rerank/index.ts': {
    allowExport: false,
    category: 'route-local',
  },
});

/*
 * ============================================================================
 * STOP! READ THIS BEFORE ADDING AN ENTRY TO `COMPILE_ALLOWLIST`.
 * ============================================================================
 *
 * Production pipelines follow a single-point static compilation model:
 * production data-plane pipelines are compiled in
 * `gateway/data-plane/src/pipelines/compiled.ts` (and retrieved via
 * `getCompiledDataPlane()`), with `gateway/plugins/runtime/src/upstream-driver.ts`
 * allowlisted strictly for per-op preflight validation of uploaded plugins.
 *
 * Never add ad-hoc `compile(...)` calls in route modules, stages, upstream
 * packages, or HTTP handlers: lazy per-request or scattered compilation hides
 * broken graphs until runtime and breaks static validation guarantees.
 * ============================================================================
 */
export const COMPILE_ALLOWLIST: ReadonlySet<string> = new Set([
  'gateway/data-plane/src/pipelines/compiled.ts',
  // Per-op preflight validation of uploaded plugin pipelines before updating `upstreamRegistry`.
  'gateway/plugins/runtime/src/upstream-driver.ts',
]);

/*
 * ============================================================================
 * STOP! READ THIS BEFORE ADDING AN ENTRY TO `DIAL_STARTED_AT_ALLOWLIST`.
 * ============================================================================
 *
 * `'outbound.http.dialStartedAt'` exists strictly for TTFT and upstream-dial
 * latency metering. It MUST NEVER be read to infer error origin, retry
 * eligibility, failover decisions, or any other control-flow branching.
 *
 * Only the HTTP dial producer (`send-http`), the space declarations,
 * pass-through branch contracts (`dispatch-upstream`, `alpha-search`), and the
 * metering consumer (`record-metering`) may reference this key.
 * ============================================================================
 */
export const DIAL_STARTED_AT_ALLOWLIST: ReadonlySet<string> = new Set([
  'upstreams/core/runtime/src/pipeline/stages/send-http.ts',
  'upstreams/core/runtime/src/pipeline/space.ts',
  'gateway/data-plane/src/pipelines/common/space.ts',
  'gateway/data-plane/src/pipelines/common/stages/dispatch-upstream.ts',
  'gateway/data-plane/src/pipelines/common/stages/record-metering.ts',
  'gateway/data-plane/src/pipelines/search/alpha-search/index.ts',
  'gateway/data-plane/src/pipelines/search/alpha-search/stages/route-search.ts',
]);

const COMMON_PROTOCOL_HARDCODING_PREFIXES = [
  'gateway/data-plane/src/pipelines/common/',
  'upstreams/core/runtime/src/http/',
] as const;

const PROTOCOL_OP_IDENTIFIERS: ReadonlySet<string> = new Set([
  // ProtocolOpMap keys (`upstreams/core/runtime/src/pipeline/ops.ts`)
  'openaiChatCompletions',
  'openaiResponses',
  'anthropicMessages',
  'anthropicMessagesCountTokens',
  'geminiGenerateContent',
  'geminiGenerateContentCountTokens',
  'openaiCompletions',
  'openaiEmbeddings',
  'openaiImagesGenerations',
  'openaiImagesEdits',
  'openaiAudioTranscriptions',
  'rerank',
  'decision',
  'alphaSearch',

  // Additional protocol op names
  'openaiAudioSpeech',
  'openaiAudioTranslations',
  'openaiResponsesCompact',
  'cohereRerank',

  // Protocol op slugs
  'openai-chat-completions',
  'openai-responses',
  'anthropic-messages',
  'anthropic-messages-count-tokens',
  'gemini-generate-content',
  'gemini-generate-content-count-tokens',
  'openai-completions',
  'openai-embeddings',
  'openai-images-generations',
  'openai-images-edits',
  'openai-audio-transcriptions',
  'openai-audio-speech',
  'openai-audio-translations',
  'openai-responses-compact',
  'cohere-rerank',
  'alpha-search',
]);

const EQUALITY_OPERATORS = new Set(['===', '!==', '==', '!=']);
const FUNCTION_NODE_TYPES = new Set([
  'FunctionDeclaration',
  'FunctionExpression',
  'ArrowFunctionExpression',
]);
const IGNORED_AST_KEYS = new Set(['parent', 'loc', 'range', 'start', 'end', 'tokens', 'comments']);

const normalizeRepoRelativePath = (context: RuleContext): string => {
  const raw = context.filename ?? context.getFilename?.() ?? '';
  if (!raw || raw === '<input>') return '';
  if (isAbsolute(raw)) {
    const fromRoot = relative(REPO_ROOT, raw).replaceAll('\\', '/');
    if (!fromRoot.startsWith('../') && fromRoot !== '..') return fromRoot;
    const cwd = context.cwd ?? context.getCwd?.();
    if (cwd) return relative(cwd, raw).replaceAll('\\', '/');
    return raw.replaceAll('\\', '/');
  }
  return raw.replaceAll('\\', '/').replace(/^\.\//, '');
};

const staticStringValue = (node: AstNode | null | undefined): string | null => {
  if (!node) return null;
  if (node.type === 'Literal' && typeof node.value === 'string') {
    return node.value;
  }
  if (node.type === 'TemplateLiteral') {
    const expressions = (node.expressions as AstNode[] | undefined) ?? [];
    const quasis = (node.quasis as AstNode[] | undefined) ?? [];
    if (expressions.length === 0 && quasis.length === 1) {
      const value = quasis[0]!.value as { cooked?: string; raw?: string } | undefined;
      return value?.cooked ?? value?.raw ?? '';
    }
  }
  return null;
};

const unwrapExpression = (node: AstNode | null | undefined): AstNode | null => {
  let cur = node ?? null;
  while (
    cur !== null
    && (
      cur.type === 'TSAsExpression'
      || cur.type === 'TSSatisfiesExpression'
      || cur.type === 'TSNonNullExpression'
      || cur.type === 'TSTypeAssertion'
    )
  ) {
    cur = (cur.expression as AstNode | undefined) ?? null;
  }
  return cur;
};

const propertyName = (prop: AstNode): string | null => {
  if (prop.type !== 'Property' || prop.computed === true) return null;
  const key = prop.key as AstNode | undefined;
  if (!key) return null;
  if (key.type === 'Identifier' && typeof key.name === 'string') return key.name;
  if (key.type === 'Literal' && typeof key.value === 'string') return key.value;
  return null;
};

const findObjectProperty = (obj: AstNode | null | undefined, name: string): AstNode | null => {
  if (obj?.type !== 'ObjectExpression') return null;
  const properties = (obj.properties as AstNode[] | undefined) ?? [];
  for (const prop of properties) {
    if (propertyName(prop) === name) return prop;
  }
  return null;
};

const isAstNode = (value: unknown): value is AstNode =>
  typeof value === 'object' && value !== null && 'type' in value && typeof (value as { type: unknown }).type === 'string';

const walkAst = (node: AstNode | null | undefined, visit: (node: AstNode) => void): void => {
  if (!node) return;
  visit(node);
  for (const [key, value] of Object.entries(node)) {
    if (IGNORED_AST_KEYS.has(key)) continue;
    if (Array.isArray(value)) {
      for (const item of value) {
        if (isAstNode(item)) walkAst(item, visit);
      }
    } else if (isAstNode(value)) {
      walkAst(value, visit);
    }
  }
};

const astNodesEqual = (a: unknown, b: unknown): boolean => {
  if (a === b) return true;
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) {
      if (!astNodesEqual(a[i], b[i])) return false;
    }
    return true;
  }
  if (isAstNode(a) && isAstNode(b)) {
    if (a.type !== b.type) return false;
    const keysA = Object.keys(a).filter(k => !IGNORED_AST_KEYS.has(k));
    const keysB = Object.keys(b).filter(k => !IGNORED_AST_KEYS.has(k));
    if (keysA.length !== keysB.length) return false;
    for (const key of keysA) {
      if (!Object.hasOwn(b, key) || !astNodesEqual(a[key], b[key])) return false;
    }
    return true;
  }
  if (typeof a === 'object' && a !== null && typeof b === 'object' && b !== null) {
    const keysA = Object.keys(a);
    const keysB = Object.keys(b);
    if (keysA.length !== keysB.length) return false;
    for (const key of keysA) {
      if (
        !Object.hasOwn(b, key)
        || !astNodesEqual((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key])
      ) {
        return false;
      }
    }
    return true;
  }
  return false;
};

interface PipelineImportTracker {
  readonly onImportDeclaration: (node: AstNode) => void;
  readonly resolveCallee: (callNode: AstNode) => string | null;
}

const createPipelineImportTracker = (): PipelineImportTracker => {
  const named = new Map<string, string>();
  const namespaces = new Set<string>();

  return {
    onImportDeclaration(node: AstNode) {
      if (node.importKind === 'type') return;
      const source = (node.source as AstNode | undefined)?.value;
      if (source !== PIPELINE_PACKAGE) return;
      const specifiers = (node.specifiers as AstNode[] | undefined) ?? [];
      for (const spec of specifiers) {
        if (spec.importKind === 'type') continue;
        if (spec.type === 'ImportSpecifier') {
          const imported = spec.imported as AstNode | undefined;
          const local = spec.local as AstNode | undefined;
          const importedName = imported?.type === 'Identifier'
            ? String(imported.name)
            : imported?.type === 'Literal' && typeof imported.value === 'string'
              ? imported.value
              : null;
          if (importedName && local?.type === 'Identifier' && typeof local.name === 'string') {
            named.set(local.name, importedName);
          }
        } else if (spec.type === 'ImportNamespaceSpecifier') {
          const local = spec.local as AstNode | undefined;
          if (local?.type === 'Identifier' && typeof local.name === 'string') {
            namespaces.add(local.name);
          }
        }
      }
    },

    resolveCallee(callNode: AstNode): string | null {
      const callee = callNode.callee as AstNode | undefined;
      if (!callee) return null;
      if (callee.type === 'Identifier' && typeof callee.name === 'string') {
        return named.get(callee.name) ?? null;
      }
      if (callee.type === 'MemberExpression' && callee.computed !== true) {
        const obj = callee.object as AstNode | undefined;
        const prop = callee.property as AstNode | undefined;
        if (
          obj?.type === 'Identifier'
          && typeof obj.name === 'string'
          && namespaces.has(obj.name)
          && prop?.type === 'Identifier'
          && typeof prop.name === 'string'
        ) {
          return prop.name;
        }
      }
      return null;
    },
  };
};

// ---------------------------------------------------------------------------
// Rule 1: pipeline/define-space-allowlist
// ---------------------------------------------------------------------------

const defineSpaceAllowlistRule = {
  meta: {
    type: 'problem' as const,
    docs: {
      description: 'Restrict defineSpace() calls to the allowlisted domain/vendor/route-local modules, forbid dynamic factories, and keep route-local Spaces unexported.',
    },
    schema: [],
    messages: {
      notAllowlisted: 'defineSpace() is forbidden in "{{file}}". Host new keys in an existing Space instead of adding a Space: (1) protocol op cross-boundary key -> ProtocolOpMap[Op] / protocolOpSpaces[op], (2) gateway infrastructure key -> gatewaySpace, (3) vendor-private key -> existing vendor Space, (4) item metadata -> private [Symbol] carrier helper, (5) model metadata -> UpstreamModel, (6) session runtime state -> closure or GatewayServices. See the STOP! allowlist in tools/repo/src/eslint-pipeline.ts before adding a new top-level domain or vendor Space.',
      insideFunction: 'defineSpace() must be declared as a module top-level singleton, never inside a function, method, or generic Space factory. See tools/repo/src/eslint-pipeline.ts.',
      exportForbidden: 'Route-local Spaces in "{{file}}" must remain file-private and must not be exported. Shared keys belong in gatewaySpace, protocolOpSpaces, or an allowlisted domain Space (see tools/repo/src/eslint-pipeline.ts).',
    },
  },
  create(context: RuleContext) {
    const repoPath = normalizeRepoRelativePath(context);
    const allowEntry = Object.hasOwn(DEFINE_SPACE_ALLOWLIST, repoPath)
      ? DEFINE_SPACE_ALLOWLIST[repoPath]
      : undefined;
    const imports = createPipelineImportTracker();
    const localSpaceVars = new Set<string>();

    const isDefineSpaceCall = (node: AstNode): boolean => {
      if (imports.resolveCallee(node) === 'defineSpace') return true;
      const callee = node.callee as AstNode | undefined;
      return callee?.type === 'Identifier' && callee.name === 'defineSpace';
    };

    return {
      ImportDeclaration: imports.onImportDeclaration,

      CallExpression(node: AstNode) {
        if (!isDefineSpaceCall(node)) return;

        if (!allowEntry) {
          context.report({
            node,
            messageId: 'notAllowlisted',
            data: { file: repoPath || '<unknown>' },
          });
          return;
        }

        let insideFunction = false;
        let isDirectlyExported = false;
        let enclosingDeclaratorName: string | null = null;

        for (let cur = node.parent; cur; cur = cur.parent) {
          if (FUNCTION_NODE_TYPES.has(cur.type)) {
            insideFunction = true;
            break;
          }
          if (cur.type === 'ExportNamedDeclaration' || cur.type === 'ExportDefaultDeclaration') {
            isDirectlyExported = true;
          }
          if (cur.type === 'VariableDeclarator') {
            const id = cur.id as AstNode | undefined;
            if (id?.type === 'Identifier' && typeof id.name === 'string') {
              enclosingDeclaratorName = id.name;
            }
          }
        }

        if (insideFunction) {
          context.report({ node, messageId: 'insideFunction' });
          return;
        }

        if (!allowEntry.allowExport) {
          if (isDirectlyExported) {
            context.report({
              node,
              messageId: 'exportForbidden',
              data: { file: repoPath },
            });
          } else if (enclosingDeclaratorName !== null) {
            localSpaceVars.add(enclosingDeclaratorName);
          }
        }
      },

      ExportNamedDeclaration(node: AstNode) {
        if (!allowEntry || allowEntry.allowExport || localSpaceVars.size === 0) return;
        const specifiers = (node.specifiers as AstNode[] | undefined) ?? [];
        for (const spec of specifiers) {
          if (spec.type !== 'ExportSpecifier') continue;
          const local = spec.local as AstNode | undefined;
          if (local?.type === 'Identifier' && typeof local.name === 'string' && localSpaceVars.has(local.name)) {
            context.report({
              node: spec,
              messageId: 'exportForbidden',
              data: { file: repoPath },
            });
          }
        }
      },

      ExportDefaultDeclaration(node: AstNode) {
        if (!allowEntry || allowEntry.allowExport || localSpaceVars.size === 0) return;
        const decl = unwrapExpression(node.declaration as AstNode | undefined);
        if (decl?.type === 'Identifier' && typeof decl.name === 'string' && localSpaceVars.has(decl.name)) {
          context.report({
            node,
            messageId: 'exportForbidden',
            data: { file: repoPath },
          });
        }
      },
    };
  },
};

// ---------------------------------------------------------------------------
// Rule 2: pipeline/compile-allowlist
// ---------------------------------------------------------------------------

const hasNonEmptyPipelineName = (node: AstNode | null | undefined): boolean => {
  const expr = unwrapExpression(node);
  if (!expr) return false;
  if (expr.type === 'Literal') {
    return typeof expr.value === 'string' && expr.value.trim().length > 0;
  }
  if (expr.type === 'TemplateLiteral') {
    const quasis = (expr.quasis as AstNode[] | undefined) ?? [];
    return quasis.some(q => {
      const value = q.value as { cooked?: string; raw?: string } | undefined;
      return (value?.cooked ?? value?.raw ?? '').trim().length > 0;
    });
  }
  return false;
};

const compileAllowlistRule = {
  meta: {
    type: 'problem' as const,
    docs: {
      description: 'Restrict compile() to the allowlisted compilation modules and require a non-empty name on every compose() call.',
    },
    schema: [],
    messages: {
      compileNotAllowlisted: 'compile() from @floway-dev/pipeline is only permitted in gateway/data-plane/src/pipelines/compiled.ts or gateway/plugins/runtime/src/upstream-driver.ts (found in "{{file}}"). Register production pipelines in compiled.ts and read them through getCompiledDataPlane(); see the STOP! allowlist in tools/repo/src/eslint-pipeline.ts.',
      missingComposeName: 'compose() must pass an options object with a non-empty static `name` property (string literal or template literal with non-empty text).',
    },
  },
  create(context: RuleContext) {
    const repoPath = normalizeRepoRelativePath(context);
    const imports = createPipelineImportTracker();

    return {
      ImportDeclaration: imports.onImportDeclaration,

      CallExpression(node: AstNode) {
        const calleeName = imports.resolveCallee(node);
        if (calleeName === 'compile') {
          if (!COMPILE_ALLOWLIST.has(repoPath)) {
            context.report({
              node,
              messageId: 'compileNotAllowlisted',
              data: { file: repoPath || '<unknown>' },
            });
          }
          return;
        }

        if (calleeName === 'compose') {
          const args = (node.arguments as AstNode[] | undefined) ?? [];
          const firstArg = unwrapExpression(args[0]);
          const nameProp = findObjectProperty(firstArg, 'name');
          if (!nameProp || !hasNonEmptyPipelineName(nameProp.value as AstNode | undefined)) {
            context.report({
              node: nameProp ?? node,
              messageId: 'missingComposeName',
            });
          }
        }
      },
    };
  },
};

// ---------------------------------------------------------------------------
// Rule 3: pipeline/pure-space-values
// ---------------------------------------------------------------------------
//
// Boundary value law: every pipeline request and response slot holds strictly
// synchronous immutable data or a linear-custody `Stream`/`Resource` — never
// functions/callbacks or `Promise` values. Live capabilities and per-request
// helpers belong in `Services` (the 3rd type parameter of `defineSpace`), and
// asynchronous post-stream work uses `scope.detach(...)`.

const FUNCTION_TYPE_NODES = new Set([
  'TSFunctionType',
  'TSCallSignatureDeclaration',
  'TSMethodSignature',
  'TSConstructSignatureDeclaration',
]);

const PROMISE_TYPE_NAMES = new Set(['Promise', 'PromiseLike']);

const typeReferenceName = (typeName: AstNode | undefined): string | null => {
  if (!typeName) return null;
  if (typeName.type === 'Identifier' && typeof typeName.name === 'string') {
    return typeName.name;
  }
  if (typeName.type === 'TSQualifiedName') {
    const right = typeName.right as AstNode | undefined;
    if (right?.type === 'Identifier' && typeof right.name === 'string') {
      return right.name;
    }
  }
  return null;
};

const getCallTypeArguments = (node: AstNode): AstNode[] => {
  const typeArgs = (node.typeArguments ?? node.typeParameters) as AstNode | undefined;
  return (typeArgs?.params as AstNode[] | undefined) ?? [];
};

const pureSpaceValuesRule = {
  meta: {
    type: 'problem' as const,
    docs: {
      description: 'Forbid functions, callbacks, and Promises in pipeline request/response Space slots and required()/optional() declarations.',
    },
    schema: [],
    messages: {
      functionValue: 'Pipeline request/response slots must hold pure immutable data or linear-custody Stream/Resource handles, never functions or callbacks. Place live capabilities in Services (the 3rd type argument of defineSpace).',
      promiseValue: 'Pipeline request/response slots must hold synchronous immutable data or linear-custody Stream/Resource handles, never {{name}}. Run post-stream async work via scope.detach(...) instead of passing Promises across stage boundaries.',
    },
  },
  create(context: RuleContext) {
    const imports = createPipelineImportTracker();
    const sameFileTypeDecls = new Map<string, AstNode>();
    const reportedNodes = new WeakSet<AstNode>();

    const reportOnce = (node: AstNode, messageId: string, data?: Record<string, string>): void => {
      if (reportedNodes.has(node)) return;
      reportedNodes.add(node);
      context.report(data ? { node, messageId, data } : { node, messageId });
    };

    const inspectTypeNode = (node: AstNode | null | undefined, visitedDecls: Set<string>): void => {
      if (!node) return;

      if (FUNCTION_TYPE_NODES.has(node.type)) {
        reportOnce(node, 'functionValue');
        return;
      }

      if (node.type === 'TSTypeReference') {
        const refName = typeReferenceName(node.typeName as AstNode | undefined);
        if (refName !== null && PROMISE_TYPE_NAMES.has(refName)) {
          reportOnce(node, 'promiseValue', { name: refName });
          return;
        }
        if (
          isAstNode(node.typeName)
          && node.typeName.type === 'Identifier'
          && refName !== null
          && !visitedDecls.has(refName)
        ) {
          const decl = sameFileTypeDecls.get(refName);
          if (decl) {
            visitedDecls.add(refName);
            inspectTypeNode(decl, visitedDecls);
          }
        }
      }

      if (node.type === 'TSInterfaceHeritage') {
        const expr = node.expression as AstNode | undefined;
        if (expr?.type === 'Identifier' && typeof expr.name === 'string' && !visitedDecls.has(expr.name)) {
          const decl = sameFileTypeDecls.get(expr.name);
          if (decl) {
            visitedDecls.add(expr.name);
            inspectTypeNode(decl, visitedDecls);
          }
        }
      }

      for (const [key, value] of Object.entries(node)) {
        if (IGNORED_AST_KEYS.has(key) || key === 'id' || key === 'key') continue;
        if (Array.isArray(value)) {
          for (const item of value) {
            if (isAstNode(item)) inspectTypeNode(item, visitedDecls);
          }
        } else if (isAstNode(value)) {
          inspectTypeNode(value, visitedDecls);
        }
      }
    };

    return {
      Program(node: AstNode) {
        const body = (node.body as AstNode[] | undefined) ?? [];
        for (const stmt of body) {
          const decl = stmt.type === 'ExportNamedDeclaration'
            ? (stmt.declaration as AstNode | undefined)
            : stmt;
          if (!decl) continue;
          if (decl.type === 'TSInterfaceDeclaration' || decl.type === 'TSTypeAliasDeclaration') {
            const id = decl.id as AstNode | undefined;
            if (id?.type === 'Identifier' && typeof id.name === 'string') {
              sameFileTypeDecls.set(id.name, decl);
            }
          }
        }
      },

      ImportDeclaration: imports.onImportDeclaration,

      CallExpression(node: AstNode) {
        const calleeName = imports.resolveCallee(node);
        if (calleeName === 'defineSpace') {
          const params = getCallTypeArguments(node);
          // Inspect only Req (0) and Res (1); Services (2) legitimately carries methods.
          if (params[0]) inspectTypeNode(params[0], new Set());
          if (params[1]) inspectTypeNode(params[1], new Set());
          return;
        }

        if (calleeName === 'required' || calleeName === 'optional') {
          const params = getCallTypeArguments(node);
          if (params[0]) inspectTypeNode(params[0], new Set());
        }
      },
    };
  },
};

// ---------------------------------------------------------------------------
// Rule 4: pipeline/dial-started-at-allowlist
// ---------------------------------------------------------------------------

const dialStartedAtAllowlistRule = {
  meta: {
    type: 'problem' as const,
    docs: {
      description: 'Restrict references to the outbound.http.dialStartedAt metering slot key to its allowlisted producer, space declarations, and metering consumer.',
    },
    schema: [],
    messages: {
      dialStartedAtNotAllowlisted: '\'outbound.http.dialStartedAt\' is strictly for TTFT/dial latency metering and is forbidden in "{{file}}". Never inspect it for error origin, retry eligibility, or control-flow branching; see the STOP! allowlist in tools/repo/src/eslint-pipeline.ts.',
    },
  },
  create(context: RuleContext) {
    const repoPath = normalizeRepoRelativePath(context);
    if (DIAL_STARTED_AT_ALLOWLIST.has(repoPath)) return {};

    const report = (node: AstNode): void => {
      context.report({
        node,
        messageId: 'dialStartedAtNotAllowlisted',
        data: { file: repoPath || '<unknown>' },
      });
    };

    return {
      Literal(node: AstNode) {
        if (node.value === DIAL_STARTED_AT_KEY) report(node);
      },
      TemplateLiteral(node: AstNode) {
        if (staticStringValue(node) === DIAL_STARTED_AT_KEY) report(node);
      },
    };
  },
};

// ---------------------------------------------------------------------------
// Rule 5: pipeline/no-common-protocol-hardcoding
// ---------------------------------------------------------------------------

const isCommonProtocolScope = (repoPath: string): boolean =>
  COMMON_PROTOCOL_HARDCODING_PREFIXES.some(prefix => repoPath.startsWith(prefix));

const noCommonProtocolHardcodingRule = {
  meta: {
    type: 'problem' as const,
    docs: {
      description: 'Forbid hardcoding specific protocol op names in shared gateway/data-plane common pipeline code and upstreams/core HTTP transport.',
    },
    schema: [],
    messages: {
      protocolHardcoding: 'Do not branch on protocol op "{{op}}" in shared common/transport code. Inject protocol-specific behavior via stage options, protocol op descriptors, or the owning protocol package.',
    },
  },
  create(context: RuleContext) {
    const repoPath = normalizeRepoRelativePath(context);
    if (!isCommonProtocolScope(repoPath)) return {};

    const checkProtocolLiteral = (node: AstNode | null | undefined): void => {
      const value = staticStringValue(unwrapExpression(node));
      if (value !== null && PROTOCOL_OP_IDENTIFIERS.has(value)) {
        context.report({
          node: node!,
          messageId: 'protocolHardcoding',
          data: { op: value },
        });
      }
    };

    const checkArrayForProtocolLiterals = (node: AstNode | null | undefined): void => {
      const expr = unwrapExpression(node);
      if (expr?.type !== 'ArrayExpression') return;
      const elements = (expr.elements as Array<AstNode | null> | undefined) ?? [];
      for (const element of elements) {
        checkProtocolLiteral(element);
      }
    };

    return {
      BinaryExpression(node: AstNode) {
        if (typeof node.operator !== 'string' || !EQUALITY_OPERATORS.has(node.operator)) return;
        checkProtocolLiteral(node.left as AstNode | undefined);
        checkProtocolLiteral(node.right as AstNode | undefined);
      },

      SwitchCase(node: AstNode) {
        checkProtocolLiteral(node.test as AstNode | undefined);
      },

      CallExpression(node: AstNode) {
        const callee = node.callee as AstNode | undefined;
        if (callee?.type !== 'MemberExpression' || callee.computed === true) return;
        const prop = callee.property as AstNode | undefined;
        if (prop?.type !== 'Identifier' || (prop.name !== 'includes' && prop.name !== 'has')) return;

        const args = (node.arguments as AstNode[] | undefined) ?? [];
        for (const arg of args) {
          checkProtocolLiteral(arg);
        }

        if (prop.name === 'includes') {
          checkArrayForProtocolLiterals(callee.object as AstNode | undefined);
        }
      },

      NewExpression(node: AstNode) {
        const callee = node.callee as AstNode | undefined;
        if (callee?.type !== 'Identifier' || callee.name !== 'Set') return;
        const args = (node.arguments as AstNode[] | undefined) ?? [];
        checkArrayForProtocolLiterals(args[0]);
      },
    };
  },
};

// ---------------------------------------------------------------------------
// Rule 6: pipeline/no-is-abort-error
// ---------------------------------------------------------------------------

const noIsAbortErrorRule = {
  meta: {
    type: 'problem' as const,
    docs: {
      description: 'Forbid declaring, importing, or calling isAbortError in server production code; scope.signal.aborted is the sole cancellation authority.',
    },
    schema: [],
    messages: {
      declareIsAbortError: 'Do not declare `isAbortError`. `scope.signal.aborted` is the sole cancellation authority; never sniff error names or messages to detect aborts.',
      useIsAbortError: 'Do not import or call `isAbortError`. Check `scope.signal.aborted` directly instead of sniffing caught errors.',
    },
  },
  create(context: RuleContext) {
    return {
      FunctionDeclaration(node: AstNode) {
        const id = node.id as AstNode | undefined;
        if (id?.type === 'Identifier' && id.name === 'isAbortError') {
          context.report({ node, messageId: 'declareIsAbortError' });
        }
      },

      VariableDeclarator(node: AstNode) {
        const id = node.id as AstNode | undefined;
        if (id?.type === 'Identifier' && id.name === 'isAbortError') {
          context.report({ node, messageId: 'declareIsAbortError' });
        }
      },

      ImportSpecifier(node: AstNode) {
        const imported = node.imported as AstNode | undefined;
        const local = node.local as AstNode | undefined;
        if (
          (imported?.type === 'Identifier' && imported.name === 'isAbortError')
          || (local?.type === 'Identifier' && local.name === 'isAbortError')
        ) {
          context.report({ node, messageId: 'useIsAbortError' });
        }
      },

      CallExpression(node: AstNode) {
        const callee = node.callee as AstNode | undefined;
        if (!callee) return;
        if (callee.type === 'Identifier' && callee.name === 'isAbortError') {
          context.report({ node, messageId: 'useIsAbortError' });
          return;
        }
        if (callee.type === 'MemberExpression' && callee.computed !== true) {
          const prop = callee.property as AstNode | undefined;
          if (prop?.type === 'Identifier' && prop.name === 'isAbortError') {
            context.report({ node, messageId: 'useIsAbortError' });
          }
        }
      },
    };
  },
};

// ---------------------------------------------------------------------------
// Rule 7: pipeline/stage-discipline
// ---------------------------------------------------------------------------

const STAGE_DEFINERS = new Set(['defineStep', 'defineBranch', 'defineTerminal']);
const PORT_SPEC_NAMES = new Set(['needs', 'provides', 'consumes']);
const SHAPE_REQUEST_FORBIDDEN_PROPS = new Set(['services', 'shortCircuit']);

const extractSlotEntries = (obj: AstNode | null | undefined): Map<string, AstNode> => {
  const entries = new Map<string, AstNode>();
  if (obj?.type !== 'ObjectExpression') return entries;
  const properties = (obj.properties as AstNode[] | undefined) ?? [];
  for (const prop of properties) {
    const name = propertyName(prop);
    const value = unwrapExpression(prop.value as AstNode | undefined);
    if (name !== null && value !== null) {
      entries.set(name, value);
    }
  }
  return entries;
};

const hasSlotTypeChange = (
  before: ReadonlyMap<string, AstNode>,
  after: ReadonlyMap<string, AstNode>,
): boolean => {
  for (const [key, afterNode] of after) {
    const beforeNode = before.get(key);
    if (beforeNode !== undefined && !astNodesEqual(beforeNode, afterNode)) {
      return true;
    }
  }
  return false;
};

// A static single-target `defineBranch` is legitimate only when its sole edge
// bridges two Spaces by changing the type of an existing slot key (such as
// cross-dialect `decision`/`rerank` response rendering between
// `protocolOpSpaces[op]` and a route-local rendered Space). Same-Space
// single-target reuse must compose a `Pipeline` as `Tail` directly.
const isCrossSpaceTypeTranslationEdge = (
  branchDecl: AstNode,
  edgeObj: AstNode | null,
): boolean => {
  if (edgeObj?.type !== 'ObjectExpression') return false;

  const responseEdge = unwrapExpression(findObjectProperty(edgeObj, 'response')?.value as AstNode | undefined);
  if (responseEdge?.type === 'ObjectExpression') {
    const resNeeds = extractSlotEntries(
      unwrapExpression(findObjectProperty(responseEdge, 'needs')?.value as AstNode | undefined),
    );
    const resProvides = extractSlotEntries(
      unwrapExpression(findObjectProperty(responseEdge, 'provides')?.value as AstNode | undefined),
    );
    if (hasSlotTypeChange(resNeeds, resProvides)) return true;
  }

  const requestEdge = unwrapExpression(findObjectProperty(edgeObj, 'request')?.value as AstNode | undefined);
  if (requestEdge?.type === 'ObjectExpression') {
    const outerRequest = extractSlotEntries(
      unwrapExpression(findObjectProperty(branchDecl, 'request')?.value as AstNode | undefined),
    );
    const reqProvides = extractSlotEntries(
      unwrapExpression(findObjectProperty(requestEdge, 'provides')?.value as AstNode | undefined),
    );
    if (hasSlotTypeChange(outerRequest, reqProvides)) return true;
  }

  return false;
};

const findZeroParamEnclosingFactory = (stageCallNode: AstNode): AstNode | null => {
  let cur: AstNode | undefined = stageCallNode;

  // Walk past transparent expression wrappers and `.to(...)` binding on defineBranch.
  while (cur?.parent) {
    const parent: AstNode = cur.parent;
    if (
      parent.type === 'TSAsExpression'
      || parent.type === 'TSSatisfiesExpression'
      || parent.type === 'TSNonNullExpression'
      || parent.type === 'TSTypeAssertion'
    ) {
      cur = parent;
      continue;
    }
    if (
      parent.type === 'MemberExpression'
      && parent.object === cur
      && parent.computed !== true
      && (parent.property as AstNode | undefined)?.type === 'Identifier'
      && (parent.property as AstNode).name === 'to'
      && parent.parent?.type === 'CallExpression'
      && parent.parent.callee === parent
    ) {
      cur = parent.parent;
      continue;
    }
    break;
  }

  const directParent = cur?.parent;
  if (!directParent) return null;

  // Concise arrow body: `() => defineStep(...)`
  if (directParent.type === 'ArrowFunctionExpression' && directParent.body === cur) {
    const params = (directParent.params as AstNode[] | undefined) ?? [];
    return params.length === 0 ? directParent : null;
  }

  // Block return: `() => { return defineStep(...); }` or `function f() { return defineStep(...); }`
  if (directParent.type === 'ReturnStatement') {
    for (let anc = directParent.parent; anc; anc = anc.parent) {
      if (FUNCTION_NODE_TYPES.has(anc.type)) {
        const params = (anc.params as AstNode[] | undefined) ?? [];
        return params.length === 0 ? anc : null;
      }
    }
  }

  return null;
};

const stageDisciplineRule = {
  meta: {
    type: 'problem' as const,
    docs: {
      description: 'Enforce pipeline stage authoring discipline: no zero-parameter stage factories, no same-Space single-target branches, no ternaries in port specs, and stateless shape-request stages.',
    },
    schema: [],
    messages: {
      zeroParamStageFactory: 'Zero-parameter stage factories add unnecessary indirection. Export a plain stage constant instead of wrapping {{callee}}() in a zero-argument function.',
      singleTargetBranch: 'Static single-target defineBranch without a cross-Space slot type translation is redundant. Compose the target Pipeline directly as Tail (preceded by a defineStep if needed), or use dynamic() for registry dispatch.',
      ternaryInPortSpec: 'Do not use conditional expressions inside stage `{{port}}` declarations; split variant port contracts into separate stages instead of varying ports dynamically.',
      shapeRequestForbiddenProperty: '`stages/shape-request.ts` must stay stateless, infallible, and request-only; remove `{{property}}` from defineStep().',
    },
  },
  create(context: RuleContext) {
    const repoPath = normalizeRepoRelativePath(context);
    const isShapeRequestFile = repoPath === 'stages/shape-request.ts' || repoPath.endsWith('/stages/shape-request.ts');
    const imports = createPipelineImportTracker();

    const reportIfConditional = (expr: AstNode | null | undefined, port: string): void => {
      const unwrapped = unwrapExpression(expr);
      if (unwrapped?.type === 'ConditionalExpression') {
        context.report({ node: unwrapped, messageId: 'ternaryInPortSpec', data: { port } });
      }
    };

    const checkPortSpecs = (declObj: AstNode): void => {
      const topProps = (declObj.properties as AstNode[] | undefined) ?? [];
      for (const topProp of topProps) {
        if (propertyName(topProp) === 'execute') continue;
        walkAst(topProp, sub => {
          const portName = propertyName(sub);
          if (portName === null || !PORT_SPEC_NAMES.has(portName)) return;
          const value = unwrapExpression(sub.value as AstNode | undefined);
          if (!value) return;

          if (value.type === 'ConditionalExpression') {
            context.report({ node: value, messageId: 'ternaryInPortSpec', data: { port: portName } });
            return;
          }

          if (value.type === 'ObjectExpression') {
            const entries = (value.properties as AstNode[] | undefined) ?? [];
            for (const entry of entries) {
              if (entry.type === 'Property') {
                reportIfConditional(entry.value as AstNode | undefined, portName);
              } else if (entry.type === 'SpreadElement') {
                reportIfConditional(entry.argument as AstNode | undefined, portName);
              }
            }
            return;
          }

          if (value.type === 'ArrayExpression') {
            const elements = (value.elements as Array<AstNode | null> | undefined) ?? [];
            for (const element of elements) {
              if (!element) continue;
              reportIfConditional(
                element.type === 'SpreadElement' ? (element.argument as AstNode | undefined) : element,
                portName,
              );
            }
          }
        });
      }
    };

    return {
      ImportDeclaration: imports.onImportDeclaration,

      CallExpression(node: AstNode) {
        const calleeName = imports.resolveCallee(node);
        if (calleeName === null || !STAGE_DEFINERS.has(calleeName)) return;

        // (a) Forbid zero-parameter stage factories
        const zeroParamFactory = findZeroParamEnclosingFactory(node);
        if (zeroParamFactory !== null) {
          context.report({
            node: zeroParamFactory,
            messageId: 'zeroParamStageFactory',
            data: { callee: calleeName },
          });
        }

        const args = (node.arguments as AstNode[] | undefined) ?? [];
        const declObj = unwrapExpression(args[0]);
        if (declObj?.type !== 'ObjectExpression') return;

        // (b) Forbid non-translating static single-target defineBranch
        if (calleeName === 'defineBranch') {
          const toProp = findObjectProperty(declObj, 'to');
          const toVal = unwrapExpression(toProp?.value as AstNode | undefined);
          if (toVal?.type === 'ObjectExpression') {
            const props = (toVal.properties as AstNode[] | undefined) ?? [];
            const hasSpread = props.some(p => p.type === 'SpreadElement');
            if (!hasSpread && props.length === 1) {
              const soleProp = props[0]!;
              const edgeObj = unwrapExpression(soleProp.value as AstNode | undefined);
              if (!isCrossSpaceTypeTranslationEdge(declObj, edgeObj)) {
                context.report({
                  node: toVal,
                  messageId: 'singleTargetBranch',
                });
              }
            }
          }
        }

        // (c) Forbid ternaries directly inside needs / provides / consumes
        checkPortSpecs(declObj);

        // (d) Keep **/stages/shape-request.ts stateless and infallible
        if (calleeName === 'defineStep' && isShapeRequestFile) {
          const properties = (declObj.properties as AstNode[] | undefined) ?? [];
          for (const prop of properties) {
            const name = propertyName(prop);
            if (name !== null && SHAPE_REQUEST_FORBIDDEN_PROPS.has(name)) {
              context.report({
                node: prop,
                messageId: 'shapeRequestForbiddenProperty',
                data: { property: name },
              });
            }
          }
        }
      },
    };
  },
};

export const pipelineEslintPlugin = {
  meta: {
    name: 'pipeline',
  },
  rules: {
    'define-space-allowlist': defineSpaceAllowlistRule,
    'compile-allowlist': compileAllowlistRule,
    'pure-space-values': pureSpaceValuesRule,
    'dial-started-at-allowlist': dialStartedAtAllowlistRule,
    'no-common-protocol-hardcoding': noCommonProtocolHardcodingRule,
    'no-is-abort-error': noIsAbortErrorRule,
    'stage-discipline': stageDisciplineRule,
  },
};

export default pipelineEslintPlugin;
