/**
 * API tests for saves made from an old copy: a request names the values it
 * started from (`base`) and is refused when someone wrote in between.
 * A server on a fresh temp data directory. No running server needed.
 */

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const net = require('node:net');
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

describe('saves from an old copy', () => {
    let dataDir, child, base, provider;
    /** What the fake AI provider does before it answers; returns its tool calls. */
    let respond;

    /** @returns {Promise<{status: number, body: *}>} */
    const send = async (method, url, body) => {
        const res = await fetch(base + url, {
            method, headers: { 'Content-Type': 'application/json' }, body: body && JSON.stringify(body)
        });
        return { status: res.status, body: await res.json() };
    };
    const newTask = async (fields) =>
        (await send('POST', '/api/demo/tasks', { title: 'Paint', category: 1, status: 'todo', ...fields })).body;
    const readTask = async (id) =>
        (await send('GET', '/api/demo/tasks')).body.find(t => t.id === id);

    before(async () => {
        dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tracker-stale-'));
        provider = http.createServer((req, res) => {
            req.resume();
            req.on('end', async () => {
                const calls = await respond();
                res.end(JSON.stringify({ choices: [{ message: { content: 'Here.', tool_calls: calls }, finish_reason: 'stop' }] }));
            });
        });
        await new Promise(resolve => provider.listen(0, '127.0.0.1', resolve));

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
        const added = await send('POST', '/api/ai/config/entries', {
            name: 'Fake', provider: 'custom', model: 'm', baseUrl: `http://127.0.0.1:${provider.address().port}/v1`
        });
        assert.strictEqual(added.status, 200);
    });
    after(async () => {
        child.kill();
        await new Promise(resolve => child.once('exit', resolve));
        provider.closeAllConnections();
        provider.close();
        fs.rmSync(dataDir, { recursive: true, force: true });
    });

    describe('tasks', () => {
        it('keeps both edits when they touch different fields', async () => {
            const task = await newTask({ description: 'old' });
            await send('PUT', `/api/demo/tasks/${task.id}`, { description: 'from tab A', base: { description: 'old' } });
            const second = await send('PUT', `/api/demo/tasks/${task.id}`, { title: 'From tab B', base: { title: 'Paint' } });
            assert.strictEqual(second.status, 200);
            const stored = await readTask(task.id);
            assert.strictEqual(stored.title, 'From tab B');
            assert.strictEqual(stored.description, 'from tab A');
            assert.ok(!('base' in stored));
        });

        it('refuses the same field and says what it holds now', async () => {
            const task = await newTask({ description: 'old' });
            await send('PUT', `/api/demo/tasks/${task.id}`, { description: 'from tab A' });
            const second = await send('PUT', `/api/demo/tasks/${task.id}`,
                { title: 'New', description: 'from tab B', base: { title: 'Paint', description: 'old' } });
            assert.strictEqual(second.status, 409);
            assert.deepStrictEqual(second.body.conflicts, ['description']);
            assert.strictEqual(second.body.task.description, 'from tab A');
            const stored = await readTask(task.id);
            assert.strictEqual(stored.title, 'Paint');          // nothing of a refused save is written
            assert.strictEqual(stored.description, 'from tab A');

            const again = await send('PUT', `/api/demo/tasks/${task.id}`,
                { description: 'from tab B', base: { description: second.body.task.description } });
            assert.strictEqual(again.status, 200);
        });

        it('takes a repeat of a save that already arrived', async () => {
            const task = await newTask({});
            const save = { title: 'Twice', base: { title: 'Paint' } };
            assert.strictEqual((await send('PUT', `/api/demo/tasks/${task.id}`, save)).status, 200);
            assert.strictEqual((await send('PUT', `/api/demo/tasks/${task.id}`, save)).status, 200);
        });

        it('writes as before without a base', async () => {
            const task = await newTask({});
            await send('PUT', `/api/demo/tasks/${task.id}`, { title: 'One' });
            assert.strictEqual((await send('PUT', `/api/demo/tasks/${task.id}`, { title: 'Two' })).status, 200);
            assert.strictEqual((await readTask(task.id)).title, 'Two');
        });
    });

    describe('notes', () => {
        const save = (body) => send('POST', '/api/demo/notes', body);

        it('refuses a save from an old copy and gives the stored text', async () => {
            await save({ content: 'one' });
            await save({ content: 'one, two', base: 'one' });
            const old = await save({ content: 'one, three', base: 'one' });
            assert.strictEqual(old.status, 409);
            assert.strictEqual(old.body.content, 'one, two');
            assert.strictEqual((await send('GET', '/api/demo/notes')).body.content, 'one, two');
        });

        it('takes the same text again, and any text without a base', async () => {
            await save({ content: 'one' });
            await save({ content: 'two', base: 'one' });
            assert.strictEqual((await save({ content: 'two', base: 'one' })).status, 200);
            assert.strictEqual((await save({ content: 'three' })).status, 200);
        });
    });

    describe('AI proposals', () => {
        /** Has the model propose a description, with `during` run while it is thinking. */
        const propose = async (task, during = async () => {}) => {
            respond = async () => {
                await during();
                return [{ index: 0, id: 'c1', type: 'function', function: {
                    name: 'propose_changes',
                    arguments: JSON.stringify({ changes: [{ kind: 'update', taskId: task.id, description: 'By the model', reason: 'r' }] })
                } }];
            };
            await send('POST', '/api/demo/ai/chat', { messages: [{ role: 'user', content: 'go' }] });
            const { body } = await send('GET', '/api/demo/ai/proposals');
            return (body.proposals || body).find(p => p.taskId === task.id);
        };
        const apply = (proposal) => send('POST', `/api/demo/ai/proposals/${proposal.id}/apply`);

        it('applies when the task is as it was', async () => {
            const task = await newTask({ description: 'old' });
            assert.strictEqual((await apply(await propose(task))).status, 200);
            assert.strictEqual((await readTask(task.id)).description, 'By the model');
        });

        it('never overwrites what was written after it was proposed', async () => {
            const task = await newTask({ description: 'old' });
            const proposal = await propose(task);
            await send('PUT', `/api/demo/tasks/${task.id}`, { description: 'By hand' });
            assert.strictEqual((await apply(proposal)).status, 409);
            assert.strictEqual((await readTask(task.id)).description, 'By hand');
        });

        it('counts an edit made while the model was thinking', async () => {
            const task = await newTask({ description: 'old' });
            const proposal = await propose(task, () => send('PUT', `/api/demo/tasks/${task.id}`, { description: 'By hand' }));
            assert.strictEqual((await apply(proposal)).status, 409);
            assert.strictEqual((await readTask(task.id)).description, 'By hand');
        });

        it('still applies one stored before proposals had a base', async () => {
            const task = await newTask({ description: 'old' });
            const file = path.join(dataDir, 'demo', 'ai-proposals.json');
            const stored = { id: 'old1', kind: 'update', taskId: task.id, payload: { description: 'By the model' }, reason: '', createdAt: new Date().toISOString() };
            fs.writeFileSync(file, JSON.stringify([stored]));
            assert.strictEqual((await apply(stored)).status, 200);
        });
    });
});
