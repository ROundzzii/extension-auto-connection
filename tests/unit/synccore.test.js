const test = require('node:test');
const assert = require('node:assert/strict');
const sc = require('../../extension/synccore.js');

const ITER = 100000; // plus rapide que les 600 000 réels, même code
const kdf = { salt: sc.newSalt(), iterations: ITER };

const step = { origin: 'https://site.fr', path: '/', type: 'click', target: { css: '#go', tag: 'button', text: '', label: '', path: '', attrs: {}, chain: [] }, label: 'Cliquer' };
const rule = (id, updatedAt, over = {}) => ({ id, name: id, startUrl: 'https://site.fr/', enabled: true, createdAt: 1000, updatedAt, steps: [step], ...over });
const ids = (s) => s.rules.map((r) => r.id).sort();

test('chiffrement : aller-retour', async () => {
  const key = await sc.deriveKey('ma phrase secrète', kdf.salt, ITER);
  const env = await sc.encryptPayload(key, kdf, sc.makePayload({ rules: [rule('a', 2000)], deletedRules: [{ id: 'z', deletedAt: 3000 }] }));
  assert.equal(env.v, 1);
  assert.equal(env.kdf.salt, kdf.salt);
  assert.equal(JSON.stringify(env).includes('site.fr'), false, 'rien en clair dans le blob');
  const back = await sc.decryptEnvelope(key, env);
  assert.deepEqual(back.rules, [rule('a', 2000)]);
  assert.deepEqual(back.deletedRules, [{ id: 'z', deletedAt: 3000 }]);
});

test('chiffrement : un IV neuf à chaque envoi', async () => {
  const key = await sc.deriveKey('ma phrase secrète', kdf.salt, ITER);
  const p = sc.makePayload({ rules: [], deletedRules: [] });
  const [a, b] = await Promise.all([sc.encryptPayload(key, kdf, p), sc.encryptPayload(key, kdf, p)]);
  assert.notEqual(a.iv, b.iv);
});

test('chiffrement : mauvaise phrase secrète → erreur claire', async () => {
  const key = await sc.deriveKey('bonne phrase', kdf.salt, ITER);
  const env = await sc.encryptPayload(key, kdf, sc.makePayload({ rules: [], deletedRules: [] }));
  const wrong = await sc.deriveKey('mauvaise phrase', kdf.salt, ITER);
  await assert.rejects(sc.decryptEnvelope(wrong, env), (e) => e.code === 'passphrase' && /Phrase secrète incorrecte/.test(e.message));
});

test('chiffrement : blob altéré ou mal formé refusé', async () => {
  const key = await sc.deriveKey('bonne phrase', kdf.salt, ITER);
  const env = await sc.encryptPayload(key, kdf, sc.makePayload({ rules: [], deletedRules: [] }));
  const ct = Buffer.from(env.ct, 'base64');
  ct[0] ^= 1;
  await assert.rejects(sc.decryptEnvelope(key, { ...env, ct: ct.toString('base64') }), { code: 'passphrase' });
  assert.throws(() => sc.parseEnvelope({ ...env, v: 2 }), { code: 'format' });
  assert.throws(() => sc.parseEnvelope({ ...env, kdf: { ...env.kdf, iterations: 1e9 } }), { code: 'format' }, 'serveur qui imposerait un calcul énorme');
  assert.throws(() => sc.parseEnvelope({ ...env, kdf: { ...env.kdf, iterations: 10 } }), { code: 'format' }, 'serveur qui imposerait une clé faible');
});

test('chiffrement : le contenu déchiffré est assaini comme un import', async () => {
  const key = await sc.deriveKey('p', kdf.salt, ITER);
  const evil = { app: 'AutoConnexion', version: 1, rules: [rule('a', 2000, { startUrl: 'javascript:alert(1)' }), rule('b', 2000, { extra: 1 })], deletedRules: [{ id: 'x', deletedAt: 'non' }] };
  const back = await sc.decryptEnvelope(key, await sc.encryptPayload(key, kdf, evil));
  assert.deepEqual(back.rules.map((r) => r.id), ['b']);
  assert.equal('extra' in back.rules[0], false);
  assert.deepEqual(back.deletedRules, []);
});

test('fusion : ajout des deux côtés', () => {
  const m = sc.mergeState({ rules: [rule('a', 10)], deletedRules: [] }, { rules: [rule('b', 10)], deletedRules: [] }, 100);
  assert.deepEqual(ids(m), ['a', 'b']);
});

test('fusion : la modification la plus récente gagne, dans les deux sens', () => {
  const local = { rules: [rule('a', 10, { name: 'vieux' }), rule('b', 30, { name: 'neuf local' })], deletedRules: [] };
  const remote = { rules: [rule('a', 20, { name: 'neuf distant' }), rule('b', 5, { name: 'vieux' })], deletedRules: [] };
  const m = sc.mergeState(local, remote, 100);
  assert.equal(m.rules.find((r) => r.id === 'a').name, 'neuf distant');
  assert.equal(m.rules.find((r) => r.id === 'b').name, 'neuf local');
});

test('fusion : une suppression plus récente l’emporte, une modification plus récente aussi', () => {
  const now = 1e6;
  const supprimee = sc.mergeState({ rules: [rule('a', 10)], deletedRules: [] }, { rules: [], deletedRules: [{ id: 'a', deletedAt: 20 }] }, now);
  assert.deepEqual(supprimee.rules, []);
  assert.deepEqual(supprimee.deletedRules, [{ id: 'a', deletedAt: 20 }]);
  const modifiee = sc.mergeState({ rules: [rule('a', 30)], deletedRules: [] }, { rules: [], deletedRules: [{ id: 'a', deletedAt: 20 }] }, now);
  assert.deepEqual(ids(modifiee), ['a']);
});

test('fusion : conflit à date égale → même résultat sur les deux appareils', () => {
  const x = rule('a', 10, { name: 'X' });
  const y = rule('a', 10, { name: 'Y' });
  const m1 = sc.mergeState({ rules: [x], deletedRules: [] }, { rules: [y], deletedRules: [] }, 100);
  const m2 = sc.mergeState({ rules: [y], deletedRules: [] }, { rules: [x], deletedRules: [] }, 100);
  assert.deepEqual(m1, m2);
});

test('fusion : les pierres tombales de plus de 90 jours sont purgées', () => {
  const now = 200 * 86400000;
  const m = sc.mergeState({ rules: [], deletedRules: [{ id: 'old', deletedAt: now - 91 * 86400000 }] }, { rules: [], deletedRules: [{ id: 'new', deletedAt: now - 1 }] }, now);
  assert.deepEqual(m.deletedRules.map((t) => t.id), ['new']);
});

test('datation : modification locale, ajout, suppression', () => {
  const now = 5000;
  const old = [rule('a', 10), rule('b', 10)];
  const changed = [{ ...old[0], name: 'renommée' }, rule('c', undefined)];
  const s = sc.stampChanges(old, changed, [], now);
  assert.equal(s.changed, true);
  assert.equal(s.rules[0].updatedAt, now);
  assert.equal(s.rules[1].updatedAt, now, 'nouvelle connexion datée');
  assert.deepEqual(s.deletedRules, [{ id: 'b', deletedAt: now }]);
});

test('datation : ne touche pas à une version plus récente écrite par la synchro', () => {
  const s = sc.stampChanges([rule('a', 10)], [rule('a', 20, { name: 'distant' })], [{ id: 'b', deletedAt: 15 }], 5000);
  assert.equal(s.changed, false);
  assert.equal(s.rules[0].updatedAt, 20);
});

test('datation : une page restée ouverte qui réécrit une ancienne date est quand même datée', () => {
  const s = sc.stampChanges([rule('a', 20)], [rule('a', 10, { enabled: false })], [], 5000);
  assert.equal(s.rules[0].updatedAt, 5000);
});

test('datation : réimporter une connexion supprimée la ressuscite', () => {
  const s = sc.stampChanges([], [rule('a', 10)], [{ id: 'a', deletedAt: 50 }], 5000);
  assert.equal(s.rules[0].updatedAt, 5000);
  assert.deepEqual(s.deletedRules, []);
  const m = sc.mergeState({ rules: s.rules, deletedRules: s.deletedRules }, { rules: [], deletedRules: [{ id: 'a', deletedAt: 50 }] }, 6000);
  assert.deepEqual(ids(m), ['a']);
});

test('datation : rien ne change → rien à écrire', () => {
  const r = [rule('a', 10)];
  assert.equal(sc.stampChanges(r, structuredClone(r), [], 5000).changed, false);
});

test('adresse du serveur : https obligatoire sauf en local', () => {
  assert.equal(sc.checkServerUrl(' https://sync.exemple.fr/ '), 'https://sync.exemple.fr');
  assert.equal(sc.checkServerUrl('https://exemple.fr/sync/'), 'https://exemple.fr/sync');
  assert.equal(sc.checkServerUrl('http://127.0.0.1:8080'), 'http://127.0.0.1:8080');
  assert.equal(sc.checkServerUrl('http://localhost:8080'), 'http://localhost:8080');
  for (const bad of ['http://sync.exemple.fr', 'ftp://x', 'pas une url', 'https://a:b@x.fr', 'https://x.fr/?t=1']) {
    assert.throws(() => sc.checkServerUrl(bad), { code: 'url' }, bad);
  }
  assert.equal(sc.serverOriginPattern('https://sync.exemple.fr:8443/x'), 'https://sync.exemple.fr/*');
});
