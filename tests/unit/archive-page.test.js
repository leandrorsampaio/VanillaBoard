/**
 * Unit tests for archive-page pure functions.
 * Tests getCompletedDate and sortTasks comparator logic.
 *
 * Run with: node --test tests/unit/archive-page.test.js
 */

const { describe, it, before } = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const MODULE_URL = pathToFileURL(path.join(__dirname, '..', '..', 'public', 'js', 'archive-page.js')).href;

let getCompletedDate, sortTasks;
before(async () => { ({ getCompletedDate, sortTasks } = await import(MODULE_URL)); });

// ===========================================
// Tests: getCompletedDate
// ===========================================

describe('getCompletedDate', () => {
    it('prefers completedDate, which a later log entry does not change', () => {
        const task = {
            completedDate: '2026-02-10T09:00:00.000Z',
            log: [{ date: '2026-02-20T09:00:00.000Z', action: 'Archived' }]
        };
        assert.strictEqual(getCompletedDate(task), '2026-02-10T09:00:00.000Z');
    });

    it('is empty for a task archived without being finished', () => {
        assert.strictEqual(getCompletedDate({ completedDate: null, log: [{ date: '2026-02-20', action: 'Moved' }] }), '');
    });

    it('returns last log entry date when log exists', () => {
        const task = {
            createdDate: '2026-01-01T10:00:00Z',
            log: [
                { date: '2026-01-05', action: 'Created' },
                { date: '2026-02-10', action: 'Done' }
            ]
        };
        assert.strictEqual(getCompletedDate(task), '2026-02-10');
    });

    it('falls back to createdDate when log is empty', () => {
        const task = {
            createdDate: '2026-01-15T08:30:00Z',
            log: []
        };
        assert.strictEqual(getCompletedDate(task), '2026-01-15T08:30:00Z');
    });

    it('falls back to createdDate when log is undefined', () => {
        const task = {
            createdDate: '2026-03-04T00:00:00Z'
        };
        assert.strictEqual(getCompletedDate(task), '2026-03-04T00:00:00Z');
    });

    it('returns empty string when log is empty and no createdDate', () => {
        const task = { log: [] };
        assert.strictEqual(getCompletedDate(task), '');
    });

    it('returns empty string when no log and no createdDate', () => {
        assert.strictEqual(getCompletedDate({}), '');
    });

    it('handles log entry with missing date gracefully', () => {
        const task = {
            createdDate: '2026-01-01T00:00:00Z',
            log: [{ action: 'No date entry' }]
        };
        // Last log entry has no date, falls back to empty string from log
        assert.strictEqual(getCompletedDate(task), '');
    });
});

// ===========================================
// Tests: sortTasks — title field
// ===========================================

describe('sortTasks — title', () => {
    const epicMap = new Map();
    const categoryMap = new Map();

    const taskA = { id: '1', title: 'Apple' };
    const taskB = { id: '2', title: 'Banana' };
    const taskC = { id: '3', title: 'cherry' };

    it('sorts title ascending (A before B)', () => {
        const result = sortTasks(taskA, taskB, 'title', 'asc', epicMap, categoryMap);
        assert.ok(result < 0, `Expected negative, got ${result}`);
    });

    it('sorts title descending (B before A)', () => {
        const result = sortTasks(taskA, taskB, 'title', 'desc', epicMap, categoryMap);
        assert.ok(result > 0, `Expected positive, got ${result}`);
    });

    it('is case-insensitive (banana before Cherry)', () => {
        const result = sortTasks(taskB, taskC, 'title', 'asc', epicMap, categoryMap);
        assert.ok(result < 0, `Expected negative, got ${result}`);
    });

    it('sorts Ä, Ö, Ü with their letters and numbers by value', () => {
        const titles = ['Zoll', 'Übersetzung', 'Woche 10', 'Ärztin', 'Miete', 'Woche 9', 'Angebot'];
        titles.sort((a, b) => sortTasks({ title: a }, { title: b }, 'title', 'asc', epicMap, categoryMap));
        assert.deepStrictEqual(titles, ['Angebot', 'Ärztin', 'Miete', 'Übersetzung', 'Woche 9', 'Woche 10', 'Zoll']);
    });

    it('returns 0 for equal titles', () => {
        const task1 = { title: 'Same' };
        const task2 = { title: 'Same' };
        assert.strictEqual(sortTasks(task1, task2, 'title', 'asc', epicMap, categoryMap), 0);
    });
});

// ===========================================
// Tests: sortTasks — epicName field
// ===========================================

describe('sortTasks — epicName', () => {
    const epicMap = new Map([
        ['epic1', { id: 'epic1', name: 'Alpha' }],
        ['epic2', { id: 'epic2', name: 'Zeta' }]
    ]);
    const categoryMap = new Map();

    it('sorts epicName ascending', () => {
        const taskA = { epicId: 'epic1' };
        const taskB = { epicId: 'epic2' };
        const result = sortTasks(taskA, taskB, 'epicName', 'asc', epicMap, categoryMap);
        assert.ok(result < 0, `Expected negative, got ${result}`);
    });

    it('sorts epicName descending', () => {
        const taskA = { epicId: 'epic1' };
        const taskB = { epicId: 'epic2' };
        const result = sortTasks(taskA, taskB, 'epicName', 'desc', epicMap, categoryMap);
        assert.ok(result > 0, `Expected positive, got ${result}`);
    });

    it('null epicName sorts to end regardless of direction', () => {
        const taskWithEpic = { epicId: 'epic1' };
        const taskNoEpic = { epicId: null };

        const ascResult = sortTasks(taskWithEpic, taskNoEpic, 'epicName', 'asc', epicMap, categoryMap);
        assert.ok(ascResult < 0, `asc: task with epic should come first, got ${ascResult}`);

        const descResult = sortTasks(taskWithEpic, taskNoEpic, 'epicName', 'desc', epicMap, categoryMap);
        assert.ok(descResult < 0, `desc: task with epic should still come first, got ${descResult}`);
    });

    it('two null epicNames return 0', () => {
        const taskA = { epicId: null };
        const taskB = {};
        assert.strictEqual(sortTasks(taskA, taskB, 'epicName', 'asc', epicMap, categoryMap), 0);
    });
});

// ===========================================
// Tests: sortTasks — completedDate field
// ===========================================

describe('sortTasks — completedDate', () => {
    const epicMap = new Map();
    const categoryMap = new Map();

    const older = {
        log: [{ date: '2026-01-01', action: 'Archived' }]
    };
    const newer = {
        log: [{ date: '2026-03-04', action: 'Archived' }]
    };

    it('sorts completedDate ascending (older first)', () => {
        const result = sortTasks(older, newer, 'completedDate', 'asc', epicMap, categoryMap);
        assert.ok(result < 0, `Expected negative, got ${result}`);
    });

    it('sorts completedDate descending (newer first)', () => {
        const result = sortTasks(older, newer, 'completedDate', 'desc', epicMap, categoryMap);
        assert.ok(result > 0, `Expected positive, got ${result}`);
    });

    it('orders an old bare day among moments', () => {
        const moment = (completedDate) => ({ completedDate });
        const bare = { log: [{ date: '2026-02-01', action: 'X' }] };
        assert.ok(sortTasks(moment('2026-01-30T10:00:00.000Z'), bare, 'completedDate', 'asc', epicMap, categoryMap) < 0);
        assert.ok(sortTasks(bare, moment('2026-02-03T10:00:00.000Z'), 'completedDate', 'asc', epicMap, categoryMap) < 0);
    });

    it('equal dates return 0', () => {
        const t1 = { log: [{ date: '2026-02-01', action: 'X' }] };
        const t2 = { log: [{ date: '2026-02-01', action: 'Y' }] };
        assert.strictEqual(sortTasks(t1, t2, 'completedDate', 'asc', epicMap, categoryMap), 0);
    });
});
