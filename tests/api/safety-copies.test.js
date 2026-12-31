/**
 * Tests for the safety copies (POST /api/backup/safety-copy and friends).
 *
 * A restore replaces everything in an install, so these never touch data/:
 * each suite spawns its own `node server.js` on a free port with DATA_DIR set
 * to a fresh temp directory, like backup.test.js. No running server needed.
 */

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const net = require('node:net');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { namesToRemove } = require('../../lib/safety-copies');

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

/** Starts a server on a fresh data directory and installs it. */
async function startServer(storage = 'json') {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tracker-safety-'));
    const port = await freePort();
    const base = `http://127.0.0.1:${port}`;
    let child;
    const boot = async () => {
        child = spawn(process.execPath, [SERVER], {
            env: { ...process.env, DATA_DIR: dataDir, PORT: String(port), RATE_LIMIT_DISABLED: '1' },
            stdio: 'ignore'
        });
        for (let attempt = 0; ; attempt++) {
            try {
                await fetch(`${base}/api/install`);
                break;
            } catch (err) {
                if (attempt > 100) throw err;
                await new Promise(resolve => setTimeout(resolve, 50));
            }
        }
    };
    const halt = async () => {
        child.kill();
        await new Promise(resolve => child.once('exit', resolve));
    };
    await boot();
    assert.strictEqual((await send(base, 'POST', '/api/install', { profileName: 'Home', storage })).status, 201);
    return {
        base,
        dataDir,
        restart: async () => { await halt(); await boot(); },
        stop: async () => { await halt(); fs.rmSync(dataDir, { recursive: true, force: true }); }
    };
}

/** Sends a JSON request and reads the JSON answer. */
async function send(base, method, urlPath, body) {
    const res = await fetch(`${base}${urlPath}`, {
        method,
        headers: { 'Content-Type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body)
    });
    return { status: res.status, body: await res.json().catch(() => null) };
}

const titles = async (base) => (await send(base, 'GET', '/api/home/tasks')).body.map(t => t.title).sort();
const copiesOf = async (base) => (await send(base, 'GET', '/api/backup/safety-copies')).body;

for (const storage of ['json', 'sqlite']) {
    describe(`Safety copies — ${storage}`, { skip: storage === 'sqlite' && !hasSqlite() && 'node:sqlite is not available' }, () => {
        let server, base, first;

        before(async () => {
            server = await startServer(storage);
            base = server.base;
            await send(base, 'POST', '/api/home/tasks', { title: 'Kept' });
            await send(base, 'POST', '/api/ai/config/entries', {
                name: 'Claude', provider: 'anthropic', model: 'claude-haiku-4-5-20251001', apiKey: 'sk-test-safety'
            });
        });
        after(async () => { await server.stop(); });

        it('starts with none', async () => {
            assert.deepStrictEqual(await copiesOf(base), []);
        });

        it('writes the backup bundle, owner-only', async () => {
            const res = await send(base, 'POST', '/api/backup/safety-copy');
            assert.strictEqual(res.status, 201);
            first = res.body.name;
            assert.ok(!Number.isNaN(Date.parse(res.body.createdAt)));

            const folder = path.join(server.dataDir, 'safety-copies');
            const file = path.join(folder, `${first}.json`);
            assert.strictEqual(fs.statSync(folder).mode & 0o777, 0o700);
            assert.strictEqual(fs.statSync(file).mode & 0o777, 0o600);
            assert.deepStrictEqual(fs.readdirSync(folder), [`${first}.json`], 'no temp file left');

            const bundle = (await send(base, 'GET', '/api/backup')).body;
            assert.deepStrictEqual(JSON.parse(fs.readFileSync(file, 'utf8')).documents, bundle.documents);
        });

        it('lists name, date and size, newest first, and never content', async () => {
            const second = (await send(base, 'POST', '/api/backup/safety-copy')).body.name;
            const copies = await copiesOf(base);
            assert.deepStrictEqual(copies.map(c => c.name), [second, first]);
            for (const copy of copies) {
                assert.deepStrictEqual(Object.keys(copy), ['name', 'createdAt', 'size']);
                assert.ok(copy.size > 0);
            }
            assert.ok(!JSON.stringify(copies).includes('sk-test-safety'));
        });

        it('restores a copy, after making a new one of what was there', async () => {
            await send(base, 'POST', '/api/home/tasks', { title: 'Added later' });
            await send(base, 'PUT', '/api/mcp', { access: 'full' });
            const countBefore = (await copiesOf(base)).length;

            const res = await send(base, 'POST', `/api/backup/safety-copies/${first}/restore`);
            assert.strictEqual(res.status, 200);
            assert.strictEqual(res.body.profiles, 1);
            assert.deepStrictEqual(await titles(base), ['Kept']);
            assert.strictEqual((await send(base, 'GET', '/api/mcp')).body.access, 'full');

            const copies = await copiesOf(base);
            assert.strictEqual(copies.length, countBefore + 1);
            // The restore can itself be undone.
            assert.strictEqual((await send(base, 'POST', `/api/backup/safety-copies/${copies[0].name}/restore`)).status, 200);
            assert.deepStrictEqual(await titles(base), ['Added later', 'Kept']);
        });

        it('keeps the AI provider as it is now, also when it was deleted since', async () => {
            const url = '/api/ai/config/entries';
            const { configs: [old] } = (await send(base, 'GET', '/api/ai/config')).body;
            await send(base, 'POST', url, { name: 'Newer', provider: 'custom', model: 'm', baseUrl: 'http://localhost:1/v1' });
            assert.strictEqual((await send(base, 'DELETE', `${url}/${old.id}`)).status, 200);
            const before = (await send(base, 'GET', '/api/ai/config')).body;

            assert.strictEqual((await send(base, 'POST', `/api/backup/safety-copies/${first}/restore`)).status, 200);
            assert.deepStrictEqual((await send(base, 'GET', '/api/ai/config')).body, before);
            assert.deepStrictEqual(before.configs.map(c => c.name), ['Newer']);
            // Leave the board as the tests below expect it.
            const [{ name }] = await copiesOf(base);
            await send(base, 'POST', `/api/backup/safety-copies/${name}/restore`);
        });

        it('finds attached files again when the profile was renamed since', async () => {
            const [task] = (await send(base, 'GET', '/api/home/tasks')).body;
            const upload = await fetch(`${base}/api/home/tasks/${task.id}/attachments`, {
                method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: 'words'
            });
            const file = `tasks/${task.id}/attachments/${(await upload.json()).id}`;
            const { name } = (await send(base, 'POST', '/api/backup/safety-copy')).body;
            const [profile] = (await send(base, 'GET', '/api/profiles')).body;
            await send(base, 'PUT', `/api/profiles/${profile.id}`, { name: 'Moved' });
            assert.strictEqual(await (await fetch(`${base}/api/moved/${file}`)).text(), 'words');

            assert.strictEqual((await send(base, 'POST', `/api/backup/safety-copies/${name}/restore`)).status, 200);
            assert.strictEqual(await (await fetch(`${base}/api/home/${file}`)).text(), 'words');
        });

        it('answers 404 for a missing or malformed name', async () => {
            const names = ['2000-01-01T00-00-00-000Z', 'nope', '..%2Fprofiles', `${first}.json`];
            for (const name of names) {
                const res = await send(base, 'POST', `/api/backup/safety-copies/${name}/restore`);
                assert.strictEqual(res.status, 404, name);
            }
        });

        it('refuses a damaged copy and changes nothing', async () => {
            const name = '2001-02-03T04-05-06-007Z';
            fs.writeFileSync(path.join(server.dataDir, 'safety-copies', `${name}.json`), '{"format":"x"}');
            assert.strictEqual((await send(base, 'POST', `/api/backup/safety-copies/${name}/restore`)).status, 400);
            assert.deepStrictEqual(await titles(base), ['Added later', 'Kept']);
        });

        it('the folder is not mistaken for a profile, also after a restart', async () => {
            await server.restart();
            const profiles = (await send(base, 'GET', '/api/profiles')).body;
            assert.deepStrictEqual(profiles.map(p => p.alias), ['home']);
            const bundle = (await send(base, 'GET', '/api/backup')).body;
            assert.ok(Object.keys(bundle.documents).every(key => !key.startsWith('safety')));
            assert.ok((await copiesOf(base)).length > 0);
        });

        it('leaves a profile named "Backup" reachable', async () => {
            await send(base, 'POST', '/api/profiles', { name: 'Backup', color: '#FF6F61', letters: 'BK' });
            assert.strictEqual((await send(base, 'POST', '/api/backup/tasks', { title: 'Reachable' })).status, 201);
            assert.strictEqual((await send(base, 'GET', '/api/backup/tasks')).body.length, 1);
        });
    });
}

describe('Safety copies — which are kept', () => {
    const now = Date.parse('2026-03-31T12:00:00.000Z');
    const DAY = 24 * 60 * 60 * 1000;
    const name = (time) => new Date(time).toISOString().replace(/[:.]/g, '-');

    it('keeps the newest 20', () => {
        const names = Array.from({ length: 25 }, (_, i) => name(now - 40 * DAY + i));
        assert.deepStrictEqual(namesToRemove(names, now), names.slice(0, 5));
    });

    it('also keeps the first of each of the last 30 days', () => {
        const older = [];
        for (let day = 0; day < 35; day++) older.push(name(now - day * DAY - 1000), name(now - day * DAY));
        const newest = Array.from({ length: 20 }, (_, i) => name(now + i + 1));
        const removed = new Set(namesToRemove([...older, ...newest], now + 100));

        for (let day = 0; day < 35; day++) {
            // Today's copies share a day with the newest ones; its first stays.
            assert.strictEqual(removed.has(older[day * 2]), day >= 30, `first of day ${day}`);
            assert.strictEqual(removed.has(older[day * 2 + 1]), true, `second of day ${day}`);
        }
        assert.ok(newest.every(n => !removed.has(n)));
    });

    it('removes old copies when a new one is written', async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tracker-safety-'));
        try {
            const copies = require('../../lib/safety-copies')({ DATA_DIR: dir });
            const folder = path.join(dir, 'safety-copies');
            fs.mkdirSync(folder);
            for (let i = 0; i < 22; i++) {
                fs.writeFileSync(path.join(folder, `${name(Date.parse('2001-01-01T00:00:00Z') + i)}.json`), '{}');
            }
            const made = await copies.create({});
            const left = await copies.list();
            assert.strictEqual(left.length, 20);
            assert.strictEqual(left[0].name, made.name);
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    it('never removes the copy just made, even when the others carry a later time', async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tracker-safety-'));
        try {
            const copies = require('../../lib/safety-copies')({ DATA_DIR: dir });
            await copies.create({});   // the first of its day would be kept anyway
            for (let i = 0; i < 21; i++) {
                fs.writeFileSync(path.join(dir, 'safety-copies', `${name(Date.parse('2999-01-01T00:00:00Z') + i)}.json`), '{}');
            }
            const made = await copies.create({ mine: true });
            assert.strictEqual(await copies.read(made.name), '{"mine":true}');
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });
});
