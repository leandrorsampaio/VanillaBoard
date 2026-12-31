/**
 * Unit tests for lib/mcp-protocol.js — no I/O, a fake set of tools.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert');

const { createProtocol, MODERN, LEGACY } = require('../../lib/mcp-protocol');

const calls = [];
const tools = {
    has: (name) => name === 'echo',
    list: async () => [{ name: 'echo' }],
    call: async (name, args) => {
        calls.push(args);
        return { text: 'ok', isError: false };
    }
};
const protocol = createProtocol({ info: { name: 'x', title: 'X', version: '1' }, instructions: 'be good', tools });

const ask = (method, params, id = 1) => protocol.line(JSON.stringify({ jsonrpc: '2.0', id, method, params }));
const modernMeta = (version = MODERN) => ({
    'io.modelcontextprotocol/protocolVersion': version,
    'io.modelcontextprotocol/clientCapabilities': {}
});

describe('older clients (initialize)', () => {
    it('agrees on a version it knows, and offers its newest otherwise', async () => {
        const known = await ask('initialize', { protocolVersion: '2025-03-26' });
        assert.strictEqual(known.result.protocolVersion, '2025-03-26');
        assert.deepStrictEqual(known.result.capabilities, { tools: {} });
        assert.strictEqual(known.result.instructions, 'be good');
        const unknown = await ask('initialize', { protocolVersion: '1999-01-01' });
        assert.strictEqual(unknown.result.protocolVersion, LEGACY[0]);
    });

    it('answers ping, tools/list and tools/call without _meta', async () => {
        assert.deepStrictEqual((await ask('ping')).result, {});
        assert.deepStrictEqual((await ask('tools/list')).result, { tools: [{ name: 'echo' }] });
        const reply = await ask('tools/call', { name: 'echo' }, 'abc');
        assert.strictEqual(reply.id, 'abc');
        assert.deepStrictEqual(reply.result, { content: [{ type: 'text', text: 'ok' }], isError: false });
        assert.deepStrictEqual(calls.pop(), {});
    });
});

describe('2026-07-28 clients (no handshake)', () => {
    it('discovers the server', async () => {
        const { result } = await ask('server/discover', { _meta: modernMeta() });
        assert.deepStrictEqual(result.supportedVersions, [MODERN, ...LEGACY]);
        assert.strictEqual(result.resultType, 'complete');
        assert.strictEqual(result._meta['io.modelcontextprotocol/serverInfo'].name, 'x');
    });

    it('lists tools that are not to be cached', async () => {
        const { result } = await ask('tools/list', { _meta: modernMeta() });
        assert.strictEqual(result.ttlMs, 0);
        assert.strictEqual(result.resultType, 'complete');
    });

    it('refuses another version, a missing capability field, initialize and ping', async () => {
        assert.strictEqual((await ask('tools/list', { _meta: modernMeta('2030-01-01') })).error.code, -32022);
        assert.strictEqual((await ask('server/discover')).error.code, -32602);
        const half = { 'io.modelcontextprotocol/protocolVersion': MODERN };
        assert.strictEqual((await ask('tools/list', { _meta: half })).error.code, -32602);
        assert.strictEqual((await ask('initialize', { _meta: modernMeta() })).error.code, -32601);
        assert.strictEqual((await ask('ping', { _meta: modernMeta() })).error.code, -32601);
    });
});

describe('bad input', () => {
    it('answers bad JSON with a parse error', async () => {
        assert.strictEqual((await protocol.line('{nope')).error.code, -32700);
    });

    it('answers things that are not requests', async () => {
        for (const raw of ['3', '"a"', 'null', '{}', '[]']) {
            assert.strictEqual((await protocol.line(raw)).error.code, -32600, raw);
        }
    });

    it('stays quiet for notifications and replies', async () => {
        assert.strictEqual(await protocol.line('{"jsonrpc":"2.0","method":"notifications/initialized"}'), null);
        assert.strictEqual(await protocol.line('{"jsonrpc":"2.0","method":"nothing/known"}'), null);
        assert.strictEqual(await protocol.line('{"jsonrpc":"2.0","id":4,"result":{}}'), null);
        assert.strictEqual(await protocol.line('[{"jsonrpc":"2.0","method":"x"}]'), null);
    });

    it('answers a batch', async () => {
        const replies = await protocol.line('[{"jsonrpc":"2.0","id":1,"method":"ping"},{"jsonrpc":"2.0","method":"x"}]');
        assert.strictEqual(replies.length, 1);
    });

    it('names unknown methods, unknown tools and bad params', async () => {
        assert.strictEqual((await ask('resources/list')).error.code, -32601);
        assert.strictEqual((await ask('tools/call', { name: 'nope' })).error.code, -32602);
        assert.strictEqual((await ask('tools/call', { name: 'echo', arguments: [1] })).error.code, -32602);
        assert.strictEqual((await ask('tools/list', [1])).error.code, -32602);
    });

    it('turns a failing tools/list into an error with its message', async () => {
        const broken = createProtocol({
            info: {}, instructions: '',
            tools: { ...tools, list: async () => { throw new Error('The board is not running.'); } }
        });
        const reply = await broken.handle({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
        assert.deepStrictEqual(reply.error, { code: -32603, message: 'The board is not running.' });
    });
});
