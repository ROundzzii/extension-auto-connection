// Synchronisation chiffrée : chiffrement, fusion et horodatage, sans dépendance au navigateur
// (partagé entre le background, la page Réglages et les tests Node).
// Le serveur ne voit qu'un blob chiffré : toute la fusion se fait ici.

const SYNC_ITERATIONS = 600000;
const SYNC_FORMAT = 1; // à augmenter si le format des connexions change de façon incompatible
const MAX_PASSTHROUGH = 500;
const TOMBSTONE_TTL = 90 * 86400000; // pierres tombales purgées après 90 jours

// Le serveur n'est pas digne de confiance : on borne le nombre d'itérations qu'il nous impose.
const MIN_ITERATIONS = 100000;
const MAX_ITERATIONS = 5000000;

class SyncError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

// En Node, validate.js n'est pas global comme dans l'extension.
const syncValidate = typeof cleanRule === 'function' ? { cleanRule, cleanTombstone } : require('./validate.js');

function b64enc(bytes) {
  let s = '';
  for (const b of new Uint8Array(bytes)) s += String.fromCharCode(b);
  return btoa(s);
}
function b64dec(str) {
  if (typeof str !== 'string' || !/^[A-Za-z0-9+/]*={0,2}$/.test(str)) throw new SyncError('format', 'Données de synchronisation illisibles.');
  return Uint8Array.from(atob(str), (c) => c.charCodeAt(0));
}

const randomBytes = (n) => crypto.getRandomValues(new Uint8Array(n));
const newSalt = () => b64enc(randomBytes(16));

// PBKDF2-SHA256 → AES-256-GCM. Clé non exportable par défaut : elle peut être gardée sans jamais être lisible.
async function deriveKey(passphrase, saltB64, iterations = SYNC_ITERATIONS, extractable = false) {
  const base = await crypto.subtle.importKey('raw', new TextEncoder().encode(passphrase), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', hash: 'SHA-256', salt: b64dec(saltB64), iterations },
    base,
    { name: 'AES-GCM', length: 256 },
    extractable,
    ['encrypt', 'decrypt']
  );
}

// Vérifie la forme du blob reçu du serveur, sans le déchiffrer.
function parseEnvelope(env) {
  const ok =
    env && typeof env === 'object' && env.v === 1 &&
    env.kdf && typeof env.kdf.salt === 'string' && Number.isSafeInteger(env.kdf.iterations) &&
    env.kdf.iterations >= MIN_ITERATIONS && env.kdf.iterations <= MAX_ITERATIONS &&
    typeof env.iv === 'string' && typeof env.ct === 'string';
  if (!ok) throw new SyncError('format', 'Le serveur a renvoyé des données dans un format inconnu.');
  if (b64dec(env.kdf.salt).length !== 16 || b64dec(env.iv).length !== 12) throw new SyncError('format', 'Le serveur a renvoyé des données dans un format inconnu.');
  return env;
}

async function encryptPayload(key, kdf, payload) {
  const iv = randomBytes(12);
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, new TextEncoder().encode(JSON.stringify(payload)));
  return { v: 1, kdf: { salt: kdf.salt, iterations: kdf.iterations }, iv: b64enc(iv), ct: b64enc(ct) };
}

// Renvoie les connexions et pierres tombales assainies (le contenu déchiffré reste une entrée non fiable).
async function decryptEnvelope(key, env) {
  parseEnvelope(env);
  let plain;
  try {
    plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: b64dec(env.iv) }, key, b64dec(env.ct));
  } catch {
    // GCM ne distingue pas « mauvaise clé » et « données altérées » : les deux sont refusés.
    throw new SyncError('passphrase', 'Phrase secrète incorrecte (ou données altérées sur le serveur).');
  }
  let data;
  try {
    data = JSON.parse(new TextDecoder().decode(plain));
  } catch {
    throw new SyncError('format', 'Données de synchronisation illisibles.');
  }
  if (!data || data.app !== 'AutoConnexion' || !Array.isArray(data.rules)) throw new SyncError('format', 'Données de synchronisation illisibles.');
  // Écrites par une version plus récente de l'extension : les réécrire risquerait d'en perdre une partie.
  if (!(Number(data.version) <= SYNC_FORMAT)) throw new SyncError('version', 'Les données du serveur viennent d’une version plus récente de l’extension : mets-la à jour sur cet appareil.');
  const rules = [];
  const passthrough = [];
  for (const raw of data.rules) {
    const clean = syncValidate.cleanRule(raw);
    if (clean && clean.id === raw.id) rules.push(clean);
    // Connexion que cette version ne sait pas lire : jamais utilisée ici, mais renvoyée telle quelle au
    // serveur pour ne pas l'effacer des autres appareils.
    else if (raw && typeof raw.id === 'string' && raw.id && raw.id.length <= 60 && passthrough.length < MAX_PASSTHROUGH) passthrough.push(raw);
  }
  return {
    rules,
    passthrough,
    deletedRules: (Array.isArray(data.deletedRules) ? data.deletedRules : []).map(syncValidate.cleanTombstone).filter(Boolean),
  };
}

const makePayload = ({ rules, deletedRules, passthrough = [] }) => ({
  app: 'AutoConnexion',
  version: SYNC_FORMAT,
  exportedAt: new Date().toISOString(),
  rules: [...rules, ...passthrough],
  deletedRules,
});

// JSON à clés triées : deux objets égaux donnent la même chaîne, quel que soit l'ordre des champs.
function canon(v) {
  if (Array.isArray(v)) return '[' + v.map(canon).join(',') + ']';
  if (v && typeof v === 'object') return '{' + Object.keys(v).sort().filter((k) => v[k] !== undefined).map((k) => JSON.stringify(k) + ':' + canon(v[k])).join(',') + '}';
  return JSON.stringify(v);
}
const content = (rule) => canon({ ...rule, updatedAt: undefined });
const ruleTime = (rule) => rule.updatedAt || rule.createdAt || 0;

function purgeTombstones(tombs, now = Date.now()) {
  return tombs.filter((t) => now - t.deletedAt < TOMBSTONE_TTL);
}

// Fusion par id : la version la plus récente gagne ; une suppression plus récente que la connexion l'emporte.
// Deux connexions pour la même page de départ (enregistrée sur deux appareils) : seule la plus récente reste,
// comme quand on réenregistre une page sur un seul appareil.
function mergeState(local, remote, now = Date.now()) {
  const tombs = new Map();
  for (const t of [...local.deletedRules, ...remote.deletedRules]) {
    if (!tombs.has(t.id) || tombs.get(t.id).deletedAt < t.deletedAt) tombs.set(t.id, t);
  }
  const remoteById = new Map(remote.rules.map((r) => [r.id, r]));
  const pick = (a, b) => {
    if (!b) return a;
    if (ruleTime(a) !== ruleTime(b)) return ruleTime(a) > ruleTime(b) ? a : b;
    // Même horodatage, contenus différents : choix arbitraire mais identique sur tous les appareils.
    return content(a) >= content(b) ? a : b;
  };
  const out = [];
  const seen = new Set();
  for (const r of [...local.rules, ...remote.rules]) {
    if (seen.has(r.id)) continue;
    seen.add(r.id);
    const winner = pick(r, remoteById.get(r.id));
    const t = tombs.get(r.id);
    if (t && t.deletedAt >= ruleTime(winner)) continue;
    out.push(winner);
  }

  const byStart = new Map();
  for (const r of out) {
    const cur = byStart.get(r.startUrl);
    if (!cur || ruleTime(r) > ruleTime(cur) || (ruleTime(r) === ruleTime(cur) && r.id > cur.id)) byStart.set(r.startUrl, r);
  }
  const rules = out.filter((r) => {
    if (byStart.get(r.startUrl) === r) return true;
    const t = { id: r.id, deletedAt: Math.max(now, ruleTime(r)) };
    if (!tombs.has(r.id) || tombs.get(r.id).deletedAt < t.deletedAt) tombs.set(r.id, t);
    return false;
  });

  const kept = new Set(rules.map((r) => r.id));
  const passthrough = (remote.passthrough || []).filter((r) => !kept.has(r.id) && !tombs.has(r.id));
  return { rules, passthrough, deletedRules: purgeTombstones([...tombs.values()], now) };
}

// Mêmes connexions et mêmes suppressions (les connexions illisibles par cette version comptent aussi).
const sameState = (a, b) =>
  canon(a.rules) === canon(b.rules) && canon(a.deletedRules) === canon(b.deletedRules) && canon(a.passthrough || []) === canon(b.passthrough || []);
const sameLocal = (a, b) => canon(a.rules) === canon(b.rules) && canon(a.deletedRules) === canon(b.deletedRules);

// Date de dernière modification d'une connexion. Elle est rangée à part (clé ruleMeta, écrite seulement par
// le background) : le background n'a ainsi jamais à réécrire la liste des connexions, et ne peut pas écraser
// une modification faite au même moment par le popup ou une page.
const localTime = (rule, meta) => meta[rule.id] || ruleTime(rule);

// Les connexions avec leur date, au format échangé avec le serveur.
const withTimes = (rules, meta) => rules.map((r) => ({ ...r, updatedAt: localTime(r, meta) }));

// Appelé quand les connexions changent en local : date les modifications et garde la trace des suppressions.
// Les écritures existantes (popup, enregistrement, import…) n'ont ainsi rien à savoir de la synchro.
function stampChanges(oldRules, newRules, meta, deletedRules, now = Date.now()) {
  const before = new Map(oldRules.map((r) => [r.id, r]));
  const tombs = new Map(deletedRules.map((t) => [t.id, t]));
  const out = { ...meta };
  for (const r of newRules) {
    const old = before.get(r.id);
    let time = null;
    if (!old) {
      // Nouvelle connexion, ou recréation d'une connexion supprimée (import d'une ancienne sauvegarde).
      if (tombs.has(r.id)) time = Math.max(now, tombs.get(r.id).deletedAt + 1, localTime(r, meta) + 1);
      else if (!out[r.id]) time = r.updatedAt || now;
    } else if (content(r) !== content(old)) {
      time = Math.max(now, localTime(old, meta) + 1);
    }
    tombs.delete(r.id);
    if (time) out[r.id] = time;
  }
  const kept = new Set(newRules.map((r) => r.id));
  for (const id of before.keys()) {
    if (kept.has(id)) continue;
    if (!tombs.has(id)) tombs.set(id, { id, deletedAt: Math.max(now, localTime(before.get(id), meta) + 1) });
    delete out[id];
  }
  for (const id of Object.keys(out)) if (!kept.has(id)) delete out[id];
  const deleted = purgeTombstones([...tombs.values()], now);
  const changed = canon(out) !== canon(meta) || canon(deleted) !== canon(deletedRules);
  return { changed, meta: out, deletedRules: deleted };
}

// Adresse du serveur : https obligatoire, http toléré seulement en local (tests).
function checkServerUrl(input) {
  let u;
  try {
    u = new URL(String(input).trim());
  } catch {
    throw new SyncError('url', 'Adresse du serveur invalide.');
  }
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname);
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && local)) throw new SyncError('url', 'L’adresse doit commencer par https:// (http:// seulement pour localhost).');
  if (u.username || u.password || u.search || u.hash) throw new SyncError('url', 'Adresse du serveur invalide (pas d’identifiants, de ? ni de # dans l’adresse).');
  return u.origin + u.pathname.replace(/\/+$/, '');
}

// Motif de permission Chrome correspondant au serveur (le port est ignoré par Chrome).
function serverOriginPattern(base) {
  const u = new URL(base);
  return `${u.protocol}//${u.hostname}/*`;
}

if (typeof module !== 'undefined') {
  module.exports = {
    SYNC_ITERATIONS, SYNC_FORMAT, TOMBSTONE_TTL, SyncError, b64enc, b64dec, newSalt, deriveKey, parseEnvelope, encryptPayload,
    decryptEnvelope, makePayload, canon, mergeState, sameState, sameLocal, stampChanges, withTimes, localTime, purgeTombstones, checkServerUrl, serverOriginPattern,
  };
}
