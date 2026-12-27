// Custom ESLint rule forbidding middle dot characters (U+00B7 and visually
// equivalent interpuncts) across Floway's production UI sources and locales.
// Bullet U+2022 is deliberately excluded because secret/header masking uses it.

import { propertyName, type AstNode, type RuleContext } from './types.ts';

// U+00B7 MIDDLE DOT, U+2027 HYPHENATION POINT, U+2219 BULLET OPERATOR,
// U+22C5 DOT OPERATOR, U+30FB KATAKANA MIDDLE DOT, U+FF65 HALFWIDTH KATAKANA MIDDLE DOT.
const MIDDLE_DOT_CODE_POINTS = new Set([0x00b7, 0x2027, 0x2219, 0x22c5, 0x30fb, 0xff65]);
const MIDDLE_DOT_CHAR_RE = /[\u00b7\u2027\u2219\u22c5\u30fb\uff65]/;
const MIDDLE_DOT_HTML_ENTITY_RE = /&(?:middot|CenterDot|centerdot|sdot|#0*(?:183|8231|8729|8901|12539|65381)|#[xX]0*(?:[bB]7|2027|2219|22[cC]5|30[fF][bB]|[fF][fF]65));/;
const CSS_MIDDLE_DOT_ESCAPE_RE = /\\0*(?:b7|2027|2219|22c5|30fb|ff65)(?![0-9a-fA-F])/i;
const RAW_CSS_CONTENT_MIDDLE_DOT_RE = /(?:^|[;{\[\n])\s*content\s*:[^;\n}\]]*\\0*(?:b7|2027|2219|22c5|30fb|ff65)(?![0-9a-fA-F])/i;
const UTILITY_CONTENT_MIDDLE_DOT_RE = /\bcontent-\[[^\]]*\\0*(?:b7|2027|2219|22c5|30fb|ff65)(?![0-9a-fA-F])[^\]]*\]/i;

const stripCssComments = (text: string): string => text.replace(/\/\*[\s\S]*?\*\//g, '');

const hasMiddleDotInText = (text: string): boolean => {
  if (MIDDLE_DOT_CHAR_RE.test(text) || MIDDLE_DOT_HTML_ENTITY_RE.test(text)) return true;
  if (UTILITY_CONTENT_MIDDLE_DOT_RE.test(text)) return true;
  return RAW_CSS_CONTENT_MIDDLE_DOT_RE.test(stripCssComments(text));
};

const hasCssContentEscape = (text: string): boolean =>
  (text.includes('"') || text.includes("'")) && CSS_MIDDLE_DOT_ESCAPE_RE.test(text);

const isStringCharFactory = (callee: AstNode | undefined): boolean => {
  if (callee?.type !== 'MemberExpression' || callee.computed === true) return false;
  const prop = callee.property as AstNode | undefined;
  if (prop?.type !== 'Identifier' || (prop.name !== 'fromCharCode' && prop.name !== 'fromCodePoint')) {
    return false;
  }
  const obj = callee.object as AstNode | undefined;
  if (obj?.type === 'Identifier') return obj.name === 'String';
  if (obj?.type === 'MemberExpression' && obj.computed !== true) {
    const innerProp = obj.property as AstNode | undefined;
    return innerProp?.type === 'Identifier' && innerProp.name === 'String';
  }
  return false;
};

const unwrapTsExpr = (node: AstNode | undefined): AstNode | undefined => {
  let current = node;
  while (
    current
    && (current.type === 'TSAsExpression'
      || current.type === 'TSSatisfiesExpression'
      || current.type === 'TSNonNullExpression')
  ) {
    current = current.expression as AstNode | undefined;
  }
  return current;
};

export const noMiddleDotRule = {
  meta: {
    type: 'problem' as const,
    docs: {
      description: 'Disallow middle dot characters (U+00B7 and visually equivalent interpuncts) in UI copy, markup, and CSS content.',
    },
    schema: [],
    messages: {
      middleDot: 'Do not use middle dot characters (U+00B7 and lookalikes) in UI copy or markup. Separate items with layout spacing, parentheses, or explicit punctuation instead.',
    },
  },
  create(context: RuleContext) {
    const reported = new WeakSet<AstNode>();
    const reportOnce = (node: AstNode): void => {
      if (reported.has(node)) return;
      reported.add(node);
      context.report({ node, messageId: 'middleDot' });
    };

    const checkCssContentValue = (node: AstNode | undefined): void => {
      const value = unwrapTsExpr(node);
      if (!value) return;
      if (value.type === 'Literal' && typeof value.value === 'string') {
        if (hasCssContentEscape(value.value)) reportOnce(value);
        return;
      }
      if (value.type === 'TemplateLiteral') {
        for (const quasi of (value.quasis as AstNode[] | undefined) ?? []) {
          const qv = quasi.value as { cooked?: string | null; raw?: string } | undefined;
          if ((typeof qv?.cooked === 'string' && hasCssContentEscape(qv.cooked))
            || (typeof qv?.raw === 'string' && hasCssContentEscape(qv.raw))) {
            reportOnce(quasi);
          }
        }
      }
    };

    return {
      Literal(node: AstNode) {
        if (typeof node.value === 'string' && hasMiddleDotInText(node.value)) {
          reportOnce(node);
        }
      },

      TemplateElement(node: AstNode) {
        const value = node.value as { cooked?: string | null; raw?: string } | undefined;
        if ((typeof value?.cooked === 'string' && hasMiddleDotInText(value.cooked))
          || (typeof value?.raw === 'string' && hasMiddleDotInText(value.raw))) {
          reportOnce(node);
        }
      },

      JSXText(node: AstNode) {
        const text = typeof node.value === 'string' ? node.value : '';
        const raw = typeof node.raw === 'string' ? node.raw : '';
        if (hasMiddleDotInText(text) || hasMiddleDotInText(raw)) {
          reportOnce(node);
        }
      },

      ObjectExpression(node: AstNode) {
        const properties = (node.properties as AstNode[] | undefined) ?? [];
        for (const prop of properties) {
          if (propertyName(prop) !== 'content') continue;
          checkCssContentValue(prop.value as AstNode | undefined);
        }
      },

      CallExpression(node: AstNode) {
        if (!isStringCharFactory(node.callee as AstNode | undefined)) return;
        for (const arg of (node.arguments as AstNode[] | undefined) ?? []) {
          const unwrapped = unwrapTsExpr(arg);
          if (unwrapped?.type === 'Literal' && typeof unwrapped.value === 'number' && MIDDLE_DOT_CODE_POINTS.has(unwrapped.value)) {
            reportOnce(arg);
          }
        }
      },
    };
  },
};
