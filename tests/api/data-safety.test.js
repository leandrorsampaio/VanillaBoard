/**
 * API tests for losing or leaking data: overlapping writes, profiles that
 * share a folder, requests from other sites, and unsafe ids.
 *
 * Like backup.test.js, each suite spawns its own `node server.js` on a free
 * port with DATA_DIR set to a fresh temp directory. No running server needed.
 */

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const net = require('node:net');
const http = require('node:http');
const path = require('node:path');
const { spawn } = require('node:child_process');

const SERVER = path.join(__dirname, '..', '..', 'server.js');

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
 * One request over raw http: unlike fetch, it sends whatever Host and Origin
 * it is told to.
 */
function send(port, method, urlPath, body, headers = {}) {
    return new Promise((resolve, reject) => {
        const req = http.request({
            hostname: '127.0.0.1', port, method, path: urlPath,
            headers: { 'Content-Type': 'application/json', ...headers }
        }, (res) => {
            let text = '';
            res.on('data', chunk => { text += chunk; });
            res.on('end', () => {
                let parsed = text;
                try { parsed = JSON.parse(text); } catch { /* not JSON */ }
                resolve({ status: res.statusCode, body: parsed });
            });
        });
        req.on('error', reject);
        if (body !== undefined && body !== null) req.write(typeof body === 'string' ? body : JSON.stringify(body));
        req.end();
    });
}

/** Starts and installs a server with one profile, "Demo". */
async function startServer(env = {}, storage = 'json') {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tracker-safety-'));
    const port = await freePort();
    const child = spawn(process.execPath, [SERVER], {
        env: { ...process.env, DATA_DIR: dataDir, PORT: String(port), RATE_LIMIT_DISABLED: '1', ...env },
        stdio: 'ignore'
    });
    for (let attempt = 0; ; attempt++) {
        try { await send(port, 'GET', '/api/install'); break; } catch (err) {
            if (attempt > 100) throw err;
            await new Promise(resolve => setTimeout(resolve, 50));
        }
    }
    const api = (method, urlPath, body, headers) => send(port, method, urlPath, body, headers);
    assert.strictEqual((await api('POST', '/api/install', { profileName: 'Demo', storage })).status, 201);
    return {
        api, port, dataDir,
        stop: () => new Promise(resolve => {
            child.on('exit', () => { fs.rmSync(dataDir, { recursive: true, force: true }); resolve(); });
            child.kill();
        })
    };
}

const TASKS = '/api/demo/tasks';

describe('Overlapping writes', () => {
    let server, api;
    before(async () => { server = await startServer(); ({ api } = server); });
    after(() => server.stop());

    it('keeps both of two column edits sent together', async () => {
        const [column] = (await api('GET', '/api/demo/columns')).body;
        for (let i = 0; i < 25; i++) {
            const results = await Promise.all([
                api('PUT', `/api/demo/columns/${column.id}`, { name: `Name ${i}` }),
                api('PUT', `/api/demo/columns/${column.id}`, { hasArchive: i % 2 === 0 })
            ]);
            assert.deepStrictEqual(results.map(r => r.status), [200, 200]);
            const saved = (await api('GET', '/api/demo/columns')).body.find(c => c.id === column.id);
            assert.strictEqual(saved.name, `Name ${i}`);
            assert.strictEqual(saved.hasArchive, i % 2 === 0);
        }
    });

    it('keeps a task captured while another is restored', async () => {
        for (let i = 0; i < 10; i++) {
            const task = (await api('POST', TASKS, { title: `Old ${i}`, status: 'todo' })).body;
            await api('POST', `${TASKS}/${task.id}/move`, { newStatus: 'done', newPosition: 0 });
            await api('POST', `${TASKS}/archive`, { columnId: 'done' });
            const [restored, captured] = await Promise.all([
                api('POST', `/api/demo/archived/${task.id}/restore`),
                api('POST', '/api/demo/capture', { text: `New ${i}` })
            ]);
            assert.deepStrictEqual([restored.status, captured.status], [200, 201]);
            const ids = (await api('GET', TASKS)).body.map(t => t.id);
            assert.ok(ids.includes(task.id) && ids.includes(captured.body.id));
        }
    });

    it('keeps tasks created while an epic, a category and a column they do not use are deleted', async () => {
        for (let i = 0; i < 10; i++) {
            const epic = (await api('POST', '/api/demo/epics', { name: `E${i}`, color: '#2E86DE' })).body;
            const category = (await api('POST', '/api/demo/categories', { name: `C${i}`, icon: 'star' })).body;
            const column = (await api('POST', '/api/demo/columns', { name: `K${i}` })).body;
            await api('POST', TASKS, { title: 'Uses all', epicId: epic.id, category: category.id });
            const results = await Promise.all([
                api('DELETE', `/api/demo/epics/${epic.id}`),
                api('POST', TASKS, { title: 'one' }),
                api('DELETE', `/api/demo/categories/${category.id}`),
                api('POST', TASKS, { title: 'two' }),
                api('DELETE', `/api/demo/columns/${column.id}`),
                api('POST', TASKS, { title: 'three' })
            ]);
            assert.ok(results.every(r => r.status < 300), JSON.stringify(results.map(r => r.status)));
            const ids = new Set((await api('GET', TASKS)).body.map(t => t.id));
            for (const created of [results[1], results[3], results[5]]) assert.ok(ids.has(created.body.id));
        }
    });

    it('migrates an old profile once when many requests arrive together', async () => {
        const file = path.join(server.dataDir, 'profiles.json');
        for (let i = 0; i < 10; i++) {
            const profiles = JSON.parse(fs.readFileSync(file, 'utf8'));
            for (const column of profiles[0].columns) delete column.celebrate;
            fs.writeFileSync(file, JSON.stringify(profiles));
            const results = await Promise.all(Array.from({ length: 12 }, () => api('POST', TASKS, { title: 'x' })));
            assert.ok(results.every(r => r.status === 201));
        }
    });

    it('does not deadlock when routes that share documents run together', async () => {
        const staged = [];
        for (let i = 0; i < 6; i++) staged.push((await api('POST', '/api/demo/ai/staged', { title: `S${i}` })).body.id);
        const results = await Promise.all([
            ...staged.map((id, i) => api('POST', `/api/demo/ai/staged/${id}/promote/${i % 2 ? 'board' : 'backlog'}`)),
            api('POST', '/api/demo/ai/proposals/apply-all'),
            api('POST', '/api/demo/reports/generate', {}),
            api('POST', TASKS, { title: 'meanwhile' })
        ]);
        assert.ok(results.every(r => r.status < 300), JSON.stringify(results.map(r => r.status)));
        const titles = (await api('GET', TASKS)).body.map(t => t.title);
        for (let i = 0; i < 6; i++) assert.ok(titles.includes(`S${i}`));
    });
});

describe('Profiles that would share a folder', () => {
    let server, api;
    before(async () => { server = await startServer(); ({ api } = server); });
    after(() => server.stop());

    it('refuses a name that differs from another only in case, and keeps the first board', async () => {
        assert.strictEqual((await api('POST', '/api/profiles', { name: 'My Work', color: '#E74C3C', letters: 'MW' })).status, 201);
        await api('POST', '/api/myWork/tasks', { title: 'Keep me' });
        assert.strictEqual((await api('POST', '/api/profiles', { name: 'Mywork', color: '#2E86DE', letters: 'MX' })).status, 400);
        assert.strictEqual((await api('GET', '/api/myWork/tasks')).body.length, 1);

        const demo = (await api('GET', '/api/profiles')).body.find(p => p.alias === 'demo');
        assert.strictEqual((await api('PUT', `/api/profiles/${demo.id}`, { name: 'Mywork' })).status, 400);
    });

    it('lets a profile change the case of its own name', async () => {
        const mine = (await api('GET', '/api/profiles')).body.find(p => p.alias === 'myWork');
        assert.strictEqual((await api('PUT', `/api/profiles/${mine.id}`, { name: 'Mywork' })).body.alias, 'mywork');
        assert.strictEqual((await api('GET', '/api/mywork/tasks')).body.length, 1);
        const bundle = (await api('GET', '/api/backup')).body;
        assert.strictEqual(bundle.documents['mywork/tasks'].length, 1, 'the backup finds it under its new name');
    });

    it('refuses an import whose profile differs only in case from one here', async () => {
        const bundle = (await api('GET', '/api/backup')).body;
        const renamed = JSON.parse(JSON.stringify(bundle).replaceAll('mywork', 'myWork'));
        const refused = await api('POST', '/api/backup', renamed);
        assert.strictEqual(refused.status, 400);
        assert.match(refused.body.error, /capital letters/);
        assert.strictEqual((await api('GET', '/api/mywork/tasks')).body.length, 1);
    });

    it('leaves everything in place when a rename is refused for its colour or letters', async () => {
        await api('POST', TASKS, { title: 'Still here' });
        const demo = (await api('GET', '/api/profiles')).body.find(p => p.alias === 'demo');
        for (const clash of [{ letters: 'MW' }, { color: '#E74C3C' }]) {
            assert.strictEqual((await api('PUT', `/api/profiles/${demo.id}`, { name: 'Moved', ...clash })).status, 400);
            assert.strictEqual((await api('GET', TASKS)).body.length, 1);
        }
    });

    it('refuses the name "Profiles", whose addresses are taken', async () => {
        assert.strictEqual((await api('POST', '/api/profiles', { name: 'Profiles', color: '#2E86DE', letters: 'PR' })).status, 400);
        const demo = (await api('GET', '/api/profiles')).body.find(p => p.alias === 'demo');
        assert.strictEqual((await api('PUT', `/api/profiles/${demo.id}`, { name: 'profiles!' })).status, 400);
        assert.strictEqual((await api('GET', TASKS)).body.length, 1);
    });
});

for (const storage of ['json', 'sqlite']) {
    describe(`A rename that cannot be finished — ${storage}`, {
        skip: storage === 'sqlite' && !require('node:module').isBuiltin('node:sqlite') && 'node:sqlite is not available'
    }, () => {
        let server, api, rename;
        before(async () => {
            server = await startServer({}, storage);
            ({ api } = server);
            const task = (await api('POST', TASKS, { title: 'Mine' })).body;
            await api('POST', `${TASKS}/${task.id}/attachments`, 'hi', { 'Content-Type': 'text/plain' });
            const [demo] = (await api('GET', '/api/profiles')).body;
            rename = (name) => api('PUT', `/api/profiles/${demo.id}`, { name });
        });
        after(() => server.stop());

        const assertUntouched = async () => {
            assert.deepStrictEqual((await api('GET', '/api/profiles')).body.map(p => p.alias), ['demo']);
            const [task] = (await api('GET', TASKS)).body;
            assert.strictEqual(task.title, 'Mine');
            assert.strictEqual((await api('GET', `${TASKS}/${task.id}/attachments/${task.attachments[0].id}`)).body, 'hi');
        };

        it('is refused when files of an earlier profile are in the way', async () => {
            fs.mkdirSync(path.join(server.dataDir, 'personal', 'attachments', 'old'), { recursive: true });
            const refused = await rename('Personal');
            assert.strictEqual(refused.status, 400);
            assert.match(refused.body.error, /attached files/);
            await assertUntouched();
        });

        it('is undone when a later step fails', async () => {
            fs.writeFileSync(path.join(server.dataDir, 'broken'), 'a file where the folder should go');
            assert.strictEqual((await rename('Broken')).status, 500);
            await assertUntouched();
        });
    });
}

describe('Category ids', () => {
    let server, api;
    before(async () => { server = await startServer(); ({ api } = server); });
    after(() => server.stop());

    it('are not used again while an archived task has one', async () => {
        const add = async (name) => (await api('POST', '/api/demo/categories', { name, icon: 'star' })).body.id;
        const old = await add('Clients');
        await api('POST', TASKS, { title: 'Invoice', status: 'done', category: old });
        await api('POST', `${TASKS}/archive`, { columnId: 'done' });
        await api('DELETE', `/api/demo/categories/${old}`);
        assert.strictEqual(await add('Fun'), old + 1);
    });
});

describe('Rate limits', () => {
    let server, api;
    before(async () => { server = await startServer({ RATE_LIMIT_DISABLED: '0' }); ({ api } = server); });
    after(() => server.stop());

    it('count reads, writes and AI calls apart, and mcp.js on its own', async () => {
        const statuses = async (n, ...args) => {
            const found = new Set();
            for (let i = 0; i < n; i++) found.add((await api(...args)).status);
            return [...found];
        };
        const write = ['POST', '/api/demo/notes', { content: 'x' }];
        const chat = ['POST', '/api/demo/ai/chat', { messages: [] }];   // 400, but counted
        assert.deepStrictEqual(await statuses(100, ...write), [200]);
        assert.deepStrictEqual(await statuses(20, ...chat), [400], 'writes use up no AI calls');
        assert.deepStrictEqual(await statuses(1, ...chat), [429]);
        assert.deepStrictEqual(await statuses(145, ...write), [200, 429], 'AI calls use up no writes');
        assert.deepStrictEqual(await statuses(1, 'GET', TASKS), [200]);

        assert.deepStrictEqual(await statuses(1, ...write, { 'X-Vanilla-Board-Client': 'mcp' }), [200]);
        assert.deepStrictEqual(await statuses(1, ...write, { 'X-Vanilla-Board-Client': 'other' }), [429]);
    });
});

describe('Requests that do not come from the app', () => {
    let server, api;
    before(async () => { server = await startServer({ ALLOWED_HOSTS: 'board.example' }); ({ api } = server); });
    after(() => server.stop());

    it('refuses changes sent by another site, whatever the content type', async () => {
        const bundle = JSON.stringify((await api('GET', '/api/backup')).body);
        for (const headers of [
            { Origin: 'https://evil.example' },
            { Origin: 'null' },
            { 'Sec-Fetch-Site': 'cross-site' },
            { 'Sec-Fetch-Site': 'same-site', Origin: `http://localhost:${server.port + 1}` }
        ]) {
            const res = await api('POST', '/api/backup', bundle, { 'Content-Type': 'text/plain', ...headers });
            assert.strictEqual(res.status, 403, JSON.stringify(headers));
        }
    });

    it('refuses reads of the API by another site, but lets a link open a page or a download', async () => {
        const read = async (url, headers) => (await api('GET', url, null, headers)).status;
        const cross = { 'Sec-Fetch-Site': 'cross-site' };
        assert.strictEqual(await read(TASKS, { ...cross, 'Sec-Fetch-Dest': 'image' }), 403);
        assert.strictEqual(await read(TASKS, { ...cross, 'Sec-Fetch-Dest': 'document' }), 200);
        assert.strictEqual(await read('/demo', { ...cross, 'Sec-Fetch-Dest': 'document' }), 200);
        assert.strictEqual((await api('POST', TASKS, { title: 'x' }, { ...cross, 'Sec-Fetch-Dest': 'document' })).status, 403);
    });

    it('accepts the app itself and tools that are not browsers', async () => {
        for (const headers of [{}, { 'Sec-Fetch-Site': 'same-origin' }, { Origin: `http://127.0.0.1:${server.port}` }]) {
            assert.strictEqual((await api('POST', TASKS, { title: 'ok' }, headers)).status, 201);
        }
    });

    it('answers only to its own names, IP addresses and ALLOWED_HOSTS', async () => {
        const ask = async (Host) => (await api('GET', '/api/backup', null, { Host })).status;
        assert.strictEqual(await ask('evil.example'), 403);
        assert.strictEqual(await ask(`evil.example:${server.port}`), 403);
        assert.strictEqual(await ask('127.0.0.1.evil.example'), 403);
        for (const host of ['localhost', `localhost:${server.port}`, '192.168.1.20:3001', '[::1]:3001', 'board.example']) {
            assert.strictEqual(await ask(host), 200, host);
        }
    });

    it('survives malformed addresses', async () => {
        for (const bad of ['//', '///x', '/%', '/api/%zz/tasks', '/%00']) {
            await api('GET', bad).catch(() => {});
            assert.strictEqual((await api('GET', TASKS)).status, 200, `still running after ${bad}`);
        }
    });
});

describe('Unsafe or misdirected values', () => {
    let server, api;
    before(async () => { server = await startServer(); ({ api } = server); });
    after(() => server.stop());

    it('never writes or deletes attachment files outside their folder', async () => {
        await api('POST', TASKS, { title: 'x' });
        const bundle = (await api('GET', '/api/backup')).body;
        bundle.documents['demo/tasks'][0].id = '../../escaped';
        assert.strictEqual((await api('POST', '/api/backup', bundle)).status, 200);

        const victim = path.join(server.dataDir, 'escaped');
        const id = encodeURIComponent('../../escaped');
        assert.strictEqual((await api('POST', `${TASKS}/${id}/attachments`, 'hi', { 'Content-Type': 'text/plain' })).status, 400);
        assert.ok(!fs.existsSync(victim));

        fs.mkdirSync(victim);
        await api('DELETE', `${TASKS}/${id}`);
        assert.ok(fs.existsSync(victim));
    });

    it('never sends a saved AI key to another provider or address', async () => {
        const entry = { name: 'Main', provider: 'anthropic', model: 'm', apiKey: 'test-key' };
        const { id } = (await api('POST', '/api/ai/config/entries', entry)).body.entry;
        const url = `/api/ai/config/entries/${id}`;
        const stored = () => JSON.parse(fs.readFileSync(path.join(server.dataDir, 'ai-config.json'), 'utf8')).configs[0];

        assert.strictEqual((await api('PUT', url, { ...entry, name: 'Renamed', apiKey: '' })).status, 200);
        assert.strictEqual(stored().apiKey, 'test-key', 'a blank key still means "keep it"');

        assert.strictEqual((await api('PUT', url, { ...entry, provider: 'openai', apiKey: '' })).status, 400);
        assert.strictEqual(stored().provider, 'anthropic');

        const local = await api('PUT', url, { ...entry, provider: 'custom', baseUrl: 'http://localhost:1234/v1', apiKey: '' });
        assert.strictEqual(local.status, 200);
        assert.strictEqual(stored().apiKey, '');
    });

    it('keeps the address of every provider that allows one', async () => {
        const kimi = { name: 'K', provider: 'kimi', model: 'm', apiKey: 'k', baseUrl: 'https://api.moonshot.cn/v1/' };
        assert.strictEqual((await api('POST', '/api/ai/config/entries', kimi)).body.entry.baseUrl, 'https://api.moonshot.cn/v1');
        assert.strictEqual((await api('POST', '/api/ai/config/entries', { ...kimi, baseUrl: 'file:///x' })).status, 400);
    });

    it('imports a backup larger than 16 MiB', async () => {
        const bundle = (await api('GET', '/api/backup')).body;
        bundle.documents['demo/reports'] = [{ id: 'r1', title: 'Big', notes: 'x'.repeat(17 * 1024 * 1024) }];
        assert.strictEqual((await api('POST', '/api/backup', bundle)).status, 200);
    });

    it('lets an import run after a cancelled download', async () => {
        const task = (await api('POST', TASKS, { title: 'files' })).body;
        const upload = await api('POST', `${TASKS}/${task.id}/attachments`, 'x'.repeat(5 * 1024 * 1024), { 'Content-Type': 'text/plain' });
        assert.strictEqual(upload.status, 201);
        await new Promise((resolve, reject) => {
            const url = `${TASKS}/${task.id}/attachments/${upload.body.id}`;
            http.get({ hostname: '127.0.0.1', port: server.port, path: url }, (res) => {
                // Unread for a moment, so the server is stuck halfway through.
                setTimeout(() => { res.destroy(); resolve(res.statusCode); }, 50);
            }).on('error', reject);
        }).then(status => assert.strictEqual(status, 200));
        const bundle = (await api('GET', '/api/backup')).body;
        const result = await Promise.race([
            api('POST', '/api/backup', bundle),
            new Promise(resolve => setTimeout(resolve, 5000, { status: 'still waiting' }))
        ]);
        assert.strictEqual(result.status, 200);
    });
});

describe('Leftovers', () => {
    let server, api;
    before(async () => { server = await startServer(); ({ api } = server); });
    after(() => server.stop());

    it('restores a task of a deleted category without a category, so a new one cannot claim it', async () => {
        const old = (await api('POST', '/api/demo/categories', { name: 'Clients', icon: 'star' })).body;
        const task = (await api('POST', TASKS, { title: 'Invoice', status: 'done', category: old.id })).body;
        await api('POST', `${TASKS}/archive`, { columnId: 'done' });
        await api('DELETE', `/api/demo/categories/${old.id}`);
        const restored = (await api('POST', `/api/demo/archived/${task.id}/restore`)).body.task;
        assert.strictEqual(restored.category, 1);
    });

    it('keeps the size of a staged task when it is promoted', async () => {
        const staged = (await api('POST', '/api/demo/ai/staged', { title: 'Sized', points: 3 })).body;
        assert.strictEqual((await api('PUT', `/api/demo/ai/staged/${staged.id}`, { points: 5 })).body.points, 5);
        assert.strictEqual((await api('POST', `/api/demo/ai/staged/${staged.id}/promote/board`)).body.task.points, 5);
    });

    it('accepts the same save twice, spaces around the text included', async () => {
        const task = (await api('POST', TASKS, { title: 'Twice' })).body;
        const save = () => api('PUT', `${TASKS}/${task.id}`, { description: 'text \n', base: { description: '' } });
        assert.deepStrictEqual([(await save()).status, (await save()).status], [200, 200]);
    });

    it('says why a profile cannot take the name of an old folder', async () => {
        fs.mkdirSync(path.join(server.dataDir, 'side'));
        fs.writeFileSync(path.join(server.dataDir, 'side', 'something.txt'), 'x');
        const { id } = (await api('GET', '/api/profiles')).body[0];
        const answer = await api('PUT', `/api/profiles/${id}`, { name: 'Side' });
        assert.strictEqual(answer.status, 400);
        assert.match(answer.body.error, /earlier profile/);
        assert.strictEqual((await api('GET', TASKS)).status, 200, 'the profile still works');
    });

    it('imports a backup while an upload never finishes', async () => {
        const stuck = http.request({
            hostname: '127.0.0.1', port: server.port, method: 'POST', path: TASKS,
            headers: { 'Content-Type': 'application/json', 'Content-Length': 1000 }
        });
        stuck.on('error', () => { /* cut off below */ });
        stuck.write('{"title":');
        await new Promise(resolve => setTimeout(resolve, 100));
        const bundle = (await api('GET', '/api/backup')).body;
        const started = Date.now();
        assert.strictEqual((await api('POST', '/api/backup', bundle)).status, 200);
        assert.ok(Date.now() - started < 5000);
        stuck.destroy();
    });
});
