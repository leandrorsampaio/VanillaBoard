/**
 * Unit tests for public/js/attachments.js — uploads that outlive their dialog.
 *
 * Run with: node --test tests/unit/attachments-panel.test.js
 */

const { describe, it, before, beforeEach, after } = require('node:test');
const assert = require('node:assert');

const realFetch = globalThis.fetch;
let panel, els, requests, toasts;

const settle = () => new Promise(resolve => setImmediate(resolve));
const file = (name) => ({ name, type: 'text/plain', size: 3 });
const names = (list) => list.map(a => a.name);

/** Answers the oldest request still waiting. */
async function answer(ok = true) {
    const request = requests.waiting.shift();
    const body = ok ? { id: request.name, name: request.name, mime: 'text/plain', size: 3 } : { error: 'No room' };
    request.resolve({ ok, status: ok ? 200 : 400, json: async () => body, text: async () => JSON.stringify(body) });
    await settle();
}

const pick = (...files) => els.attachments.listeners.change({
    target: { closest: () => ({ files, value: '' }) }
});

const remove = (id) => els.attachments.listeners.click({
    preventDefault() {},
    target: { closest: (selector) => selector === '.js-attachmentRemove' ? { dataset: { attachmentId: id } } : null }
});

before(async () => {
    const element = () => ({
        innerHTML: '',
        listeners: {},
        addEventListener(type, fn) { this.listeners[type] = fn; }
    });
    globalThis.window = { addEventListener() {} };
    globalThis.fetch = (url, options) => new Promise(resolve => {
        requests.urls.push(`${options.method} ${url}`);
        requests.waiting.push({ resolve, name: decodeURIComponent(options.headers?.['X-Attachment-Name'] ?? '') });
    });
    panel = await import('../../public/js/attachments.js');
    els = {
        attachments: element(),
        taskModal: element(),
        attachmentCount: {},
        toaster: { error: (text) => toasts.push(text), warning: (text) => toasts.push(text) }
    };
    panel.initAttachments(els);
});

beforeEach(() => {
    requests = { urls: [], waiting: [] };
    toasts = [];
    panel.closeAttachments();
});

after(() => {
    globalThis.fetch = realFetch;
    delete globalThis.window;
});

/** Opens a task the way modals.js does: the panel reports back to the task. */
function open(task) {
    panel.openAttachmentsFor(task.id, task.attachments, { onChange: (list) => { task.attachments = list; } });
}

describe('uploading while another task is opened', () => {
    it('keeps every file on the task it was dropped on', async () => {
        const first = { id: 'first', attachments: [] };
        const second = { id: 'second', attachments: [{ id: 'old', name: 'old', mime: 'text/plain', size: 1 }] };
        open(first);
        pick(file('a.txt'), file('b.txt'), file('c.txt'));
        await settle();
        open(second);
        for (let i = 0; i < 3; i++) await answer();

        assert.deepStrictEqual(requests.urls, Array(3).fill('POST /api/tasks/first/attachments'));
        assert.deepStrictEqual(names(first.attachments), ['a.txt', 'b.txt', 'c.txt']);
        assert.deepStrictEqual(names(second.attachments), ['old']);
        assert.strictEqual(els.attachmentCount.textContent, '1');
        assert.doesNotMatch(els.attachments.innerHTML, /a\.txt|Uploading/);
    });

    it('goes on after the dialog is closed', async () => {
        const task = { id: 'closed', attachments: [] };
        open(task);
        pick(file('a.txt'), file('b.txt'));
        await settle();
        panel.closeAttachments();
        await answer();
        await answer();
        assert.deepStrictEqual(names(task.attachments), ['a.txt', 'b.txt']);
        assert.deepStrictEqual(toasts, []);
    });

    it('shows the files when the same task is opened again, and counts them down', async () => {
        const task = { id: 'again', attachments: [] };
        open(task);
        pick(file('a.txt'), file('b.txt'), file('c.txt'));
        await settle();
        panel.closeAttachments();
        await answer();
        open(task);
        assert.match(els.attachments.innerHTML, /a\.txt/);
        assert.match(els.attachments.innerHTML, /Uploading 2 files/);
        await answer();
        await answer(false);
        assert.match(els.attachments.innerHTML, /b\.txt/);
        assert.doesNotMatch(els.attachments.innerHTML, /Uploading/);
        assert.deepStrictEqual(names(task.attachments), ['a.txt', 'b.txt']);
        assert.strictEqual(toasts.length, 1);
    });

    it('puts a file that could not be removed back on its own task', async () => {
        const first = { id: 'first', attachments: [{ id: 'x', name: 'x', mime: 'text/plain', size: 1 }] };
        const second = { id: 'second', attachments: [] };
        open(first);
        remove('x');
        await settle();
        open(second);
        await answer(false);
        assert.deepStrictEqual(requests.urls, ['DELETE /api/tasks/first/attachments/x']);
        assert.strictEqual(els.attachmentCount.textContent, '0');
        assert.deepStrictEqual(names(first.attachments), ['x']);
    });

    it('reports a file that could not be removed, also when an upload finished meanwhile', async () => {
        const task = { id: 'both', attachments: [{ id: 'x', name: 'x', mime: 'text/plain', size: 1 }] };
        open(task);
        pick(file('a.txt'));
        remove('x');
        await settle();
        await answer();
        assert.deepStrictEqual(names(task.attachments), ['a.txt']);
        await answer(false);
        assert.deepStrictEqual(names(task.attachments), ['x', 'a.txt']);
    });

    it('does not draw another task again: its file picker may be open', async () => {
        open({ id: 'first', attachments: [] });
        pick(file('a.txt'));
        await settle();
        open({ id: 'second', attachments: [] });
        els.attachments.innerHTML = 'untouched';
        await answer();
        assert.strictEqual(els.attachments.innerHTML, 'untouched');
    });
});

describe('files queued on a new task', () => {
    it('are shown when the task is opened during the upload', async () => {
        const task = { id: 'new', attachments: [] };
        const sent = panel.flushPendingAttachments('new', [file('a.txt'), file('b.txt'), file('c.txt')], els, {
            onChange: (list) => { task.attachments = list; }
        });
        await answer();
        assert.deepStrictEqual(names(task.attachments), ['a.txt']);
        open(task);
        assert.match(els.attachments.innerHTML, /a\.txt/);
        assert.match(els.attachments.innerHTML, /Uploading 2 files/);
        await answer(false);
        await answer();
        await sent;
        assert.match(els.attachments.innerHTML, /c\.txt/);
        assert.doesNotMatch(els.attachments.innerHTML, /Uploading/);
        assert.deepStrictEqual(names(task.attachments), ['a.txt', 'c.txt']);
        assert.deepStrictEqual(toasts, ['1 file could not be attached']);
    });
});

describe('reopening a task while a file is being removed', () => {
    const withTwo = () => ({ id: 'two', attachments: ['x', 'y'].map(id => ({ id, name: id, mime: 'text/plain', size: 1 })) });

    it('does not show the file again', async () => {
        const task = withTwo();
        open(task);
        remove('x');
        await settle();
        panel.closeAttachments();
        open(task);
        assert.strictEqual(els.attachmentCount.textContent, '1');
        await answer();
        assert.strictEqual(els.attachmentCount.textContent, '1');
        assert.deepStrictEqual(names(task.attachments), ['y']);
    });

    it('brings it back when the server refuses', async () => {
        const task = withTwo();
        open(task);
        remove('x');
        await settle();
        panel.closeAttachments();
        open(task);
        await answer(false);
        assert.strictEqual(els.attachmentCount.textContent, '2');
        assert.deepStrictEqual(names(task.attachments), ['x', 'y']);
    });
});

describe('files dropped on a card', () => {
    const drop = (task, ...files) => panel.uploadToTask(task.id, task.attachments, files, {
        onChange: (list) => { task.attachments = list; },
        onFail: (dropped, error) => toasts.push(error.message)
    });

    it('join the dialog when the task is opened during the upload', async () => {
        const task = { id: 'card', attachments: [] };
        drop(task, file('a.txt'), file('b.txt'));
        await answer();
        open(task);
        pick(file('c.txt'));
        await settle();
        panel.closeAttachments();
        await answer();
        await answer();
        assert.deepStrictEqual(names(task.attachments).sort(), ['a.txt', 'b.txt', 'c.txt']);
    });

    it('are kept when an upload from the closed dialog finishes later', async () => {
        const task = { id: 'card', attachments: [] };
        open(task);
        pick(file('big.txt'));
        await settle();
        panel.closeAttachments();
        drop(task, file('d.txt'));
        requests.waiting.reverse();
        await answer();
        assert.deepStrictEqual(names(task.attachments), ['d.txt']);
        await answer();
        assert.deepStrictEqual(names(task.attachments), ['d.txt', 'big.txt']);
    });
});
