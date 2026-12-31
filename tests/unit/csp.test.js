/**
 * Unit tests for the Content-Security-Policy header. Loads the app without
 * starting it (as worker.js does), so no server is needed.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const { app } = require('../../server.js');

const PUBLIC = path.join(__dirname, '..', '..', 'public');

describe('Content-Security-Policy', () => {
    it('names the hash of every inline script', async () => {
        const res = await app.fetch(new Request('http://localhost/api/install'));
        const policy = res.headers.get('Content-Security-Policy');
        const scripts = policy.split('; ').find(part => part.startsWith('script-src '));
        const used = [];
        for (const page of fs.readdirSync(PUBLIC).filter(file => file.endsWith('.html'))) {
            const html = fs.readFileSync(path.join(PUBLIC, page), 'utf8');
            for (const [, code] of html.matchAll(/<script>([\s\S]*?)<\/script>/g)) {
                const hash = `'sha256-${crypto.createHash('sha256').update(code).digest('base64')}'`;
                used.push(hash);
                assert.ok(scripts.includes(hash), `${page}: an inline script changed. Put ${hash} in CONTENT_SECURITY_POLICY in server.js.`);
            }
        }
        assert.strictEqual(scripts.match(/sha256-/g).length, used.length, 'a hash in the policy is not used any more');
        assert.ok(!scripts.includes('unsafe'));
    });

    it('is on refused requests too, and keeps other sites from framing the board', async () => {
        const res = await app.fetch(new Request('http://localhost/nowhere', { headers: { host: 'evil.example' } }));
        assert.match(res.headers.get('Content-Security-Policy'), /frame-ancestors 'self'$/);
    });
});
