import { Hono, type Next } from 'hono';
import { z } from 'zod';

import { createMcpTools, type McpToolDependencies } from './tools.ts';
import type { AuthedContext, AuthVars } from '@floway-dev/gateway-runtime';

// Newest first. The transport is Streamable HTTP without sessions or
// server-initiated messages, so every POST answers with one JSON body.
// https://modelcontextprotocol.io/specification/2025-11-25/basic/transports#streamable-http
const PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26'];

// https://www.jsonrpc.org/specification#error_object
const PARSE_ERROR = -32700;
const INVALID_REQUEST = -32600;
const METHOD_NOT_FOUND = -32601;
const INVALID_PARAMS = -32602;
const INTERNAL_ERROR = -32603;

// MCP narrows the JSON-RPC id to a string or an integer.
// https://modelcontextprotocol.io/specification/2025-11-25/basic#requests
const requestIdSchema = z.union([z.string(), z.number().int()]);
type RequestId = z.infer<typeof requestIdSchema>;

const messageSchema = z.object({
  jsonrpc: z.literal('2.0'),
  id: requestIdSchema.exactOptional(),
  method: z.string().exactOptional(),
  params: z.record(z.string(), z.unknown()).exactOptional(),
});
const initializeParamsSchema = z.object({ protocolVersion: z.string() });
const callToolParamsSchema = z.object({
  name: z.string(),
  arguments: z.record(z.string(), z.unknown()).default({}),
});

const success = (id: RequestId, result: unknown) => ({ jsonrpc: '2.0' as const, id, result });
const failure = (id: RequestId | null, code: number, message: string) =>
  ({ jsonrpc: '2.0' as const, id, error: { code, message } });

// A page on another origin must not drive the server through a visitor's
// browser. Agents outside a browser send no Origin.
// https://modelcontextprotocol.io/specification/2025-11-25/basic/transports#security-warning
const sameOriginMiddleware = async (c: AuthedContext, next: Next) => {
  const origin = c.req.header('origin');
  if (origin !== undefined && (!URL.canParse(origin) || new URL(origin).host !== new URL(c.req.url).host)) {
    return c.json({ error: 'Origin not allowed' }, 403);
  }
  await next();
};

export const createMcpRoutes = (dependencies: McpToolDependencies) => {
  const tools = createMcpTools(dependencies);

  const callTool = async (c: AuthedContext, id: RequestId, params: unknown) => {
    const call = callToolParamsSchema.safeParse(params);
    if (!call.success) return failure(id, INVALID_PARAMS, z.prettifyError(call.error));
    const tool = tools.find(({ name }) => name === call.data.name);
    if (tool === undefined) return failure(id, INVALID_PARAMS, `Unknown tool: ${call.data.name}`);
    try {
      const { isError = false, ...content } = await tool.call(c, call.data.arguments);
      return success(id, { content: [{ type: 'text', text: JSON.stringify(content) }], isError });
    } catch (error) {
      console.error(`MCP tool ${tool.name} failed:`, error);
      return failure(id, INTERNAL_ERROR, error instanceof Error ? error.stack ?? error.message : String(error));
    }
  };

  return new Hono<{ Variables: AuthVars }>()
    .use('*', sameOriginMiddleware)
    .post('/', async c => {
      let body: unknown;
      try {
        body = await c.req.json();
      } catch {
        return c.json(failure(null, PARSE_ERROR, 'Request body is not valid JSON'), 400);
      }
      const message = messageSchema.safeParse(body);
      if (!message.success) return c.json(failure(null, INVALID_REQUEST, z.prettifyError(message.error)), 400);

      const { id, method, params } = message.data;
      const version = c.req.header('mcp-protocol-version');
      if (version !== undefined && method !== 'initialize' && !PROTOCOL_VERSIONS.includes(version)) {
        return c.json(failure(id ?? null, INVALID_REQUEST, `Unsupported MCP-Protocol-Version: ${version}`), 400);
      }
      // Notifications and responses expect no answer.
      if (id === undefined || method === undefined) return c.body(null, 202);

      switch (method) {
      case 'initialize': {
        const initialize = initializeParamsSchema.safeParse(params);
        if (!initialize.success) return c.json(failure(id, INVALID_PARAMS, z.prettifyError(initialize.error)));
        const requested = initialize.data.protocolVersion;
        return c.json(success(id, {
          protocolVersion: PROTOCOL_VERSIONS.includes(requested) ? requested : PROTOCOL_VERSIONS[0],
          capabilities: { tools: {} },
          serverInfo: { name: 'Floway', version: '1.0.0' },
        }));
      }
      case 'ping':
        return c.json(success(id, {}));
      case 'tools/list':
        return c.json(success(id, {
          tools: tools.map(({ name, description, inputSchema }) => ({
            name,
            description,
            inputSchema,
            annotations: { readOnlyHint: true, openWorldHint: false },
          })),
        }));
      case 'tools/call':
        return c.json(await callTool(c, id, params));
      default:
        return c.json(failure(id, METHOD_NOT_FOUND, `Method not found: ${method}`));
      }
    })
    // GET would open a server-to-client stream and DELETE would end a session;
    // this server offers neither.
    .all('/', c => c.json({ error: 'Method not allowed' }, 405, { Allow: 'POST' }));
};
