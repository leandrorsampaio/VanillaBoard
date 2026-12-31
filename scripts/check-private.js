#!/usr/bin/env node
/**
 * Keeps private data out of the repo.
 *
 *   node scripts/check-private.js --staged           what is about to be committed
 *   node scripts/check-private.js --message <file>   a commit message
 *   node scripts/check-private.js --all              tracked files and the whole history
 *
 * Your own words (names, employers, hosts…) go in a list OUTSIDE the repo, one
 * per line, `#` for comments: ~/.config/vanilla-board/private-words.txt, or the
 * file named by VANILLA_BOARD_PRIVATE_WORDS.
 *
 * Exit codes: 0 clean, 1 something found, 2 the check could not run.
 * A matched word or line is never printed.
 */
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

/** User names that are clearly placeholders or examples. */
const EXAMPLE_USERS = new Set([
    'you', 'me', 'user', 'username', 'name', 'yourname', 'your-name', 'your_name', 'youruser',
    'someone', 'somebody', 'example', 'alice', 'bob', 'jane', 'john', 'shared', 'public', 'default'
]);
/** `/home/...` is also the app's default profile, so these are routes, not people. */
const HOME_ROUTES = new Set([
    'dashboard', 'backlog', 'archive', 'reports', 'config', 'design-system',
    'tasks', 'columns', 'epics', 'categories', 'notes'
]);

const isRealUser = name => !EXAMPLE_USERS.has(name.replace(/\.+$/, '').toLowerCase());
const isRealToken = token => /\d/.test(token) && !/x{6}|EXAMPLE/i.test(token);
const USER = String.raw`([\p{L}\p{N}_][\p{L}\p{N}_.-]*)`;

const PATTERNS = [
    { rule: 'macOS home folder path', regex: new RegExp(String.raw`(?<![.}-])/Users/${USER}`, 'gu'), test: m => isRealUser(m[1]) },
    {
        rule: 'Linux home folder path',
        // Stricter about what comes before: `/api/home/x` and `host:3001/home/x` are URLs.
        regex: new RegExp(String.raw`(?<=^|[\s"'\x60=(\[,:>]|file://)/home/${USER}`, 'gu'),
        test: m => isRealUser(m[1]) && !HOME_ROUTES.has(m[1])
    },
    { rule: 'Windows home folder path', regex: new RegExp(String.raw`(?<![A-Za-z])[A-Za-z]:[\\/]+Users[\\/]+${USER}`, 'giu'), test: m => isRealUser(m[1]) },
    { rule: 'API key (sk-)', regex: /(?<![\w-])sk-[A-Za-z0-9_-]{20,}/g, test: m => isRealToken(m[0]) },
    { rule: 'Groq API key', regex: /(?<![A-Za-z0-9])gsk_[A-Za-z0-9]{40,}/g, test: m => isRealToken(m[0]) },
    { rule: 'Google API key', regex: /(?<![A-Za-z0-9])AIza[A-Za-z0-9_-]{35}/g, test: m => isRealToken(m[0]) },
    { rule: 'GitHub token', regex: /(?<![A-Za-z0-9])(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,})/g, test: m => isRealToken(m[0]) },
    { rule: 'AWS access key', regex: /(?<![A-Za-z0-9])AKIA[0-9A-Z]{16}(?![0-9A-Z])/g, test: m => !m[0].includes('EXAMPLE') },
    { rule: 'private key block', regex: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY( BLOCK)?-----/g, test: () => true },
    // Every task, the notes and the AI key, whatever the file is called.
    { rule: 'backup of a board', regex: /"format"\s*:\s*"(vanilla-board|mydesktop)-backup"/g, test: () => true }
];

const FORBIDDEN_FILES = [
    { rule: 'file under data/', regex: /(^|\/)data\//i },
    { rule: 'export, backup or database of a board', regex: /(^|\/)(safety-copies\/|(vanilla-board|mydesktop)-[^/]*\.json$|tracker\.db[^/]*$)/i },
    { rule: 'local settings or secrets file', regex: /(^|\/)(wrangler\.jsonc|\.data-folder|\.env[^/]*|\.dev\.vars[^/]*)(\/|$)/i }
];

const findings = new Set();
let words = [];

/**
 * @returns {string[]} The private words, lower-cased; empty when there is no list
 */
function loadWords() {
    const file = process.env.VANILLA_BOARD_PRIVATE_WORDS
        || path.join(os.homedir(), '.config', 'vanilla-board', 'private-words.txt');
    let text;
    try {
        text = fs.readFileSync(file, 'utf8');
    } catch (error) {
        if (error.code !== 'ENOENT') throw new Error('the private word list exists but cannot be read');
        console.error('check-private: no private word list, using the built-in rules only.');
        return [];
    }
    return text.replace(/^\uFEFF/, '').split('\n')
        .map(line => line.trim().normalize('NFC').toLowerCase())
        .filter(line => line && !line.startsWith('#'));
}

/**
 * @param {string} text - One line, or a file name
 * @returns {string[]} Names of the rules it breaks
 */
function rulesHit(text) {
    const lower = text.normalize('NFC').toLowerCase();
    const hits = words.flatMap((word, i) => lower.includes(word) ? [`private word #${i + 1}`] : []);
    for (const { rule, regex, test } of PATTERNS) {
        if ([...text.matchAll(regex)].some(test)) hits.push(rule);
    }
    return hits;
}

/** A file or ref name that is safe to print: whatever matched in it is starred out. */
function mask(name) {
    let safe = name.normalize('NFC');
    for (const { regex, test } of PATTERNS) safe = safe.replace(regex, (...m) => test(m) ? '***' : m[0]);
    for (const word of words) {
        safe = safe.replace(new RegExp(word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi'), '***');
    }
    return safe.replace(/[\x00-\x1f]/g, '?');
}

function checkLine(where, number, line) {
    for (const rule of rulesHit(line)) findings.add(`${where}:${number}  ${rule}`);
}

function checkText(where, text) {
    text.split('\n').forEach((line, i) => checkLine(where, i + 1, line));
}

function checkFileName(name, where = mask(name)) {
    const hits = rulesHit(name);
    for (const { rule, regex } of FORBIDDEN_FILES) if (regex.test(name)) hits.push(rule);
    for (const rule of hits) findings.add(`${where}  (file name)  ${rule}`);
}

const isBinary = buffer => buffer.subarray(0, 8000).includes(0);

/** The encoding a UTF-16 byte order mark names, or null. Such text is full of zero bytes. */
const utf16 = buffer => ({ fffe: 'utf-16le', feff: 'utf-16be' })[buffer.toString('hex', 0, 2)] || null;

/** Checks a whole file's bytes, unless it is binary. */
function checkContent(where, buffer) {
    const encoding = utf16(buffer);
    if (encoding) checkText(where, new TextDecoder(encoding).decode(buffer));
    else if (!isBinary(buffer)) checkText(where, buffer.toString('utf8'));
}

/** Runs git; any failure throws, so the check can never pass by accident. */
function git(args, input) {
    try {
        return execFileSync('git', ['--literal-pathspecs', ...args], { input, maxBuffer: 1 << 30, stdio: ['pipe', 'pipe', 'pipe'] });
    } catch (error) {
        throw new Error(`git ${args[0]} failed (${error.status ?? error.code})`);
    }
}

const fields = args => git(args).toString('utf8').split('\0').filter(Boolean);

function checkStaged() {
    const raw = fields(['diff', '--cached', '--raw', '-z', '-M', '--no-abbrev']);
    for (let i = 0; i < raw.length;) {
        const [, newMode, , oid, status] = raw[i++].split(' ');
        const paths = [raw[i++]];
        if (/^[RC]/.test(status)) paths.push(raw[i++]);
        const name = paths[paths.length - 1];
        if (status === 'D') continue;
        checkFileName(name);
        if (newMode === '160000') continue;
        const blob = git(['cat-file', 'blob', oid]);
        // git cannot diff UTF-16 by line, so all of it is checked.
        if (utf16(blob)) checkContent(mask(name), blob);
        if (utf16(blob) || isBinary(blob)) continue;

        const diff = git(['diff', '--cached', '-U0', '-M', '--inter-hunk-context=0', '--text',
            '--no-color', '--no-ext-diff', '--no-textconv', '--', ...paths]).toString('utf8');
        let number = 0; // 0 while in a header, where `+++ name` is not an added line
        for (const line of diff.split('\n')) {
            const hunk = /^@@ -\S+ \+(\d+)/.exec(line);
            if (hunk) number = Number(hunk[1]);
            else if (line.startsWith('diff --git ')) number = 0;
            else if (number && line.startsWith('+')) checkLine(mask(name), number++, line.slice(1));
        }
    }
}

function checkMessage(file) {
    let lines = fs.readFileSync(file, 'utf8').split('\n');
    let comment = '#';
    try {
        const set = execFileSync('git', ['config', '--get', 'core.commentChar'], { stdio: 'pipe' }).toString().trim();
        if (set && set !== 'auto') comment = set;
    } catch (error) {
        if (error.status !== 1) throw new Error('git config failed'); // 1 = not set
    }
    // Comment lines are dropped by git only when it opened an editor; with -m
    // they are part of the message. Its template tells the two apart.
    if (lines.some(line => line.startsWith(`${comment} Please enter the commit message`))) {
        const scissors = lines.findIndex(line => line.startsWith(`${comment} ------------------------ >8`));
        if (scissors !== -1) lines = lines.slice(0, scissors);
        lines = lines.map(line => line.startsWith(comment) ? '' : line);
    }
    checkText('commit message', lines.join('\n'));
}

/**
 * @param {string[]} oids
 * @returns {Buffer[]} The content of each object, from one git process
 */
function readObjects(oids) {
    if (!oids.length) return [];
    const output = git(['cat-file', '--batch'], oids.join('\n') + '\n');
    let at = 0;
    return oids.map(() => {
        const end = output.indexOf('\n', at);
        const size = Number(output.toString('utf8', at, end).split(' ')[2]);
        if (!Number.isInteger(size)) throw new Error('git cat-file could not read an object');
        at = end + 1 + size + 1;
        return output.subarray(end + 1, end + 1 + size);
    });
}

function checkAll() {
    const blobs = new Map(); // oid -> where it was first seen
    const names = new Set();
    const add = (mode, oid, name, prefix = '') => {
        if (!names.has(name)) checkFileName(name, prefix + mask(name));
        names.add(name);
        if (mode !== '160000' && !blobs.has(oid)) blobs.set(oid, prefix + mask(name));
    };

    for (const entry of fields(['ls-files', '-s', '-z'])) {
        const tab = entry.indexOf('\t');
        const [mode, oid] = entry.slice(0, tab).split(' ');
        add(mode, oid, entry.slice(tab + 1));
    }
    // Tracked files with edits that are not staged yet.
    for (const name of fields(['diff', '--name-only', '-z', '--diff-filter=d', '--ignore-submodules'])) {
        if (!fs.lstatSync(name).isFile()) continue;
        checkContent(mask(name), fs.readFileSync(name));
    }

    const commits = git(['rev-list', '--branches', '--tags']).toString().split('\n').filter(Boolean);
    for (const commit of commits) {
        for (const entry of fields(['ls-tree', '-r', '-z', '--full-tree', commit])) {
            const tab = entry.indexOf('\t');
            const [mode, , oid] = entry.slice(0, tab).split(' ');
            add(mode, oid, entry.slice(tab + 1), `${commit.slice(0, 7)}:`);
        }
    }
    readObjects([...blobs.keys()]).forEach((content, i) => checkContent([...blobs.values()][i], content));

    // Commits and annotated tags: who made them (each identity once, from the
    // header block) and the message, which is everything after it.
    const tags = [];
    for (const ref of git(['for-each-ref', '--format=%(objecttype) %(objectname) %(refname:short)', 'refs/heads', 'refs/tags']).toString().split('\n').filter(Boolean)) {
        const [type, oid, name] = ref.split(' ');
        for (const rule of rulesHit(name)) findings.add(`ref ${mask(name)}  ${rule}`);
        if (type === 'tag') tags.push(oid);
    }
    const messages = [...commits, ...tags];
    const identities = new Set();
    readObjects(messages).forEach((content, i) => {
        const text = content.toString('utf8');
        const body = text.indexOf('\n\n') + 2;
        const where = `${i < commits.length ? 'commit' : 'tag'} ${messages[i].slice(0, 7)}`;
        for (const [, role, identity] of text.slice(0, body).matchAll(/^(author|committer|tagger) (.*>)/gm)) {
            if (identities.has(identity)) continue;
            identities.add(identity);
            for (const rule of rulesHit(identity)) findings.add(`${where} ${role}  ${rule}`);
        }
        checkText(`${where} message`, text.slice(body));
    });
}

function main([mode, file, ...rest]) {
    const valid = !rest.length && (mode === '--message' ? file : (mode === '--staged' || mode === '--all') && !file);
    if (!valid) throw new Error('usage: check-private.js --staged | --all | --message <file>');
    words = loadWords();
    const messageFile = file && path.resolve(file);
    process.chdir(git(['rev-parse', '--show-toplevel']).toString().replace(/\n$/, ''));
    if (mode === '--staged') checkStaged();
    else if (mode === '--all') checkAll();
    else checkMessage(messageFile);
}

try {
    main(process.argv.slice(2));
    if (findings.size) {
        process.stderr.write(`check-private: private data found\n${[...findings].map(f => `  ${f}\n`).join('')}`);
        process.exitCode = 1;
    }
} catch (error) {
    // Only our own messages and error codes: others can quote a path or a line.
    console.error(`check-private: could not finish, so nothing is approved. ${error.code || error.message}`);
    process.exitCode = 2;
}
