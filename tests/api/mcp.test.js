/**
 * API tests for the MCP program: a real server on a fresh temp data directory
 * and the real mcp.js as a child process. No running server needed.
 */

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const net = require('node:net');
const path = require('node:path');
const readline = require('node:readline');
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

/** Starts and installs a server on a fresh data directory. */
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
    const send = async (method, urlPath, body) => {
        const res = await fetch(`${base}${urlPath}`, {
            method,
            headers: { 'Content-Type': 'application/json' },
            body: body === undefined ? undefined : JSON.stringify(body)
        });
        return { status: res.status, body: await res.json().catch(() => null) };
    };
    assert.strictEqual((await send('POST', '/api/install', { profileName: 'Work', storage: 'json' })).status, 201);
    const stop = async () => {
        child.kill();
        await new Promise(resolve => child.once('exit', resolve));
        fs.rmSync(dataDir, { recursive: true, force: true });
    };
    return { base, send, stop };
}

/** Runs mcp.js against a board and speaks to it. */
function startMcp(base) {
    const child = spawn(process.execPath, [path.join(ROOT, 'mcp.js')], {
        env: { ...process.env, VANILLA_BOARD_URL: base },
        stdio: ['pipe', 'pipe', 'inherit']
    });
    const waiting = new Map();
    const unasked = [];
    readline.createInterface({ input: child.stdout }).on('line', (line) => {
        const reply = JSON.parse(line);   // stdout carries only protocol messages
        const done = waiting.get(reply.id);
        if (done) done(reply); else unasked.push(reply);
    });
    let id = 0;
    const write = (line) => child.stdin.write(`${line}\n`);
    const request = (method, params) => new Promise((resolve) => {
        waiting.set(++id, resolve);
        write(JSON.stringify({ jsonrpc: '2.0', id, method, params }));
    });
    const call = async (name, args) => {
        const reply = await request('tools/call', { name, arguments: args });
        assert.ok(reply.result, JSON.stringify(reply.error));
        return { text: reply.result.content[0].text, isError: reply.result.isError };
    };
    /** A call that must work; parses JSON answers. */
    const ok = async (name, args) => {
        const result = await call(name, args);
        assert.strictEqual(result.isError, false, `${name}: ${result.text}`);
        return /^[{[]/.test(result.text) ? JSON.parse(result.text) : result.text;
    };
    const close = () => new Promise((resolve) => {
        child.once('close', resolve);   // after stdout has been read to the end
        child.stdin.end();
    });
    return { child, write, request, call, ok, close, unasked };
}

describe('mcp.js against a running board', () => {
    let board;
    let mcp;

    const level = async (access) => assert.strictEqual((await board.send('PUT', '/api/mcp', { access })).status, 200);
    const documents = async () => (await board.send('GET', '/api/backup')).body.documents;
    const copies = async () => (await board.send('GET', '/api/backup/safety-copies')).body.length;
    const listed = async () => (await mcp.request('tools/list')).result.tools.map(t => t.name);
    const tasks = async () => (await board.send('GET', '/api/work/tasks')).body;

    before(async () => {
        board = await startServer();
        mcp = startMcp(board.base);
        const hello = await mcp.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
        assert.strictEqual(hello.result.serverInfo.name, 'vanilla-board');
        mcp.write('{"jsonrpc":"2.0","method":"notifications/initialized"}');
    });

    after(async () => {
        await mcp?.close();
        await board?.stop();
    });

    /** A valid call of every tool, so a refusal can only come from the level. */
    const EVERY = {
        get_overview: {}, search_tasks: {}, get_task: { id: 'seed' }, get_notes: {}, list_reports: {}, get_report: { id: 'x' },
        create_tasks: { tasks: [{ title: 'no' }] }, update_task: { id: 'seed', title: 'no' }, move_task: { id: 'seed', column: 'Done' },
        restore_archived_task: { id: 'x' }, write_notes: { mode: 'replace', content: 'no' }, create_report: {},
        update_report: { id: 'x', title: 'no' },
        save_column: { name: 'no' }, reorder_columns: { columns: ['Done', 'Wait', 'In Progress', 'To Do'] },
        save_category: { name: 'no' }, save_epic: { name: 'no' }, save_profile: { name: 'no' }, delete_task: { id: 'seed' },
        delete_report: { id: 'x' }, archive_column: { column: 'To Do' }, delete_column: { id: 'Wait' },
        delete_category: { id: 2 }, delete_epic: { id: 'x' }, delete_profile: { id: 'x' },
        restore_safety_copy: { name: 'x' }, list_safety_copies: {}
    };

    async function refusesAll(names) {
        const before = await documents();
        const made = await copies();
        for (const name of names) {
            const result = await mcp.call(name, EVERY[name]);
            assert.strictEqual(result.isError, true, name);
            assert.match(result.text, /turned off|needs the access level/, name);
        }
        assert.deepStrictEqual(await documents(), before);
        assert.strictEqual(await copies(), made);
    }

    it('starts at daily and lists every tool only at full', async () => {
        assert.strictEqual((await board.send('GET', '/api/mcp')).body.access, 'daily');
        assert.strictEqual((await listed()).length, 13);
        await level('full');
        assert.deepStrictEqual((await listed()).sort(), Object.keys(EVERY).sort());
    });

    it('off refuses all, read and daily refuse what is above them, and nothing changes', async () => {
        await board.send('POST', '/api/work/tasks', { title: 'Seed' });
        await level('off');
        assert.deepStrictEqual(await listed(), []);
        await refusesAll(Object.keys(EVERY));
        await level('read');
        const readable = await listed();
        assert.strictEqual(readable.length, 6);
        await refusesAll(Object.keys(EVERY).filter(n => !readable.includes(n)));
        await level('daily');
        const daily = await listed();
        assert.strictEqual(daily.length, 13);
        await refusesAll(Object.keys(EVERY).filter(n => !daily.includes(n)));
    });

    it('reads at read level', async () => {
        await level('read');
        const overview = await mcp.ok('get_overview', {});
        assert.strictEqual(overview.profile, 'Work');
        assert.ok(overview.columns.some(c => c.backlog));
        const found = await mcp.ok('search_tasks', { text: 'seed' });
        assert.strictEqual(found.total, 1);
        assert.strictEqual((await mcp.ok('get_task', { id: found.tasks[0].id })).title, 'Seed');
        assert.strictEqual((await mcp.ok('get_notes', {})).notes, '');
        const { reports } = await mcp.ok('list_reports', {});
        assert.deepStrictEqual(reports, []);
        assert.strictEqual((await mcp.call('get_report', { id: 'x' })).isError, true);
    });

    it('does the daily work at daily level', async () => {
        await level('daily');
        const { created } = await mcp.ok('create_tasks', {
            tasks: [
                { title: 'First', description: 'Some words', priority: true, category: 'development', deadline: '2020-01-02', points: 3 },
                { title: 'Later', column: 'Backlog' }
            ]
        });
        assert.strictEqual(created[0].column, 'To Do');
        assert.strictEqual(created[0].overdue, true);
        assert.strictEqual(created[0].deadline, '2020-01-02');
        assert.strictEqual(created[1].column, 'Backlog');
        const id = created[0].id;

        const { updated } = await mcp.ok('update_task', { id, title: 'First!', deadline: null, snooze_until: '2999-01-01' });
        assert.strictEqual(updated.title, 'First!');
        assert.strictEqual(updated.deadline, undefined);
        assert.strictEqual(updated.snoozed_until, '2999-01-01');
        assert.strictEqual((await mcp.ok('search_tasks', { snoozed: true })).total, 1);

        const { moved } = await mcp.ok('move_task', { id, column: 'done', position: 0 });
        assert.strictEqual(moved.column, 'Done');

        await mcp.ok('write_notes', { mode: 'append', content: 'one' });
        await mcp.ok('write_notes', { mode: 'append', content: 'two' });
        assert.strictEqual((await mcp.ok('get_notes', {})).notes, 'one\ntwo');
        const made = await copies();
        assert.match(await mcp.ok('write_notes', { mode: 'replace', content: 'three' }), /Safety copy made first/);
        assert.strictEqual(await copies(), made + 1);

        const report = await mcp.ok('create_report', { title: 'My week' });
        assert.strictEqual(report.title, 'My week');
        await mcp.ok('update_report', { id: report.id, title: 'Renamed' });
        assert.strictEqual((await mcp.ok('get_report', { id: report.id })).title, 'Renamed');

        await board.send('POST', '/api/work/tasks/archive', { columnId: 'done' });
        assert.strictEqual((await mcp.ok('search_tasks', { archived: true })).total, 1);
        const { restored } = await mcp.ok('restore_archived_task', { id });
        assert.strictEqual(restored.column, 'To Do');
    });

    it('configures, deletes and restores at full level', async () => {
        await level('full');

        const column = (await mcp.ok('save_column', { name: 'Review', has_archive: true })).saved;
        assert.strictEqual(column.hasArchive, true);
        await mcp.ok('save_column', { id: 'review', name: 'Check' });
        const order = await mcp.ok('reorder_columns', { columns: ['Check', 'To Do', 'Wait', 'In Progress', 'Done'] });
        assert.deepStrictEqual(order.columns.slice(0, 2), ['Check', 'To Do']);

        const category = (await mcp.ok('save_category', { name: 'Errand' })).saved;
        await mcp.ok('save_category', { id: category.id, icon: 'star' });
        const epic = (await mcp.ok('save_epic', { name: 'Launch', stakeholder: 'Sam' })).saved;
        assert.strictEqual(epic.color, 'Ruby Red');
        await mcp.ok('save_epic', { id: 'launch', color: 'jade' });
        const profile = (await mcp.ok('save_profile', { name: 'Home' })).saved;
        assert.strictEqual(profile.letters, 'HO');
        await mcp.ok('save_profile', { id: 'Home', letters: 'hm' });
        assert.match((await mcp.call('get_notes', {})).text, /Say which profile/);

        const risky = async (name, args) => {
            const made = await copies();
            const text = await mcp.ok(name, args);
            assert.match(text, /Safety copy made first: \S+/, name);
            assert.ok(await copies() > made, name);
            return text;
        };

        const { created } = await mcp.ok('create_tasks', { profile: 'Work', tasks: [{ title: 'Doomed', column: 'Check', epic: 'Launch', category: 'Errand' }] });
        const gone = await risky('delete_task', { profile: 'Work', id: created[0].id });
        assert.ok(!(await tasks()).some(t => t.title === 'Doomed'));

        await mcp.ok('create_tasks', { profile: 'Work', tasks: [{ title: 'Filed', column: 'Check' }] });
        await risky('archive_column', { profile: 'Work', column: 'Check' });
        assert.ok(!(await tasks()).some(t => t.title === 'Filed'));
        await risky('delete_column', { profile: 'Work', id: 'Check' });
        await risky('delete_category', { profile: 'Work', id: 'Errand' });
        await risky('delete_epic', { profile: 'Work', id: 'Launch' });
        const { reports } = await mcp.ok('list_reports', { profile: 'Work' });
        await risky('delete_report', { profile: 'Work', id: reports[0].id });
        await risky('delete_profile', { id: 'Home' });

        // The copy named by delete_task still holds that task.
        const name = /Safety copy made first: (\S+)/.exec(gone)[1];
        const { copies: list } = await mcp.ok('list_safety_copies', {});
        assert.ok(list.some(c => c.name === name));
        await risky('restore_safety_copy', { name });
        assert.ok((await tasks()).some(t => t.title === 'Doomed'));
        assert.strictEqual((await board.send('GET', '/api/mcp')).body.access, 'full', 'a restore keeps the access level');
    });

    it('restores the oldest copy even when making another pushes it out', async () => {
        const first = (await board.send('POST', '/api/backup/safety-copy', {})).body.name;
        await mcp.ok('create_tasks', { profile: 'Work', tasks: [{ title: 'Made after the copy' }] });
        const second = (await board.send('POST', '/api/backup/safety-copy', {})).body.name;
        for (let i = 0; i < 19; i++) await board.send('POST', '/api/backup/safety-copy', {});
        assert.notStrictEqual(first, second);
        const result = await mcp.call('restore_safety_copy', { name: second });
        assert.strictEqual(result.isError, false, result.text);
        assert.match(result.text, /Safety copy made first: \S+Z$/);
        assert.ok((await tasks()).some(t => t.title === 'Made after the copy'));
    });

    it('answers bad input and keeps going', async () => {
        mcp.write('{not json');
        mcp.write('');
        const unknown = await mcp.request('resources/list');
        assert.strictEqual(unknown.error.code, -32601);
        assert.strictEqual(mcp.unasked.at(-1).error.code, -32700);
        assert.strictEqual((await mcp.request('ping')).result !== undefined, true);
        assert.strictEqual((await mcp.call('get_notes', { nope: 1 })).isError, true);
    });

    it('drops a call cancelled while it waited, and goes on with the next', async () => {
        const add = (id, title) => JSON.stringify({
            jsonrpc: '2.0', id, method: 'tools/call',
            params: { name: 'create_tasks', arguments: { profile: 'Work', tasks: [{ title }] } }
        });
        const cancel = (requestId) => JSON.stringify({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId } });
        const seen = mcp.unasked.length;
        mcp.write([add('a', 'Before the stop'), add('b', 'Stopped'), cancel('b'), cancel('unknown')].join('\n'));
        assert.strictEqual((await mcp.call('get_overview', {})).isError, false);
        assert.deepStrictEqual(mcp.unasked.slice(seen).map(reply => reply.id), ['a']);
        const titles = (await tasks()).map(t => t.title);
        assert.ok(titles.includes('Before the stop'));
        assert.ok(!titles.includes('Stopped'));
    });

    it('finishes the calls in progress when stdin closes', async () => {
        const other = startMcp(board.base);
        const answers = [other.call('get_overview', {}), other.call('create_tasks', { profile: 'Work', tasks: [{ title: 'Last words' }] })];
        const code = await other.close();
        assert.strictEqual(code, 0);
        for (const answer of await Promise.all(answers)) assert.strictEqual(answer.isError, false, answer.text);
        assert.ok((await tasks()).some(t => t.title === 'Last words'));
    });

    it('says so when the board is not running', async () => {
        const other = startMcp(`http://127.0.0.1:${await freePort()}`);
        const result = await other.call('get_overview', {});
        assert.strictEqual(result.isError, true);
        assert.match(result.text, /not running, start it with node server\.js/);
        assert.match((await other.request('tools/list')).error.message, /not running/);
        await other.close();
    });
});
