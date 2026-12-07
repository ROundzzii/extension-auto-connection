const test = require('node:test');
const assert = require('node:assert/strict');
const sc = require('../../extension/synccore.js');

const ITER = 100000; // plus rapide que les 600 000 réels, même code
const kdf = { salt: sc.newSalt(), iterations: ITER };

const step = { origin: 'https://site.fr', path: '/', type: 'click', target: { css: '#go', tag: 'button', text: '', label: '', path: '', attrs: {}, chain: [] }, label: 'Cliquer' };
const rule = (id, updatedAt, over = {}) => ({ id, name: id, startUrl: `https://site.fr/${id}`, enabled: true, createdAt: 1000, updatedAt, steps: [step], ...over });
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

test('datation : modification locale, ajout, suppression (sans jamais réécrire les connexions)', () => {
  const now = 5000;
  const old = [rule('a', undefined), rule('b', undefined)];
  const meta = { a: 10, b: 10 };
  const changed = [{ ...old[0], name: 'renommée' }, rule('c', undefined)];
  const s = sc.stampChanges(old, changed, meta, [], now);
  assert.equal(s.changed, true);
  assert.deepEqual(s.meta, { a: now, c: now });
  assert.deepEqual(s.deletedRules, [{ id: 'b', deletedAt: now }]);
  assert.equal(changed[0].updatedAt, undefined, 'la connexion elle-même n’est pas touchée');
  assert.equal(meta.a, 10, 'l’entrée non plus');
});

test('datation : toujours plus récente que la version précédente (horloge en retard)', () => {
  const s = sc.stampChanges([rule('a', undefined)], [rule('a', undefined, { name: 'x' })], { a: 9000 }, [], 5000);
  assert.equal(s.meta.a, 9001);
  const d = sc.stampChanges([rule('a', undefined)], [], { a: 9000 }, [], 5000);
  assert.deepEqual(d.deletedRules, [{ id: 'a', deletedAt: 9001 }], 'la suppression l’emporte sur la dernière modification');
});

test('datation : une connexion qui arrive avec sa date (import d’un export) la garde', () => {
  const s = sc.stampChanges([], [rule('a', 1234)], {}, [], 5000);
  assert.deepEqual(s.meta, { a: 1234 });
});

test('datation : réimporter une connexion supprimée la ressuscite, partout', () => {
  const s = sc.stampChanges([], [rule('a', 10)], {}, [{ id: 'a', deletedAt: 50 }], 5000);
  assert.equal(s.meta.a, 5000);
  assert.deepEqual(s.deletedRules, []);
  const m = sc.mergeState({ rules: sc.withTimes([rule('a', 10)], s.meta), deletedRules: s.deletedRules }, { rules: [], deletedRules: [{ id: 'a', deletedAt: 50 }] }, 6000);
  assert.deepEqual(ids(m), ['a']);
});

test('datation : rien ne change → rien à écrire', () => {
  const r = [rule('a', undefined)];
  assert.equal(sc.stampChanges(r, structuredClone(r), { a: 10 }, [], 5000).changed, false);
});

test('withTimes : la date rangée à part prime, sinon celle de la connexion, sinon sa création', () => {
  const t = sc.withTimes([rule('a', 20), rule('b', 30), rule('c', undefined)], { a: 99 });
  assert.deepEqual(t.map((r) => r.updatedAt), [99, 30, 1000]);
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

test('robustesse : données d’une version plus récente → refusées sans rien réécrire', async () => {
  const key = await sc.deriveKey('p', kdf.salt, ITER);
  const env = await sc.encryptPayload(key, kdf, { app: 'AutoConnexion', version: sc.SYNC_FORMAT + 1, rules: [], deletedRules: [] });
  await assert.rejects(sc.decryptEnvelope(key, env), { code: 'version' });
});

test('robustesse : une connexion illisible par cette version est renvoyée telle quelle, jamais effacée', async () => {
  const key = await sc.deriveKey('p', kdf.salt, ITER);
  const future = { ...rule('f', 50), steps: [{ ...step, type: 'nouveau-type' }], nouveauChamp: 1 };
  const remote = await sc.decryptEnvelope(key, await sc.encryptPayload(key, kdf, sc.makePayload({ rules: [rule('a', 10), future], deletedRules: [] })));
  assert.deepEqual(remote.rules.map((r) => r.id), ['a']);
  assert.deepEqual(remote.passthrough, [future]);
  const m = sc.mergeState({ rules: [rule('b', 20, { startUrl: 'https://b.fr/' })], deletedRules: [] }, remote, 100);
  assert.deepEqual(ids(m), ['a', 'b'], 'jamais utilisée localement');
  const sent = sc.makePayload(m);
  assert.deepEqual(sent.rules.find((r) => r.id === 'f'), future, 'renvoyée intacte');
  assert.equal(sc.sameState(m, remote), false);
  // supprimée ailleurs : elle disparaît aussi du blob
  const gone = sc.mergeState({ rules: [], deletedRules: [{ id: 'f', deletedAt: 90 }] }, remote, 100);
  assert.deepEqual(gone.passthrough, []);
});

test('robustesse : connexion sans id valide → ni utilisée ni recopiée (pas de doublon à chaque synchro)', async () => {
  const key = await sc.deriveKey('p', kdf.salt, ITER);
  const remote = await sc.decryptEnvelope(key, await sc.encryptPayload(key, kdf, sc.makePayload({ rules: [{ ...rule('x', 10), id: '' }], deletedRules: [] })));
  assert.deepEqual(remote.rules, []);
  assert.deepEqual(remote.passthrough, []);
});

test('fusion : même page enregistrée sur deux appareils → seule la plus récente reste', () => {
  const vieux = rule('local', 10, { startUrl: 'https://site.fr/login' });
  const neuf = rule('distant', 20, { startUrl: 'https://site.fr/login' });
  const m1 = sc.mergeState({ rules: [vieux], deletedRules: [] }, { rules: [neuf], deletedRules: [] }, 1000);
  const m2 = sc.mergeState({ rules: [neuf], deletedRules: [] }, { rules: [vieux], deletedRules: [] }, 1000);
  assert.deepEqual(ids(m1), ['distant']);
  assert.deepEqual(ids(m2), ['distant']);
  assert.deepEqual(m1.deletedRules, [{ id: 'local', deletedAt: 1000 }], 'la suppression se propage');
  // à date égale, le choix est le même partout
  const a = rule('a', 10, { startUrl: 'https://s.fr/' });
  const b = rule('b', 10, { startUrl: 'https://s.fr/' });
  assert.deepEqual(ids(sc.mergeState({ rules: [a], deletedRules: [] }, { rules: [b], deletedRules: [] }, 1000)), ids(sc.mergeState({ rules: [b], deletedRules: [] }, { rules: [a], deletedRules: [] }, 1000)));
});

test('fusion : appliquer deux fois le même résultat ne change plus rien (convergence)', () => {
  const local = { rules: [rule('a', 30), rule('b', 5, { startUrl: 'https://b.fr/' })], deletedRules: [{ id: 'z', deletedAt: 7 }] };
  const remote = { rules: [rule('a', 10), rule('c', 40, { startUrl: 'https://c.fr/' })], deletedRules: [{ id: 'b', deletedAt: 6 }], passthrough: [] };
  const m = sc.mergeState(local, remote, 1000);
  const again = sc.mergeState({ rules: m.rules, deletedRules: m.deletedRules }, m, 1000);
  assert.ok(sc.sameState(m, again));
});
