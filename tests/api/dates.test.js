/**
 * API tests for dates, with the server in UTC (as on Cloudflare) and the person
 * in another zone: what is stored, what a report counts, and what the AI is
 * told. A fake AI provider and a fresh temp data directory; no running server.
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
const MOMENT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
/** The two zones furthest apart: it is never the same day in both. */
const ZONES = ['Pacific/Kiritimati', 'Pacific/Pago_Pago'];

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

describe('dates on a server in another time zone', () => {
    let dataDir, child, base, provider;
    /** What the AI was sent last, and the tool calls it answers with. */
    let asked, toolCalls;

    before(async () => {
        dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tracker-dates-'));
        provider = http.createServer((req, res) => {
            let text = '';
            req.on('data', chunk => { text += chunk; });
            req.on('end', () => {
                asked = text;
                res.setHeader('Content-Type', 'application/json');
                res.end(JSON.stringify({ choices: [{ message: {
                    role: 'assistant',
                    content: 'Done.',
                    tool_calls: toolCalls(JSON.parse(text)).map(([name, args], i) => (
                        { id: `c${i}`, type: 'function', function: { name, arguments: JSON.stringify(args) } }
                    ))
                } }] }));
            });
        });
        await new Promise(resolve => provider.listen(0, '127.0.0.1', resolve));

        const port = await freePort();
        base = `http://127.0.0.1:${port}`;
        child = spawn(process.execPath, [SERVER], {
            env: { ...process.env, TZ: 'UTC', DATA_DIR: dataDir, PORT: String(port), RATE_LIMIT_DISABLED: '1' },
            stdio: 'ignore'
        });
        for (let attempt = 0; ; attempt++) {
            try { await fetch(`${base}/api/install`); break; } catch (err) {
                if (attempt > 100) throw err;
                await new Promise(resolve => setTimeout(resolve, 50));
            }
        }
        await send('POST', '/api/install', { profileName: 'Demo', storage: 'json' });
        await send('POST', '/api/ai/config/entries', {
            name: 'Fake', provider: 'custom', model: 'm', baseUrl: `http://127.0.0.1:${provider.address().port}/v1`
        });
    });
    after(async () => {
        child.kill();
        await new Promise(resolve => child.once('exit', resolve));
        provider.closeAllConnections();
        provider.close();
        fs.rmSync(dataDir, { recursive: true, force: true });
    });

    /** Sends a request and returns the JSON answer; a failed one fails the test. */
    async function send(method, url, body) {
        const res = await fetch(base + url, {
            method, headers: { 'Content-Type': 'application/json' }, body: body && JSON.stringify(body)
        });
        const answer = await res.json();
        assert.ok(res.ok, `${method} ${url}: ${res.status} ${JSON.stringify(answer)}`);
        return answer;
    }
    const board = (method, url, body) => send(method, `/api/demo${url}`, body);
    const move = (id, newStatus) => board('POST', `/tasks/${id}/move`, { newStatus, newPosition: 0 });
    const taskById = async (id) => (await board('GET', '/tasks')).find(t => t.id === id);
    const completed = async () => (await board('POST', '/reports/generate', {})).activity.completed.map(t => t.title);
    const today = (zone) => new Intl.DateTimeFormat('sv-SE', { timeZone: zone }).format(new Date());

    it('logs moments, not days', async () => {
        const { id } = await board('POST', '/tasks', { title: 'Logged' });
        await move(id, 'inprogress');
        const { log } = await taskById(id);
        assert.ok(log.length > 0);
        for (const entry of log) assert.match(entry.date, MOMENT);
    });

    it('dates a task when it enters a done column, and only then', async () => {
        const { id } = await board('POST', '/tasks', { title: 'Dated' });
        assert.strictEqual((await taskById(id)).completedDate, undefined);
        await move(id, 'done');
        const { completedDate } = await taskById(id);
        assert.match(completedDate, MOMENT);
        await move(id, 'done');
        assert.strictEqual((await taskById(id)).completedDate, completedDate, 'moved within the column');
        await move(id, 'todo');
        assert.strictEqual((await taskById(id)).completedDate, undefined, 'back to open');
    });

    it('reports finished work once, also when it is archived later or was finished by an older version', async () => {
        const file = path.join(dataDir, 'demo', 'tasks.json');
        const now = await board('POST', '/tasks', { title: 'Finished now' });
        await move(now.id, 'done');
        // Up to 2.70: no completedDate, and a bare UTC day in the log
        const tasks = JSON.parse(fs.readFileSync(file, 'utf8'));
        const day = (ago) => new Date(Date.now() - ago * 86400000).toISOString().slice(0, 10);
        const old = (id, ago) => ({
            ...tasks.find(t => t.id === now.id), id, title: id, completedDate: undefined,
            log: [{ date: day(ago), action: 'Moved' }]
        });
        fs.writeFileSync(file, JSON.stringify([...tasks, old('two days ago', 2), old('a month ago', 30)]));

        assert.deepStrictEqual((await completed()).sort(), ['Finished now', 'two days ago']);
        await board('POST', '/tasks/archive', { columnId: 'done' });
        assert.deepStrictEqual(await completed(), []);
        const archived = await board('GET', '/archived');
        assert.strictEqual(archived.find(t => t.id === 'two days ago').completedDate, day(2));
    });

    it('does not report a restored task as completed, until it is finished again', async () => {
        const { id } = await board('POST', '/tasks', { title: 'Came back' });
        await move(id, 'done');
        await board('POST', '/tasks/archive', { columnId: 'done' });
        await board('POST', `/archived/${id}/restore`);
        const task = await taskById(id);
        assert.strictEqual(task.completedDate, undefined);
        assert.strictEqual(task.archivedDate, undefined);
        assert.deepStrictEqual(await completed(), []);
        await move(id, 'done');
        assert.deepStrictEqual(await completed(), ['Came back']);
    });

    it('tells the AI the reader\'s day, and reads its deadline in the reader\'s zone', async () => {
        toolCalls = ({ tools }) => [[tools[0].function.name, { deadline: '2026-03-20T17:00' }]];
        for (const [timeZone, want] of [
            [ZONES[0], '2026-03-20T03:00:00.000Z'], [ZONES[1], '2026-03-21T04:00:00.000Z'],
            ['nonsense', '2026-03-20T17:00:00.000Z'], [undefined, '2026-03-20T17:00:00.000Z']
        ]) {
            const { id } = await board('POST', '/capture', { text: 'a note' });
            const { classified, task } = await board('POST', `/tasks/${id}/classify`, { timeZone });
            assert.strictEqual(classified, true);
            assert.strictEqual(task.deadline, want, String(timeZone));
            assert.match(asked, new RegExp(`Today is ${today(ZONES.includes(timeZone) ? timeZone : 'UTC')}`));
        }
    });

    it('files a captured note that has no log', async () => {
        const file = path.join(dataDir, 'demo', 'tasks.json');
        const { id } = await board('POST', '/capture', { text: 'imported' });
        const tasks = JSON.parse(fs.readFileSync(file, 'utf8'));
        delete tasks.find(t => t.id === id).log;
        fs.writeFileSync(file, JSON.stringify(tasks));
        toolCalls = ({ tools }) => [[tools[0].function.name, { columnId: 'inprogress' }]];
        const { classified, task } = await board('POST', `/tasks/${id}/classify`, {});
        assert.strictEqual(classified, true);
        assert.strictEqual(task.status, 'inprogress');
        assert.match(task.log[0].action, /^Filed into 'In Progress'/);
    });

    it('does the same for the assistant\'s staged tasks and proposals', async () => {
        const { id } = await board('POST', '/tasks', { title: 'Needs a date' });
        toolCalls = () => [
            ['propose_tasks', { tasks: [{ title: 'Staged', deadline: '2026-03-20' }] }],
            ['propose_changes', { changes: [
                { kind: 'update', taskId: id, deadline: '2026-03-20', reason: 'due' },
                { kind: 'move', taskId: id, newStatus: 'done', reason: 'finished' }
            ] }]
        ];
        await board('POST', '/ai/chat', { messages: [{ role: 'user', content: 'plan' }], timeZone: ZONES[0] });
        assert.match(asked, new RegExp(`Today is ${today(ZONES[0])}`));
        const [staged] = await board('GET', '/ai/staged');
        assert.strictEqual(staged.deadline, '2026-03-20T09:59:00.000Z');
        const [update, finish] = await board('GET', '/ai/proposals');
        assert.strictEqual(update.payload.deadline, '2026-03-20T09:59:00.000Z');
        await board('POST', `/ai/proposals/${finish.id}/apply`);
        assert.match((await taskById(id)).completedDate, MOMENT);
    });

    it('does not report a task as completed when it was archived unfinished', async () => {
        const waiting = await board('POST', '/tasks', { title: 'Never answered', status: 'wait' });
        await board('POST', '/tasks/archive', { columnId: 'wait' });
        const dropped = await board('POST', '/tasks', { title: 'Dropped' });
        toolCalls = () => [['propose_changes', { changes: [{ kind: 'delete', taskId: dropped.id, reason: 'stale' }] }]];
        await board('POST', '/ai/chat', { messages: [{ role: 'user', content: 'clean up' }] });
        const [drop] = await board('GET', '/ai/proposals');
        await board('POST', `/ai/proposals/${drop.id}/apply`);

        const archived = await board('GET', '/archived');
        for (const { id } of [waiting, dropped]) assert.strictEqual(archived.find(t => t.id === id).completedDate, null);
        const titles = await completed();
        assert.ok(!titles.includes('Never answered') && !titles.includes('Dropped'), titles.join());
    });

    it('gives the summary the description of a task that needs attention', async () => {
        await board('POST', '/tasks', { title: 'Overdue one', description: 'ring the plumber', deadline: '2020-01-01T10:00:00.000Z' });
        const report = await board('POST', '/reports/generate', {});
        const listed = report.activity.attention.find(t => t.title === 'Overdue one');
        assert.ok(listed && !('description' in listed), 'the report itself does not repeat it');
        toolCalls = () => [['write_report_summary', { tldr: 'Fine.', silos: [], attention: [] }]];
        await board('POST', `/reports/${report.id}/summarise`, {});
        const candidates = asked.slice(asked.indexOf('candidates for attention'));
        assert.match(candidates, /Overdue one — ring the plumber/);
    });
});
