// Synchronisation entre deux « appareils » : deux profils Chromium distincts avec l'extension,
// et un vrai serveur de synchro lancé dans le test.
const { test, expect, chromium } = require('@playwright/test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createServer, sha256 } = require('../../server/server.js');

const EXT = path.join(__dirname, '..', '..', 'dist', 'test');
const TOKEN = 'jeton-e2e-' + 'x'.repeat(30);
const PASS = 'une phrase secrète de test';

let server, url, dataDir;
const devices = [];

test.describe.configure({ mode: 'serial' }); // les tests réutilisent les appareils des précédents

async function device() {
  const ctx = await chromium.launchPersistentContext(fs.mkdtempSync(path.join(os.tmpdir(), 'ac-')), {
    channel: 'chromium',
    args: [`--disable-extensions-except=${EXT}`, `--load-extension=${EXT}`],
  });
  const sw = ctx.serviceWorkers()[0] || (await ctx.waitForEvent('serviceworker'));
  const options = await ctx.newPage();
  await options.goto(new URL('options/options.html', sw.url()).href);
  const d = { ctx, sw, options, store: (k) => sw.evaluate((key) => chrome.storage.local.get(key), k) };
  devices.push(d);
  return d;
}

async function activate(d, pass = PASS) {
  await d.options.fill('#sync-url', url);
  await d.options.fill('#sync-token', TOKEN);
  await d.options.fill('#sync-pass', pass);
  await d.options.fill('#sync-pass2', pass);
  await d.options.click('#sync-on');
}

const syncNow = async (d) => {
  await d.options.click('#sync-now');
  await expect(d.options.locator('#sync-msg')).toHaveText('Synchronisé.');
};

const rule = (id, name) => ({
  id, name, startUrl: `https://${id}.exemple.fr/`, enabled: true, createdAt: Date.now(),
  steps: [{ origin: `https://${id}.exemple.fr`, path: '/', type: 'click', label: 'Cliquer', target: { css: '#go', tag: 'button', text: '', label: '', path: '', attrs: {}, chain: [] } }],
});

test.beforeAll(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-sync-'));
  fs.writeFileSync(path.join(dataDir, 'tokens.json'), JSON.stringify({ [sha256(TOKEN)]: 'e2e' }));
  server = createServer({ dataDir, log: () => {} });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  url = `http://127.0.0.1:${server.address().port}`;
});

test.afterAll(async () => {
  for (const d of devices) await d.ctx.close();
  server?.close();
});

test('deux appareils : ajout, modification et suppression se propagent, chiffrés', async () => {
  const a = await device();
  await a.sw.evaluate((r) => chrome.storage.local.set({ rules: r }), [rule('alpha', 'Alpha'), rule('beta', 'Beta')]);
  await activate(a);
  await expect(a.options.locator('#sync-msg')).toHaveText('Synchronisation activée.');
  await expect(a.options.locator('#sync-active')).toBeVisible();

  // Le serveur n'a qu'un blob chiffré : aucun nom ni adresse de site en clair.
  const blob = fs.readFileSync(path.join(dataDir, 'blobs', 'e2e.json'), 'utf8');
  expect(blob).not.toContain('exemple.fr');
  expect(blob).not.toContain('Alpha');
  expect(JSON.parse(blob).kdf.iterations).toBe(600000);
  // La phrase secrète n'est stockée nulle part dans l'extension.
  expect(JSON.stringify(await a.store(null))).not.toContain(PASS);
  // La clé est gardée non exportable dans IndexedDB (pas de repli dans storage.local).
  expect((await a.store('syncKeyRaw')).syncKeyRaw).toBeUndefined();
  expect(await a.sw.evaluate(async () => { const k = await loadSyncKey(); return k && k.extractable; })).toBe(false);

  // Deuxième appareil : il récupère les connexions du premier.
  const b = await device();
  await activate(b);
  await expect(b.options.locator('#sync-msg')).toHaveText('Synchronisation activée.');
  expect((await b.store('rules')).rules.map((r) => r.name).sort()).toEqual(['Alpha', 'Beta']);

  // B renomme Alpha et supprime Beta ; A le voit après synchro.
  const metaBefore = (await b.store('ruleMeta')).ruleMeta.alpha;
  await b.sw.evaluate(async () => {
    const { rules } = await chrome.storage.local.get('rules');
    rules.find((r) => r.id === 'alpha').name = 'Alpha renommée';
    await chrome.storage.local.set({ rules: rules.filter((r) => r.id !== 'beta') });
  });
  await expect.poll(async () => (await b.store('ruleMeta')).ruleMeta.alpha).toBeGreaterThan(metaBefore); // datée par le background
  await syncNow(b);
  await syncNow(a);
  const { rules, deletedRules } = await a.store(['rules', 'deletedRules']);
  expect(rules.map((r) => r.name)).toEqual(['Alpha renommée']);
  expect(deletedRules.map((t) => t.id)).toEqual(['beta']);

  // Synchro automatique (≈ 5 s) après une modification locale, sans bouton.
  const readBlob = () => fs.readFileSync(path.join(dataDir, 'blobs', 'e2e.json'), 'utf8');
  const before = readBlob();
  await a.sw.evaluate(async (r) => {
    const { rules } = await chrome.storage.local.get('rules');
    await chrome.storage.local.set({ rules: [...rules, r] });
  }, rule('gamma', 'Gamma'));
  await expect.poll(readBlob, { timeout: 15000 }).not.toBe(before);
  await syncNow(b);
  expect((await b.store('rules')).rules.map((r) => r.name).sort()).toEqual(['Alpha renommée', 'Gamma']);
});

test('mauvaise phrase secrète : refusée avec un message clair, rien n’est activé', async () => {
  const c = await device();
  await activate(c, 'pas la bonne phrase');
  await expect(c.options.locator('#sync-msg')).toContainText('Phrase secrète incorrecte');
  await expect(c.options.locator('#sync-form')).toBeVisible();
  expect((await c.store('syncConfig')).syncConfig).toBeUndefined();
});

test('mauvais jeton : refusé avec un message clair', async () => {
  const d = await device();
  await d.options.fill('#sync-url', url);
  await d.options.fill('#sync-token', 'mauvais');
  await d.options.fill('#sync-pass', PASS);
  await d.options.fill('#sync-pass2', PASS);
  await d.options.click('#sync-on');
  await expect(d.options.locator('#sync-msg')).toHaveText('Jeton d’accès refusé par le serveur.');
});

test('annuler : une connexion supprimée par la synchro se restaure depuis les Réglages, partout', async () => {
  const [a, b] = devices;
  await b.sw.evaluate(async () => {
    const { rules } = await chrome.storage.local.get('rules');
    await chrome.storage.local.set({ rules: rules.filter((r) => r.id !== 'gamma') });
  });
  await expect.poll(async () => (await b.store('deletedRules')).deletedRules.map((t) => t.id)).toContain('gamma');
  await syncNow(b);
  await syncNow(a);
  expect((await a.store('rules')).rules.map((r) => r.id)).toEqual(['alpha']);

  // Beta, supprimée par la synchro au test précédent, est aussi proposée.
  await expect(a.options.locator('#sync-undo-text')).toContainText('« Beta », « Gamma »');
  await a.options.click('#sync-undo-btn');
  await expect(a.options.locator('#sync-msg')).toHaveText('2 connexions restaurées.');
  await expect(a.options.locator('#sync-undo')).toBeHidden();
  await expect.poll(async () => (await a.store('ruleMeta')).ruleMeta.gamma || 0).toBeGreaterThan(0);
  await syncNow(a);
  await syncNow(b);
  expect((await b.store('rules')).rules.map((r) => r.id).sort()).toEqual(['alpha', 'beta', 'gamma']);
});

test('serveur injoignable : le popup le signale, puis l’erreur disparaît après une synchro réussie', async () => {
  const b = devices[1];
  await b.sw.evaluate(async () => {
    const { syncConfig } = await chrome.storage.local.get('syncConfig');
    await chrome.storage.local.set({ syncConfig: { ...syncConfig, realUrl: syncConfig.url, url: 'http://127.0.0.1:9' } });
  });
  await b.options.click('#sync-now');
  await expect(b.options.locator('#sync-error')).toContainText('Serveur injoignable');
  const popup = await b.ctx.newPage();
  await popup.goto(new URL('popup/popup.html', b.sw.url()).href);
  await expect(popup.locator('#sync-err')).toContainText('Synchronisation en échec');

  await b.sw.evaluate(async () => {
    const { syncConfig } = await chrome.storage.local.get('syncConfig');
    await chrome.storage.local.set({ syncConfig: { ...syncConfig, url: syncConfig.realUrl, realUrl: undefined } });
  });
  await syncNow(b);
  await expect(popup.locator('#sync-err')).toBeHidden();
  await popup.close();
});

test('désactiver : la configuration et la clé sont oubliées, les connexions restent', async () => {
  const d = devices[0];
  await d.options.click('#sync-off');
  await expect(d.options.locator('#sync-form')).toBeVisible();
  const s = await d.store(null);
  expect(s.syncConfig).toBeUndefined();
  expect(s.rules.length).toBe(3);
  expect(await d.sw.evaluate(() => loadSyncKey())).toBeNull();
});
