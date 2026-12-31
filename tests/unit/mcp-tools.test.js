/**
 * Unit tests for lib/mcp-tools.js — a fake board API, no server.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert');

const { createTools, ToolError } = require('../../lib/mcp-tools');

const NOW = new Date(2026, 5, 15, 12, 0);
const iso = (day, hour = 23) => new Date(2026, 5, day, hour, 59).toISOString();

const COLUMNS = [
    { id: 'backlog', name: 'Backlog', order: 0, isBacklog: true },
    { id: 'todo', name: 'To Do', order: 1, isBacklog: false },
    { id: 'done', name: 'Done', order: 2, isBacklog: false, hasArchive: true }
];

/** A board that records every call. `over` replaces single answers. */
function fakeBoard({ access = 'full', over = {} } = {}) {
    const calls = [];
    const data = {
        'GET /api/mcp': { access },
        'GET /api/profiles': [{ id: 'p1', name: 'Work', alias: 'work', letters: 'WK', color: '#54A0FF', isDefault: true }],
        'GET /api/work/columns': COLUMNS,
        'GET /api/work/categories': [{ id: 1, name: 'Non categorized', icon: 'inbox' }, { id: 2, name: 'Dev', icon: 'star' }],
        'GET /api/work/epics': [{ id: 'e1', name: 'Launch', color: '#E74C3C' }, { id: 'e2', name: 'launch', color: '#FF6F61' }],
        'GET /api/work/tasks': [
            { id: 't1', title: 'Late', status: 'todo', position: 0, category: 2, deadline: iso(14) },
            { id: 't2', title: 'Due today', status: 'todo', position: 1, category: 1, deadline: iso(15) },
            { id: 't3', title: 'Old idea', status: 'backlog', position: 0, category: 1, deadline: iso(1) }
        ],
        'GET /api/work/archived': [],
        'GET /api/work/notes': { content: 'line one' },
        'POST /api/backup/safety-copy': { name: 'COPY-1' },
        'POST /api/work/reports/generate': { id: 'r1', title: 'Week 25', activity: { completed: [] } },
        ...over
    };
    const api = async (method, path, body) => {
        calls.push({ method, path, body });
        const parts = path.match(/^\/api\/work\/read\?parts=(.+)$/)?.[1].split(',');
        if (parts && !data[`GET ${path}`]) return { parts: Object.fromEntries(parts.map(name => [name, data[`GET /api/work/${name}`]])), failed: [] };
        const answer = data[`${method} ${path}`];
        if (answer instanceof Error) throw answer;
        if (typeof answer === 'function') return answer(body);
        if (answer !== undefined) return answer;
        if (method === 'GET') throw new ToolError(`no fake for ${path}`);
        return { success: true };
    };
    const tools = createTools(api, { now: () => NOW });
    const writes = () => calls.filter(c => c.method !== 'GET');
    return { tools, calls, writes };
}

const names = async (tools) => (await tools.list()).map(t => t.name);

describe('access levels', () => {
    const READ = ['get_overview', 'search_tasks', 'get_task', 'get_notes', 'list_reports', 'get_report'];
    const DAILY = ['create_tasks', 'update_task', 'move_task', 'restore_archived_task', 'write_notes', 'create_report', 'update_report'];
    const FULL = ['save_column', 'reorder_columns', 'save_category', 'save_epic', 'save_profile', 'delete_task', 'delete_report',
        'archive_column', 'delete_column', 'delete_category', 'delete_epic', 'delete_profile', 'restore_safety_copy', 'list_safety_copies'];

    it('lists only what the level allows', async () => {
        assert.deepStrictEqual(await names(fakeBoard({ access: 'off' }).tools), []);
        assert.deepStrictEqual(await names(fakeBoard({ access: 'read' }).tools), READ);
        assert.deepStrictEqual(await names(fakeBoard({ access: 'daily' }).tools), [...READ, ...DAILY]);
        assert.deepStrictEqual(await names(fakeBoard({ access: 'full' }).tools), [...READ, ...DAILY, ...FULL]);
    });

    it('checks again on call, and writes nothing when it refuses', async () => {
        for (const [access, name] of [['off', 'get_overview'], ['read', 'create_tasks'], ['daily', 'delete_task']]) {
            const board = fakeBoard({ access });
            const result = await board.tools.call(name, {});
            assert.strictEqual(result.isError, true, name);
            assert.strictEqual(board.calls.length, 1, 'only the access check');
        }
    });

    it('refuses when the level cannot be read or is unknown', async () => {
        const down = fakeBoard({ over: { 'GET /api/mcp': new ToolError('The board is not running.') } });
        assert.match((await down.tools.call('get_notes', {})).text, /not running/);
        await assert.rejects(down.tools.list(), /not running/);
        const odd = fakeBoard({ access: 'everything' });
        assert.strictEqual((await odd.tools.call('get_notes', {})).isError, true);
    });

    it('annotates read-only and destructive tools', async () => {
        const list = await fakeBoard().tools.list();
        const notes = (name) => list.find(t => t.name === name).annotations;
        assert.strictEqual(notes('search_tasks').readOnlyHint, true);
        assert.strictEqual(notes('list_safety_copies').readOnlyHint, true);
        assert.strictEqual(notes('create_tasks').readOnlyHint, false);
        assert.strictEqual(notes('delete_task').destructiveHint, true);
        assert.strictEqual(notes('move_task').destructiveHint, false);
    });
});

describe('arguments', () => {
    const fails = async (name, args, pattern) => {
        const board = fakeBoard();
        const result = await board.tools.call(name, args);
        assert.strictEqual(result.isError, true);
        assert.match(result.text, pattern);
        assert.strictEqual(board.writes().length, 0);
    };

    it('rejects unknown fields, at any depth', async () => {
        await fails('get_notes', { folder: 'x' }, /Unknown field "folder"/);
        await fails('create_tasks', { tasks: [{ title: 'a', colour: 'red' }] }, /Unknown field "tasks\[0\]\.colour"/);
    });

    it('rejects wrong types, missing fields and out of range values', async () => {
        await fails('get_task', {}, /id is required/);
        await fails('update_task', { id: 't1', priority: 'yes' }, /priority must be boolean/);
        await fails('create_tasks', { tasks: [] }, /1 to 20/);
        await fails('create_tasks', { tasks: Array(21).fill({ title: 'a' }) }, /1 to 20/);
        await fails('create_tasks', { tasks: [{ title: '  ' }] }, /must not be empty/);
        await fails('update_task', { id: 't1', points: 4 }, /one of/);
        await fails('update_task', { id: 't1', deadline: '2026-02-30' }, /real date/);
        await fails('update_task', { id: 't1', deadline: 'tomorrow' }, /YYYY-MM-DD/);
    });

    it('resolves names without case, and refuses an ambiguous or unknown one', async () => {
        await fails('update_task', { id: 't1', epic: 'LAUNCH' }, /More than one epic/);
        await fails('update_task', { id: 't1', category: 'Nope' }, /No category "Nope"/);
        const board = fakeBoard({ over: { 'PUT /api/work/tasks/t1': { id: 't1', title: 'Late', status: 'todo' } } });
        const result = await board.tools.call('update_task', { profile: 'WORK', id: 't1', category: 'dev', epic: 'e2' });
        assert.strictEqual(result.isError, false, result.text);
        assert.deepStrictEqual(board.writes()[0].body, { category: 2, epicId: 'e2' });
    });

    it('refuses the id of one column that is the name of another, and says how to name each', async () => {
        const columns = [{ id: 'done', name: 'Review', order: 0, hasArchive: true }, { id: 'done2', name: 'Done', order: 1, hasArchive: true }];
        const over = { 'GET /api/work/columns': columns, 'POST /api/work/tasks/archive': { archivedCount: 1 } };
        const board = fakeBoard({ over });
        const refused = await board.tools.call('move_task', { id: 't1', column: 'done' });
        assert.strictEqual(refused.isError, true);
        assert.match(refused.text, /"Review".*"done2"/);
        assert.strictEqual(board.writes().length, 0);
        for (const [column, id] of [['Review', 'done'], ['done2', 'done2']]) {
            await board.tools.call('move_task', { id: 't1', column });
            assert.strictEqual(board.writes().at(-1).body.newStatus, id);
        }
    });

    it('wants a profile when there are several', async () => {
        const two = [{ id: 'a', name: 'Work', alias: 'work' }, { id: 'b', name: 'Home', alias: 'home' }];
        const board = fakeBoard({ over: { 'GET /api/profiles': two } });
        assert.match((await board.tools.call('get_notes', {})).text, /Say which profile/);
        const overview = JSON.parse((await board.tools.call('get_overview', {})).text);
        assert.strictEqual(overview.profiles.length, 2);
        assert.strictEqual(overview.columns, undefined);
    });

    it('encodes ids in URLs and refuses dot segments', async () => {
        const board = fakeBoard({ over: { 'GET /api/work/tasks': [{ id: 'a/b?c', title: 'x', status: 'todo' }] } });
        await board.tools.call('delete_task', { id: 'a/b?c' });
        assert.strictEqual(board.writes().at(-1).path, '/api/work/tasks/a%2Fb%3Fc');
        const dots = fakeBoard({ over: { 'GET /api/work/tasks': [{ id: '..', title: 'x', status: 'todo' }] } });
        assert.strictEqual((await dots.tools.call('delete_task', { id: '..' })).isError, true);
        assert.ok(!dots.writes().some(c => c.method === 'DELETE'));
    });
});

describe('tools', () => {
    it('counts overdue as the dashboard does: past the deadline, not in the backlog', async () => {
        const board = fakeBoard();
        const found = JSON.parse((await board.tools.call('search_tasks', { overdue: true })).text);
        assert.deepStrictEqual(found.tasks.map(t => t.id), ['t1']);
        const overview = JSON.parse((await board.tools.call('get_overview', {})).text);
        assert.strictEqual(overview.counts.overdue, 1);
        assert.strictEqual(overview.today, '2026-06-15');
    });

    it('does not count finished work as overdue, and gives the history as local days', async () => {
        const log = [{ date: '2026-06-09', action: 'Moved' }, { date: iso(10), action: 'Finished' }];
        const board = fakeBoard({ over: { 'GET /api/work/tasks': [
            { id: 't1', title: 'Sent late', status: 'done', position: 0, category: 1, deadline: iso(14), log }
        ] } });
        const overview = JSON.parse((await board.tools.call('get_overview', {})).text);
        assert.strictEqual(overview.counts.overdue, 0);
        const { history } = JSON.parse((await board.tools.call('get_task', { id: 't1' })).text);
        assert.deepStrictEqual(history.map(entry => entry.date), ['2026-06-09', '2026-06-10']);
    });

    it('limits a search and still says the total', async () => {
        const found = JSON.parse((await fakeBoard().tools.call('search_tasks', { limit: 1 })).text);
        assert.strictEqual(found.total, 3);
        assert.strictEqual(found.tasks.length, 1);
    });

    it('puts a new task in the first column that is not the backlog, on the right day', async () => {
        const board = fakeBoard({ over: { 'POST /api/work/tasks': (body) => ({ id: 'n', ...body }) } });
        const result = await board.tools.call('create_tasks', { tasks: [{ title: 'a', deadline: '2026-06-20' }] });
        assert.strictEqual(result.isError, false, result.text);
        const { body } = board.writes()[0];
        assert.strictEqual(body.status, 'todo');
        assert.strictEqual(new Date(body.deadline).getDate(), 20);
        assert.match(result.text, /"deadline":"2026-06-20"/);
    });

    it('creates nothing when a later name is wrong', async () => {
        const board = fakeBoard();
        await board.tools.call('create_tasks', { tasks: [{ title: 'a' }, { title: 'b', column: 'Nowhere' }] });
        assert.strictEqual(board.writes().length, 0);
    });

    it('says which tasks were made when one fails half-way', async () => {
        let n = 0;
        const board = fakeBoard({
            over: {
                'POST /api/work/tasks': (body) => {
                    if (++n === 2) throw new ToolError('The board has had too many requests.', 429);
                    return { id: `n${n}`, ...body };
                }
            }
        });
        const result = await board.tools.call('create_tasks', { tasks: [{ title: 'one' }, { title: 'two' }, { title: 'three' }] });
        assert.strictEqual(result.isError, true);
        assert.match(result.text, /Task 2 of 3, "two"/);
        assert.match(result.text, /"one" \(n1\)/);
        assert.match(result.text, /not created/);
        assert.strictEqual(n, 2);
    });

    it('makes a safety copy before a risky call and names it', async () => {
        const board = fakeBoard();
        const result = await board.tools.call('delete_task', { id: 't1' });
        assert.deepStrictEqual(board.writes().map(c => `${c.method} ${c.path}`),
            ['POST /api/backup/safety-copy', 'DELETE /api/work/tasks/t1']);
        assert.match(result.text, /COPY-1/);
    });

    it('does nothing when the safety copy fails', async () => {
        const board = fakeBoard({ over: { 'POST /api/backup/safety-copy': new ToolError('disk full') } });
        const result = await board.tools.call('write_notes', { mode: 'replace', content: 'x' });
        assert.strictEqual(result.isError, true);
        assert.match(result.text, /nothing was changed/);
        assert.strictEqual(board.writes().length, 1);
    });

    it('names the copy when the risky call itself fails', async () => {
        const board = fakeBoard({ over: { 'DELETE /api/work/tasks/t1': new ToolError('boom') } });
        assert.match((await board.tools.call('delete_task', { id: 't1' })).text, /boom.*COPY-1/);
    });

    it('appends notes without a copy', async () => {
        const board = fakeBoard();
        await board.tools.call('write_notes', { mode: 'append', content: 'line two' });
        assert.deepStrictEqual(board.writes(), [{ method: 'POST', path: '/api/work/notes', body: { content: 'line one\nline two', base: 'line one' } }]);
    });

    it('reads the notes again when someone typed in between, once', async () => {
        const notes = ['line one', 'line one, typed on', 'typed on again'];
        const board = (saves) => fakeBoard({
            over: {
                'GET /api/work/notes': () => ({ content: notes.shift() }),
                'POST /api/work/notes': () => {
                    if (saves.shift() === 409) throw new ToolError('The notes were changed somewhere else', 409);
                    return { success: true };
                }
            }
        });
        const good = board([409, 200]);
        assert.ok(!(await good.tools.call('write_notes', { mode: 'append', content: 'mine' })).isError);
        assert.deepStrictEqual(good.writes().map(c => c.body.content), ['line one\nmine', 'line one, typed on\nmine']);

        notes.push('a', 'b', 'c');
        const busy = board([409, 409, 200]);
        assert.strictEqual((await busy.tools.call('write_notes', { mode: 'append', content: 'mine' })).isError, true);
        assert.strictEqual(busy.writes().length, 2);
    });

    it('reads the board in two requests, and says so when a part cannot be read', async () => {
        const board = fakeBoard();
        await board.tools.call('get_overview', {});
        assert.deepStrictEqual(board.calls.map(c => c.path), ['/api/mcp', '/api/profiles', '/api/profiles',
            '/api/work/read?parts=columns,categories,epics,tasks,archived']);
        const broken = fakeBoard({ over: {
            'GET /api/work/read?parts=columns,categories,epics,notes': { parts: {}, failed: ['notes'] }
        } });
        assert.match((await broken.tools.call('get_notes', {})).text, /could not read: notes/);
    });

    it('gives a report without the board in it, unless asked', async () => {
        const task = { id: 't1', title: 'Late', description: 'long words', epicName: 'Launch' };
        const report = {
            id: 'r1', title: 'Week 25', summary: { tldr: 'fine' }, notes: 'n',
            activity: { completed: [task], created: [] }, content: { columns: [{ tasks: [task] }] }
        };
        const board = fakeBoard({ over: {
            'GET /api/work/reports/r1': report, 'GET /api/work/reports/old': { id: 'old', title: 'No activity' }
        } });
        const get = async (args) => JSON.parse((await board.tools.call('get_report', args)).text);
        assert.deepStrictEqual(await get({ id: 'r1' }), {
            id: 'r1', title: 'Week 25', summary: { tldr: 'fine' }, notes: 'n',
            activity: { completed: [{ id: 't1', title: 'Late', epic: 'Launch' }], created: [] }
        });
        assert.deepStrictEqual(await get({ id: 'r1', full: true }), report);
        assert.match((await get({ id: 'old' })).note, /full: true/, 'says that there is more');
    });

    it('refuses what cannot be deleted before making a copy', async () => {
        const board = fakeBoard();
        for (const [name, args] of [['delete_category', { id: 1 }], ['delete_column', { id: 'Backlog' }],
            ['delete_profile', { id: 'Work' }], ['delete_task', { id: 'nope' }], ['archive_column', { column: 'Done' }]]) {
            assert.strictEqual((await board.tools.call(name, args)).isError, true, name);
        }
        assert.strictEqual(board.writes().length, 0);
    });

    it('never asks for AI settings or a full backup', async () => {
        const board = fakeBoard();
        for (const tool of await board.tools.list()) await board.tools.call(tool.name, {});
        assert.ok(!board.calls.some(c => c.path.startsWith('/api/ai') || c.path === '/api/backup'));
    });
});
