const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.join(__dirname, '..', '..');
const SCRIPT = path.join(ROOT, 'scripts', 'check-private.js');

// Joined from pieces so that this file passes the check it tests.
const join = (...parts) => parts.join('');
const MAC = join('/Us', 'ers/', 'zorblat/notes');
const LINUX = join('/ho', 'me/', 'zorblat/notes');
const WINDOWS = join('C:', '\\Us', 'ers\\', 'zorblat\\notes');
const SK = join('sk', '-ant-api03-', 'a1B2c3D4e5F6g7H8i9J0');
const GHP = join('gh', 'p_', 'a1B2c3D4e5'.repeat(4));
const PAT = join('github', '_pat_', 'a1B2c3D4e5'.repeat(4));
const AWS = join('AK', 'IA', 'Q1W2E3R4T5Y6U7I8');
const GROQ = join('gs', 'k_', 'a1B2c3D4e5'.repeat(5));
const GOOGLE = join('AI', 'za', 'Sy1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7');
const KEY = join('-----BEGIN ', 'RSA PRIVATE', ' KEY-----');
const WORD = 'Flumberwick';

let dir;
let env;

function run(command, args) {
    return spawnSync(command, args, { cwd: dir, env, encoding: 'utf8' });
}
function git(...args) {
    const result = run('git', args);
    assert.strictEqual(result.status, 0, result.stderr);
    return result;
}
const check = (...args) => run(process.execPath, [SCRIPT, ...args]);
function write(name, content) {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    fs.writeFileSync(path.join(dir, name), content);
}
function stage(name, content) {
    write(name, content);
    git('add', '-f', '--', name);
}
function assertFound(result, ...texts) {
    assert.strictEqual(result.status, 1, result.stderr);
    for (const text of texts) assert.ok(result.stderr.includes(text), `"${text}" not in:\n${result.stderr}`);
    assert.ok(!result.stderr.toLowerCase().includes(WORD.toLowerCase()), 'printed the private word');
}
const assertClean = result => assert.strictEqual(result.status, 0, result.stderr);

beforeEach(() => {
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'vb-private-'));
    dir = path.join(temp, 'repo');
    fs.mkdirSync(dir);
    const list = path.join(temp, 'words.txt');
    fs.writeFileSync(list, `# made up\r\n\r\n${WORD}\r\nquux.co (x)\r\n`);
    // No GIT_* from outside: this test may itself run inside a hook.
    env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));
    Object.assign(env, {
        HOME: temp, GIT_CONFIG_NOSYSTEM: '1', VANILLA_BOARD_PRIVATE_WORDS: list,
        GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 't@example.com',
        GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 't@example.com'
    });
    git('init', '-q', '-b', 'main');
});
afterEach(() => fs.rmSync(path.dirname(dir), { recursive: true, force: true }));

describe('check-private --staged', () => {
    it('passes a clean file, placeholders and app routes', () => {
        stage('a.md', [
            join('/Us', 'ers/<you>/x'), join('/Us', 'ers/$USER/x'), join('/Us', 'ers/alice/x'),
            join('/ho', 'me/user/x'), "'/api/home/tasks'", 'http://localhost:3001/home/dashboard',
            "'/home/config'", 'sk-test-backup', 'a task-list-of-many-things-2026-long'
        ].join('\n'));
        assertClean(check('--staged'));
    });

    for (const [label, text, rule] of [
        ['macOS path', MAC, 'macOS home'], ['Linux path', LINUX, 'Linux home'],
        ['Windows path', WINDOWS, 'Windows home'], ['escaped Windows path', WINDOWS.replace(/\\/g, '\\\\'), 'Windows home'],
        ['sk key', SK, 'sk-'], ['ghp token', GHP, 'GitHub'], ['fine-grained token', PAT, 'GitHub'],
        ['AWS key', AWS, 'AWS'], ['private key', KEY, 'private key'],
        ['Groq key', GROQ, 'Groq'], ['Google key', GOOGLE, 'Google'],
        ['macOS path on the data volume', join('/System/Volumes/Data', MAC), 'macOS home'],
        ['macOS path in a compiler flag', join('-I', MAC), 'macOS home'],
        ['backup of a board', join('x","for', 'mat": "vanilla-board', '-backup'), 'backup of a board'],
        ['private word, any case', `x ${WORD.toUpperCase()}y`, 'private word #1'],
        ['private word as plain text', 'at QUUX.co (x) now', 'private word #2']
    ]) {
        it(`blocks a ${label}`, () => {
            stage('a.txt', `fine\n"${text}"\n`);
            const result = check('--staged');
            assertFound(result, 'a.txt:2', rule);
            assert.ok(!result.stderr.includes(text), 'printed the line');
        });
    }

    for (const name of ['data/home/tasks.json', 'wrangler.jsonc', '.data-folder', '.env', 'sub/.env.local', '.dev.vars',
        'vanilla-board-backup-2026-01-31.json', 'old/tracker.db', 'safety-copies/x.json']) {
        it(`blocks the file ${name}`, () => {
            stage(name, 'x\n');
            assertFound(check('--staged'), name);
        });
    }

    it('reports the line of an added line only, in odd file names', () => {
        const name = 'my notes ü "q".txt';
        stage(name, `${WORD}\none\ntwo\n`);
        git('commit', '-qm', 'base');
        stage(name, `${WORD}\none\ntwo\n++ ${SK}\n`);
        const result = check('--staged');
        assertFound(result, `${name}:4`);
        assert.ok(!result.stderr.includes(`${name}:1`));
    });

    it('handles renames: old lines pass, new lines and new names are checked', () => {
        const body = `${WORD}\n${'same line\n'.repeat(20)}`;
        stage('old name.txt', body);
        git('commit', '-qm', 'base');
        git('mv', 'old name.txt', 'new name.txt');
        assertClean(check('--staged'));
        stage('new name.txt', `${body}${MAC}\n`);
        assertFound(check('--staged'), 'new name.txt:22');
        git('mv', 'new name.txt', `${WORD}.txt`);
        assertFound(check('--staged'), '***.txt', '(file name)');
    });

    it('allows removing a private line or file', () => {
        stage('.env', `${WORD}\n`);
        git('commit', '-qm', 'base');
        git('rm', '-q', '.env');
        assertClean(check('--staged'));
    });

    it('checks only the name of a binary file', () => {
        stage('a.bin', Buffer.from(`\0${WORD}`));
        assertClean(check('--staged'));
    });

    it('reads UTF-16 text', () => {
        const little = Buffer.from(`\uFEFFfine\n${WORD}\n`, 'utf16le');
        stage('le.txt', little);
        stage('be.txt', Buffer.from(little).swap16());
        assertFound(check('--staged'), 'le.txt:2', 'be.txt:2');
        git('commit', '-qm', 'base');
        assertFound(check('--all'), 'le.txt:2', 'be.txt:2');
    });

    it('works from a subfolder', () => {
        stage('sub/a.txt', WORD);
        const result = spawnSync(process.execPath, [SCRIPT, '--staged'], { cwd: path.join(dir, 'sub'), env, encoding: 'utf8' });
        assertFound(result, 'sub/a.txt:1');
    });

    it('notes a missing list and keeps the built-in rules', () => {
        env.VANILLA_BOARD_PRIVATE_WORDS = path.join(dir, 'none');
        stage('a.txt', WORD);
        const clean = check('--staged');
        assertClean(clean);
        assert.match(clean.stderr, /no private word list/);
        stage('a.txt', MAC);
        assert.strictEqual(check('--staged').status, 1);
    });

    it('blocks when it cannot run', () => {
        env.VANILLA_BOARD_PRIVATE_WORDS = dir; // a folder: exists, unreadable
        assert.strictEqual(check('--staged').status, 2);
        delete env.VANILLA_BOARD_PRIVATE_WORDS;
        assert.strictEqual(check('--nonsense').status, 2);
        fs.rmSync(path.join(dir, '.git'), { recursive: true });
        assert.strictEqual(check('--staged').status, 2);
        assert.strictEqual(check('--all').status, 2);
    });
});

describe('check-private --message', () => {
    const message = text => {
        write('msg', text);
        return check('--message', 'msg');
    };

    it('blocks a private word, also on a # line given with -m', () => {
        assertFound(message(`Fix\n\n${WORD}\n`), 'commit message:3');
        assertFound(message(`# ${WORD}\n`), 'commit message:1');
    });

    it("ignores git's own comment lines and the diff below the scissors", () => {
        assertClean(message([
            'Fix', '# Please enter the commit message for your changes.', `# modified: ${WORD}`,
            '# ------------------------ >8 ------------------------', `+${WORD}`
        ].join('\n')));
    });
});

describe('check-private --all', () => {
    const commit = text => git('commit', '-qm', text);

    it('passes a clean repo, and an empty one', () => {
        assertClean(check('--all'));
        stage('a.txt', 'hello\n');
        commit('start');
        assertClean(check('--all'));
    });

    it('finds things that were removed from the files but stay in history', () => {
        stage('a.txt', `${SK}\n`);
        stage('.env', 'x\n');
        commit(`start ${WORD}`);
        git('rm', '-q', '.env');
        stage('a.txt', 'clean\n');
        commit('clean up');
        assertFound(check('--all'), 'a.txt:1', '.env', 'message:1', 'private word #1');
    });

    it('looks at who made the commits, and names each person once', () => {
        env.GIT_AUTHOR_EMAIL = `t@${WORD}.example`;
        for (const text of ['one', 'two']) {
            stage('a.txt', `${text}\n`);
            assertClean(check('--staged'));
            commit(text);
        }
        const result = check('--all');
        assertFound(result, 'author  private word #1');
        assert.strictEqual(result.stderr.match(/private word/g).length, 1);
    });

    it('looks at other branches, tag messages and unstaged edits', () => {
        stage('a.txt', 'hello\n');
        commit('start');
        git('checkout', '-qb', 'side');
        stage('b.txt', `${AWS}\n`);
        commit('side');
        git('checkout', '-q', 'main');
        git('tag', '-a', 'v1', '-m', WORD);
        write('a.txt', `${LINUX}\n`);
        assertFound(check('--all'), 'b.txt:1', 'tag ', 'a.txt:1  Linux');
    });
});

describe('the hooks', () => {
    beforeEach(() => {
        for (const file of ['.githooks/pre-commit', '.githooks/commit-msg', 'scripts/check-private.js']) {
            fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
            fs.copyFileSync(path.join(ROOT, file), path.join(dir, file));
            fs.chmodSync(path.join(dir, file), 0o755);
        }
        git('config', 'core.hooksPath', '.githooks');
    });

    it('stop a real commit with private content or a private message', () => {
        stage('a b.txt', `${WORD}\n`);
        const blocked = run('git', ['commit', '-m', 'add']);
        assert.notStrictEqual(blocked.status, 0);
        assert.match(blocked.stderr, /a b\.txt:1 {2}private word #1/);

        stage('a b.txt', 'fine\n');
        const badMessage = run('git', ['commit', '-m', `for ${WORD}`]);
        assert.notStrictEqual(badMessage.status, 0);
        assert.match(badMessage.stderr, /commit message:1/);

        git('commit', '-qm', 'add');
        assertClean(check('--all'));
    });

    it('also cover `git commit -a`', () => {
        stage('a.txt', 'fine\n');
        git('commit', '-qm', 'add');
        write('a.txt', `${GHP}\n`);
        assert.notStrictEqual(run('git', ['commit', '-am', 'more']).status, 0);
    });
});
