/**
 * API tests for GET /api/:profile/read: several parts of a profile in one answer.
 * A server on a fresh temp data directory. No running server needed.
 */

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const net = require('node:net');
const path = require('node:path');
const { spawn } = require('node:child_process');

const SERVER = path.join(__dirname, '..', '..', 'server.js');
const PROFILE_PARTS = ['tasks', 'archived', 'columns', 'categories', 'epics', 'notes',
    'ai/memory', 'ai/proposals', 'ai/skills', 'ai/staged', 'ai/conversation', 'ai/conversations'];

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

describe('reading several parts at once', () => {
    let dataDir, child, base;

    /** @returns {Promise<{status: number, body: *}>} */
    const send = async (method, url, body) => {
        const res = await fetch(base + url, {
            method, headers: { 'Content-Type': 'application/json' }, body: body && JSON.stringify(body)
        });
        return { status: res.status, body: await res.json() };
    };

    before(async () => {
        dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tracker-read-'));
        const port = await freePort();
        base = `http://127.0.0.1:${port}`;
        child = spawn(process.execPath, [SERVER], {
            env: { ...process.env, DATA_DIR: dataDir, PORT: String(port), RATE_LIMIT_DISABLED: '1' }, stdio: 'ignore'
        });
        for (let attempt = 0; ; attempt++) {
            try { await fetch(`${base}/api/install`); break; } catch (err) {
                if (attempt > 100) throw err;
                await new Promise(resolve => setTimeout(resolve, 50));
            }
        }
        await send('POST', '/api/install', { profileName: 'Demo', storage: 'json' });
        await send('POST', '/api/demo/tasks', { title: 'Paint' });
        await send('POST', '/api/demo/notes', { content: 'hello' });
        // A saved conversation: an unsaved one gets a new id on every read.
        await send('POST', '/api/demo/ai/conversations', {});
        await send('PUT', '/api/demo/ai/conversation', { messages: [{ role: 'user', content: 'Hi' }] });
    });

    after(() => {
        child?.kill();
        fs.rmSync(dataDir, { recursive: true, force: true });
    });

    it('answers what each address answers on its own', async () => {
        const { status, body } = await send('GET', `/api/demo/read?parts=${[...PROFILE_PARTS, 'profiles', 'ai/availability']}`);
        assert.strictEqual(status, 200);
        assert.deepStrictEqual(body.failed, []);
        for (const part of PROFILE_PARTS) {
            assert.deepStrictEqual(body.parts[part], (await send('GET', `/api/demo/${part}`)).body, part);
        }
        assert.deepStrictEqual(body.parts.profiles, (await send('GET', '/api/profiles')).body);
        assert.deepStrictEqual(body.parts['ai/availability'], (await send('GET', '/api/ai/availability')).body);
        assert.strictEqual(body.parts.tasks[0].title, 'Paint');
    });

    it('says that a local install can keep files', async () => {
        const { body } = await send('GET', '/api/demo/read?parts=features');
        assert.deepStrictEqual(body.parts.features, { attachments: true });
    });

    it('refuses an unknown part, nothing asked, and an unknown profile', async () => {
        for (const parts of ['tasks,secrets', 'constructor', '__proto__', '']) {
            assert.strictEqual((await send('GET', `/api/demo/read?parts=${parts}`)).status, 400, parts);
        }
        assert.strictEqual((await send('GET', '/api/demo/read')).status, 400);
        assert.strictEqual((await send('GET', '/api/nobody/read?parts=profiles')).status, 404);
    });

    it('names a part it cannot read and still gives the others', async () => {
        const file = path.join(dataDir, 'demo', 'epics.json');
        const stored = fs.existsSync(file) ? fs.readFileSync(file) : null;
        fs.writeFileSync(file, '{ broken');
        const { status, body } = await send('GET', '/api/demo/read?parts=tasks,epics');
        if (stored) fs.writeFileSync(file, stored); else fs.rmSync(file);
        assert.strictEqual(status, 200);
        assert.deepStrictEqual(body.failed, ['epics']);
        assert.strictEqual(body.parts.tasks.length, 1);
    });
});
