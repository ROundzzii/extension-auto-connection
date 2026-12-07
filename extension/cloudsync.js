// Synchronisation chiffrée avec le serveur de l'utilisateur (chargé par le background).
// Sans configuration, aucune requête réseau n'est faite.

const SYNC_ALARM = 'autoconnexion-sync';
const SYNC_DELAY = 5000; // regroupe les modifications rapprochées
const SYNC_TRIES = 3;
const SYNC_TIMEOUT = 20000; // un serveur qui ne répond plus ne doit pas bloquer les synchros suivantes
const MAX_BLOB = 2 * 1024 * 1024;
const UNDO_TTL = 7 * 86400000; // on peut annuler les suppressions venues de la synchro pendant 7 jours

// ---------- Échanges avec le serveur ----------

async function syncFetch(cfg, init = {}) {
  let res;
  try {
    res = await fetch(cfg.url + '/v1/blob', {
      ...init,
      cache: 'no-store',
      credentials: 'omit',
      redirect: 'error', // le jeton ne doit jamais suivre une redirection vers un autre serveur
      signal: AbortSignal.timeout(SYNC_TIMEOUT),
      headers: { authorization: 'Bearer ' + cfg.token, ...init.headers },
    });
  } catch (e) {
    throw new SyncError('network', e?.name === 'TimeoutError' ? 'Le serveur ne répond pas (délai dépassé).' : 'Serveur injoignable.');
  }
  if (res.status === 401) throw new SyncError('auth', 'Jeton d’accès refusé par le serveur.');
  if (res.status === 429) throw new SyncError('rate', 'Trop de requêtes : le serveur demande de patienter.');
  return res;
}

async function getRemote(cfg) {
  const res = await syncFetch(cfg);
  if (res.status === 404) return null;
  if (!res.ok) throw new SyncError('server', `Erreur du serveur (${res.status}).`);
  if (Number(res.headers.get('content-length')) > MAX_BLOB) throw new SyncError('size', 'Le serveur a renvoyé des données trop volumineuses.');
  let env;
  try {
    const text = await res.text();
    if (text.length > MAX_BLOB) throw new Error();
    env = parseEnvelope(JSON.parse(text));
  } catch {
    throw new SyncError('format', 'Le serveur a renvoyé des données dans un format inconnu.');
  }
  return { env, etag: res.headers.get('etag') };
}

// ---------- Synchronisation ----------
// GET → déchiffrer → fusionner avec le local → chiffrer → PUT conditionnel (If-Match).
// Si un autre appareil a écrit entre-temps (412), on recommence.

async function syncOnce() {
  const { syncConfig: cfg } = await chrome.storage.local.get('syncConfig');
  if (!cfg?.url || !cfg.token) return { skipped: true };
  if (!cfg.kdf?.salt) throw new SyncError('config', 'Configuration de synchronisation incomplète : désactive puis réactive la synchronisation.');
  const key = await loadSyncKey();
  if (!key) throw new SyncError('passphrase', 'Phrase secrète à ressaisir dans les Réglages.');

  for (let attempt = 1; attempt <= SYNC_TRIES; attempt++) {
    const remote = await getRemote(cfg);
    if (remote && remote.env.kdf.salt !== cfg.kdf.salt) {
      // Le blob a été recréé avec une autre phrase secrète sur un autre appareil.
      throw new SyncError('passphrase', 'La phrase secrète a changé sur un autre appareil : désactive puis réactive la synchronisation.');
    }
    const remoteState = remote ? await decryptEnvelope(key, remote.env) : { rules: [], deletedRules: [], passthrough: [] };
    const merged = await inQueue(() => applyMerge(remoteState));
    if (!merged) continue; // modification locale pendant la synchro : on recommence avec elle

    if (remote && sameState(merged, remoteState)) return { ok: true };
    const env = await encryptPayload(key, cfg.kdf, makePayload(merged));
    const cond = remote?.etag ? { 'if-match': remote.etag } : { 'if-none-match': '*' };
    const res = await syncFetch(cfg, { method: 'PUT', headers: { 'content-type': 'application/json', ...cond }, body: JSON.stringify(env) });
    if (res.status === 412) continue;
    if (res.status === 413) throw new SyncError('size', 'Trop de connexions pour le serveur (limite de taille atteinte).');
    if (res.status === 428) throw new SyncError('server', 'Le serveur refuse l’écriture sans condition : version du serveur incompatible.');
    if (!res.ok) throw new SyncError('server', `Erreur du serveur (${res.status}).`);
    return { ok: true };
  }
  throw new SyncError('conflict', 'Conflit persistant avec un autre appareil : nouvel essai plus tard.');
}

// Fusionne avec le local et l'écrit ; renvoie null si le local a changé entre la lecture et l'écriture.
async function applyMerge(remoteState) {
  const keys = ['rules', 'ruleMeta', 'deletedRules'];
  const read = await chrome.storage.local.get(keys);
  const { rules = [], ruleMeta = {}, deletedRules = [] } = read;
  const local = { rules: withTimes(rules, ruleMeta), deletedRules };
  const merged = mergeState(local, remoteState);
  if (sameLocal(merged, local)) return merged;

  const update = {
    rules: merged.rules,
    ruleMeta: Object.fromEntries(merged.rules.map((r) => [r.id, r.updatedAt])),
    deletedRules: merged.deletedRules,
  };
  // Filet de sécurité : les connexions que la synchro retire de cet appareil restent récupérables.
  const kept = new Set(merged.rules.map((r) => r.id));
  const removed = rules.filter((r) => !kept.has(r.id));
  if (removed.length) {
    const { syncUndo } = await chrome.storage.local.get('syncUndo');
    const fresh = syncUndo && Date.now() - syncUndo.at < UNDO_TTL ? syncUndo.rules.filter((r) => !removed.some((x) => x.id === r.id)) : [];
    update.syncUndo = { at: Date.now(), rules: [...fresh, ...removed].slice(-200) };
  }
  // Dernière vérification juste avant d'écrire : le popup ou une page a pu modifier les connexions.
  if (canon(await chrome.storage.local.get(keys)) !== canon(read)) return null;
  syncWrites.add(canon(merged.rules));
  await chrome.storage.local.set(update);
  return merged;
}

// Une seule synchro à la fois ; une demande pendant une synchro en relance une juste après.
let syncRunning = null;
let syncAgain = false;
function runSync() {
  if (syncRunning) {
    syncAgain = true;
    return syncRunning;
  }
  syncRunning = (async () => {
    let result;
    do {
      syncAgain = false;
      try {
        result = await syncOnce();
        if (!result.skipped) await chrome.storage.local.set({ syncState: { lastSync: Date.now(), error: null } });
      } catch (e) {
        const error = e instanceof SyncError ? e.message : 'Erreur inattendue pendant la synchronisation.';
        if (!(e instanceof SyncError)) console.error('AutoConnexion, synchro :', e);
        const { syncState = {} } = await chrome.storage.local.get('syncState');
        await chrome.storage.local.set({ syncState: { ...syncState, error, errorAt: Date.now() } });
        result = { error };
      }
    } while (syncAgain);
    return result;
  })().finally(() => (syncRunning = null));
  return syncRunning;
}

let syncTimer = null;
function scheduleSync() {
  clearTimeout(syncTimer);
  syncTimer = setTimeout(runSync, SYNC_DELAY);
}

async function syncConfigured() {
  const { syncConfig } = await chrome.storage.local.get('syncConfig');
  return !!syncConfig?.url;
}

// Les écritures du background (dates, pierres tombales, résultat d'une synchro) passent une par une :
// chacune lit l'état laissé par la précédente.
let queue = Promise.resolve();
function inQueue(fn) {
  const run = queue.then(fn);
  queue = run.catch(() => {});
  return run;
}

// Écritures de la synchro elle-même : déjà datées, à ne pas prendre pour des modifications locales.
const syncWrites = new Set();

// Toute modification locale des connexions est datée, et les suppressions gardées en pierre tombale.
// Seules ruleMeta et deletedRules sont écrites ici, jamais la liste des connexions elle-même.
function onRulesChanged(change) {
  return inQueue(async () => {
    const newValue = change.newValue || [];
    if (syncWrites.delete(canon(newValue))) return;
    const { ruleMeta = {}, deletedRules = [] } = await chrome.storage.local.get(['ruleMeta', 'deletedRules']);
    const stamped = stampChanges(change.oldValue || [], newValue, ruleMeta, deletedRules);
    if (stamped.changed) await chrome.storage.local.set({ ruleMeta: stamped.meta, deletedRules: stamped.deletedRules });
    if (await syncConfigured()) scheduleSync();
  });
}

async function setupSyncAlarm() {
  if (await syncConfigured()) {
    if (!(await chrome.alarms.get(SYNC_ALARM))) chrome.alarms.create(SYNC_ALARM, { periodInMinutes: 15 });
  } else {
    await chrome.alarms.clear(SYNC_ALARM);
  }
}

chrome.alarms.onAlarm.addListener((a) => {
  if (a.name === SYNC_ALARM) runSync();
});

// Au réveil du service worker (démarrage, alarme, message…) : une synchro, au plus une par minute.
(async () => {
  await setupSyncAlarm();
  const { syncState } = await chrome.storage.local.get('syncState');
  if ((await syncConfigured()) && !(Date.now() - (syncState?.lastSync || 0) < 60000)) runSync();
})();
