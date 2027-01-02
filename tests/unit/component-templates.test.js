/**
 * Unit tests for how components load their HTML and CSS: once for all
 * instances, and again after a failed load.
 *
 * Run with: node --test tests/unit/component-templates.test.js
 */

const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const COMPONENTS = path.join(__dirname, '..', '..', 'public', 'components');
const realFetch = globalThis.fetch;
const realError = console.error;
afterEach(() => {
    globalThis.fetch = realFetch;
    console.error = realError;
});

const settle = () => new Promise(resolve => setImmediate(resolve));
const good = (url) => ({ ok: true, status: 200, text: async () => `text of ${url}` });

describe('loadTemplate', () => {
    it('loads once for all instances', async () => {
        const { loadTemplate } = await import('../../public/js/utils.js');
        const urls = [];
        globalThis.fetch = async (url) => { urls.push(url); return good(url); };
        const [first, second] = await Promise.all([loadTemplate('once'), loadTemplate('once')]);
        assert.strictEqual(first, second);
        assert.deepStrictEqual(urls, ['/components/once/once.html', '/components/once/once.css']);
        assert.deepStrictEqual(first, ['text of /components/once/once.html', 'text of /components/once/once.css']);
    });

    for (const [what, fail] of [
        ['no connection', () => { throw new TypeError('Failed to fetch'); }],
        ['an error page', () => ({ ok: false, status: 503, text: async () => 'error page' })]
    ]) {
        it(`tries again after ${what}`, async (t) => {
            const { loadTemplate } = await import('../../public/js/utils.js');
            t.mock.timers.enable({ apis: ['setTimeout'] });
            console.error = () => {};
            let broken = true;
            globalThis.fetch = async (url) => broken ? fail() : good(url);
            let result = null;
            loadTemplate(what).then(value => { result = value; });
            await settle();
            t.mock.timers.tick(2000);
            await settle();
            assert.strictEqual(result, null);
            broken = false;
            t.mock.timers.tick(4000);
            await settle();
            await settle();
            assert.match(result?.[0] ?? '', /^text of/);
        });
    }
});

describe('components', () => {
    it('all load their own template through loadTemplate', () => {
        for (const name of fs.readdirSync(COMPONENTS)) {
            if (!fs.existsSync(path.join(COMPONENTS, name, `${name}.html`))) continue;
            const source = fs.readFileSync(path.join(COMPONENTS, name, `${name}.js`), 'utf8');
            assert.match(source, new RegExp(`await loadTemplate\\('${name}'\\)`), name);
            assert.doesNotMatch(source, /fetch\(['"`]\/components/, name);
        }
    });
});
