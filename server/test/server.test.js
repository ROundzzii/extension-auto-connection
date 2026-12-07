const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { createServer, sha256 } = require('../server.js');

const TOKEN = 'jeton-de-test-alice-0123456789';
const TOKEN_BOB = 'jeton-de-test-bob-0123456789';
const env = (n = 1) => JSON.stringify({ v: 1, kdf: { salt: 'c2Vs', iterations: 600000 }, iv: 'aXY=', ct: 'Y2hpZmZyw6k=' + n });

let server, base, dataDir, logs;

async function start(opts = {}) {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-sync-'));
  fs.writeFileSync(path.join(dataDir, 'tokens.json'), JSON.stringify({ [sha256(TOKEN)]: 'alice', [sha256(TOKEN_BOB)]: 'bob' }));
  logs = [];
  server = createServer({ dataDir, log: (l) => logs.push(l), ...opts });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
}
async function stop() {
  await new Promise((r) => server.close(r));
  fs.rmSync(dataDir, { recursive: true, force: true });
}

const req = (method, headers = {}, body) => fetch(base + '/v1/blob', { method, headers, body });
const auth = (t = TOKEN) => ({ authorization: 'Bearer ' + t });
const put = (headers, body = env()) => req('PUT', { ...auth(), 'content-type': 'application/json', ...headers }, body);

test.describe('serveur de synchro', () => {
  test.beforeEach(() => start());
  test.afterEach(stop);

  test('health sans authentification', async () => {
    const r = await fetch(base + '/v1/health');
    assert.equal(r.status, 200);
    assert.equal(await r.text(), 'ok');
  });

  test('refuse sans jeton ou avec un mauvais jeton', async () => {
    assert.equal((await req('GET')).status, 401);
    assert.equal((await req('GET', auth('mauvais'))).status, 401);
    assert.equal((await req('GET', { authorization: 'Basic ' + TOKEN })).status, 401);
    assert.equal((await put({ 'if-none-match': '*' }, env())).status, 200 /* alice */);
    assert.equal((await req('PUT', { ...auth('mauvais'), 'content-type': 'application/json', 'if-none-match': '*' }, env())).status, 401);
  });

  test('cycle complet : 404, première écriture, lecture, mise à jour avec ETag', async () => {
    assert.equal((await req('GET', auth())).status, 404);
    const first = await put({ 'if-none-match': '*' });
    assert.equal(first.status, 200);
    const etag = first.headers.get('etag');
    assert.match(etag, /^"[0-9a-f]{32}"$/);

    const got = await req('GET', auth());
    assert.equal(got.status, 200);
    assert.equal(got.headers.get('etag'), etag);
    assert.equal(await got.text(), env());

    const second = await put({ 'if-match': etag }, env(2));
    assert.equal(second.status, 200);
    assert.notEqual(second.headers.get('etag'), etag);
  });

  test('412 sur un ETag périmé ou une première écriture en double', async () => {
    const etag = (await put({ 'if-none-match': '*' })).headers.get('etag');
    assert.equal((await put({ 'if-match': etag }, env(2))).status, 200);
    assert.equal((await put({ 'if-match': etag }, env(3))).status, 412, 'un autre appareil a écrit entre-temps');
    assert.equal((await put({ 'if-none-match': '*' }, env(4))).status, 412);
    assert.equal(await (await req('GET', auth())).text(), env(2), 'le blob n’a pas été écrasé');
  });

  test('428 sans condition, 415 sans JSON, 400 si ce n’est pas une enveloppe', async () => {
    assert.equal((await put({})).status, 428);
    assert.equal((await req('PUT', { ...auth(), 'content-type': 'text/plain', 'if-none-match': '*' }, env())).status, 415);
    assert.equal((await put({ 'if-none-match': '*' }, '{"rules": []}')).status, 400);
    assert.equal((await put({ 'if-none-match': '*' }, 'pas du json')).status, 400);
  });

  test('limite de taille : 1 Mo', async () => {
    const big = JSON.stringify({ v: 1, kdf: { salt: 's', iterations: 1 }, iv: 'i', ct: 'x'.repeat(1024 * 1024) });
    assert.equal((await put({ 'if-none-match': '*' }, big)).status, 413);
    assert.equal((await req('GET', auth())).status, 404);
  });

  test('chaque utilisateur a son propre blob', async () => {
    await put({ 'if-none-match': '*' });
    assert.equal((await req('GET', auth(TOKEN_BOB))).status, 404);
  });

  test('écritures simultanées : une seule passe avec le même ETag', async () => {
    const etag = (await put({ 'if-none-match': '*' })).headers.get('etag');
    const codes = await Promise.all([1, 2, 3, 4, 5].map((n) => put({ 'if-match': etag }, env(10 + n)).then((r) => r.status)));
    assert.deepEqual(codes.sort(), [200, 412, 412, 412, 412]);
  });

  test('aucune fuite de jeton ni de contenu dans les journaux', async () => {
    await put({ 'if-none-match': '*' });
    await req('GET', auth());
    await req('GET', auth('mauvais-jeton-secret'));
    const all = logs.join('\n');
    assert.ok(logs.length >= 3);
    for (const secret of [TOKEN, 'mauvais-jeton-secret', 'Y2hpZmZyw6k', sha256(TOKEN)]) assert.equal(all.includes(secret), false, secret);
    assert.match(all, /PUT \/v1\/blob 200 .* user=alice/);
  });

  test('CORS : extensions acceptées, sites refusés', async () => {
    const ok = await fetch(base + '/v1/blob', { method: 'OPTIONS', headers: { origin: 'chrome-extension://abcdefghijklmnop', 'access-control-request-method': 'PUT' } });
    assert.equal(ok.status, 204);
    assert.equal(ok.headers.get('access-control-allow-origin'), 'chrome-extension://abcdefghijklmnop');
    assert.match(ok.headers.get('access-control-allow-headers'), /If-Match/);
    const ff = await req('GET', { ...auth(), origin: 'moz-extension://1234-abcd' });
    assert.equal(ff.headers.get('access-control-allow-origin'), 'moz-extension://1234-abcd');
    const evil = await req('GET', { ...auth(), origin: 'https://evil.example' });
    assert.equal(evil.headers.get('access-control-allow-origin'), null);
  });

  test('le blob est stocké tel quel, fichier par utilisateur, sans fichier temporaire restant', async () => {
    await put({ 'if-none-match': '*' });
    assert.deepEqual(fs.readdirSync(path.join(dataDir, 'blobs')), ['alice.json']);
  });

  test('historique : les 10 dernières versions remplacées sont gardées', async () => {
    let etag = (await put({ 'if-none-match': '*' }, env(0))).headers.get('etag');
    for (let n = 1; n <= 12; n++) etag = (await put({ 'if-match': etag }, env(n))).headers.get('etag');
    const dir = path.join(dataDir, 'blobs', 'history', 'alice');
    const files = fs.readdirSync(dir).sort();
    assert.equal(files.length, 10);
    assert.equal(fs.readFileSync(path.join(dir, files.at(-1)), 'utf8'), env(11), 'la plus récente = la version d’avant');
    assert.equal(fs.readFileSync(path.join(dir, files[0]), 'utf8'), env(2));
    assert.equal(fs.readdirSync(path.join(dataDir, 'blobs')).includes('alice.json'), true);
  });
});

test('limitation de débit par IP et par utilisateur', async () => {
  await start({ rateLimit: 3 });
  try {
    const codes = [];
    for (let i = 0; i < 5; i++) codes.push((await req('GET', auth())).status);
    assert.deepEqual(codes, [404, 404, 404, 429, 429]);
    const r = await req('GET', auth());
    assert.ok(Number(r.headers.get('retry-after')) > 0);
    // les mauvais jetons comptent aussi (pas de force brute)
  } finally {
    await stop();
  }
});

test('derrière le proxy, la limite suit l’IP du client, pas celle du proxy', async () => {
  await start({ rateLimit: 2, trustProxy: true });
  try {
    const from = (ip, t) => req('GET', { ...auth(t), 'x-forwarded-for': ip });
    assert.equal((await from('1.1.1.1', 'x')).status, 401);
    assert.equal((await from('1.1.1.1', 'x')).status, 401);
    assert.equal((await from('1.1.1.1', 'x')).status, 429);
    assert.equal((await from('2.2.2.2', TOKEN)).status, 404, 'un autre client n’est pas bloqué');
  } finally {
    await stop();
  }
});

test('add-user.js : jeton affiché une fois, seule son empreinte est stockée', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-sync-'));
  try {
    const out = execFileSync(process.execPath, [path.join(__dirname, '..', 'add-user.js'), 'carole'], { env: { ...process.env, DATA_DIR: dir }, encoding: 'utf8' });
    const token = out.trim().split('\n').pop();
    assert.match(token, /^[A-Za-z0-9_-]{43}$/);
    const stored = fs.readFileSync(path.join(dir, 'tokens.json'), 'utf8');
    assert.equal(stored.includes(token), false);
    assert.deepEqual(JSON.parse(stored), { [sha256(token)]: 'carole' });
    assert.equal(fs.statSync(path.join(dir, 'tokens.json')).mode & 0o777, 0o600);
    assert.throws(() => execFileSync(process.execPath, [path.join(__dirname, '..', 'add-user.js'), '../evil'], { env: { ...process.env, DATA_DIR: dir }, stdio: 'pipe' }));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
