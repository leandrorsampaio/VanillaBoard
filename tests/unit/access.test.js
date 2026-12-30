/**
 * Unit tests for lib/access.js — the Cloudflare Access token check that
 * worker.js puts in front of every request on Cloudflare.
 *
 * Keys are generated here with WebCrypto and served by a stand-in for the
 * team's certs endpoint, so nothing leaves the machine.
 *
 * Run with: node --test tests/unit/access.test.js
 */

const { describe, it, before } = require('node:test');
const assert = require('node:assert');

const createAccessCheck = require('../../lib/access');

const TEAM = 'https://example-team.cloudflareaccess.com';
const AUD = 'aud-tag-0123456789';
const NOW = Date.UTC(2026, 10, 12, 12, 0, 0);
const seconds = NOW / 1000;

const RSA = { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' };

const base64url = (bytes) => Buffer.from(bytes).toString('base64url');

/** Signs claims as an RS256 JWT with the given private key. */
async function sign(privateKey, claims, header = { alg: 'RS256', kid: 'key-1', typ: 'JWT' }) {
    const head = base64url(JSON.stringify(header));
    const body = base64url(JSON.stringify(claims));
    const signature = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', privateKey, new TextEncoder().encode(`${head}.${body}`));
    return `${head}.${body}.${base64url(new Uint8Array(signature))}`;
}

describe('Access token check', () => {
    let teamKey;
    let strangerKey;
    let certsFetches = 0;
    let check;

    /** Claims Access would send for this application, valid for an hour. */
    const claims = (overrides = {}) => ({
        iss: TEAM, aud: [AUD], email: 'me@example.com',
        iat: seconds - 60, nbf: seconds - 60, exp: seconds + 3600,
        ...overrides
    });

    before(async () => {
        teamKey = await crypto.subtle.generateKey(RSA, true, ['sign', 'verify']);
        strangerKey = await crypto.subtle.generateKey(RSA, true, ['sign', 'verify']);
        const jwk = { ...(await crypto.subtle.exportKey('jwk', teamKey.publicKey)), kid: 'key-1', alg: 'RS256', use: 'sig' };

        check = createAccessCheck({
            teamDomain: TEAM + '/',   // a trailing slash is forgiven
            audience: AUD,
            now: () => NOW,
            fetchKeys: async (url) => {
                assert.strictEqual(url, `${TEAM}/cdn-cgi/access/certs`);
                certsFetches++;
                return Response.json({ keys: [jwk], public_cert: {}, public_certs: [] });
            }
        });
    });

    it('accepts a valid token, and returns its claims', async () => {
        const result = await check.verify(await sign(teamKey.privateKey, claims()));
        assert.strictEqual(result.ok, true);
        assert.strictEqual(result.claims.email, 'me@example.com');
    });

    it('accepts aud as a plain string too', async () => {
        const result = await check.verify(await sign(teamKey.privateKey, claims({ aud: AUD })));
        assert.strictEqual(result.ok, true);
    });

    it('caches the keys between requests', async () => {
        await check.verify(await sign(teamKey.privateKey, claims()));
        assert.strictEqual(certsFetches, 1);
    });

    it('lets every request of a cold start wait on the one key fetch', async () => {
        const jwk = { ...(await crypto.subtle.exportKey('jwk', teamKey.publicKey)), kid: 'key-1', alg: 'RS256', use: 'sig' };
        let fetches = 0;
        const cold = createAccessCheck({
            teamDomain: TEAM,
            audience: AUD,
            now: () => NOW,
            fetchKeys: async () => {
                fetches++;
                await new Promise(resolve => setTimeout(resolve, 20));
                return Response.json({ keys: [jwk] });
            }
        });
        const token = await sign(teamKey.privateKey, claims());
        const results = await Promise.all(Array.from({ length: 20 }, () => cold.verify(token)));
        assert.deepStrictEqual(results.map(r => r.ok), Array(20).fill(true));
        assert.strictEqual(fetches, 1);
    });

    it('retries the key fetch after one that failed', async () => {
        const jwk = { ...(await crypto.subtle.exportKey('jwk', teamKey.publicKey)), kid: 'key-1', alg: 'RS256', use: 'sig' };
        let fetches = 0;
        const flaky = createAccessCheck({
            teamDomain: TEAM,
            audience: AUD,
            now: () => NOW,
            fetchKeys: async () => (++fetches === 1
                ? new Response('unavailable', { status: 503 })
                : Response.json({ keys: [jwk] }))
        });
        const token = await sign(teamKey.privateKey, claims());
        assert.strictEqual((await flaky.verify(token)).ok, false);
        assert.strictEqual((await flaky.verify(token)).ok, true);
        assert.strictEqual(fetches, 2);
    });

    it('refuses an expired token', async () => {
        const result = await check.verify(await sign(teamKey.privateKey, claims({ exp: seconds - 1 })));
        assert.deepStrictEqual(result, { ok: false, reason: 'Expired' });
    });

    it('refuses a token not yet valid', async () => {
        const result = await check.verify(await sign(teamKey.privateKey, claims({ nbf: seconds + 600 })));
        assert.deepStrictEqual(result, { ok: false, reason: 'Not yet valid' });
    });

    it('refuses a token for another application', async () => {
        const result = await check.verify(await sign(teamKey.privateKey, claims({ aud: ['someone-else'] })));
        assert.deepStrictEqual(result, { ok: false, reason: 'Wrong audience' });
    });

    it('refuses a token from another team', async () => {
        const result = await check.verify(await sign(teamKey.privateKey, claims({ iss: 'https://evil.cloudflareaccess.com' })));
        assert.deepStrictEqual(result, { ok: false, reason: 'Wrong issuer' });
    });

    it('refuses a bad signature, even under the right key id', async () => {
        const forged = await check.verify(await sign(strangerKey.privateKey, claims()));
        assert.deepStrictEqual(forged, { ok: false, reason: 'Bad signature' });

        // A valid token whose payload was swapped after signing.
        const [head, , signature] = (await sign(teamKey.privateKey, claims())).split('.');
        const tampered = `${head}.${base64url(JSON.stringify(claims({ email: 'admin@example.com' })))}.${signature}`;
        assert.deepStrictEqual(await check.verify(tampered), { ok: false, reason: 'Bad signature' });
    });

    it('refuses anything that is not an RS256 token', async () => {
        const none = await sign(teamKey.privateKey, claims(), { alg: 'none', kid: 'key-1' });
        assert.deepStrictEqual(await check.verify(none), { ok: false, reason: 'Unexpected algorithm' });
        assert.deepStrictEqual(await check.verify('not-a-jwt'), { ok: false, reason: 'Malformed token' });
        assert.deepStrictEqual(await check.verify('a.b.c'), { ok: false, reason: 'Token could not be checked' });
        assert.deepStrictEqual(await check.verify(null), { ok: false, reason: 'No Access token' });
    });

    it('refuses an unknown key id', async () => {
        const result = await check.verify(await sign(teamKey.privateKey, claims(), { alg: 'RS256', kid: 'key-9' }));
        assert.deepStrictEqual(result, { ok: false, reason: 'Unknown signing key' });
    });

    it('refuses everything when it is not configured', async () => {
        const token = await sign(teamKey.privateKey, claims());
        for (const config of [{}, { teamDomain: TEAM }, { audience: AUD }, { teamDomain: '  ', audience: AUD }]) {
            const unconfigured = createAccessCheck({ ...config, fetchKeys: () => assert.fail('must not fetch') });
            assert.strictEqual(unconfigured.configured, false);
            assert.deepStrictEqual(await unconfigured.verify(token), { ok: false, reason: 'Access is not configured' });
        }
    });
});
