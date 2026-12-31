/**
 * API tests for replies that go wrong: a fake AI provider on this machine, and
 * a server on a fresh temp data directory. No running server needed.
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

/** Makes the server's long timers 100 times faster: the 120 s limit takes 1.2 s. */
const FAST_CLOCK = `data:text/javascript,${encodeURIComponent(
    'const real = setTimeout; globalThis.setTimeout = (fn, ms, ...args) => real(fn, ms >= 100000 ? ms / 100 : ms, ...args);'
)}`;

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

describe('AI replies that go wrong', () => {
    let dataDir, child, base, provider;
    /** What the fake provider does with a request; each test sets its own. */
    let respond;

    before(async () => {
        dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tracker-ai-'));
        provider = http.createServer((req, res) => {
            let text = '';
            req.on('data', chunk => { text += chunk; });
            req.on('end', () => respond(JSON.parse(text), res));
        });
        await new Promise(resolve => provider.listen(0, '127.0.0.1', resolve));

        const port = await freePort();
        base = `http://127.0.0.1:${port}`;
        child = spawn(process.execPath, ['--import', FAST_CLOCK, SERVER], {
            env: { ...process.env, DATA_DIR: dataDir, PORT: String(port), RATE_LIMIT_DISABLED: '1' }, stdio: 'ignore'
        });
        for (let attempt = 0; ; attempt++) {
            try { await fetch(`${base}/api/install`); break; } catch (err) {
                if (attempt > 100) throw err;
                await new Promise(resolve => setTimeout(resolve, 50));
            }
        }
        await post('/api/install', { profileName: 'Demo', storage: 'json' });
        const added = await post('/api/ai/config/entries', {
            name: 'Fake', provider: 'custom', model: 'm', baseUrl: `http://127.0.0.1:${provider.address().port}/v1`
        });
        assert.strictEqual(added.status, 200);
    });
    after(async () => {
        child.kill();
        await new Promise(resolve => child.once('exit', resolve));
        provider.closeAllConnections();
        provider.close();
        fs.rmSync(dataDir, { recursive: true, force: true });
    });

    const post = (url, body) => fetch(base + url, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
    });
    const ask = () => post('/api/demo/ai/chat', { messages: [{ role: 'user', content: 'plan it' }] });
    /** Asks for a streamed reply and returns its last event. */
    const askStream = async () => {
        const text = await (await post('/api/demo/ai/chat/stream', { messages: [{ role: 'user', content: 'plan it' }] })).text();
        const [, event, data] = /event: (\w+)\ndata: (.*)\n\n$/.exec(text);
        return { event, ...JSON.parse(data) };
    };

    const toolCall = (args) => [{ index: 0, function: { name: 'propose_tasks', arguments: args } }];
    /** Answers with one message, streamed or whole, as the request asks. */
    const reply = (message, finish) => (body, res) => {
        if (!body.stream) return res.end(JSON.stringify({ choices: [{ message, finish_reason: finish }] }));
        for (const choice of [{ delta: message }, { delta: {}, finish_reason: finish }]) {
            res.write(`data: ${JSON.stringify({ choices: [choice] })}\n\n`);
        }
        res.end('data: [DONE]\n\n');
    };

    it('says when a reply was cut off, streamed or not', async () => {
        respond = reply({ content: 'I staged 12 tasks.', tool_calls: toolCall('{"tasks":[{"title":"On') }, 'length');
        assert.strictEqual((await (await ask()).json()).truncated, true);
        assert.strictEqual((await askStream()).truncated, true);

        respond = reply({ content: 'All of it.' }, 'stop');
        assert.strictEqual((await (await ask()).json()).truncated, false);
        assert.strictEqual((await askStream()).truncated, false);
    });

    it('keeps the good tasks of a reply with bad ones', async () => {
        respond = reply({ content: 'Here.', tool_calls: toolCall('{"tasks":[null,"x",{"title":"Good"}]}') }, 'stop');
        const res = await ask();
        assert.strictEqual(res.status, 200);
        assert.deepStrictEqual((await res.json()).tasks.map(t => t.title), ['Good']);

        respond = reply({ content: 'Here.', tool_calls: toolCall('{"tasks":{"title":"not a list"}}') }, 'stop');
        assert.strictEqual((await ask()).status, 200);
    });

    it('gives up on a provider that goes quiet after its first bytes', async () => {
        respond = (body, res) => res.write(body.stream ? `data: ${JSON.stringify({ choices: [{ delta: { content: 'Let me' } }] })}\n\n` : '{"choices":[');
        const [whole, streamed] = await Promise.all([ask(), askStream()]);
        assert.strictEqual(whole.status, 502);
        assert.match((await whole.json()).error, /did not respond within 120s/);
        assert.strictEqual(streamed.event, 'error');
        assert.match(streamed.error, /did not respond within 120s/);
    });

    it('lets a stream take longer than that while it keeps writing', async () => {
        respond = (body, res) => {
            let n = 0;
            const timer = setInterval(() => {
                res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: `${++n} ` } }] })}\n\n`);
                if (n === 6) { clearInterval(timer); res.end('data: [DONE]\n\n'); }
            }, 300);   // 1.8 s in all; the limit is 1.2 s here
        };
        const done = await askStream();
        assert.strictEqual(done.event, 'done');
        assert.strictEqual(done.narrative, '1 2 3 4 5 6');
    });
});
