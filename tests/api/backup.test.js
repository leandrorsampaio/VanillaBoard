/**
 * API tests for the whole-install backup (GET/POST /api/backup).
 *
 * An import replaces everything in an install, so these never touch data/:
 * like install.test.js, each suite spawns its own `node server.js` on a free
 * port with DATA_DIR set to a fresh temp directory. No running server needed.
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
 * Starts a server on a fresh data directory, installs it with one profile and
 * waits until it answers.
 * @param {string} profileName - The first profile.
 * @param {string} [storage='json']
 * @returns {Promise<{base: string, dataDir: string, stop: Function}>}
 */
async function startServer(profileName, storage = 'json') {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tracker-backup-'));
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
    const installed = await send(base, 'POST', '/api/install', { profileName, storage });
    assert.strictEqual(installed.status, 201);

    const stop = async () => {
        child.kill();
        await new Promise(resolve => child.once('exit', resolve));
        fs.rmSync(dataDir, { recursive: true, force: true });
    };
    return { base, dataDir, stop };
}

/**
 * Sends a JSON request and reads the JSON answer.
 * @returns {Promise<{status: number, headers: Headers, body: *}>}
 */
async function send(base, method, urlPath, body) {
    const res = await fetch(`${base}${urlPath}`, {
        method,
        headers: { 'Content-Type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body)
    });
    return { status: res.status, headers: res.headers, body: await res.json().catch(() => null) };
}

/** POSTs a backup file's text, as the Config page does. */
async function importText(base, text) {
    const res = await fetch(`${base}/api/backup`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: text
    });
    return { status: res.status, body: await res.json().catch(() => null) };
}

/** The install's documents, as an export reports them. */
async function documentsOf(base) {
    return (await send(base, 'GET', '/api/backup')).body.documents;
}

/**
 * Fills an install with two profiles and something in each kind of document
 * a backup must carry, plus two documents it must leave out.
 */
async function populate(server) {
    const { base, dataDir } = server;
    assert.strictEqual((await send(base, 'POST', '/api/profiles', { name: 'Side', color: '#FF6F61', letters: 'SD' })).status, 201);
    assert.strictEqual((await send(base, 'POST', '/api/home/tasks', { title: 'Ship the backup' })).status, 201);
    assert.strictEqual((await send(base, 'POST', '/api/side/tasks', { title: 'Second profile task' })).status, 201);
    assert.strictEqual((await send(base, 'POST', '/api/home/epics', { name: 'Moving', color: '#2ECC71' })).status, 201);
    assert.strictEqual((await send(base, 'POST', '/api/side/notes', { content: 'Notes travel too' })).status, 200);
    assert.strictEqual((await send(base, 'POST', '/api/ai/config/entries', {
        name: 'Claude', provider: 'anthropic', model: 'claude-haiku-4-5-20251001', apiKey: 'sk-test-backup'
    })).status, 200);
    // Not the install's: pre-profile data at the root, and an unknown name.
    fs.writeFileSync(path.join(dataDir, 'tasks.json'), '[]');
    fs.writeFileSync(path.join(dataDir, 'home', 'legacy-thing.json'), '{}');
}

describe('Backup — export, then import into a fresh install', () => {
    let source, target, text;

    before(async () => {
        source = await startServer('Home');
        await populate(source);
        target = await startServer('Other');
        await send(target.base, 'POST', '/api/other/tasks', { title: 'Will be replaced' });
    });
    after(async () => {
        await source.stop();
        await target.stop();
    });

    it('exports every document the install owns, and nothing else', async () => {
        const res = await fetch(`${source.base}/api/backup`);
        assert.strictEqual(res.status, 200);
        assert.match(res.headers.get('content-disposition'), /^attachment; filename="vanilla-board-backup-\d{4}-\d{2}-\d{2}\.json"$/);
        text = await res.text();
        const bundle = JSON.parse(text);

        assert.strictEqual(bundle.format, 'vanilla-board-backup');
        assert.strictEqual(bundle.version, 1);
        assert.strictEqual(bundle.appVersion, require('../../package.json').version);
        assert.ok(!Number.isNaN(Date.parse(bundle.exportedAt)));

        const keys = Object.keys(bundle.documents);
        assert.ok(keys.includes('profiles') && keys.includes('ai-config'));
        assert.ok(keys.includes('home/tasks') && keys.includes('side/notes') && keys.includes('home/epics'));
        assert.ok(!keys.includes('tasks'), 'pre-profile root document left out');
        assert.ok(!keys.includes('home/legacy-thing'), 'unknown document left out');
        assert.ok(keys.every(k => ['profiles', 'ai-config'].includes(k) || /^(home|side)\//.test(k)));

        assert.strictEqual(bundle.documents['ai-config'].configs[0].apiKey, 'sk-test-backup');
        assert.strictEqual(bundle.documents['side/notes'].content, 'Notes travel too');
    });

    it('imports into another install: the same documents come back out', async () => {
        const res = await importText(target.base, text);
        assert.strictEqual(res.status, 200);
        assert.strictEqual(res.body.profiles, 2);
        assert.deepStrictEqual(res.body.removed, ['other']);

        assert.deepStrictEqual(await documentsOf(target.base), JSON.parse(text).documents);
        const tasks = await send(target.base, 'GET', '/api/home/tasks');
        assert.deepStrictEqual(tasks.body.map(t => t.title), ['Ship the backup']);
    });

    it('removes the profiles the backup does not have', async () => {
        assert.strictEqual((await send(target.base, 'GET', '/api/other/tasks')).status, 404);
        assert.ok(!fs.existsSync(path.join(target.dataDir, 'other')));
        const profiles = (await send(target.base, 'GET', '/api/profiles')).body;
        assert.deepStrictEqual(profiles.map(p => p.alias), ['home', 'side']);
    });

    it('keeps the AI key, and keeps it private on disk', async () => {
        const config = (await send(target.base, 'GET', '/api/ai/config')).body;
        assert.strictEqual(config.configs[0].hasKey, true);
        const mode = fs.statSync(path.join(target.dataDir, 'ai-config.json')).mode & 0o777;
        assert.strictEqual(mode, 0o600);
    });

    it('importing the same backup again changes nothing', async () => {
        const res = await importText(target.base, text);
        assert.strictEqual(res.status, 200);
        assert.deepStrictEqual(res.body.removed, []);
        assert.deepStrictEqual(await documentsOf(target.base), JSON.parse(text).documents);
    });
});

describe('Backup — a JSON export into a SQLite install', { skip: !hasSqlite() && 'node:sqlite is not available' }, () => {
    let source, target;

    before(async () => {
        source = await startServer('Home');
        await populate(source);
        target = await startServer('Other', 'sqlite');
    });
    after(async () => {
        await source.stop();
        await target.stop();
    });

    it('arrives unchanged and lives in tracker.db', async () => {
        const text = await (await fetch(`${source.base}/api/backup`)).text();
        const res = await importText(target.base, text);
        assert.strictEqual(res.status, 200);
        assert.deepStrictEqual(await documentsOf(target.base), JSON.parse(text).documents);
        assert.ok(!fs.existsSync(path.join(target.dataDir, 'profiles.json')));
        assert.strictEqual((await send(target.base, 'GET', '/api/install')).body.storage, 'sqlite');
    });
});

describe('Backup — rejected imports', () => {
    let server, valid, documentsBefore;

    before(async () => {
        server = await startServer('Home');
        await populate(server);
        valid = JSON.parse(await (await fetch(`${server.base}/api/backup`)).text());
        documentsBefore = await documentsOf(server.base);
    });
    after(async () => { await server.stop(); });

    /** A valid bundle with one change applied. */
    const variant = (change) => {
        const bundle = structuredClone(valid);
        change(bundle);
        return JSON.stringify(bundle);
    };

    it('answers 400 naming the problem, for every rule', async () => {
        const cases = [
            ['not json at all', /not valid JSON/],
            ['', /not valid JSON/],
            ['[]', /must be a JSON object/],
            [variant(b => { b.format = 'something-else'; }), /format must be "vanilla-board-backup"/],
            [variant(b => { delete b.format; }), /format must be/],
            [variant(b => { b.version = 2; }), /Unsupported backup version 2/],
            [variant(b => { b.documents = []; }), /documents must be an object/],
            [variant(b => { delete b.documents; }), /documents must be an object/],
            [variant(b => { b.documents.profiles = []; }), /profiles must be a non-empty array/],
            [variant(b => { delete b.documents.profiles; }), /profiles must be a non-empty array/],
            [variant(b => { b.documents.profiles = Array.from({ length: 21 }, () => b.documents.profiles[0]); }), /at most 20 profiles/],
            [variant(b => { b.documents.profiles[0] = 'home'; }), /profiles\[0\]: must be an object/],
            [variant(b => { b.documents.profiles[1].color = '#123456'; }), /profiles\[1\]: Invalid color selection/],
            [variant(b => { b.documents.profiles[0].letters = 'toolong'; }), /profiles\[0\]: Letters must be 1-3 uppercase/],
            [variant(b => { delete b.documents.profiles[0].name; }), /profiles\[0\]: Profile name is required/],
            [variant(b => { b.documents.profiles[0].id = ''; }), /profiles\[0\]: id must be a non-empty string/],
            [variant(b => { b.documents.profiles[0].alias = '../etc'; }), /profiles\[0\]: alias "..\/etc" must be letters and digits only/],
            [variant(b => { b.documents.profiles[0].columns = {}; }), /profiles\[0\]: columns must be an array/],
            [variant(b => { b.documents.profiles[1].alias = 'home'; }), /profiles\[1\]: alias "home" appears twice/],
            [variant(b => { b.documents.profiles[1].id = b.documents.profiles[0].id; }), /profiles\[1\]: id ".*" appears twice/],
            [variant(b => { b.documents['../escape'] = []; }), /Invalid document key "..\/escape"/],
            [variant(b => { b.documents['home/secrets'] = []; }), /Unexpected document "home\/secrets"/],
            [variant(b => { b.documents['ghost/tasks'] = []; }), /Unexpected document "ghost\/tasks"/],
            [variant(b => { b.documents.install = {}; }), /Unexpected document "install"/],
            [variant(b => { b.documents['home/notes'] = 'text'; }), /Document "home\/notes" must be a JSON object or array/],
            [variant(b => { b.documents['home/tasks'] = null; }), /Document "home\/tasks" must be a JSON object or array/],
            [variant(b => { b.documents['ai-config'] = []; }), /Document "ai-config" must be a JSON object/]
        ];
        for (const [text, expected] of cases) {
            const res = await importText(server.base, text);
            assert.strictEqual(res.status, 400, `${text.slice(0, 80)} → ${JSON.stringify(res.body)}`);
            assert.match(res.body.error, expected);
        }
    });

    it('answers 413 for a body over the 256 MiB cap', async () => {
        const res = await importText(server.base, Buffer.alloc(256 * 1024 * 1024 + 1, 'x'));
        assert.strictEqual(res.status, 413);
    });

    it('a rejected import changes nothing', async () => {
        assert.deepStrictEqual(await documentsOf(server.base), documentsBefore);
    });
});

describe('Backup — a write that fails part-way is rolled back', () => {
    let source, target;

    before(async () => {
        source = await startServer('Home');
        await populate(source);
        target = await startServer('Home');
        await send(target.base, 'POST', '/api/home/tasks', { title: 'Must survive' });
    });
    after(async () => {
        await source.stop();
        await target.stop();
    });

    it('restores every document and removes the new ones', async () => {
        const text = await (await fetch(`${source.base}/api/backup`)).text();
        const before = await documentsOf(target.base);

        // A directory where side/tasks.json must go: the JSON driver's rename
        // fails after the home documents have already been written.
        const blocker = path.join(target.dataDir, 'side', 'tasks.json');
        fs.mkdirSync(blocker, { recursive: true });
        const failed = await importText(target.base, text);
        assert.strictEqual(failed.status, 500);
        assert.match(failed.body.error, /nothing was changed/);
        assert.deepStrictEqual(await documentsOf(target.base), before);
        const tasks = await send(target.base, 'GET', '/api/home/tasks');
        assert.deepStrictEqual(tasks.body.map(t => t.title), ['Must survive']);

        fs.rmSync(path.join(target.dataDir, 'side'), { recursive: true });
        const retried = await importText(target.base, text);
        assert.strictEqual(retried.status, 200);
        assert.deepStrictEqual(await documentsOf(target.base), JSON.parse(text).documents);
    });
});
