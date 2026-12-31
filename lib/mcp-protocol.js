/**
 * MCP protocol — JSON-RPC 2.0 and the MCP methods this app answers. No I/O, so
 * another transport can use it; mcp.js puts it on stdin and stdout.
 *
 * It speaks two generations. Since 2026-07-28 every request names its version
 * in `_meta` and there is no handshake; clients before that open with
 * `initialize`.
 */

const MODERN = '2026-07-28';
const LEGACY = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const META = 'io.modelcontextprotocol/';

const isObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);

/** An error answered at the JSON-RPC level. */
class ProtocolError extends Error {
    constructor(code, message, data) {
        super(message);
        this.body = data === undefined ? { code, message } : { code, message, data };
    }
}

const failure = (id, code, message) => ({ jsonrpc: '2.0', id, error: { code, message } });

/**
 * @param {Object} deps
 * @param {{name: string, title: string, version: string}} deps.info - Who the server says it is.
 * @param {string} deps.instructions - What a model is told about this server.
 * @param {Object} deps.tools - `has(name)`, `list()` and `call(name, args)`, which
 *   resolves to `{ text, isError }`.
 * @returns {{line: Function, handle: Function}}
 */
function createProtocol({ info, instructions, tools }) {
    async function callTool(params) {
        const { name, arguments: args } = params;
        if (typeof name !== 'string' || !tools.has(name)) {
            throw new ProtocolError(-32602, `Unknown tool: ${name}`);
        }
        if (args !== undefined && args !== null && !isObject(args)) {
            throw new ProtocolError(-32602, 'arguments must be an object');
        }
        const { text, isError } = await tools.call(name, args || {});
        return { content: [{ type: 'text', text }], isError };
    }

    async function answer(method, params) {
        const meta = isObject(params._meta) ? params._meta : {};
        const version = meta[`${META}protocolVersion`];
        const modern = version !== undefined && version !== null;
        if (modern && version !== MODERN) {
            throw new ProtocolError(-32022, 'Unsupported protocol version',
                { supported: [MODERN, ...LEGACY], requested: version });
        }
        if ((modern || method === 'server/discover')
            && !(modern && isObject(meta[`${META}clientCapabilities`]))) {
            throw new ProtocolError(-32602,
                `_meta must hold ${META}protocolVersion and ${META}clientCapabilities`);
        }

        let result;
        if (method === 'server/discover') {
            result = { ttlMs: 300000, cacheScope: 'private', supportedVersions: [MODERN, ...LEGACY], capabilities: { tools: {} }, instructions };
        } else if (method === 'initialize' && !modern) {
            const asked = params.protocolVersion;
            result = { protocolVersion: LEGACY.includes(asked) ? asked : LEGACY[0], capabilities: { tools: {} }, serverInfo: info, instructions };
        } else if (method === 'ping' && !modern) {
            result = {};
        } else if (method === 'tools/list') {
            let list;
            try {
                list = await tools.list();
            } catch (error) {
                throw new ProtocolError(-32603, error.message);
            }
            // Never cached: the access level can change at any moment.
            result = modern ? { ttlMs: 0, cacheScope: 'private', tools: list } : { tools: list };
        } else if (method === 'tools/call') {
            result = await callTool(params);
        } else {
            throw new ProtocolError(-32601, `Method not found: ${method}`);
        }
        if (modern) Object.assign(result, { resultType: 'complete', _meta: { [`${META}serverInfo`]: info } });
        return result;
    }

    /**
     * The reply to one message, or null for a notification (or a reply to us).
     * @param {*} message - Parsed JSON.
     * @returns {Promise<Object|null>}
     */
    async function handle(message) {
        if (!isObject(message) || typeof message.method !== 'string') {
            if (isObject(message) && ('result' in message || 'error' in message)) return null;
            return failure(null, -32600, 'Invalid request');
        }
        if (!('id' in message)) return null;
        const { id, params, method } = message;
        try {
            if (params !== undefined && params !== null && !isObject(params)) {
                throw new ProtocolError(-32602, 'params must be an object');
            }
            return { jsonrpc: '2.0', id, result: await answer(method, params || {}) };
        } catch (error) {
            if (error instanceof ProtocolError) return { jsonrpc: '2.0', id, error: error.body };
            return failure(id, -32603, 'Internal error');
        }
    }

    /**
     * The reply to one line of input, or null when there is nothing to say.
     * @param {string} raw
     * @returns {Promise<Object|Array|null>}
     */
    async function line(raw) {
        let message;
        try {
            message = JSON.parse(raw);
        } catch {
            return failure(null, -32700, 'Parse error');
        }
        if (Array.isArray(message) && message.length) {   // batches exist in 2025-03-26 only
            const replies = [];
            for (const one of message) {
                const reply = await handle(one);
                if (reply) replies.push(reply);
            }
            return replies.length ? replies : null;
        }
        return handle(message);
    }

    return { line, handle };
}

module.exports = { createProtocol, MODERN, LEGACY };
