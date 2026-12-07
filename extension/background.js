// Firefox charge ces fichiers via le manifeste
if (typeof importScripts === 'function') importScripts('shared.js', 'validate.js', 'synccore.js', 'keystore.js', 'cloudsync.js');

const SCRIPT_ID = 'autoconnexion';

// Le content script ne connaît pas l'id de son onglet : on le lui donne.
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg?.type === 'tabId') {
    sendResponse({ tabId: sender.tab?.id ?? null });
  } else if (msg?.type === 'sync') {
    sync().then(() => sendResponse({ ok: true }));
    return true;
  } else if (msg?.type === 'cloudSync' && sender.url?.startsWith(chrome.runtime.getURL(''))) {
    // « Synchroniser maintenant » depuis la page Réglages (jamais depuis un site)
    setupSyncAlarm().then(runSync).then(sendResponse);
    return true;
  }
});

// Accès au serveur de synchronisation, s'il est configuré : ce n'est pas un site à connecter.
async function syncServerOrigin() {
  const { syncConfig } = await chrome.storage.local.get('syncConfig');
  return syncConfig?.url ? serverOriginPattern(syncConfig.url) : null;
}

// Le content script n'est injecté que sur les sites que l'utilisateur a autorisés.
// Mise à jour sur place, jamais « retirer puis réinscrire » : une page chargée entre les deux n'aurait pas
// le content script (connexion automatique ratée). Une mise à jour à la fois.
let registering = Promise.resolve();
function sync() {
  const run = registering.then(registerContentScript);
  registering = run.catch(() => {});
  return run;
}

async function registerContentScript() {
  const { origins = [] } = await chrome.permissions.getAll();
  // Le serveur de synchro n'a pas besoin du content script, sauf s'il héberge aussi un site enregistré.
  const { rules = [] } = await chrome.storage.local.get('rules');
  const server = await syncServerOrigin();
  const skip = server && !neededOrigins(rules).has(server) ? server : null;
  const matches = origins.filter((o) => /^https?:\/\//.test(o) && o !== skip).sort();
  const [current] = await chrome.scripting.getRegisteredContentScripts({ ids: [SCRIPT_ID] });
  if (!matches.length) {
    if (current) await chrome.scripting.unregisterContentScripts({ ids: [SCRIPT_ID] });
    return;
  }
  if (!current) {
    await chrome.scripting.registerContentScripts([
      { id: SCRIPT_ID, js: ['content.js'], matches, runAt: 'document_idle', persistAcrossSessions: true },
    ]);
  } else if (canon([...(current.matches || [])].sort()) !== canon(matches)) {
    await chrome.scripting.updateContentScripts([{ id: SCRIPT_ID, matches }]);
  }
}

// Retire les accès qui ne servent plus (connexion supprimée, enregistrement annulé).
async function prune() {
  const { rules = [], recording } = await chrome.storage.local.get(['rules', 'recording']);
  if (recording) return; // pendant un enregistrement, les accès accordés restent
  const needed = neededOrigins(rules);
  const server = await syncServerOrigin();
  if (server) needed.add(server);
  const { origins = [] } = await chrome.permissions.getAll();
  const extra = origins.filter((o) => /^https?:\/\//.test(o) && !needed.has(o));
  if (extra.length) await chrome.permissions.remove({ origins: extra }).catch(() => {});
  await sync();
}

chrome.runtime.onInstalled.addListener(prune);
chrome.runtime.onStartup.addListener(prune);
chrome.permissions.onAdded.addListener(sync);
chrome.permissions.onRemoved.addListener(sync);
chrome.storage.onChanged.addListener((ch, area) => {
  if (area !== 'local') return;
  if (ch.rules || ch.recording) prune();
  if (ch.rules) onRulesChanged(ch.rules);
  if (ch.syncConfig) setupSyncAlarm();
});

// Raccourci clavier : relance la connexion sur l'onglet actif (réglable dans la page Réglages).
chrome.commands.onCommand.addListener(async (command) => {
  if (command !== 'run-login') return;
  const { settings = {} } = await chrome.storage.local.get('settings');
  if (settings.shortcutEnabled === false) return;
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab?.id) return;
  const run = () => chrome.tabs.sendMessage(tab.id, { type: 'run' });
  try {
    await run();
  } catch {
    // Pas encore injecté : le raccourci donne un accès temporaire à l'onglet, on s'en sert.
    try {
      await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['content.js'] });
      await run();
    } catch {
      /* page non injectable (chrome://, store…) */
    }
  }
});
