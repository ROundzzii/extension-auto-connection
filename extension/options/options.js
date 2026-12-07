const $ = (s) => document.querySelector(s);

const isMac = /Mac/i.test(navigator.platform);

// « KeyL » → « L », « Digit1 » → « 1 », « F5 » → « F5 »
function keyLabel(code) {
  return code.replace(/^Key/, '').replace(/^Digit/, '');
}

function comboLabel(c) {
  const mods = isMac
    ? [c.ctrl && '⌃', c.alt && '⌥', c.shift && '⇧', c.meta && '⌘']
    : [c.ctrl && 'Ctrl', c.alt && 'Alt', c.shift && 'Maj', c.meta && 'Win'];
  return [...mods.filter(Boolean), keyLabel(c.code)].join(isMac ? '' : '+');
}

async function getSettings() {
  return (await chrome.storage.local.get('settings')).settings || {};
}
async function patchSettings(patch) {
  await chrome.storage.local.set({ settings: { ...(await getSettings()), ...patch } });
}

async function load() {
  const settings = await getSettings();
  $('#shortcut-on').checked = settings.shortcutEnabled !== false;
  $('#custom-on').checked = !!settings.customEnabled;
  $('#custom-key').textContent = settings.custom ? comboLabel(settings.custom) : 'Non défini';
  $('#custom-clear').hidden = !settings.custom;
  $('#custom-note').textContent = settings.custom
    ? 'Évite ⌘⇧L : Bitwarden l’utilise déjà pour remplir les mots de passe.'
    : 'Clique sur « Définir », puis appuie sur ta combinaison (avec Ctrl, Alt ou ⌘).';

  const cmds = await chrome.commands.getAll();
  const cmd = cmds.find((c) => c.name === 'run-login');
  $('#shortcut-key').textContent = cmd?.shortcut || 'Non défini';
  $('#shortcut-note').textContent = cmd?.shortcut
    ? 'Si ce raccourci ne fait rien, un autre programme ou une extension l’utilise peut-être déjà : change-le.'
    : 'Aucun raccourci n’est attribué : clique sur « Modifier » pour en choisir un.';
}

$('#shortcut-on').addEventListener('change', (e) => patchSettings({ shortcutEnabled: e.target.checked }));
$('#custom-on').addEventListener('change', (e) => patchSettings({ customEnabled: e.target.checked }));
$('#custom-clear').addEventListener('click', async () => {
  await patchSettings({ custom: null, customEnabled: false });
  load();
});

// Capture : la prochaine combinaison tapée devient le raccourci.
$('#custom-edit').addEventListener('click', () => {
  const key = $('#custom-key');
  const note = $('#custom-note');
  key.textContent = 'Appuie sur ta combinaison…';
  note.textContent = 'Échap pour annuler.';
  const onKey = async (e) => {
    if (['Control', 'Alt', 'Shift', 'Meta'].includes(e.key)) return; // on attend la vraie touche
    e.preventDefault();
    window.removeEventListener('keydown', onKey, true);
    if (e.key === 'Escape') return load();
    if (!e.ctrlKey && !e.altKey && !e.metaKey) {
      await load();
      $('#custom-note').textContent = 'Il faut au moins Ctrl, Alt ou ⌘ : sinon le raccourci se déclencherait en tapant.';
      return;
    }
    await patchSettings({ custom: { code: e.code, ctrl: e.ctrlKey, alt: e.altKey, shift: e.shiftKey, meta: e.metaKey }, customEnabled: true });
    load();
  };
  window.addEventListener('keydown', onKey, true);
});

// Chrome n'autorise pas une extension à changer ses raccourcis : on ouvre sa page dédiée.
$('#shortcut-edit').addEventListener('click', () => {
  const firefox = typeof browser !== 'undefined' && !!browser.runtime?.getBrowserInfo;
  chrome.tabs.create({ url: firefox ? 'about:addons' : 'chrome://extensions/shortcuts' });
});

// Le raccourci peut avoir été modifié dans l'autre onglet : on se met à jour au retour.
window.addEventListener('focus', load);
load();

// ---------- Synchronisation ----------

function syncSay(text, isError = false) {
  const m = $('#sync-msg');
  m.hidden = !text;
  m.className = 'msg' + (isError ? ' err' : '');
  m.textContent = text;
}

const UNDO_TTL = 7 * 86400000;

async function loadSync() {
  const { syncConfig, syncState = {}, syncUndo, rules = [] } = await chrome.storage.local.get(['syncConfig', 'syncState', 'syncUndo', 'rules']);
  const restorable = undoable(syncUndo, rules);
  $('#sync-undo').hidden = !restorable.length;
  if (restorable.length) {
    const n = restorable.length;
    $('#sync-undo-text').textContent =
      `La synchronisation a retiré ${n} connexion${n > 1 ? 's' : ''} de cet appareil (dernière fois le ${new Date(syncUndo.at).toLocaleString()}) : ` +
      restorable.map((r) => `« ${r.name} »`).join(', ') + '.';
  }
  $('#sync-form').hidden = !!syncConfig;
  $('#sync-active').hidden = !syncConfig;
  if (!syncConfig) return;
  $('#sync-server').textContent = syncConfig.url;
  $('#sync-last').textContent = syncState.lastSync ? new Date(syncState.lastSync).toLocaleString() : 'jamais';
  const err = syncState.error && (syncState.errorAt || 0) >= (syncState.lastSync || 0);
  $('#sync-error').hidden = !err;
  $('#sync-error').textContent = err ? `Échec : ${syncState.error}` : '';
}

// Lecture du blob existant, pour reprendre son sel (même clé sur tous les appareils) et vérifier la phrase.
async function fetchExisting(url, token) {
  let res;
  try {
    res = await fetch(url + '/v1/blob', { cache: 'no-store', credentials: 'omit', headers: { authorization: 'Bearer ' + token } });
  } catch {
    throw new SyncError('network', 'Serveur injoignable : vérifie l’adresse.');
  }
  if (res.status === 401) throw new SyncError('auth', 'Jeton d’accès refusé par le serveur.');
  if (res.status === 404) return null;
  if (!res.ok) throw new SyncError('server', `Erreur du serveur (${res.status}).`);
  return parseEnvelope(await res.json().catch(() => null));
}

$('#sync-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  syncSay('');
  let url;
  try {
    url = checkServerUrl($('#sync-url').value);
  } catch (err) {
    return syncSay(err.message, true);
  }
  const token = $('#sync-token').value.trim();
  const pass = $('#sync-pass').value;
  if (pass.length < 8) return syncSay('La phrase secrète doit faire au moins 8 caractères.', true);
  if (pass !== $('#sync-pass2').value) return syncSay('Les deux phrases secrètes ne sont pas identiques.', true);

  // Doit être appelé tout de suite, pendant le clic, sinon Chrome refuse d'afficher la demande.
  const granted = await chrome.permissions.request({ origins: [serverOriginPattern(url)] });
  if (!granted) return syncSay('Sans accès au serveur, la synchronisation est impossible.', true);

  const btn = $('#sync-on');
  btn.disabled = true;
  syncSay('Vérification… (le calcul de la clé prend une seconde)');
  try {
    const existing = await fetchExisting(url, token);
    const kdf = existing ? existing.kdf : { salt: newSalt(), iterations: SYNC_ITERATIONS };
    const key = await saveSyncKey(pass, kdf);
    if (existing) {
      try {
        await decryptEnvelope(key, existing);
      } catch (err) {
        await forgetSyncKey();
        throw err;
      }
    }
    await chrome.storage.local.set({ syncConfig: { url, token, kdf }, syncState: {} });
    $('#sync-form').reset();
    syncSay('Synchronisation…');
    const res = await chrome.runtime.sendMessage({ type: 'cloudSync' });
    syncSay(res?.error ? `Activée, mais la première synchronisation a échoué : ${res.error}` : 'Synchronisation activée.', !!res?.error);
  } catch (err) {
    syncSay(err instanceof SyncError ? err.message : 'Erreur inattendue.', true);
  } finally {
    btn.disabled = false;
    loadSync();
  }
});

// Connexions retirées par la synchro, encore restaurables (ni revenues entre-temps, ni remplacées pour la même page).
function undoable(syncUndo, rules) {
  if (!syncUndo || Date.now() - syncUndo.at > UNDO_TTL) return [];
  const ids = new Set(rules.map((r) => r.id));
  const starts = new Set(rules.map((r) => r.startUrl));
  return syncUndo.rules.filter((r) => !ids.has(r.id) && !starts.has(r.startUrl));
}

// Les remettre suffit : le background les date comme recréées, et la synchro les renvoie aux autres appareils.
$('#sync-undo-btn').addEventListener('click', async () => {
  const { syncUndo, rules = [] } = await chrome.storage.local.get(['syncUndo', 'rules']);
  const back = undoable(syncUndo, rules);
  await chrome.storage.local.set({ rules: [...rules, ...back] });
  await chrome.storage.local.remove('syncUndo');
  syncSay(`${back.length} connexion${back.length > 1 ? 's' : ''} restaurée${back.length > 1 ? 's' : ''}.`);
  loadSync();
});

$('#sync-now').addEventListener('click', async () => {
  const btn = $('#sync-now');
  btn.disabled = true;
  syncSay('Synchronisation…');
  const res = await chrome.runtime.sendMessage({ type: 'cloudSync' });
  syncSay(res?.error ? '' : 'Synchronisé.');
  btn.disabled = false;
  loadSync();
});

$('#sync-off').addEventListener('click', async () => {
  const { syncConfig, rules = [] } = await chrome.storage.local.get(['syncConfig', 'rules']);
  await forgetSyncKey();
  await chrome.storage.local.remove(['syncConfig', 'syncState']);
  // Rend l'accès au serveur, sauf si une connexion enregistrée en a besoin.
  const origin = syncConfig?.url && serverOriginPattern(syncConfig.url);
  if (origin && !neededOrigins(rules).has(origin)) await chrome.permissions.remove({ origins: [origin] }).catch(() => {});
  syncSay('Synchronisation désactivée : les connexions restent sur cet appareil, les données du serveur ne sont pas effacées.');
  loadSync();
});

chrome.storage.onChanged.addListener((ch, area) => {
  if (area === 'local' && (ch.syncConfig || ch.syncState || ch.syncUndo || ch.rules)) loadSync();
});
loadSync();

