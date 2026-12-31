/**
 * Unit tests that keep the stylesheets on the design system's scale.
 *
 * The scale lives in :root in public/styles.css. It only stays a system while
 * nothing goes around it, and one stray 13px is invisible in review — so the
 * sizes, gaps and corners are checked here instead.
 *
 * Run with: node --test tests/unit/design-system.test.js
 */

const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const PUBLIC = path.join(__dirname, '../../public');

/** Every stylesheet, plus the components that keep their CSS inside the script. */
const sources = fs.readdirSync(PUBLIC, { recursive: true })
    .filter(file => file.endsWith('.css') || (file.startsWith('components') && file.endsWith('.js')))
    .map(file => ({ file, css: fs.readFileSync(path.join(PUBLIC, file), 'utf8').replace(/\/\*[\s\S]*?\*\//g, c => c.replace(/[^\n]/g, ' ')) }));

const everything = fs.readdirSync(PUBLIC, { recursive: true })
    .filter(file => /\.(css|js|html)$/.test(file))
    .map(file => ({ file, text: fs.readFileSync(path.join(PUBLIC, file), 'utf8') }));

/** Lists `file:line value` for each declaration of `property` that `allowed` refuses. */
function offenders(property, allowed) {
    const found = [];
    for (const { file, css } of sources) {
        css.split('\n').forEach((line, i) => {
            const match = line.match(new RegExp(`^\\s*(?:${property}):\\s*([^;]+);`));
            if (match && !allowed(match[1].trim())) found.push(`${file}:${i + 1} ${match[0].trim()}`);
        });
    }
    return found;
}

describe('design system', () => {
    it('finds the stylesheets', () => {
        assert.ok(sources.some(s => s.file === 'styles.css'));
        assert.ok(sources.length > 15);
    });

    it('uses only the text sizes of the scale', () => {
        assert.deepStrictEqual(offenders('font-size', v => /^(var\(--text-[a-z]+\)( !important)?|inherit)$/.test(v)), []);
    });

    it('uses only the gaps of the scale', () => {
        // calc() is for safe areas and control heights; 80px and 88px keep the
        // last row clear of the floating buttons; a negative size centres a
        // piece of confetti on its own middle.
        const ok = v => v.includes('calc(') || v.includes('env(') || v.replace(' !important', '').split(/\s+/).every(part =>
            /^(var\(--space-\d+(, ?\d+px)?\)|var\(--nav-bar-height\)|0|auto|80px|88px|-[\d.]+px)$/.test(part));
        assert.deepStrictEqual(offenders('(?:padding|margin)(?:-[a-z]+)?|gap|row-gap|column-gap', ok), []);
    });

    it('uses only the corners of the scale', () => {
        const ok = v => v.split(/\s+/).every(part => /^(var\(--radius-(sm|md|lg|pill)\)|0|inherit)$/.test(part));
        assert.deepStrictEqual(offenders('border-radius', ok), []);
    });

    it('uses no capitals or letter spacing', () => {
        // The two-letter profile badge is typed in capitals on purpose.
        assert.deepStrictEqual(offenders('letter-spacing', () => false), []);
        assert.strictEqual(offenders('text-transform', () => false).length, 2);
    });

    it('uses no token that is not defined', () => {
        const defined = new Set();
        for (const { text } of everything) {
            for (const [, name] of text.matchAll(/(?:^|[\s;{"'`])(--[a-z][\w-]*)\s*:/gim)) defined.add(name);
        }
        const missing = new Set();
        for (const { file, css } of sources) {
            for (const [, name] of css.matchAll(/var\((--(?:text|space|radius|font|color|shadow|control|size)-[\w-]+)/g)) {
                if (!defined.has(name)) missing.add(`${file} ${name}`);
            }
        }
        assert.deepStrictEqual([...missing], []);
    });

    it('styles no element that is gone', () => {
        // Only block__element names: modifiers are often put together in code.
        const markup = everything.filter(({ file }) => !file.endsWith('.css')).map(({ text }) => text).join('\n');
        const css = sources.filter(({ file }) => file.endsWith('.css')).map(({ css }) => css).join('\n');
        const names = new Set([...css.matchAll(/\.([a-z]\w*__\w+)/gi)].map(([, name]) => name));
        assert.deepStrictEqual([...names].filter(name => !markup.includes(name)), []);
    });
});
