/**
 * API tests for the first-run installer (GET/POST /api/install).
 *
 * Unlike the other API tests these do not need a running server: each suite
 * spawns its own `node server.js` on a free port with DATA_DIR set to a fresh
 * temp directory, so it starts genuinely uninstalled. Nothing here touches
 * data/.
 */

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const net = require('node:net');
const path = require('node:path');
const { spawn } = require('node:child_process');

const SERVER = path.join(__dirname, '..', '..', 'server.js');

/** Whether this Node has the built-in SQLite module. */
const hasSqlite = () => require('node:module').isBuiltin('node:sqlite');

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

/**
 * Starts a server on a fresh data directory and waits until it answers.
 * @returns {Promise<{base: string, dataDir: string, stop: Function}>}
 */
async function startServer() {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tracker-install-'));
    const port = await freePort();
    const child = spawn(process.execPath, [SERVER], {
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

    const stop = async () => {
        child.kill();
        await new Promise(resolve => child.once('exit', resolve));
        fs.rmSync(dataDir, { recursive: true, force: true });
    };
    return { base, dataDir, stop };
}

/** POSTs JSON to /api/install. */
function install(base, body) {
    return fetch(`${base}/api/install`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
    });
}

describe('Install — a fresh data directory', () => {
    let server;

    before(async () => { server = await startServer(); });
    after(async () => { await server.stop(); });

    it('GET /api/install reports not installed, with the storage kinds', async () => {
        const res = await fetch(`${server.base}/api/install`);
        assert.strictEqual(res.status, 200);
        const body = await res.json();
        assert.strictEqual(body.installed, false);
        assert.strictEqual(body.storage, null);
        assert.deepStrictEqual(body.storageKinds, [
            { id: 'json', available: true },
            { id: 'sqlite', available: hasSqlite() }
        ]);
    });

    it('answers every other API route with 503', async () => {
        for (const url of ['/api/profiles', '/api/work/tasks']) {
            const res = await fetch(`${server.base}${url}`);
            assert.strictEqual(res.status, 503, url);
            assert.deepStrictEqual(await res.json(), { error: 'Not installed' });
        }
    });

    it('redirects page routes to the installer', async () => {
        for (const url of ['/', '/work', '/work/config']) {
            const res = await fetch(`${server.base}${url}`, { redirect: 'manual' });
            assert.strictEqual(res.status, 302, url);
            assert.strictEqual(res.headers.get('location'), '/install.html', url);
        }
    });

    it('serves the installer page and its assets', async () => {
        for (const url of ['/install.html', '/js/install.js', '/styles.css']) {
            const res = await fetch(`${server.base}${url}`);
            assert.strictEqual(res.status, 200, url);
        }
    });

    it('rejects invalid bodies with per-field errors, writing nothing', async () => {
        const cases = [
            [{ storage: 'json' }, 'profileName'],
            [{ profileName: '   ', storage: 'json' }, 'profileName'],
            [{ profileName: '!!!', storage: 'json' }, 'profileName'],
            [{ profileName: 42, storage: 'json' }, 'profileName'],
            [{ profileName: 'x'.repeat(201), storage: 'json' }, 'profileName'],
            [{ profileName: 'Work' }, 'storage'],
            [{ profileName: 'Work', storage: 'postgres' }, 'storage']
        ];
        for (const [body, field] of cases) {
            const res = await install(server.base, body);
            assert.strictEqual(res.status, 400, JSON.stringify(body));
            const result = await res.json();
            assert.ok(result.fields[field], `${JSON.stringify(body)} → ${field}`);
        }
        assert.ok(!fs.existsSync(path.join(server.dataDir, 'install.json')));
    });

    it('undoes a failed install so it can be retried', async () => {
        // A file where the profile's directory must go makes the JSON driver fail.
        const blocker = path.join(server.dataDir, 'broken');
        fs.writeFileSync(blocker, '');
        const res = await install(server.base, { profileName: 'Broken', storage: 'json' });
        assert.strictEqual(res.status, 500);
        assert.ok(!fs.existsSync(path.join(server.dataDir, 'install.json')));
        assert.ok(!fs.existsSync(path.join(server.dataDir, 'profiles.json')));
        assert.strictEqual((await (await fetch(`${server.base}/api/install`)).json()).installed, false);
        fs.rmSync(blocker);
    });

    it('installs with JSON storage: record, default profile, defaults', async () => {
        const res = await install(server.base, { profileName: 'Home Office', storage: 'json' });
        assert.strictEqual(res.status, 201);
        assert.deepStrictEqual(await res.json(), { alias: 'homeOffice' });

        const record = JSON.parse(fs.readFileSync(path.join(server.dataDir, 'install.json'), 'utf8'));
        assert.strictEqual(record.storage, 'json');

        const profiles = await (await fetch(`${server.base}/api/profiles`)).json();
        assert.strictEqual(profiles.length, 1);
        assert.strictEqual(profiles[0].name, 'Home Office');
        assert.strictEqual(profiles[0].letters, 'HO');
        assert.strictEqual(profiles[0].isDefault, true);
        assert.ok(profiles[0].columns.some(c => c.isBacklog));

        const categories = await (await fetch(`${server.base}/api/homeOffice/categories`)).json();
        assert.ok(categories.length > 0);
        assert.ok(fs.existsSync(path.join(server.dataDir, 'homeOffice', 'tasks.json')));

        const state = await (await fetch(`${server.base}/api/install`)).json();
        assert.strictEqual(state.installed, true);
        assert.strictEqual(state.storage, 'json');
    });

    it('refuses a second install with 409', async () => {
        const res = await install(server.base, { profileName: 'Again', storage: 'json' });
        assert.strictEqual(res.status, 409);
    });

    it('redirects the installer page to / once installed, and serves the board', async () => {
        const res = await fetch(`${server.base}/install.html`, { redirect: 'manual' });
        assert.strictEqual(res.status, 302);
        assert.strictEqual(res.headers.get('location'), '/');

        const board = await fetch(`${server.base}/homeOffice`);
        assert.strictEqual(board.status, 200);
    });
});

describe('Install — SQLite storage', { skip: !hasSqlite() && 'node:sqlite is not available' }, () => {
    let server;

    before(async () => { server = await startServer(); });
    after(async () => { await server.stop(); });

    it('installs into tracker.db and serves the profile from it', async () => {
        const res = await install(server.base, { profileName: 'Work', storage: 'sqlite' });
        assert.strictEqual(res.status, 201);
        assert.deepStrictEqual(await res.json(), { alias: 'work' });

        const record = JSON.parse(fs.readFileSync(path.join(server.dataDir, 'install.json'), 'utf8'));
        assert.strictEqual(record.storage, 'sqlite');
        assert.ok(fs.existsSync(path.join(server.dataDir, 'tracker.db')));
        assert.ok(!fs.existsSync(path.join(server.dataDir, 'profiles.json')));

        const profiles = await (await fetch(`${server.base}/api/profiles`)).json();
        assert.deepStrictEqual(profiles.map(p => [p.alias, p.letters, p.isDefault]), [['work', 'WO', true]]);
        assert.strictEqual((await (await fetch(`${server.base}/api/install`)).json()).storage, 'sqlite');

        const second = await install(server.base, { profileName: 'Work', storage: 'json' });
        assert.strictEqual(second.status, 409);
    });
});
