import { ConnectorRuntime, type ActionContext, type ActionResult } from '@lobu/connector-sdk';
import { executeHttp } from './synthetic-client.mjs';

const session = { type: 'string', pattern: '^[a-f0-9-]{36}$', description: 'Session returned by connect' };
const object = (properties: Record<string, unknown>, required = Object.keys(properties)) =>
  ({ type: 'object', properties, required, additionalProperties: false });
const action = (name: string, kind: 'read' | 'write', inputSchema: Record<string, unknown>, idempotentHint = false) =>
  ({ name, kind, inputSchema, annotations: { openWorldHint: true, idempotentHint } });

export default class XboxConnector extends ConnectorRuntime {
  readonly definition = {
    key: 'xbox', name: 'Xbox screenshots and controller', version: '0.1.0',
    description: 'Browserless Remote Play using a persistent private media service. Local review MVP.',
    authSchema: { methods: [{ type: 'env_keys' as const, required: true, scope: 'connection' as const,
      fields: [{ key: 'XBOX_RUNTIME_TOKEN', label: 'Connection runtime grant', secret: true, required: true }] }] },
    optionsSchema: object({ service_url: { type: 'string', description: 'Pinned runtime origin; loopback for synthetic tests only' } }, []),
    feeds: {},
    actions: Object.fromEntries(Object.entries({
      health: action('Check synthetic runtime health', 'read', object({}), true),
      consoles: action('List authorized consoles', 'read', object({}), true),
      connect: action('Connect to an authorized console', 'write', object({ console_id: { type: 'string', maxLength: 128 } }), true),
      status: action('Read session status', 'read', object({ session_id: session }), true),
      screenshot: action('Get latest screenshot', 'read', object({ session_id: session }), true),
      hold: action('Set controller state for a short lease', 'write', object({ session_id: session,
        controls: { type: 'object', description: 'Xbox buttons 0/1, sticks -1..1, triggers 0..1' },
        duration_ms: { type: 'integer', minimum: 0, maximum: 2500 },
        observation_id: { type: 'string', description: 'Fresh observation ID from this session’s screenshot' },
        action_id: { type: 'string', pattern: '^[a-zA-Z0-9_-]{1,128}$', description: 'Stable ID to reuse only when retrying identical input' },
      }, ['session_id', 'controls', 'duration_ms', 'observation_id', 'action_id'])),
      release: action('Release all controller input', 'write', object({ session_id: session }), true),
      disconnect: action('Close the session', 'write', object({ session_id: session }), true),
    }).map(([key, value]) => [key, { key, ...value }])),
  };
  async execute(ctx: ActionContext): Promise<ActionResult> {
    try { return await executeHttp(ctx); }
    catch { return { success: false, error: 'Xbox request failed or configuration is invalid' }; }
  }
}
