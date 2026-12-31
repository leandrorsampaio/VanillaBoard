/**
 * API tests for the MCP access level (GET/PUT /api/mcp).
 *
 * Each suite spawns its own `node server.js` on a free port with DATA_DIR set
 * to a fresh temp directory, like backup.test.js. No running server needed.
 */

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const net = require('node:net');
const path = require('node:path');
const { spawn } = require('node:child_process');

const ROOT = path.join(__dirname, '..', '..');

/** A port nothing is listening on. */
function freePort() {
    return new Promise((resolve, reject) => {
        const probe = net.createServer().listen(0, '127.0.0.1', () => {
            const { port } = probe.address();
            probe.close(() => resolve(port));
        });
        probe.on('error', reject);
    });
}

/** Starts a server on a fresh data directory and installs it. */
async function startServer() {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tracker-mcp-'));
    const port = await freePort();
    const child = spawn(process.execPath, [path.join(ROOT, 'server.js')], {
        env: { ...process.env, DATA_DIR: dataDir, PORT: String(port), RATE_LIMIT_DISABLED: '1' },
        stdio: 'ignore'
    });
    const base = `http://127.0.0.1:${port}`;
    for (let attempt = 0; ; attempt++) {
        try {
            await fetch(`${base}/api/install`);
            break;
        } catch (err) {
            if (attempt > 100) throw err;
            await new Promise(resolve => setTimeout(resolve, 50));
        }
    }
    assert.strictEqual((await send(base, 'POST', '/api/install', { profileName: 'Home', storage: 'json' })).status, 201);
    const stop = async () => {
        child.kill();
        await new Promise(resolve => child.once('exit', resolve));
        fs.rmSync(dataDir, { recursive: true, force: true });
    };
    return { base, dataDir, stop };
}

/** Sends a JSON request and reads the JSON answer. */
async function send(base, method, urlPath, body, headers = {}) {
    const res = await fetch(`${base}${urlPath}`, {
        method,
        headers: { 'Content-Type': 'application/json', ...headers },
        body: body === undefined ? undefined : JSON.stringify(body)
    });
    return { status: res.status, body: await res.json().catch(() => null) };
}

describe('MCP settings', () => {
    let server, base;

    before(async () => {
        server = await startServer();
        base = server.base;
    });
    after(async () => { await server.stop(); });

    it('is daily work by default, and says how to start mcp.js', async () => {
        const res = await send(base, 'GET', '/api/mcp');
        assert.strictEqual(res.status, 200);
        assert.deepStrictEqual(res.body, {
            access: 'daily',
            levels: ['off', 'read', 'daily', 'full'],
            command: 'node',
            script: path.join(ROOT, 'mcp.js')
        });
    });

    it('saves each level', async () => {
        for (const access of ['off', 'read', 'full', 'daily']) {
            const put = await send(base, 'PUT', '/api/mcp', { access });
            assert.strictEqual(put.status, 200);
            assert.strictEqual(put.body.access, access);
            assert.strictEqual((await send(base, 'GET', '/api/mcp')).body.access, access);
        }
    });

    it('refuses an unknown level and keeps the old one', async () => {
        for (const body of [{ access: 'admin' }, { access: '' }, {}, { access: ['full'] }]) {
            assert.strictEqual((await send(base, 'PUT', '/api/mcp', body)).status, 400);
        }
        assert.strictEqual((await send(base, 'GET', '/api/mcp')).body.access, 'daily');
    });

    it('cannot be changed by another site', async () => {
        const res = await send(base, 'PUT', '/api/mcp', { access: 'full' }, { Origin: 'http://example.com' });
        assert.strictEqual(res.status, 403);
    });

    it('treats a stored level it does not know as off', async () => {
        fs.writeFileSync(path.join(server.dataDir, 'mcp-config.json'), '{"access":"everything"}');
        assert.strictEqual((await send(base, 'GET', '/api/mcp')).body.access, 'off');
    });

    it('answers an error, not a level, when the setting cannot be read', async () => {
        fs.writeFileSync(path.join(server.dataDir, 'mcp-config.json'), 'not json');
        const res = await send(base, 'GET', '/api/mcp');
        assert.strictEqual(res.status, 500);
        assert.strictEqual(res.body.access, undefined);
    });

    it('is not in a backup, and an import does not change it', async () => {
        await send(base, 'PUT', '/api/mcp', { access: 'read' });
        const bundle = (await send(base, 'GET', '/api/backup')).body;
        assert.ok(!Object.keys(bundle.documents).includes('mcp-config'));
        assert.strictEqual((await send(base, 'POST', '/api/backup', bundle)).status, 200);
        assert.strictEqual((await send(base, 'GET', '/api/mcp')).body.access, 'read');
        bundle.documents['mcp-config'] = { access: 'full' };
        assert.strictEqual((await send(base, 'POST', '/api/backup', bundle)).status, 400);
    });

    it('leaves a profile named "Mcp" reachable', async () => {
        await send(base, 'POST', '/api/profiles', { name: 'Mcp', color: '#FF6F61', letters: 'MC' });
        assert.strictEqual((await send(base, 'POST', '/api/mcp/tasks', { title: 'Reachable' })).status, 201);
        assert.strictEqual((await send(base, 'GET', '/api/mcp/tasks')).body.length, 1);
    });
});
