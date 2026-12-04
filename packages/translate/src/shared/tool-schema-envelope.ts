import { klona } from 'klona/json';

import { TranslateInputException } from './input-error.ts';
import { isPlainJSONObject, parseJSONObject } from './json/object.ts';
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
  rebaseReferences: boolean,
  onRef: (reference: string) => string,
  checkDynamicRecursion: boolean,
): Record<string, unknown> => {
  // Fragment references in a schema resource with its own $id resolve against that resource.
  const rebase = rebaseReferences && typeof schema.$id !== 'string';
  const visitChild = (value: unknown): unknown => isPlainJSONObject(value)
    ? mapSubschemas(value, rebase, onRef, checkDynamicRecursion)
    : value;
  return Object.fromEntries(Object.entries(schema).map(([keyword, value]) => {
    if (checkDynamicRecursion && DYNAMIC_RECURSION_KEYS.has(keyword)) {
      throw new TranslateInputException('Cannot translate a tool schema with a root combinator and dynamic recursive references.');
    }
    if (keyword === '$ref' && rebase && typeof value === 'string') return [keyword, onRef(value)];
    if (SCHEMA_MAP_KEYWORDS.has(keyword) && isPlainJSONObject(value)) {
      return [keyword, Object.fromEntries(Object.entries(value).map(([name, child]) => [name, visitChild(child)]))];
    }
    if (SCHEMA_ARRAY_KEYWORDS.has(keyword) && Array.isArray(value)) return [keyword, value.map(visitChild)];
    if (SCHEMA_VALUE_KEYWORDS.has(keyword)) return [keyword, visitChild(value)];
    return [keyword, value];
  }));
};

const sameJSONValue = (left: unknown, right: unknown): boolean => {
  if (Object.is(left, right)) return true;
  if (Array.isArray(left) && Array.isArray(right)) {
    return left.length === right.length && left.every((item, index) => sameJSONValue(item, right[index]));
  }
  if (isPlainJSONObject(left) && isPlainJSONObject(right)) {
    const leftKeys = Object.keys(left);
    const rightKeys = Object.keys(right);
    return leftKeys.length === rightKeys.length
      && leftKeys.every(key => Object.hasOwn(right, key) && sameJSONValue(left[key], right[key]));
  }
  return false;
};

const stringList = (value: unknown): string[] | undefined =>
  Array.isArray(value) && value.every((item): item is string => typeof item === 'string') ? value : undefined;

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

const pushObjectConstraintsIntoBranch = (
  branch: unknown,
  sharedObjectConstraint: Record<string, unknown>,
  parentProperties: Record<string, unknown> | undefined,
  parentRequired: readonly string[] | undefined,
  parentAdditionalProperties: unknown,
): unknown => {
  if (!isPlainJSONObject(branch)) return branch;
  if (typeof branch.$ref === 'string' || hasRootToolSchemaCombinator(branch) || (branch.type !== undefined && branch.type !== 'object')) {
    return { allOf: [klona(sharedObjectConstraint), branch] };
  }
  const branchProperties = isPlainJSONObject(branch.properties) ? branch.properties : undefined;
  const mergedProperties: Record<string, unknown> = parentProperties === undefined ? {} : klona(parentProperties);
  if (branchProperties !== undefined) {
    for (const [name, propSchema] of Object.entries(branchProperties)) {
      if (!Object.hasOwn(mergedProperties, name)) {
        mergedProperties[name] = propSchema;
      } else if (!sameJSONValue(mergedProperties[name], propSchema)) {
        mergedProperties[name] = { allOf: [mergedProperties[name], propSchema] };
      }
    }
  }
  const branchRequired = stringList(branch.required);
  const mergedRequired = (parentRequired !== undefined && parentRequired.length > 0)
    || (branchRequired !== undefined && branchRequired.length > 0)
    ? [...new Set([...(parentRequired ?? []), ...(branchRequired ?? [])])]
    : branchRequired;
  const mergedAdditionalProperties = mergeAdditionalProperties(
    parentAdditionalProperties === undefined ? undefined : klona(parentAdditionalProperties),
    branch.additionalProperties,
  );
  return {
    ...branch,
    type: 'object',
    ...(Object.keys(mergedProperties).length > 0 || branchProperties !== undefined ? { properties: mergedProperties } : {}),
    ...(mergedRequired !== undefined ? { required: mergedRequired } : {}),
    ...(mergedAdditionalProperties !== undefined ? { additionalProperties: mergedAdditionalProperties } : {}),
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
// when nested below `properties.arguments`. Strip redundant object keywords
// from the enveloped combinator root and push substantive sibling object
// constraints into its branches so the inner schema stays semantically
// equivalent without violating that constraint.
const normalizeEnvelopedCombinator = (relocated: Record<string, unknown>): Record<string, unknown> => {
  const hasObjectType = relocated.type === 'object';
  const parentProperties = isPlainJSONObject(relocated.properties) ? relocated.properties : undefined;
  const parentRequired = stringList(relocated.required);
  const hasAdditionalProperties = relocated.additionalProperties !== undefined;
  if (!hasObjectType && parentProperties === undefined && parentRequired === undefined && !hasAdditionalProperties) {
    return relocated;
  }

  const hasNonEmptyProperties = parentProperties !== undefined && Object.keys(parentProperties).length > 0;
  const hasNonEmptyRequired = parentRequired !== undefined && parentRequired.length > 0;
  const hasSubstantiveConstraints = hasNonEmptyProperties || hasNonEmptyRequired || hasAdditionalProperties;

  const hasAllOf = Array.isArray(relocated.allOf);
  const nonEmptyUnionKey = UNION_COMBINATORS.find(key => Array.isArray(relocated[key]) && relocated[key].length > 0);
  if (hasSubstantiveConstraints && !hasAllOf && nonEmptyUnionKey === undefined) return relocated;

  let working = relocated;
  let hoistedDefs: Record<string, unknown> | undefined;
  if (hasNonEmptyProperties) {
    const existingDefs = isPlainJSONObject(relocated.$defs) ? relocated.$defs : undefined;
    const defKey = allocateDefKey(existingDefs);
    const propsPointer = `${ENVELOPE_POINTER}/properties`;
    const defPointer = `${ENVELOPE_POINTER}/$defs/${defKey}`;
    let retargeted = false;
    working = mapSubschemas(relocated, true, ref => {
      if (ref === propsPointer || ref.startsWith(`${propsPointer}/`)) {
        retargeted = true;
        return `${defPointer}${ref.slice(ENVELOPE_POINTER.length)}`;
      }
      return ref;
    }, false);
    if (retargeted) {
      const workingProps = isPlainJSONObject(working.properties) ? working.properties : parentProperties;
      const workingRequired = stringList(working.required);
      const hoistedSchema: Record<string, unknown> = {
        type: 'object',
        properties: klona(workingProps),
        ...(workingRequired !== undefined && workingRequired.length > 0 ? { required: [...workingRequired] } : {}),
        ...(working.additionalProperties !== undefined ? { additionalProperties: klona(working.additionalProperties) } : {}),
      };
      hoistedDefs = { ...(isPlainJSONObject(working.$defs) ? working.$defs : {}), [defKey]: hoistedSchema };
    }
  }

  const workingProperties = isPlainJSONObject(working.properties) ? working.properties : undefined;
  const workingRequired = stringList(working.required);
  const workingAdditionalProperties = working.additionalProperties;
  const sharedObjectConstraint: Record<string, unknown> = {
    type: 'object',
    ...(hasNonEmptyProperties && workingProperties !== undefined ? { properties: workingProperties } : {}),
    ...(hasNonEmptyRequired && workingRequired !== undefined ? { required: workingRequired } : {}),
    ...(hasAdditionalProperties ? { additionalProperties: workingAdditionalProperties } : {}),
  };

  const stripped: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(working)) {
    if (key === 'type' && hasObjectType) continue;
    if (key === 'properties' && workingProperties !== undefined) continue;
    if (key === 'required' && workingRequired !== undefined) continue;
    if (key === 'additionalProperties' && hasAdditionalProperties) continue;
    stripped[key] = value;
  }
  if (hoistedDefs !== undefined) stripped.$defs = hoistedDefs;

  if (hasAllOf) {
    const branches = (working.allOf as unknown[]).map(branch => hasObjectType ? ensureBranchObjectType(branch) : branch);
    stripped.allOf = hasSubstantiveConstraints ? [klona(sharedObjectConstraint), ...branches] : branches;
    return stripped;
  }

  if (nonEmptyUnionKey !== undefined) {
    const branches = working[nonEmptyUnionKey] as unknown[];
    stripped[nonEmptyUnionKey] = hasSubstantiveConstraints
      ? branches.map(branch => pushObjectConstraintsIntoBranch(
          branch,
          sharedObjectConstraint,
          hasNonEmptyProperties ? workingProperties : undefined,
          hasNonEmptyRequired ? workingRequired : undefined,
          workingAdditionalProperties,
        ))
      : hasObjectType
        ? branches.map(ensureBranchObjectType)
        : branches;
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
// https://platform.openai.com/docs/guides/function-calling
export const envelopeRootToolSchema = (schema: Record<string, unknown>): Record<string, unknown> => ({
  type: 'object',
  properties: { [ENVELOPE_KEY]: normalizeEnvelopedCombinator(mapSubschemas(schema, true, rewriteLocalReference, true)) },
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
