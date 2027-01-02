/**
 * Unit tests for <daily-checklist> — a tick belongs to its item, not to the
 * item's place in the list.
 *
 * Run with: node --test tests/unit/daily-checklist.test.js
 */

const { describe, it, before, beforeEach, after } = require('node:test');
const assert = require('node:assert');

let DailyChecklist, stored;

/** Just enough of an element for the list the component draws. */
function element() {
    const parts = {};
    return {
        children: [],
        set innerHTML(html) { this.html = html; this.children = []; parts.input = { checked: /checked/.test(html), addEventListener() {} }; },
        get innerHTML() { return this.html; },
        classList: { add() {}, toggle() {} },
        appendChild(child) { this.children.push(child); },
        querySelector(selector) { return selector === 'input' ? parts.input : { addEventListener() {} }; }
    };
}

before(async () => {
    globalThis.HTMLElement = class { attachShadow() {} };
    globalThis.customElements = { define: (name, component) => { DailyChecklist = component; } };
    globalThis.window = { location: { pathname: '/home' } };
    globalThis.document = { createElement: element };
    globalThis.localStorage = {
        getItem: (key) => stored[key] ?? null,
        setItem: (key, value) => { stored[key] = value; },
        removeItem: (key) => { delete stored[key]; }
    };
    await import('../../public/components/daily-checklist/daily-checklist.js');
});

after(() => {
    for (const name of ['HTMLElement', 'customElements', 'window', 'document', 'localStorage']) delete globalThis[name];
});

beforeEach(() => {
    stored = { 'home:lastRecurrentReset': new Date().toISOString() };
});

const save = (items) => { stored['home:checklistConfig'] = JSON.stringify(items); };

/** The checklist as the page shows it, and the texts that are ticked. */
function show() {
    const list = new DailyChecklist();
    list.listElement = element();
    list.init();
    return list;
}
const ticked = (list) => list.recurrentTasks
    .filter((item, index) => list.listElement.children[index].querySelector('input').checked)
    .map(item => item.text);

describe('daily checklist ticks', () => {
    it('stay with their item when another one is removed or moved', () => {
        const [a, b, c] = ['a', 'b', 'c'].map(text => ({ id: `id-${text}`, text, url: '' }));
        save([a, b, c]);
        const list = show();
        list.toggleRecurrentTask(list.recurrentTasks[1].id ?? 1, true);
        assert.deepStrictEqual(ticked(list), ['b']);

        save([b, c]);
        assert.deepStrictEqual(ticked(show()), ['b']);
        save([c, a, b]);
        assert.deepStrictEqual(ticked(show()), ['b']);
        save([a, c]);
        assert.deepStrictEqual(ticked(show()), []);
    });

    it('survive the update: they were stored by position', () => {
        save([{ text: 'a', url: '' }, { text: 'b', url: '' }, { text: 'c', url: '' }]);
        stored['home:recurrentTasksChecked'] = JSON.stringify({ 0: true, 2: true });
        const list = show();
        assert.deepStrictEqual(ticked(list), ['a', 'c']);

        // The settings page saves the ids with the items: now one can go.
        save(list.recurrentTasks.slice(1));
        assert.deepStrictEqual(ticked(show()), ['c']);
    });

    it('work on the default list, before anything is saved', () => {
        const list = show();
        list.toggleRecurrentTask(list.recurrentTasks[1].id ?? 1, true);
        assert.deepStrictEqual(ticked(list), [list.recurrentTasks[1].text]);
    });
});
