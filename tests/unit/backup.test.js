/**
 * Unit tests for lib/backup.js — the bundle check, and the order and rollback
 * of an import, against an in-memory driver. The API suite
 * (tests/api/backup.test.js) runs the same code through real servers.
 *
 * Run with: node --test tests/unit/backup.test.js
 */

const { describe, it } = require('node:test');
const assert = require('node:assert');

const { parseKey } = require('../../lib/storage')({});
const createBackup = require('../../lib/backup');

/** Stands in for server.js's validateProfileInput: name, color and letters required. */
function validateProfileInput(data) {
    const errors = ['name', 'color', 'letters'].filter(f => !data[f]).map(f => `${f} is required`);
    return { valid: errors.length === 0, errors };
}

const backup = createBackup({
    parseKey,
    GLOBAL_DOCUMENTS: ['profiles', 'ai-config'],
    PROFILE_DOCUMENTS: ['tasks', 'notes'],
    PRIVATE_DOCUMENT: 'ai-config',
    validateProfileInput,
    MAX_PROFILES: 3,
    APP_VERSION: '9.9.9'
});

const profile = (alias, id = alias) => ({ id, alias, name: alias, color: '#000', letters: 'A' });

/** A valid bundle with the given documents. */
const bundleOf = (documents) => ({ format: 'vanilla-board-backup', version: 1, documents });

/**
 * An in-memory driver that records every call, and can be told to fail the
 * write of one key.
 */
function memoryDriver(initial = {}, { failWrite } = {}) {
    const docs = new Map(Object.entries(structuredClone(initial)));
    const calls = [];
    return {
        docs,
        calls,
        async read(key, fallback) { return docs.has(key) ? structuredClone(docs.get(key)) : fallback; },
        async write(key, data, opts) {
            calls.push(['write', key, Boolean(opts && opts.private)]);
            if (key === failWrite) throw new Error(`write ${key} failed`);
            docs.set(key, structuredClone(data));
        },
        async remove(key) { calls.push(['remove', key]); docs.delete(key); },
        async keys() { return [...docs.keys()]; },
        async removeProfile(alias) {
            calls.push(['removeProfile', alias]);
            for (const key of [...docs.keys()]) if (key.startsWith(`${alias}/`)) docs.delete(key);
        }
    };
}

describe('validateBundle', () => {
    const valid = bundleOf({ profiles: [profile('work'), profile('home')], 'work/tasks': [], 'ai-config': {} });

    it('accepts a valid bundle and returns its aliases', () => {
        assert.deepStrictEqual(backup.validateBundle(valid), { aliases: ['work', 'home'] });
    });

    it('rejects anything that is not a bundle object', () => {
        for (const value of [null, 'x', 3, [], undefined]) {
            assert.match(backup.validateBundle(value).error, /must be a JSON object/);
        }
    });

    it('checks format, version and documents', () => {
        assert.ok(!backup.validateBundle({ ...valid, format: 'mydesktop-backup' }).error, 'a backup from before the rename still imports');
        assert.match(backup.validateBundle({ ...valid, format: 'other' }).error, /format must be/);
        assert.match(backup.validateBundle({ ...valid, version: '1' }).error, /Unsupported backup version "1"/);
        assert.match(backup.validateBundle({ ...valid, documents: null }).error, /documents must be an object/);
    });

    it('checks the profiles with the given validator, plus id and alias', () => {
        const withProfiles = (profiles) => backup.validateBundle(bundleOf({ profiles }));
        assert.match(withProfiles([]).error, /non-empty array/);
        assert.match(withProfiles([1, 2, 3, 4].map(n => profile(`p${n}`))).error, /at most 3 profiles/);
        assert.match(withProfiles([{ ...profile('a'), color: '' }]).error, /profiles\[0\]: color is required/);
        assert.match(withProfiles([{ ...profile('a'), id: 7 }]).error, /id must be a non-empty string/);
        assert.match(withProfiles([{ ...profile('a'), alias: 'a b' }]).error, /alias "a b" must be letters and digits/);
        assert.match(withProfiles([{ ...profile('a'), alias: 7 }]).error, /alias must be a string/);
        assert.match(withProfiles([profile('a', 'x'), profile('a', 'y')]).error, /profiles\[1\]: alias "a" appears twice/);
        assert.match(withProfiles([profile('myWork', 'x'), profile('mywork', 'y')]).error, /profiles\[1\]: alias "mywork" appears twice/);
        assert.match(withProfiles([profile('a', 'x'), profile('b', 'x')]).error, /profiles\[1\]: id "x" appears twice/);
    });

    it('accepts only known documents of the bundle\'s own profiles', () => {
        const withDoc = (key, doc = []) => backup.validateBundle(bundleOf({ profiles: [profile('work')], [key]: doc }));
        assert.ok(!withDoc('work/notes', {}).error);
        assert.match(withDoc('work/reports').error, /Unexpected document "work\/reports"/);
        assert.match(withDoc('home/tasks').error, /Unexpected document "home\/tasks"/);
        assert.match(withDoc('tasks').error, /Unexpected document "tasks"/);
        assert.match(withDoc('work/../tasks').error, /Invalid document key/);
        assert.match(withDoc('work/tasks', 5).error, /must be a JSON object or array/);
        assert.match(withDoc('ai-config', []).error, /"ai-config" must be a JSON object/);
    });
});

describe('exportBundle', () => {
    it('carries the global documents and the known documents of listed profiles only', async () => {
        const driver = memoryDriver({
            profiles: [profile('work')],
            'ai-config': { configs: [{ apiKey: 'k' }] },
            'work/tasks': [{ id: 't' }],
            'work/legacy': {},
            'ghost/tasks': [],
            tasks: []
        });
        const bundle = await backup.exportBundle(driver);
        assert.strictEqual(bundle.format, 'vanilla-board-backup');
        assert.strictEqual(bundle.version, 1);
        assert.strictEqual(bundle.appVersion, '9.9.9');
        assert.deepStrictEqual(Object.keys(bundle.documents), ['ai-config', 'profiles', 'work/tasks']);
        assert.ok(!backup.validateBundle(bundle).error, 'an export always validates');
    });
});

describe('importBundle', () => {
    const current = {
        profiles: [profile('work'), profile('old')],
        'ai-config': { configs: [] },
        'work/tasks': [{ id: 'mine' }],
        'work/notes': { content: 'mine' },
        'old/tasks': [{ id: 'old' }],
        tasks: ['root, not the install\'s']
    };
    const incoming = bundleOf({
        'work/tasks': [{ id: 'theirs' }],
        profiles: [profile('work'), profile('new')],
        'new/tasks': [],
        'ai-config': { configs: [{ apiKey: 'k' }] }
    });

    it('replaces the install, writing profiles last and the AI config privately', async () => {
        const driver = memoryDriver(current);
        const result = await backup.importBundle(driver, incoming);
        assert.deepStrictEqual(result, { profiles: 2, documents: 4, removed: ['old'] });

        const writes = driver.calls.filter(c => c[0] === 'write');
        assert.strictEqual(writes.at(-1)[1], 'profiles');
        assert.deepStrictEqual(writes.find(c => c[1] === 'ai-config'), ['write', 'ai-config', true]);

        assert.deepStrictEqual(Object.fromEntries(driver.docs), {
            tasks: ['root, not the install\'s'],
            ...incoming.documents
        });
        assert.ok(driver.calls.some(c => c[0] === 'removeProfile' && c[1] === 'old'));
    });

    it('puts everything back when a write fails', async () => {
        const driver = memoryDriver(current, { failWrite: 'new/tasks' });
        await assert.rejects(backup.importBundle(driver, incoming), (err) => !err.rollbackFailed);
        assert.deepStrictEqual(Object.fromEntries(driver.docs), current);
        assert.ok(!driver.calls.some(c => c[0] === 'removeProfile'));
    });

    it('says so when the rollback fails too', async () => {
        // new/tasks is written, then profiles fails; removing new/tasks fails as well.
        const driver = memoryDriver(current, { failWrite: 'profiles' });
        driver.remove = async () => { throw new Error('disk gone'); };
        await assert.rejects(backup.importBundle(driver, incoming), (err) => err.rollbackFailed === true);
    });
});
