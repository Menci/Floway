import { TranslateInputException } from './input-error.ts';
import { isPlainJSONObject, parseJSONObject, sameJSONValue } from './json/object.ts';
import type { RestoredAssistantTurn } from '../composition/reading.ts';
import type { IRInputTurnWithCallIds } from '../composition/request/call-ids.ts';
import type { IRInputRequestHeader, IRInputTool } from '../ir/input/types.ts';
import { parseJSONWithRawNumbers } from '@floway-dev/protocols/common';

const ENVELOPE_KEY = 'arguments';
const ENVELOPE_POINTER = `#/properties/${ENVELOPE_KEY}`;
const ROOT_COMBINATORS = ['oneOf', 'anyOf', 'allOf'] as const;
const UNION_COMBINATORS = ['oneOf', 'anyOf'] as const;
const DYNAMIC_RECURSION_KEYS = new Set(['$recursiveRef', '$recursiveAnchor', '$dynamicRef', '$dynamicAnchor']);

// Subschema positions from draft 2020-12 and draft-07.
// https://json-schema.org/draft/2020-12/schema
// https://json-schema.org/draft-07/schema
const SCHEMA_MAP_KEYWORDS = new Set(['$defs', 'definitions', 'dependencies', 'dependentSchemas', 'patternProperties', 'properties']);
const SCHEMA_ARRAY_KEYWORDS = new Set([...ROOT_COMBINATORS, 'items', 'prefixItems']);
const SCHEMA_VALUE_KEYWORDS = new Set([
  'additionalItems', 'additionalProperties', 'contains', 'contentSchema', 'else', 'if', 'items', 'not',
  'propertyNames', 'then', 'unevaluatedItems', 'unevaluatedProperties',
]);

export type ToolArgumentsEnvelope<Value> = { readonly [ENVELOPE_KEY]: Value };

export const hasRootToolSchemaCombinator = (schema: Record<string, unknown>): boolean =>
  ROOT_COMBINATORS.some(key => Array.isArray(schema[key]));

const rewriteLocalReference = (reference: string): string => {
  if (reference === '#') return ENVELOPE_POINTER;
  if (reference.startsWith('#/')) return `${ENVELOPE_POINTER}${reference.slice(1)}`;
  return reference;
};

const mapSubschemas = (
  schema: Record<string, unknown>,
  onRef: (reference: string) => string,
): Record<string, unknown> => {
  const visit = (node: Record<string, unknown>, rebaseReferences: boolean): Record<string, unknown> => {
    // Fragment references in a schema resource with its own $id resolve against that resource.
    const rebase = rebaseReferences && typeof node.$id !== 'string';
    const visitChild = (value: unknown): unknown => isPlainJSONObject(value) ? visit(value, rebase) : value;
    let changed = false;
    const entries = Object.entries(node).map(([keyword, value]): [string, unknown] => {
      if (DYNAMIC_RECURSION_KEYS.has(keyword)) {
        throw new TranslateInputException('Cannot translate a tool schema with a root combinator and dynamic recursive references.');
      }
      if (keyword === '$ref' && rebase && typeof value === 'string') {
        const rewritten = onRef(value);
        if (rewritten !== value) changed = true;
        return [keyword, rewritten];
      }
      if (SCHEMA_MAP_KEYWORDS.has(keyword) && isPlainJSONObject(value)) {
        let mapChanged = false;
        const visitedEntries = Object.entries(value).map(([name, child]): [string, unknown] => {
          const visited = visitChild(child);
          if (visited !== child) mapChanged = true;
          return [name, visited];
        });
        if (!mapChanged) return [keyword, value];
        changed = true;
        return [keyword, Object.fromEntries(visitedEntries)];
      }
      if (SCHEMA_ARRAY_KEYWORDS.has(keyword) && Array.isArray(value)) {
        let arrayChanged = false;
        const visitedItems = value.map(item => {
          const visited = visitChild(item);
          if (visited !== item) arrayChanged = true;
          return visited;
        });
        if (!arrayChanged) return [keyword, value];
        changed = true;
        return [keyword, visitedItems];
      }
      if (SCHEMA_VALUE_KEYWORDS.has(keyword)) {
        const visited = visitChild(value);
        if (visited !== value) changed = true;
        return [keyword, visited];
      }
      return [keyword, value];
    });
    return changed ? Object.fromEntries(entries) : node;
  };
  return visit(schema, true);
};

const stringList = (value: unknown): string[] | undefined =>
  Array.isArray(value) && value.every((item): item is string => typeof item === 'string') ? value : undefined;

interface SharedObjectConstraint {
  readonly type: 'object';
  readonly properties?: Record<string, unknown>;
  readonly required?: readonly string[];
  readonly additionalProperties?: unknown;
}

const mergeAdditionalProperties = (parent: unknown, child: unknown): unknown => {
  if (parent === undefined) return child;
  if (child === undefined) return parent;
  if (parent === false || child === false) return false;
  if (parent === true) return child;
  if (child === true) return parent;
  if (sameJSONValue(parent, child)) return parent;
  return { allOf: [parent, child] };
};

const ensureBranchObjectType = (branch: unknown): unknown => {
  if (!isPlainJSONObject(branch)) return branch;
  if (typeof branch.$ref === 'string' || branch.type !== undefined || hasRootToolSchemaCombinator(branch)) return branch;
  return { type: 'object', ...branch };
};

const pushObjectConstraintsIntoBranch = (branch: unknown, shared: SharedObjectConstraint): unknown => {
  if (branch === true) return shared;
  if (!isPlainJSONObject(branch)) return branch;
  if (typeof branch.$ref === 'string' || hasRootToolSchemaCombinator(branch) || (branch.type !== undefined && branch.type !== 'object')) {
    return { allOf: [shared, branch] };
  }
  const branchProperties = isPlainJSONObject(branch.properties) ? branch.properties : undefined;
  let mergedProperties: Record<string, unknown> | undefined = branchProperties;
  if (shared.properties !== undefined) {
    const merged: Record<string, unknown> = { ...shared.properties };
    if (branchProperties !== undefined) {
      for (const [name, propSchema] of Object.entries(branchProperties)) {
        if (!Object.hasOwn(merged, name)) {
          merged[name] = propSchema;
        } else if (!sameJSONValue(merged[name], propSchema)) {
          merged[name] = { allOf: [merged[name], propSchema] };
        }
      }
    }
    mergedProperties = merged;
  }
  const branchRequired = stringList(branch.required);
  const mergedRequired = shared.required !== undefined || branchRequired !== undefined
    ? [...new Set([...(shared.required ?? []), ...(branchRequired ?? [])])]
    : undefined;
  const mergedAdditionalProperties = mergeAdditionalProperties(shared.additionalProperties, branch.additionalProperties);
  return {
    ...branch,
    type: 'object',
    ...(mergedProperties === undefined ? {} : { properties: mergedProperties }),
    ...(mergedRequired === undefined ? {} : { required: mergedRequired }),
    ...(mergedAdditionalProperties === undefined ? {} : { additionalProperties: mergedAdditionalProperties }),
  };
};

const allocateDefKey = (defs: Record<string, unknown> | undefined): string => {
  const base = 'envelopedRootObject';
  if (defs === undefined || !Object.hasOwn(defs, base)) return base;
  let suffix = 2;
  while (Object.hasOwn(defs, `${base}_${suffix}`)) suffix++;
  return `${base}_${suffix}`;
};

// Gemini-backed Chat Completions endpoints (such as Copilot's Gemini models)
// reject `anyOf` nodes that also declare sibling `type` or `properties`, even
// inside the envelope property.
// https://github.com/googleapis/python-genai/issues/1578
const normalizeEnvelopedCombinator = (schema: Record<string, unknown>): Record<string, unknown> => {
  const hasObjectType = schema.type === 'object';
  const rawProperties = isPlainJSONObject(schema.properties) ? schema.properties : undefined;
  const rawRequired = stringList(schema.required);
  const hasAdditionalProperties = schema.additionalProperties !== undefined;
  const hasObjectSiblings = hasObjectType || rawProperties !== undefined || rawRequired !== undefined || hasAdditionalProperties;

  const hasNonEmptyProperties = rawProperties !== undefined && Object.keys(rawProperties).length > 0;
  const nonEmptyRequired = rawRequired !== undefined && rawRequired.length > 0 ? rawRequired : undefined;
  const hasSubstantiveConstraints = hasNonEmptyProperties || nonEmptyRequired !== undefined || hasAdditionalProperties;

  const hasAllOf = Array.isArray(schema.allOf);
  const nonEmptyUnionKey = UNION_COMBINATORS.find(key => Array.isArray(schema[key]) && schema[key].length > 0);
  const canNormalize = hasObjectSiblings && (!hasSubstantiveConstraints || hasAllOf || nonEmptyUnionKey !== undefined);

  const defKey = canNormalize && hasNonEmptyProperties
    ? allocateDefKey(isPlainJSONObject(schema.$defs) ? schema.$defs : undefined)
    : undefined;
  const defPointer = defKey === undefined ? undefined : `${ENVELOPE_POINTER}/$defs/${defKey}`;
  let hoisted = false;
  const relocated = mapSubschemas(schema, ref => {
    if (defPointer !== undefined && (ref === '#/properties' || ref.startsWith('#/properties/'))) {
      hoisted = true;
      return `${defPointer}${ref.slice(1)}`;
    }
    return rewriteLocalReference(ref);
  });
  if (!canNormalize) return relocated;

  const relocatedProperties = hasNonEmptyProperties ? relocated.properties as Record<string, unknown> : undefined;
  const sharedObjectConstraint: SharedObjectConstraint = {
    type: 'object',
    ...(relocatedProperties === undefined ? {} : { properties: relocatedProperties }),
    ...(nonEmptyRequired === undefined ? {} : { required: nonEmptyRequired }),
    ...(hasAdditionalProperties ? { additionalProperties: relocated.additionalProperties } : {}),
  };

  const stripped: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(relocated)) {
    if (key === 'type' && hasObjectType) continue;
    if (key === 'properties' && rawProperties !== undefined) continue;
    if (key === 'required' && rawRequired !== undefined) continue;
    if (key === 'additionalProperties' && hasAdditionalProperties) continue;
    stripped[key] = value;
  }
  if (hoisted && defKey !== undefined) {
    stripped.$defs = {
      ...(isPlainJSONObject(relocated.$defs) ? relocated.$defs : {}),
      [defKey]: sharedObjectConstraint,
    };
  }

  if (hasAllOf) {
    const branches = hasObjectType ? (relocated.allOf as unknown[]).map(ensureBranchObjectType) : relocated.allOf as unknown[];
    if (hasSubstantiveConstraints) stripped.allOf = [sharedObjectConstraint, ...branches];
    else if (hasObjectType) stripped.allOf = branches;
    return stripped;
  }

  if (nonEmptyUnionKey !== undefined) {
    const branches = relocated[nonEmptyUnionKey] as unknown[];
    if (hasSubstantiveConstraints) {
      stripped[nonEmptyUnionKey] = branches.map(branch => pushObjectConstraintsIntoBranch(branch, sharedObjectConstraint));
    } else if (hasObjectType) {
      stripped[nonEmptyUnionKey] = branches.map(ensureBranchObjectType);
    }
  }
  return stripped;
};

// Anthropic Messages `input_schema`, GenerateContent `parametersJsonSchema`,
// and OpenAI Chat Completions `parameters` accept JSON Schema combinators below
// root properties while rejecting or mis-enforcing them at the tool schema
// root. Dynamic recursive references cannot be relocated under a property
// without changing resource traversal.
// https://platform.claude.com/docs/en/agents-and-tools/tool-use/implement-tool-use#specifying-client-tools
// https://ai.google.dev/api/caching#FunctionDeclaration
// https://developers.openai.com/api/docs/guides/structured-outputs#root-objects-must-not-be-anyof-and-must-be-an-object
export const envelopeRootToolSchema = (schema: Record<string, unknown>): Record<string, unknown> => ({
  type: 'object',
  properties: { [ENVELOPE_KEY]: normalizeEnvelopedCombinator(schema) },
  required: [ENVELOPE_KEY],
  additionalProperties: false,
});

const envelopeToolArgumentsJSON = (input: string | undefined): string => {
  if (input === undefined) return JSON.stringify({ [ENVELOPE_KEY]: {} });
  try {
    return JSON.stringify({ [ENVELOPE_KEY]: parseJSONObject(input) });
  } catch {
    return JSON.stringify({ [ENVELOPE_KEY]: { raw_arguments: input } });
  }
};

export const unwrapToolArguments = (wrapped: string): { json: string; objectArgument: boolean } => {
  let parsed: unknown;
  try {
    parsed = parseJSONWithRawNumbers(wrapped);
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return { json: wrapped, objectArgument: false };
  }
  const argument = isPlainJSONObject(parsed) ? parsed[ENVELOPE_KEY] : undefined;
  return argument === undefined
    ? { json: wrapped, objectArgument: false }
    : { json: JSON.stringify(argument), objectArgument: isPlainJSONObject(argument) };
};

export interface EnvelopedRootTools<Restored> {
  readonly request: IRInputRequestHeader;
  readonly turns: readonly (IRInputTurnWithCallIds | RestoredAssistantTurn<Restored>)[];
  readonly names: ReadonlySet<string>;
}

export const envelopeRootToolSchemas = <Restored>(
  request: IRInputRequestHeader,
  turns: readonly (IRInputTurnWithCallIds | RestoredAssistantTurn<Restored>)[],
): EnvelopedRootTools<Restored> => {
  const names = new Set((request.tools ?? []).flatMap(tool =>
    tool.type === 'function' && tool.parameters !== undefined && hasRootToolSchemaCombinator(tool.parameters) ? [tool.name] : []));
  if (names.size === 0) return { request, turns, names };

  const tools = request.tools?.map((tool): IRInputTool => tool.type === 'function' && names.has(tool.name)
    ? { ...tool, parameters: envelopeRootToolSchema(tool.parameters!) }
    : tool);
  return {
    request: { ...request, ...(tools === undefined ? {} : { tools }) },
    names,
    turns: turns.map(turn => turn.kind !== 'assistant'
      ? turn
      : {
          ...turn,
          items: turn.items.map(item => item.type === 'function_call' && names.has(item.name)
            ? { ...item, arguments: envelopeToolArgumentsJSON(item.arguments) }
            : item),
        }),
  };
};
