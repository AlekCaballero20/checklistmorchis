import { initializeApp } from 'https://www.gstatic.com/firebasejs/10.12.5/firebase-app.js';
import {
  getAuth,
  GoogleAuthProvider,
  onAuthStateChanged,
  signInWithPopup,
  signOut
} from 'https://www.gstatic.com/firebasejs/10.12.5/firebase-auth.js';
import {
  doc,
  initializeFirestore,
  onSnapshot,
  persistentLocalCache,
  persistentMultipleTabManager,
  runTransaction,
  serverTimestamp,
  setDoc
} from 'https://www.gstatic.com/firebasejs/10.12.5/firebase-firestore.js';

import {
  clearTombstones,
  collectStateIds,
  compareLists,
  deepClone,
  defaultState,
  EMOJI_MAX,
  ITEM_TEXT_MAX,
  itemKey,
  makeTrip,
  reconcileEdits,
  mergeStates,
  normalizeText,
  nowIso,
  safeString,
  sanitizeState,
  summarizeState,
  truncateChars,
  uid,
  withDeletionTombstones
} from './state.core.js?v=9';

/* =============================================================================
   Maleta · app.js
   Estado compartido en Firebase Auth + Firestore.
   - Solo Alek y Cata pueden entrar.
   - Ya no se guarda estado en localStorage.
   - Render simple + import/export JSON + validación de datos.
============================================================================= */

/* ────────────────────────────────────────────────────────────────────────────
   CONSTANTES
──────────────────────────────────────────────────────────────────────────── */
const BACKUP_VERSION = 1;

/* Versión del build. Tiene que coincidir con <meta name="app-build"> en
   index.html y con CACHE_NAME en sw.js. Si el HTML y el JS no coinciden, la
   app viene de dos despliegues distintos: botones nuevos sin el código que
   los escucha, o al revés. Eso pasó de verdad (el botón "Comparar listas" no
   hacía nada) y era un fallo mudo, así que ahora se detecta y se repara. */
const APP_BUILD = '9';
const BUILD_HEAL_KEY = 'maleta_build_heal_v1';

const APP_ID = 'maleta-checklist';
const SCHEMA_ID = 'simple-flat-v1';

/* Red de seguridad contra pérdida de datos.
   Contexto: una versión anterior sobrescribía el documento con un estado
   vacío cuando la lectura devolvía "no existe". Estas tres capas evitan
   que un fallo transitorio vuelva a ser una pérdida permanente. */
const VERSIONS_COLLECTION = 'versiones'; // historial en Firestore
const LOCAL_BACKUP_KEY = 'maleta_local_backups_v1';
const LOCAL_BACKUP_LIMIT = 20;           // copias locales que conservamos

/* Debounce de guardado.
   SAVE_DEBOUNCE_MS es corto para que un toque suelto se guarde rápido, y
   SAVE_MAX_WAIT_MS evita que una ráfaga larga de toques posponga el
   guardado para siempre: pase lo que pase, se escribe dentro de ese tope. */
const SAVE_DEBOUNCE_MS = 600;            // agrupa ráfagas de cambios
const SAVE_MAX_WAIT_MS = 3000;           // tope máximo de espera
const VERSION_MIN_INTERVAL_MS = 5 * 60 * 1000; // 5 min entre versiones
const VERSION_TTL_DAYS = 90;             // el historial se borra solo
const ALLOWED_EMAILS = [
  'alekcaballeromusic@gmail.com',
  'catalina.medina.leal@gmail.com'
];

const firebaseConfig = {
  apiKey: 'AIzaSyAdB0rGcyjFE2_BCGoeoH2oRtYVC1kTvjY',
  authDomain: 'checklist-maleta.firebaseapp.com',
  projectId: 'checklist-maleta',
  storageBucket: 'checklist-maleta.firebasestorage.app',
  messagingSenderId: '266347823720',
  appId: '1:266347823720:web:44fe1b5762515f292731dd'
};

const firebaseApp = initializeApp(firebaseConfig);
const auth = getAuth(firebaseApp);
const provider = new GoogleAuthProvider();
provider.setCustomParameters({ prompt: 'select_account' });
/* Persistencia offline.
   Sin esto la app abría sin señal pero no mostraba ni guardaba nada — justo
   cuando más se necesita (en la moto, entre casas). Además deja una copia
   local real de los datos en IndexedDB.
   persistentMultipleTabManager permite tener varias pestañas abiertas. */
const db = initializeFirestore(firebaseApp, {
  localCache: persistentLocalCache({ tabManager: persistentMultipleTabManager() })
});
const sharedStateRef = doc(db, 'apps', APP_ID);

/* ────────────────────────────────────────────────────────────────────────────
   HELPERS
──────────────────────────────────────────────────────────────────────────── */
const $ = id => document.getElementById(id);

function on(id, event, handler) {
  const el = $(id);
  if (el) el.addEventListener(event, handler);
}

function esc(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function formatBackupFileDate(date = new Date()) {
  const pad = n => String(n).padStart(2, '0');
  return [
    date.getFullYear(),
    pad(date.getMonth() + 1),
    pad(date.getDate())
  ].join('-') + '_' + [
    pad(date.getHours()),
    pad(date.getMinutes()),
    pad(date.getSeconds())
  ].join('-');
}

function readFileAsText(file) {
  if (file?.text) return file.text();

  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = () => reject(new Error('No se pudo leer el archivo.'));
    reader.readAsText(file);
  });
}

function downloadTextFile(filename, content, mime = 'application/json;charset=utf-8') {
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);

  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.rel = 'noopener';
  document.body.appendChild(a);
  a.click();
  a.remove();

  setTimeout(() => URL.revokeObjectURL(url), 1500);
}

/* La lógica pura de datos vive en state.core.js (ver import arriba). */
/* ────────────────────────────────────────────────────────────────────────────
   FIREBASE / ESTADO REMOTO
──────────────────────────────────────────────────────────────────────────── */
let state = defaultState();
let duplicateItemId = '';
let currentUser = null;
let unsubscribeRemoteState = null;
let initialRemoteLoaded = false;
let lastSavedAt = '';
// Último estado que Firestore nos confirmó. Sirve para detectar si una
// escritura va a destruir contenido que existía hace un momento.
let lastConfirmedRemoteState = null;

// Control de escrituras agrupadas (debounce).
let saveTimer = null;
let pendingSaveResolvers = [];
let firstPendingEditAt = 0;

/* Contador de ediciones locales.
   Sube con cada cambio del usuario; savedEditSeq queda en el valor que
   alcanzó a escribirse. Si los dos números no coinciden, la pantalla va
   adelante del servidor y por eso NINGÚN snapshot remoto puede pisarla:
   ese era el bug de "marco tres ítems y se desmarcan los últimos dos". */
let localEditSeq = 0;
let savedEditSeq = 0;
let saveInFlight = false;

// Si llegan cambios de la otra persona mientras editamos, los mostramos
// apenas terminemos de guardar, no encima de lo que se está tocando.
let remoteChangesWaiting = false;

// Control del historial de versiones.
let lastVersionWriteAt = 0;
let lastVersionState = null;

// Último estado que se mostró, antes de aplicar las ediciones locales.
let displayedBase = null;
let saveQueue = Promise.resolve();
const localSelection = 'maleta.selected.v1';

function rememberSelection() {
  try { localStorage.setItem(localSelection, state.activeListId); } catch {}
}

function restoreSelection() {
  try {
    const selected = localStorage.getItem(localSelection);
    if (state.lists.some(l => l.id === selected)) state.activeListId = selected;
  } catch {}
}

function isAllowedEmail(email) {
  return ALLOWED_EMAILS.includes(safeString(email).trim().toLowerCase());
}

function setAuthMessage(message) {
  const el = $('authMessage');
  if (el) el.textContent = message || '';
}

/* Un solo lugar decide qué dice el indicador de sincronización.
   Antes lo escribían cinco sitios distintos y por eso parpadeaba entre
   "Guardando…" y "Sincronizado" en cada toque. */
let syncStatusOverride = '';

function setSyncStatus(message) {
  syncStatusOverride = message || '';
  paintSyncStatus();
}

function hasUnsavedLocalEdits() {
  return localEditSeq !== savedEditSeq;
}

function paintSyncStatus() {
  const el = $('syncStatus');
  if (!el) return;

  // Mensajes duros (carga, error, sin acceso) mandan sobre todo lo demás.
  if (syncStatusOverride) {
    el.textContent = syncStatusOverride;
    el.dataset.state = 'info';
    return;
  }

  if (saveInFlight) {
    el.textContent = 'Guardando…';
    el.dataset.state = 'saving';
    return;
  }

  if (hasUnsavedLocalEdits()) {
    el.textContent = 'Sin guardar';
    el.dataset.state = 'pending';
    return;
  }

  el.textContent = 'Al día';
  el.title = lastSavedAt ? 'Último guardado ' + lastSavedAt : 'Sincronizado';
  el.dataset.state = 'synced';
}

function setCurrentUserLabel(user) {
  const el = $('currentUserLabel');
  if (!el) return;

  if (!user?.email) {
    el.textContent = '';
    el.hidden = true;
    return;
  }

  el.textContent = user.email;
  el.hidden = false;
}

function showAuthGate(message = '') {
  const app = $('app');
  const gate = $('authGate');

  if (app) app.hidden = true;
  if (gate) gate.hidden = false;

  setAuthMessage(message);
  setSyncStatus('');
  setCurrentUserLabel(null);
}

function showAppShell() {
  const app = $('app');
  const gate = $('authGate');

  if (gate) gate.hidden = true;
  if (app) {
    app.hidden = false;
    app.inert = !initialRemoteLoaded;
  }
}

function createRemotePayload(rawState) {
  const cleanState = sanitizeState(rawState).state;

  return {
    app: APP_ID,
    schema: SCHEMA_ID,
    backupVersion: BACKUP_VERSION,
    updatedAt: serverTimestamp(),
    updatedAtClient: nowIso(),
    updatedBy: currentUser?.email || '',
    data: cleanState
  };
}


/* ────────────────────────────────────────────────────────────────────────────
   RED DE SEGURIDAD
──────────────────────────────────────────────────────────────────────────── */

/* Capa 1 — Copias locales.
   Guardamos en el navegador cada estado que Firestore confirma. Es la
   escotilla de escape: si el documento remoto se daña, acá queda rastro. */
function pushLocalBackup(rawState, reason) {
  try {
    const envelope = createBackupEnvelope(rawState, { reason, source: 'auto-local' });
    const prev = JSON.parse(localStorage.getItem(LOCAL_BACKUP_KEY) || '[]');
    const list = Array.isArray(prev) ? prev : [];

    // Evitamos duplicar si el contenido no cambió respecto de la última copia.
    const fingerprint = JSON.stringify(envelope.data);
    if (list.length && JSON.stringify(list[0]?.data) === fingerprint) return;

    list.unshift(envelope);
    localStorage.setItem(LOCAL_BACKUP_KEY, JSON.stringify(list.slice(0, LOCAL_BACKUP_LIMIT)));
  } catch (error) {
    // Nunca dejamos que un fallo de respaldo rompa el flujo principal.
    console.warn('No se pudo guardar el respaldo local:', error);
  }
}

function readLocalBackups() {
  try {
    const list = JSON.parse(localStorage.getItem(LOCAL_BACKUP_KEY) || '[]');
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}

/* Capa 2 — Guardia contra escrituras destructivas.
   Una escritura es sospechosa si vacía o reduce drásticamente algo que
   sí tenía contenido confirmado. Ante la duda, preguntamos. */
function isDestructiveWrite(nextState) {
  if (!lastConfirmedRemoteState) return false;

  const before = summarizeState(lastConfirmedRemoteState);
  const after = summarizeState(nextState);

  if (before.items === 0) return false;              // no había nada que perder
  if (after.items === 0) return true;                // lo deja vacío
  return after.items < Math.ceil(before.items / 2);  // borra más de la mitad
}

function confirmDestructiveWrite(nextState) {
  const before = summarizeState(lastConfirmedRemoteState);
  const after = summarizeState(nextState);

  return confirm(
    'Este cambio reduce mucho la información guardada:\n\n' +
    `  Antes:  ${before.items} ítems en ${before.lists} listas\n` +
    `  Ahora:  ${after.items} ítems en ${after.lists} listas\n\n` +
    'Se guardó una copia local por si acaso.\n¿Confirmas que quieres guardar así?'
  );
}

/* Capa 3 — Historial en Firestore.
   Guardamos una versión aparte, pero NO en cada toque: marcar 20 ítems al
   empacar no debe generar 20 versiones. Se escribe si pasó el intervalo
   mínimo o si el cambio es grande. */
function shouldWriteVersion(cleanState) {
  if (!lastVersionWriteAt) return true;
  if (Date.now() - lastVersionWriteAt >= VERSION_MIN_INTERVAL_MS) return true;

  // Cambio estructural (listas o ítems agregados/eliminados): vale la pena.
  if (!lastVersionState) return true;
  const before = summarizeState(lastVersionState);
  const after = summarizeState(cleanState);
  return before.items !== after.items || before.lists !== after.lists;
}

async function writeVersionSnapshot(cleanState) {
  try {
    const versionId = `${Date.now()}`;
    const versionRef = doc(db, 'apps', APP_ID, VERSIONS_COLLECTION, versionId);

    // expiresAt permite que la política TTL de Firestore las borre solas.
    const expiresAt = new Date(Date.now() + VERSION_TTL_DAYS * 86400000);

    await setDoc(versionRef, { ...createRemotePayload(cleanState), expiresAt });

    lastVersionWriteAt = Date.now();
    lastVersionState = deepClone(cleanState);
  } catch (error) {
    // El historial es un extra: si falla, el guardado principal sigue válido.
    console.warn('No se pudo escribir la versión histórica:', error);
  }
}

/* Escritura concurrente.
   Alek y Cata pueden estar empacando al mismo tiempo. Antes, el último en
   escribir pisaba al otro en silencio. Ahora la transacción compara la
   revisión: si el remoto avanzó desde lo último que confirmamos, fusionamos
   en vez de sobrescribir. */
async function commitState(local, base) {
  return runTransaction(db, async transaction => {
    const snapshot = await transaction.get(sharedStateRef);
    if (!snapshot.exists() || !base) throw new Error('Carga la lista compartida antes de guardar');
    const remote = snapshot.data();
    const validated = sanitizeState(remote.data || remote.state || remote);
    if (!validated.ok || validated.report.itemsDropped || validated.report.listsDropped) {
      throw new Error('Datos remotos incompletos. Guardado detenido.');
    }
    const revision = Number(remote.revision) || 0;
    const latest = validated.state;
    const written = JSON.stringify(latest) === JSON.stringify(base)
      ? deepClone(local)
      : reconcileEdits(latest, base, local);
    written.activeListId = latest.activeListId;
    if (written.lists.length > 100 || written.items.length > 5000) {
      throw new Error('Límite de listas o ítems alcanzado');
    }
    transaction.set(sharedStateRef, {
      ...createRemotePayload(written), revision: revision + 1
    }, { merge: true });
    return written;
  });
}

function flushSave() {
  saveQueue = saveQueue.then(writeChanges, writeChanges);
  return saveQueue;
}

async function writeChanges() {
  if (!hasUnsavedLocalEdits()) return true;
  if (!currentUser || !isAllowedEmail(currentUser.email)) {
    showToast('Inicia sesión con una cuenta autorizada');
    return false;
  }

  // Dejamos constancia de hasta dónde alcanza esta escritura. Si el usuario
  // sigue marcando mientras Firestore responde, esos cambios quedan por
  // fuera de este guardado — y por eso no podemos pisar la pantalla con el
  // resultado: se guardan en la siguiente pasada.
  const seqAtWrite = localEditSeq;

  try {
    state = sanitizeState(state).state;

    // Copia local ANTES de tocar nada remoto.
    pushLocalBackup(state, 'antes-de-guardar');

    if (isDestructiveWrite(state) && !confirmDestructiveWrite(state)) {
      showToast('Guardado cancelado. No se cambió nada.');
      setSyncStatus('');
      return false;
    }

    saveInFlight = true;
    setSyncStatus('');

    const sent = deepClone(state);
    const written = await commitState(sent, displayedBase);
    displayedBase = deepClone(written);

    savedEditSeq = seqAtWrite;

    lastSavedAt = new Date().toLocaleTimeString('es-CO', {
      hour: '2-digit',
      minute: '2-digit'
    });

    // Si hubo más toques durante la escritura, conserva las diferencias.
    const selected = state.activeListId;
    const next = localEditSeq === seqAtWrite ? deepClone(written)
      : reconcileEdits(written, sent, state);
    if (next.lists.some(l => l.id === selected)) next.activeListId = selected;
    if (JSON.stringify(next) !== JSON.stringify(state)) {
      state = next;
      render();
    }

    if (shouldWriteVersion(written)) await writeVersionSnapshot(written);

    return true;
  } catch (error) {
    console.error(error);
    showToast('Toca el estado de guardado para reintentar', 5000);
    setSyncStatus('Error al guardar');
    return false;
  } finally {
    saveInFlight = false;
    paintSyncStatus();

    // Terminamos de escribir: ya es seguro mostrar lo que llegó del otro lado.
    if (!hasUnsavedLocalEdits() && remoteChangesWaiting) {
      remoteChangesWaiting = false;
      adoptRemoteState();
    }
  }
}

/* save() agrupa ráfagas: marcar cinco ítems seguidos es una sola escritura.
   Devuelve una promesa por si alguien necesita esperar el guardado real. */
function save() {
  localEditSeq += 1;
  setSyncStatus('');

  const now = Date.now();
  if (!firstPendingEditAt) firstPendingEditAt = now;

  // El debounce se reinicia con cada toque, pero nunca más allá del tope:
  // así una ráfaga de 20 marcados no deja el guardado esperando eternamente.
  const remaining = SAVE_MAX_WAIT_MS - (now - firstPendingEditAt);
  const delay = Math.max(100, Math.min(SAVE_DEBOUNCE_MS, remaining));

  if (saveTimer) clearTimeout(saveTimer);

  return new Promise(resolve => {
    pendingSaveResolvers.push(resolve);

    saveTimer = setTimeout(async () => {
      saveTimer = null;
      firstPendingEditAt = 0;
      const resolvers = pendingSaveResolvers.splice(0);
      const result = await flushSave();
      resolvers.forEach(fn => fn(result));
    }, delay);
  });
}

/* Si cierran la pestaña con un guardado pendiente, lo mandamos ya. */
function flushPendingSaveNow() {
  if (!saveTimer) return;
  clearTimeout(saveTimer);
  saveTimer = null;
  firstPendingEditAt = 0;
  flushSave();
}

function backupCurrentStateBeforeImport() {
  const envelope = createBackupEnvelope(state, {
    reason: 'before-import',
    backupCreatedAt: nowIso(),
    source: 'firestore'
  });
  const filename = `maleta-backup-antes-de-importar-${formatBackupFileDate()}.json`;
  downloadTextFile(filename, JSON.stringify(envelope, null, 2));
}

/* Último estado que vimos en Firestore, aún sin pintar si estábamos
   editando. adoptRemoteState() lo pasa a la pantalla cuando es seguro. */
let pendingRemoteState = null;

function adoptRemoteState() {
  if (!pendingRemoteState) return;

  const incoming = pendingRemoteState;
  pendingRemoteState = null;
  remoteChangesWaiting = false;

  displayedBase = deepClone(incoming);

  const was = JSON.stringify(state);
  state = incoming;
  restoreSelection();
  const changed = was !== JSON.stringify(state);

  // Lo remoto y la pantalla coinciden: ya no hay nada pendiente.
  savedEditSeq = localEditSeq;

  if (changed || !initialRemoteLoaded) render();
  paintSyncStatus();
}

function stopRemoteSync() {
  if (typeof unsubscribeRemoteState === 'function') {
    unsubscribeRemoteState();
    unsubscribeRemoteState = null;
  }
}

function startRemoteSync() {
  stopRemoteSync();
  initialRemoteLoaded = false;
  displayedBase = null;
  pendingRemoteState = null;
  remoteChangesWaiting = false;
  savedEditSeq = localEditSeq;
  setSyncStatus('Cargando…');

  unsubscribeRemoteState = onSnapshot(
    sharedStateRef,
    async snapshot => {
      try {
        if (!snapshot.exists()) {
          // No crear el documento ni permitir escrituras con una lectura vacía.
          initialRemoteLoaded = false;
          showAuthGate('Sin datos compartidos. Vuelve a abrir la app con conexión.');
          return;
        } else {
          const remoteData = snapshot.data();
          const checked = sanitizeState(remoteData.data || remoteData.state || remoteData);
          if (!checked.ok || checked.report.itemsDropped || checked.report.listsDropped) {
            initialRemoteLoaded = false;
            showAuthGate('Lectura incompleta. Se detuvo la edición para proteger las listas.');
            return;
          }
          const remoteState = checked.state;

          // Firestore nos confirmó este contenido: se vuelve la referencia
          // para detectar escrituras destructivas, y queda copiado localmente.
          if (!snapshot.metadata.hasPendingWrites) {
            lastConfirmedRemoteState = deepClone(remoteState);
            pushLocalBackup(remoteState, 'confirmado-remoto');
          }

          pendingRemoteState = remoteState;

          // No reemplazar cambios pendientes con el eco del guardado anterior.
          if (!initialRemoteLoaded || !hasUnsavedLocalEdits()) {
            adoptRemoteState();
          } else {
            remoteChangesWaiting = true;
          }
        }

        initialRemoteLoaded = true;
        showAppShell();
        setSyncStatus('');
      } catch (error) {
        console.error(error);
        setSyncStatus('Error al cargar');
        showToast('No se pudo cargar la información');
      }
    },
    error => {
      console.error(error);
      initialRemoteLoaded = false;
      setSyncStatus('Sin acceso');
      showAuthGate('No se pudo leer Firestore. Revisa que las reglas estén publicadas y que uses una cuenta autorizada.');
    }
  );
}

async function loginWithGoogle() {
  try {
    setAuthMessage('Abriendo Google…');
    await signInWithPopup(auth, provider);
  } catch (error) {
    console.error(error);
    setAuthMessage('No se pudo iniciar sesión. Revisa ventanas emergentes o intenta de nuevo.');
  }
}

async function logout() {
  if (hasUnsavedLocalEdits() && !await flushSave()) return;
  stopRemoteSync();
  currentUser = null;
  initialRemoteLoaded = false;
  await signOut(auth);
}

function initAuth() {
  showAuthGate('Inicia sesión con una cuenta autorizada.');

  onAuthStateChanged(auth, async user => {
    stopRemoteSync();

    if (!user) {
      currentUser = null;
      initialRemoteLoaded = false;
      showAuthGate('Inicia sesión con una cuenta autorizada.');
      return;
    }

    if (!isAllowedEmail(user.email)) {
      currentUser = null;
      initialRemoteLoaded = false;
      showAuthGate(`La cuenta ${user.email || ''} no tiene acceso.`);
      await signOut(auth);
      return;
    }

    currentUser = user;
    setCurrentUserLabel(user);
    showAppShell();
    startRemoteSync();
  });
}

/* ────────────────────────────────────────────────────────────────────────────
   EXPORT / IMPORT
──────────────────────────────────────────────────────────────────────────── */
function createBackupEnvelope(rawState, extraMeta = {}) {
  const cleanState = sanitizeState(rawState).state;
  const summary = summarizeState(cleanState);

  return {
    backupVersion: BACKUP_VERSION,
    app: APP_ID,
    schema: SCHEMA_ID,
    savedAt: nowIso(),
    meta: {
      listsCount: summary.lists,
      itemsCount: summary.items,
      source: 'firestore',
      ...extraMeta
    },
    data: cleanState
  };
}

function exportData() {
  const backup = createBackupEnvelope(state);
  const filename = `maleta-backup-${formatBackupFileDate()}.json`;
  const content = JSON.stringify(backup, null, 2);

  downloadTextFile(filename, content);
  return backup;
}

function askImportMode() {
  const replace = confirm(
    '¿Cómo quieres importar este respaldo?\n\n' +
    'Aceptar = REEMPLAZAR todo lo actual\n' +
    'Cancelar = ver opción de FUSIONAR'
  );

  if (replace) return 'replace';

  const merge = confirm(
    '¿Quieres FUSIONAR el respaldo con tus datos actuales?\n\n' +
    'Aceptar = FUSIONAR\n' +
    'Cancelar = cancelar la importación'
  );

  if (merge) return 'merge';
  return null;
}

async function importFromFile(file) {
  if (!file) return;

  let parsed;
  try {
    const text = await readFileAsText(file);
    const cleaned = String(text).replace(/^\uFEFF/, '').trim();

    if (!cleaned) {
      showToast('El archivo está vacío');
      return;
    }

    parsed = JSON.parse(cleaned);
  } catch {
    showToast('No se pudo leer el JSON');
    return;
  }

  const sanitized = sanitizeState(parsed);

  if (!sanitized.ok || sanitized.report.itemsDropped || sanitized.report.listsDropped) {
    showToast('Respaldo inválido');
    return;
  }

  const mode = askImportMode();
  if (!mode) {
    showToast('Importación cancelada');
    return;
  }

  backupCurrentStateBeforeImport();

  /* Importar es una orden explícita de recuperar. Si el archivo trae algo que
     se había borrado, le quitamos la tumba: si no, el respaldo llegaría y el
     saneamiento volvería a borrar justo lo que se quería restaurar. */
  const base = clearTombstones(state, collectStateIds(sanitized.state));

  if (mode === 'replace') {
    // Reemplazar sí borra lo actual: eso queda con tumba (menos lo que el
    // archivo trae de vuelta, que ya perdonamos arriba).
    state = withDeletionTombstones(base, sanitized.state);
    save();
    render();

    const summary = summarizeState(state);
    closeModal('listsOverlay');
    showToast(`Respaldo cargado: ${summary.lists} listas y ${summary.items} ítems`);
    return;
  }

  if (mode === 'merge') {
    state = mergeStates(base, sanitized.state);
    save();
    render();

    const summary = summarizeState(state);
    closeModal('listsOverlay');
    showToast(`Datos fusionados: ${summary.lists} listas y ${summary.items} ítems`);
  }
}

/* ────────────────────────────────────────────────────────────────────────────
   GETTERS
──────────────────────────────────────────────────────────────────────────── */
function getActiveList() {
  return state.lists.find(list => list.id === state.activeListId) || state.lists[0];
}

function getActiveItems() {
  return state.items.filter(item => item.listId === state.activeListId);
}

function getListItems(listId) {
  return state.items.filter(item => item.listId === listId);
}

/* ────────────────────────────────────────────────────────────────────────────
   MUTACIONES
──────────────────────────────────────────────────────────────────────────── */
/* Todo borrado pasa por acá. withDeletionTombstones compara el antes con el
   después y deja el rastro de lo que desapareció, así ninguna fusión
   posterior lo revive. */
function applyDeletion(nextState) {
  state = withDeletionTombstones(state, nextState);
  save();
}

function selectList(id) {
  if (!state.lists.find(list => list.id === id)) return false;
  state.activeListId = id;
  rememberSelection();
  return true;
}

function addList(name, icon = '📋') {
  const cleanName = truncateChars(safeString(name).trim(), 40);
  const cleanIcon = truncateChars(safeString(icon).trim(), 8) || '📋';

  if (!cleanName) return null;

  const list = {
    id: uid(),
    name: cleanName,
    icon: cleanIcon
  };

  state.lists.push(list);
  state.activeListId = list.id;
  save();
  return list;
}

function deleteList(id) {
  if (state.lists.length <= 1) return false;
  if (!state.lists.find(list => list.id === id)) return false;

  const lists = state.lists.filter(list => list.id !== id);
  const activeListId = lists.some(list => list.id === state.activeListId)
    ? state.activeListId
    : lists[0].id;

  applyDeletion({
    ...state,
    lists,
    items: state.items.filter(item => item.listId !== id),
    activeListId
  });
  return true;
}

function addItem(text, emoji = '', listId) {
  const cleanText = truncateChars(safeString(text).trim(), 80);
  const cleanEmoji = truncateChars(safeString(emoji).trim(), 8);
  const targetId = safeString(listId).trim() || state.activeListId;

  if (!cleanText) return null;
  if (!state.lists.find(list => list.id === targetId)) return null;

  const item = {
    id: uid(),
    listId: targetId,
    text: cleanText,
    emoji: cleanEmoji,
    done: false
  };

  state.items.push(item);
  save();
  return item;
}

function templateOptions(item) {
  const options = {};
  if (typeof item.essential === 'boolean') options.essential = item.essential;
  if (item.shared) options.shared = true;
  return options;
}

function duplicateItemToList(itemId, targetListId) {
  const source = state.items.find(item => item.id === itemId);
  const cleanTargetId = safeString(targetListId).trim();

  if (!source) return { ok: false, reason: 'missing-item' };
  if (!cleanTargetId) return { ok: false, reason: 'missing-list' };
  if (!state.lists.find(list => list.id === cleanTargetId)) {
    return { ok: false, reason: 'missing-list' };
  }
  if (source.listId === cleanTargetId) {
    return { ok: false, reason: 'same-list' };
  }

  const duplicateExists = state.items.some(item =>
    item.listId === cleanTargetId &&
    normalizeText(item.text) === normalizeText(source.text) &&
    safeString(item.emoji).trim() === safeString(source.emoji).trim()
  );

  if (duplicateExists) {
    return { ok: false, reason: 'already-exists' };
  }

  const copy = addItem(source.text, source.emoji, cleanTargetId);
  if (!copy) return { ok: false, reason: 'create-failed' };

  Object.assign(copy, templateOptions(source));
  return { ok: true, item: copy };
}

function copyListItems(sourceListId, targetListId, mode) {
  const cleanSource = safeString(sourceListId).trim();
  const cleanTarget = safeString(targetListId).trim();

  if (!state.lists.find(list => list.id === cleanSource)) {
    return { ok: false, reason: 'missing-source' };
  }
  if (!state.lists.find(list => list.id === cleanTarget)) {
    return { ok: false, reason: 'missing-target' };
  }
  if (cleanSource === cleanTarget) {
    return { ok: false, reason: 'same-list' };
  }

  const sourceItems = getListItems(cleanSource);
  if (!sourceItems.length) {
    return { ok: false, reason: 'empty-source' };
  }

  if (mode === 'replace') {
    // Borra todo lo de la lista destino y copia esta tal cual, en orden.
    const copies = sourceItems.map(source => ({
      ...templateOptions(source),
      id: uid(),
      listId: cleanTarget,
      text: source.text,
      emoji: source.emoji,
      done: false
    }));

    // Pasa por applyDeletion para que lo que se borró de la lista destino
    // quede con tumba y no reaparezca en la siguiente fusión.
    applyDeletion({
      ...state,
      items: [...state.items.filter(item => item.listId !== cleanTarget), ...copies]
    });

    return { ok: true, added: copies.length, skipped: 0, mode };
  }

  // mode === 'skip': copia solo los que faltan, sin duplicar, en orden.
  const existing = new Set(getListItems(cleanTarget).map(itemKey));

  const copies = [];
  let skipped = 0;

  sourceItems.forEach(source => {
    const fp = itemKey(source);
    if (existing.has(fp)) {
      skipped += 1;
      return;
    }
    existing.add(fp);
    copies.push({
      ...templateOptions(source),
      id: uid(),
      listId: cleanTarget,
      text: source.text,
      emoji: source.emoji,
      done: false
    });
  });

  if (copies.length) {
    state.items.push(...copies);
    save();
  }

  return { ok: true, added: copies.length, skipped, mode };
}

/* Agrega varios ítems a una lista en UN solo guardado (no uno por ítem).
   Salta lo que ya existe por contenido, así que es idempotente: darle dos
   veces al botón no duplica nada. */
function addItemsToList(listId, entries) {
  const targetId = safeString(listId).trim();
  if (!state.lists.find(list => list.id === targetId)) return 0;

  const existing = new Set(getListItems(targetId).map(itemKey));
  const copies = [];

  (Array.isArray(entries) ? entries : []).forEach(entry => {
    const text = truncateChars(safeString(entry?.text).trim(), ITEM_TEXT_MAX);
    if (!text) return;

    const emoji = truncateChars(safeString(entry?.emoji).trim(), EMOJI_MAX);
    const key = itemKey({ text, emoji });
    if (existing.has(key)) return;

    existing.add(key);
    copies.push({ id: uid(), listId: targetId, text, emoji, done: false });
  });

  if (!copies.length) return 0;

  state.items.push(...copies);
  save();
  return copies.length;
}

function deleteItem(id) {
  if (!state.items.some(item => item.id === id)) return false;

  applyDeletion({
    ...state,
    items: state.items.filter(item => item.id !== id)
  });
  return true;
}

function updateItemText(id, text) {
  const item = state.items.find(entry => entry.id === id);
  const cleanText = truncateChars(safeString(text).trim(), 80);

  if (!item || !cleanText) return false;

  item.text = cleanText;
  save();
  return true;
}

function reorderActiveItems(orderedIds) {
  const activeIds = new Set(getActiveItems().map(item => item.id));
  const orderedActiveItems = orderedIds
    .map(id => state.items.find(item => item.id === id))
    .filter(item => item && activeIds.has(item.id));

  if (orderedActiveItems.length !== activeIds.size) return false;

  let activeIndex = 0;
  state.items = state.items.map(item =>
    activeIds.has(item.id) ? orderedActiveItems[activeIndex++] : item
  );
  save();
  return true;
}

function setAllDone(done) {
  getActiveItems().filter(i => !i.skip).forEach(item => setChecked(item, done));
}

/* ────────────────────────────────────────────────────────────────────────────
   RENDER
──────────────────────────────────────────────────────────────────────────── */
function render() {
  state = sanitizeState(state).state;
  rememberSelection();

  renderHero();
  renderItems();
  renderListsManager();
  populateListSelect('newItemList');
  populateListSelect('duplicateItemList');
}

function renderHero() {
  const activeList = getActiveList();
  const items = getActiveItems().filter(i => !i.skip);
  const total = items.length;
  const done = items.filter(item => item.done).length;
  const pct = total ? Math.round(done * 100 / total) : 0;

  const tripPill = $('tripPill');
  const progressText = $('progressText');
  const progressPct = $('progressPct');
  const progressFill = $('progressFill');
  const progressBar = $('progressBar');

  if (tripPill) tripPill.textContent = `${activeList.icon} ${activeList.name} ▾`;
  if (progressText) progressText.textContent = total === done ? (total ? "¡Todo listo!" : "Sin pendientes") : `Faltan ${total - done} de ${total}`;
  if (progressPct) progressPct.textContent = `${pct}%`;
  if (progressFill) progressFill.style.width = `${pct}%`;
  if (progressBar) progressBar.setAttribute('aria-valuenow', String(pct));

  $('progressText').classList.toggle('complete', total > 0 && total === done);
}

let view = 'pending';
let lastList = '';
let query = '';

const personName = () => currentUser?.email === ALLOWED_EMAILS[0] ? 'Alek' : 'Cata';
const places = ['', 'Maleta de Alek', 'Maleta de Cata', 'Moto', 'Musicala', 'Casa'];
const groups = [
  ['🔑 Antes de salir', /llave|documento|tarjeta|dinero|celular|iphone/],
  ['🏍️ Moto', /moto|intercomunicador|casco|impermeable/],
  ['🔌 Tecnología', /computador|cargador|smartwatch|audífono|pilas|tableta|control de video/],
  ['🩹 Cuidado', /medicamento|tensiómetro|oxímetro|insulina|glucómetro|jeringa|tirilla|térmic/],
  ['🎲 Juegos', /nintendo|videojuego|juego de mesa/],
  ['🧼 Ropa y aseo', /ropa|dental|diente|enjuague|afeitar|gafas|lentes|gorrito/]
];

function optionsFor(lists) {
  return lists.map(l => `<option value="${esc(l.id)}">${esc(l.icon)} ${esc(l.name)}</option>`).join('');
}

function isEssential(item) {
  return item.essential ?? /llaves|documentos|^celulares$/i.test(item.text);
}

function stamp(item) {
  item.by = personName();
  item.checkedAt = nowIso();
}

function setChecked(item, done) {
  item.done = done;
  item.skip = false;
  if (item.shared) item.alek = item.cata = done;
  stamp(item);
}

function changeItem(item, update) {
  const before = deepClone(item);
  update(item);
  const after = deepClone(item);
  save();
  renderHero();
  renderItems();
  const undoAction = () => {
    const current = state.items.find(i => i.id === before.id);
    if (!current || Object.keys(after).some(k => current[k] !== after[k]) ||
        Object.keys(current).some(k => !(k in after))) {
      showToast('El ítem cambió. Revisa la lista.');
      return;
    }
    Object.assign(current, before);
    for (const key of Object.keys(current)) if (!(key in before)) delete current[key];
    save();
    render();
  };
  showToast(item.skip ? 'Excluido por hoy' : item.done ? 'Listo' : 'Actualizado', 4200);
  const undo = document.createElement('button');
  undo.textContent = 'Deshacer';
  undo.onclick = () => {
    $('toast').classList.remove('show');
    undoAction();
  };
  $('toast').append(undo);
}

function renderRow(item) {
  const key = esc(item.id);
  const note = [];
  if (item.skip) note.push(getActiveList().phase === 'regreso' ? 'Se queda aquí' : 'Hoy no aplica');
  if (item.place) note.push(item.place);
  if (item.shared) note.push(`${Number(!!item.alek) + Number(!!item.cata)} de 2`);
  if (item.by && item.checkedAt && Number.isFinite(Date.parse(item.checkedAt))) {
    const minutes = Math.max(0, Math.floor((Date.now() - Date.parse(item.checkedAt)) / 60000));
    const when = minutes < 1 ? 'ahora' : minutes < 60 ? 'hace ' + minutes + ' min'
      : new Date(item.checkedAt).toLocaleString('es-CO', {day:'numeric',month:'short',hour:'2-digit',minute:'2-digit'});
    note.push(item.by + ' · ' + when);
  }
  const label = [item.emoji, item.text].filter(Boolean).join(' ');
  return `<div class="item${item.done ? ' isDone' : ''}" data-id="${key}">
    ${view === 'sort' ? '<button class="itemDragHandle" aria-label="Mantén presionado y arrastra">⋮⋮</button>' : ''}
    <div class="rowContent">
      <button class="checkRow" data-task="check" aria-pressed="${item.done}">
        <span class="mark">${item.skip ? '−' : item.done ? '✓' : ''}</span>
        <span>${isEssential(item) ? '<b class="star">★</b> ' : ''}${esc(label)}
          ${note.length ? '<small>' + esc(note.join(' · ')) + '</small>' : ''}
        </span>
      </button>
      ${item.shared && !item.skip ? `<div class="duo">${['Alek','Cata'].map(person =>
        `<button data-task="${person.toLowerCase()}" aria-pressed="${!!item[person.toLowerCase()]}">${person} ${item[person.toLowerCase()] ? '✓' : '○'}</button>`).join('')}</div>` : ''}
    </div>
    <button class="dots" data-task="details" aria-label="Opciones de ${esc(item.text)}">⋯</button>
  </div>`;
}

function renderItems() {
  const active = getActiveList();
  const items = getActiveItems();
  const container = $('list');
  if (lastList !== active.id) {
    lastList = active.id;
    view = 'pending';
    query = '';
    container.scrollTop = 0;
  }
  $('filters').querySelectorAll('button').forEach(el => {
    el.setAttribute('aria-pressed', String(el.dataset.view === view));
  });
  $('btnAddFooter').textContent = active.closed ? 'Repetir' : '＋ Agregar';
  $('tripMenu').textContent = active.closed ? 'Historial' : active.phase === 'regreso' ? 'Cerrar viaje' : 'Salida';
  const visible = items.filter(item => {
    if (query && !normalizeText(item.text + ' ' + (item.place || '')).includes(query)) return false;
    if (view === 'pending') return !item.done && !item.skip;
    if (view === 'ready') return item.done && !item.skip;
    if (view === 'essential') return isEssential(item) && !item.skip;
    return true;
  });
  const sections = new Map();
  for (const item of visible) {
    const group = view === 'sort' ? 'Mantén presionado ⋮⋮ y arrastra' :
      view === 'essential' ? 'Último vistazo' :
      item.skip ? 'Apartados' : groups.find(([, match]) => match.test(item.text))?.[0] || '📦 Otros';
    if (!sections.has(group)) sections.set(group, []);
    sections.get(group).push(item);
  }
  const skipped = items.filter(i => i.skip);
  const notes = [];
  if (active.closed) notes.push('Salida archivada · Abre Historial para consultar el resumen.');
  if (view === 'pending') {
    const important = visible.filter(isEssential);
    if (important.length) notes.push('★ ' + important.map(i => i.text).join(' · '));
    if (skipped.length) notes.push((active.phase === 'regreso' ? 'Se quedan aquí' : 'Hoy no aplica') + ': ' + skipped.map(i => i.text).join(', '));
  }
  if (view === 'pending' && !query) {
    const pairs = visible.filter(i => /^cargador/i.test(i.text) &&
      items.some(other => other.done && !other.skip && i.text.toLowerCase().endsWith(other.text.toLowerCase())));
    if (pairs.length) notes.push('🔌 Recuerda: ' + pairs.map(i => i.text).join(', '));
  }
  if (query) notes.unshift('Búsqueda: ' + query + ' · Toca Todos para salir');
  const order = groups.map(group => group[0]);
  const priority = title => order.includes(title) ? order.indexOf(title) : order.length;
  const sorted = [...sections].sort(([a], [b]) => priority(a) - priority(b));
  container.innerHTML = notes.map(n => `<div class="hint">${esc(n)}</div>`).join('') +
    sorted.map(([title, rows]) =>
      `<h3>${esc(title)} · ${rows.length}</h3>${rows.map(renderRow).join('')}`).join('') +
    (visible.length ? '' : `<div class="emptyState"><strong>${query ? 'Sin coincidencias' :
      view === 'pending' && items.length ? '¡Todo listo!' :
      view === 'essential' ? 'Elige tus imprescindibles en ⋯' : 'Sin ítems en esta vista'}</strong>
      <button class="btn" data-view="all">Ver todos</button></div>`);
}

function tools(title, content) {
  $('toolsTitle').textContent = title;
  $('toolsBody').innerHTML = content;
  openModal('toolsOverlay', document.activeElement);
}

function choice(action, text, primary = false) {
  return `<button class="btn full${primary ? ' primary' : ''}" data-tool="${action}">${esc(text)}</button>`;
}

let detailId;
function details(item) {
  detailId = item.id;
  const returning = getActiveList().phase === 'regreso';
  tools(item.text, `
    ${choice('skip', item.skip ? 'Volver a incluir' : returning ? 'Se queda aquí' : 'Hoy no aplica')}
    ${choice('star', isEssential(item) ? '★ Quitar de último vistazo' : '☆ Hacer imprescindible')}
    ${choice('share', item.shared ? 'Usar una sola casilla' : 'Contar dos · Alek y Cata')}
    <label class="field">Dónde quedó
      <select class="select" id="location">${places.map(p => `<option value="${p}" ${p === item.place ? 'selected' : ''}>${p || 'Sin ubicación'}</option>`).join('')}</select>
    </label>
    ${choice('edit', 'Editar nombre')}${choice('copy', 'Duplicar en otra lista')}${choice('remove', 'Eliminar ítem')}`);
}

function tripMenu() {
  const list = getActiveList();
  tools('Salidas', `
    ${choice('new', '＋ Nueva salida', true)}
    ${!list.closed && list.phase !== 'regreso' ? choice('back', 'Preparar regreso') : ''}
    ${list.phase ? choice('finish', list.closed ? 'Ver resumen' : 'Cerrar salida') : ''}
    ${choice('repeat', 'Repetir esta lista desde cero')}
    ${choice('history', 'Salidas anteriores')}`);
}

function plan() {
  const bases = state.lists.filter(l => !l.phase);
  const find = pattern => bases.find(l => pattern.test(l.name))?.id || '';
  tools('Nueva salida', `
    <label class="field">Nombre<input id="planName" class="input" maxlength="40" placeholder="Ej. Viernes en moto"></label>
    <label class="field">Plan<select id="planType" class="select">
      <option>Entre semana</option><option>Cita</option><option>Fin de semana</option><option>Personalizado</option>
    </select></label>
    <label class="field">Quién va<select class="select" id="travelers">
      <option>Los dos</option><option>Alek</option><option>Cata</option>
    </select></label>
    <p class="modalHelp">Ajusta las listas que quieres combinar. Los nombres iguales entre listas se incluyen una sola vez.</p>
    <div class="sources">${bases.map(l => `<label><input type="checkbox" value="${esc(l.id)}"> ${esc(l.icon)} ${esc(l.name)}</label>`).join('')}</div>
    <label class="source"><input type="checkbox" id="moto"> 🏍️ Añadir equipo de moto de Hogar</label>
    ${choice('create', 'Crear salida', true)}`);
  function suggest() {
    const type = $('planType').value;
    const who = $('travelers').value;
    const home = find(/^hogar$/i);
    const week = [who !== 'Cata' && find(/alek/i), who !== 'Alek' && find(/cata.*semana/i)].filter(Boolean);
    const ids = type === 'Cita' ? [find(/^cita$/i)] : type === 'Fin de semana' ? [home]
      : type === 'Entre semana' ? (week.length ? week : [home]) : [];
    document.querySelectorAll('.sources input').forEach(box => { box.checked = ids.includes(box.value); });
  }
  $('planType').onchange = suggest;
  $('travelers').onchange = suggest;
  suggest();
}

function startTrip(ids, name, returning = false, moto = false) {
  const source = { ...state, items: [...state.items] };
  if (moto) {
    const home = source.lists.find(l => /^hogar$/i.test(l.name));
    if (!home) return showToast('Falta la lista Hogar');
    const bikes = getListItems(home.id).filter(i => groups[1][1].test(i.text));
    source.items.push(...bikes.map(i => ({ ...i, listId: 'bike-group' })));
    ids.push('bike-group');
  }
  const { list, items } = makeTrip(source, ids, name, returning);
  if (!items.length) return showToast(returning ? 'Marca primero lo que llevas' : 'Elige una lista con ítems');
  if (state.lists.length >= 100 || state.items.length + items.length > 5000) {
    return showToast('Sin espacio. Exporta y elimina una salida antigua.');
  }
  state.lists.push(list);
  state.items.push(...items);
  state.activeListId = list.id;
  closeModal('toolsOverlay');
  render();
  save();
  showToast(`${items.length} pendientes · ${list.name}`);
}
function bindTripEvents() {
  on('syncStatus', 'click', () => {
    if (hasUnsavedLocalEdits() && !saveInFlight) flushSave();
    else if (lastSavedAt) showToast('Último guardado: ' + lastSavedAt);
  });
  window.addEventListener('beforeunload', event => {
    if (!hasUnsavedLocalEdits()) return;
    event.preventDefault();
    event.returnValue = true;
  });
  window.addEventListener('online', () => {
    if (hasUnsavedLocalEdits() && currentUser) flushSave();
  });
  on('closeTools', 'click', () => closeModal('toolsOverlay'));
  on('tripMenu', 'click', tripMenu);
  on('moreTools', 'click', () => tools('Opciones',
    '<label class="field">Buscar por nombre o ubicación<input class="input" id="searchItems" placeholder="Ej. llaves o moto"></label>' +
    choice('search', 'Buscar en esta lista', true) + choice('sort', 'Organizar el orden') +
    choice('lists', 'Mis listas y respaldos') + choice('all', 'Marcar todos los aplicables') +
    choice('clear', 'Reiniciar esta lista')));
  on('toolsBody', 'change', event => {
    if (event.target.id !== 'location') return;
    const item = getActiveItems().find(i => i.id === detailId);
    if (!item || getActiveList().closed) return;
    item.place = event.target.value;
    save();
    render();
    closeModal('toolsOverlay');
  });
  on('toolsBody', 'keydown', e => {
    if (e.key === 'Enter' && e.target.id === 'searchItems') $('toolsBody').querySelector('[data-tool=search]').click();
  });
  document.addEventListener('click', event => {
    const button = event.target.closest('[data-view], [data-task], [data-tool]');
    if (!button) return;
    const { view: filter, task, tool } = button.dataset;
    if (getActiveList().closed && (task || ['clear','all','sort'].includes(tool))) {
      showToast('Salida archivada. Repítela para empezar otra.');
      return;
    }
    if (filter) {
      view = filter;
      query = '';
      renderItems();
      $('list').scrollTop = 0;
      return;
    }
    if (task) {
      const row = button.closest('.item');
      const item = getActiveItems().find(i => i.id === row.dataset.id);
      if (!item) return;
      if (task === 'details') return details(item);
      if (task === 'check' && item.shared && !item.done && !item.skip) {
        showToast('Marca a cada persona por separado');
        return;
      }
      changeItem(item, i => {
        if (task === 'check') setChecked(i, !i.done);
        else {
          i[task] = !i[task];
          i.done = Boolean(i.alek && i.cata);
          stamp(i);
        }
      });
      return;
    }
    const list = getActiveList();
    const item = getActiveItems().find(i => i.id === detailId);
    const close = () => closeModal('toolsOverlay');
    const date = new Date().toLocaleDateString('es-CO', {day:'numeric',month:'short'});
    switch (tool) {
      case 'new': return plan();
      case 'create': {
        const ids = [...document.querySelectorAll('.sources input:checked')].map(box => box.value);
        const name = $('planName').value.trim() || $('planType').value + ' · ' + date;
        return startTrip(ids, name, false, $('moto').checked);
      }
      case 'back': {
        const count = getActiveItems().filter(i => i.done && !i.skip).length;
        if (!count) return showToast('Marca primero lo que llevas');
        tools('Preparar regreso', `<p>Se copiarán los ${count} elementos listos de <strong>${esc(list.name)}</strong> con su ubicación. Puedes agregar más al llegar.</p>
          <label class="field">Nombre del regreso<input id="backName" class="input" maxlength="40" value="Vuelta · ${esc(list.name.slice(0,30))}"></label>
          ${choice('confirmBack', 'Crear regreso', true)}`);
        break;
      }
      case 'confirmBack': return startTrip([list.id], $('backName').value.trim() || 'Regreso ' + date, true);
      case 'repeat': return startTrip([list.id], list.name.slice(0,27) + ' · ' + date);
      case 'finish': {
        const rows = getActiveItems();
        const summary = [
          ['Listos', rows.filter(i => i.done && !i.skip)],
          [list.phase === 'regreso' ? 'Se quedan aquí' : 'Hoy no aplica', rows.filter(i => i.skip)],
          ['Por ubicar', rows.filter(i => !i.done && !i.skip)]
        ];
        tools('Resumen de ' + list.name, summary.map(([title, entries]) =>
          `<strong>${title} · ${entries.length}</strong><p class="modalHelp">${entries.map(i => esc(i.text + (i.place ? ' · ' + i.place : ''))).join(', ') || '—'}</p>`).join('') +
          (list.closed ? '' : choice('closeTrip', 'Guardar en el historial', true)));
        break;
      }
      case 'closeTrip':
        list.closed = true;
        save();
        close();
        render();
        break;
      case 'history': {
        const trips = state.lists.filter(l => l.phase).reverse();
        tools('Salidas anteriores', trips.map(l => {
          const rows = getListItems(l.id);
          return choice('open-' + l.id, l.icon + ' ' + l.name + ' · ' +
            rows.filter(i => i.done && !i.skip).length + '/' + rows.filter(i => !i.skip).length +
            (l.closed ? ' · Cerrada' : ''));
        }).join('') || '<p>Aquí aparecerán las salidas que crees.</p>');
        break;
      }
      case 'search':
        query = normalizeText($('searchItems').value);
        view = 'all';
        close();
        renderItems();
        $('list').scrollTop = 0;
        break;
      case 'sort':
        view = 'sort';
        query = '';
        close();
        renderItems();
        $('list').scrollTop = 0;
        break;
      case 'lists': openListsModal($('moreTools')); break;
      case 'all':
      case 'clear':
        if (!confirm((tool === 'clear' ? '¿Quitar las marcas y ubicaciones de ' : '¿Marcar todo lo aplicable en ') + list.name + '?')) return;
        if (tool === 'clear') {
          getActiveItems().forEach(i => {
            setChecked(i, false);
            i.place = i.by = i.checkedAt = '';
          });
        } else setAllDone(true);
        close();
        save();
        render();
        break;
      default:
        if (tool.startsWith('open-')) {
          if (selectList(tool.slice(5))) {
            close();
            render();
          }
          return;
        }
        if (!item) return showToast('Este ítem ya no está disponible');
        close();
        switch (tool) {
          case 'star': item.essential = !isEssential(item); break;
          case 'skip': return changeItem(item, i => { i.skip = !i.skip; stamp(i); });
          case 'share':
            item.shared = !item.shared;
            item.alek = item.cata = item.done;
            break;
          case 'edit': return openEditItemModal(item.id, $('moreTools'));
          case 'copy': return openDuplicateModal(item.id, $('moreTools'));
          case 'remove':
            if (!confirm('¿Eliminar «' + item.text + '» de esta lista?')) return;
            deleteItem(item.id);
            render();
            return;
          default: return;
        }
        save();
        render();
    }
  });
}


function renderListsManager() {
  const container = $('listsList');
  if (!container) return;

  if (!state.lists.length) {
    container.innerHTML = `
      <p style="color:var(--muted);font-size:14px;text-align:center">
        Sin listas todavía
      </p>
    `;
    return;
  }

  container.innerHTML = [...state.lists].sort((a,b) => Number(!!a.closed) - Number(!!b.closed)).map(list => {
    const count = getListItems(list.id).length;
    const isActive = list.id === state.activeListId;
    const canDelete = state.lists.length > 1;

    return `
      <div class="listChip${isActive ? ' isActive' : ''}">
        <button
          class="listChipLabel"
          type="button"
          data-action="select-list"
          data-id="${esc(list.id)}"
          aria-label="Abrir lista ${esc(list.name)}"
        >
          <span>${esc(list.icon)} ${esc(list.name)}</span>
          <span class="listChipCount">${count}</span>
        </button>

        ${
          canDelete
            ? `
              <button
                class="listChipDelete"
                type="button"
                data-action="delete-list"
                data-id="${esc(list.id)}"
                aria-label="Eliminar ${esc(list.name)}"
                title="Eliminar lista"
              >
                ✕
              </button>
            `
            : ''
        }
      </div>
    `;
  }).join('');
}

function populateListSelect(selectId) {
  const select = $(selectId);
  if (!select) return;

  select.innerHTML = state.lists.map(list => `
    <option value="${esc(list.id)}"${list.id === state.activeListId ? ' selected' : ''}>
      ${esc(`${list.icon} ${list.name}`)}
    </option>
  `).join('');
}

/* ────────────────────────────────────────────────────────────────────────────
   MODALES
──────────────────────────────────────────────────────────────────────────── */
let returnFocusEl = null;

function anyModalOpen() {
  return Array.from(document.querySelectorAll('.modalOverlay.show')).length > 0;
}

function syncBodyScrollLock() {
  document.body.style.overflow = anyModalOpen() ? 'hidden' : '';
}

function hideModalSilently(id) {
  const overlay = $(id);
  if (!overlay) return;
  overlay.classList.remove('show');
  overlay.setAttribute('aria-hidden', 'true');
}

function openModal(id, returnEl) {
  const overlay = $(id);
  if (!overlay) return;

  ['toolsOverlay', 'addOverlay', 'editOverlay', 'duplicateOverlay', 'copyListOverlay', 'compareOverlay', 'listsOverlay'].forEach(otherId => {
    if (otherId !== id) hideModalSilently(otherId);
  });

  returnFocusEl = returnEl || null;
  overlay.classList.add('show');
  overlay.setAttribute('aria-hidden', 'false');
  syncBodyScrollLock();

  setTimeout(() => {
    overlay.querySelector('input, select, button')?.focus();
  }, 80);
}

function closeModal(id) {
  const overlay = $(id);
  if (!overlay) return;

  const wasOpen = overlay.classList.contains('show');
  overlay.classList.remove('show');
  overlay.setAttribute('aria-hidden', 'true');
  syncBodyScrollLock();

  if (id === 'duplicateOverlay') {
    duplicateItemId = '';
  }

  if (id === 'editOverlay') {
    editingItemId = '';
  }

  if (id === 'compareOverlay') {
    lastCompare = null;
  }

  if (wasOpen && returnFocusEl) {
    returnFocusEl.focus();
    returnFocusEl = null;
  }
}

function closeAllModals() {
  ['toolsOverlay', 'addOverlay', 'editOverlay', 'duplicateOverlay', 'copyListOverlay', 'compareOverlay', 'listsOverlay'].forEach(hideModalSilently);
  syncBodyScrollLock();
}

function openAddModal(returnEl) {
  populateListSelect('newItemList');

  const newName = $('newName');
  const newEmoji = $('newEmoji');

  if (newName) newName.value = '';
  if (newEmoji) newEmoji.value = '';

  $('keepInBase').checked = false;
  $('baseList').innerHTML = optionsFor(state.lists.filter(l => !l.phase));
  $('saveForLater').hidden = !getActiveList().phase || !$('baseList').options.length;
  openModal('addOverlay', returnEl);
}

let editingItemId = '';

function openEditItemModal(itemId, returnEl) {
  const item = state.items.find(entry => entry.id === itemId);
  if (!item) {
    showToast('No se encontró el ítem');
    return;
  }

  editingItemId = item.id;
  const nameInput = $('editItemName');
  if (nameInput) nameInput.value = item.text;

  openModal('editOverlay', returnEl);
}

function openListsModal(returnEl) {
  renderListsManager();

  const newListName = $('newListName');
  const newListIcon = $('newListIcon');

  if (newListName) newListName.value = '';
  if (newListIcon) newListIcon.value = '';

  openModal('listsOverlay', returnEl);
}

function openDuplicateModal(itemId, returnEl) {
  const item = state.items.find(entry => entry.id === itemId);
  if (!item) {
    showToast('No se encontró el ítem');
    return;
  }

  if (state.lists.length < 2) {
    showToast('Crea otra lista para poder duplicar');
    return;
  }

  duplicateItemId = item.id;
  populateListSelect('duplicateItemList');

  const preview = $('duplicateItemPreview');
  const select = $('duplicateItemList');

  if (preview) {
    preview.textContent = `${item.emoji ? `${item.emoji} ` : ''}${item.text}`;
  }

  if (select) {
    select.value = state.lists.find(list => list.id !== item.listId)?.id || item.listId;
  }

  openModal('duplicateOverlay', returnEl);
}

function openCopyListModal(returnEl) {
  if (state.lists.length < 2) {
    showToast('Crea otra lista para poder copiar');
    return;
  }

  populateListSelect('copySourceList');
  populateListSelect('copyTargetList');

  const sourceSelect = $('copySourceList');
  const targetSelect = $('copyTargetList');

  if (sourceSelect) sourceSelect.value = state.activeListId;
  if (targetSelect) {
    targetSelect.value =
      state.lists.find(list => list.id !== state.activeListId)?.id ||
      state.activeListId;
  }

  const skip = $('copyModeSkip');
  if (skip) skip.checked = true;

  openModal('copyListOverlay', returnEl);
}

/* ────────────────────────────────────────────────────────────────────────────
   COMPARAR LISTAS
   La comparación se calcula en state.core.js (pura y testeada). Acá solo la
   pintamos y dejamos escoger qué ítems se agregan.
──────────────────────────────────────────────────────────────────────────── */
// Última comparación calculada: las casillas apuntan a sus índices.
let lastCompare = null;

function openCompareModal(returnEl) {
  if (state.lists.length < 2) {
    showToast('Necesitas dos listas para comparar');
    return;
  }

  populateListSelect('compareListA');
  populateListSelect('compareListB');

  const selectA = $('compareListA');
  const selectB = $('compareListB');

  if (selectA) selectA.value = state.activeListId;
  if (selectB) {
    selectB.value =
      state.lists.find(list => list.id !== state.activeListId)?.id || state.activeListId;
  }

  renderCompare();
  openModal('compareOverlay', returnEl);
}

function renderCompareSection({ side, title, help, targetList, entries }) {
  if (!entries.length) {
    return `
      <div class="compareBlock isEmpty">
        <p class="compareBlockTitle">${esc(title)}</p>
        <p class="compareBlockHelp">Nada pendiente por acá. 🎉</p>
      </div>
    `;
  }

  const rows = entries.map((entry, index) => `
    <label class="compareRow" for="cmp_${esc(side)}_${index}">
      <input
        id="cmp_${esc(side)}_${index}"
        class="compareCheck"
        type="checkbox"
        data-compare-side="${esc(side)}"
        data-index="${index}"
        checked
      />
      <span class="compareRowText">
        ${entry.emoji ? `${esc(entry.emoji)} ` : ''}${esc(entry.text)}
      </span>
    </label>
  `).join('');

  return `
    <div class="compareBlock">
      <p class="compareBlockTitle">${esc(title)} <span class="compareCount">${entries.length}</span></p>
      <p class="compareBlockHelp">${esc(help)}</p>

      <div class="compareRows">${rows}</div>

      <div class="heroQuick">
        <button
          class="btn mini"
          type="button"
          data-action="compare-toggle-all"
          data-side="${esc(side)}"
        >
          ☑️ Marcar / desmarcar todos
        </button>

        <button
          class="btn mini primary"
          type="button"
          data-action="compare-add"
          data-side="${esc(side)}"
        >
          ＋ Agregar a ${esc(targetList.icon)} ${esc(targetList.name)}
        </button>
      </div>
    </div>
  `;
}

function renderCompare() {
  const container = $('compareResult');
  if (!container) return;

  const idA = $('compareListA')?.value || '';
  const idB = $('compareListB')?.value || '';
  const result = compareLists(state, idA, idB);

  lastCompare = result;

  if (!result.ok) {
    const message =
      result.reason === 'same-list'
        ? 'Elige dos listas diferentes para comparar.'
        : 'No se encontraron las listas a comparar.';

    container.innerHTML = `<p class="compareNotice">${esc(message)}</p>`;
    return;
  }

  const { listA, listB, totals, onlyInA, onlyInB, inBoth } = result;

  container.innerHTML = `
    <p class="compareSummary">
      <strong>${esc(listA.icon)} ${esc(listA.name)}</strong>: ${totals.a} ítems ·
      <strong>${esc(listB.icon)} ${esc(listB.name)}</strong>: ${totals.b} ítems ·
      coinciden ${inBoth.length}
    </p>

    ${renderCompareSection({
      side: 'toB',
      title: `Le falta a ${listB.icon} ${listB.name}`,
      help: `Están en ${listA.name} pero no en ${listB.name}.`,
      targetList: listB,
      entries: onlyInA
    })}

    ${renderCompareSection({
      side: 'toA',
      title: `Le falta a ${listA.icon} ${listA.name}`,
      help: `Están en ${listB.name} pero no en ${listA.name}.`,
      targetList: listA,
      entries: onlyInB
    })}
  `;
}

function getCompareSelection(side) {
  if (!lastCompare?.ok) return { entries: [], targetId: '' };

  const pool = side === 'toB' ? lastCompare.onlyInA : lastCompare.onlyInB;
  const targetId = side === 'toB' ? lastCompare.listB.id : lastCompare.listA.id;

  const checked = Array.from(
    document.querySelectorAll(`.compareCheck[data-compare-side="${side}"]`)
  ).filter(input => input.checked);

  const entries = checked
    .map(input => pool[Number(input.dataset.index)])
    .filter(Boolean);

  return { entries, targetId };
}

function doCompareAdd(side) {
  const { entries, targetId } = getCompareSelection(side);

  if (!entries.length) {
    showToast('No hay ítems seleccionados');
    return;
  }

  const added = addItemsToList(targetId, entries);

  if (!added) {
    showToast('Esos ítems ya estaban en la lista');
    return;
  }

  render();
  renderCompare();
  showToast(`✅ ${added} ${added === 1 ? 'ítem agregado' : 'ítems agregados'}`);
}

function doCompareToggleAll(side) {
  const inputs = Array.from(
    document.querySelectorAll(`.compareCheck[data-compare-side="${side}"]`)
  );
  if (!inputs.length) return;

  const turnOn = inputs.some(input => !input.checked);
  inputs.forEach(input => {
    input.checked = turnOn;
  });
}

/* ────────────────────────────────────────────────────────────────────────────
   TOAST
──────────────────────────────────────────────────────────────────────────── */
let toastTimer = null;

function showToast(message, duration = 2400) {
  const el = $('toast');
  if (!el) return;

  el.textContent = message;
  el.classList.add('show');

  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    el.classList.remove('show');
  }, duration);
}

/* ────────────────────────────────────────────────────────────────────────────
   ACCIONES DE UI
──────────────────────────────────────────────────────────────────────────── */
function doAddItem() {
  const nameInput = $('newName');
  const emojiInput = $('newEmoji');
  const listSelect = $('newItemList');

  const text = safeString(nameInput?.value).trim();
  if (!text) {
    nameInput?.focus();
    return;
  }

  const target = listSelect?.value || state.activeListId;
  const created = addItem(text, emojiInput?.value || '', target);
  if (created && $('keepInBase').checked && getActiveList().phase && target === state.activeListId) {
    const baseId = $('baseList').value;
    if (baseId && !getListItems(baseId).some(i => normalizeText(i.text) === normalizeText(text))) {
      addItem(text, emojiInput?.value || '', baseId);
    }
  }
  if (!created) {
    showToast('No se pudo agregar el ítem');
    return;
  }

  closeModal('addOverlay');
  view = 'pending';
  query = '';
  render();
  showToast('✅ Ítem agregado');
}

function doEditItem() {
  const nameInput = $('editItemName');
  const text = safeString(nameInput?.value).trim();

  if (!text) {
    nameInput?.focus();
    return;
  }

  if (!updateItemText(editingItemId, text)) {
    showToast('No se pudo editar el ítem');
    return;
  }

  closeModal('editOverlay');
  render();
  showToast('✅ Nombre actualizado');
}

function doAddList() {
  const nameInput = $('newListName');
  const iconInput = $('newListIcon');

  const name = safeString(nameInput?.value).trim();
  if (!name) {
    nameInput?.focus();
    return;
  }

  const created = addList(name, iconInput?.value || '');
  if (!created) {
    showToast('No se pudo crear la lista');
    return;
  }

  if (nameInput) nameInput.value = '';
  if (iconInput) iconInput.value = '';

  render();
  showToast('✅ Lista creada');
}

function doDuplicateItem() {
  const targetListId = $('duplicateItemList')?.value || '';
  const result = duplicateItemToList(duplicateItemId, targetListId);

  if (!result.ok) {
    if (result.reason === 'same-list') {
      showToast('Elige una lista diferente');
      return;
    }

    if (result.reason === 'already-exists') {
      showToast('Ese ítem ya existe en la lista destino');
      return;
    }

    showToast('No se pudo duplicar el ítem');
    return;
  }

  duplicateItemId = '';
  closeModal('duplicateOverlay');
  render();
  showToast('✅ Ítem duplicado');
}

function doCopyList() {
  const sourceId = $('copySourceList')?.value || '';
  const targetId = $('copyTargetList')?.value || '';
  const mode =
    document.querySelector('input[name="copyListMode"]:checked')?.value || 'skip';

  if (sourceId === targetId) {
    showToast('Elige listas diferentes');
    return;
  }

  if (mode === 'replace') {
    const targetList = state.lists.find(list => list.id === targetId);
    const ok = confirm(
      `Esto borrará todos los ítems de "${targetList?.name || 'la lista destino'}" ` +
      'y los reemplazará por los de la lista origen. ¿Continuar?'
    );
    if (!ok) return;
  }

  const result = copyListItems(sourceId, targetId, mode);

  if (!result.ok) {
    if (result.reason === 'same-list') {
      showToast('Elige listas diferentes');
      return;
    }
    if (result.reason === 'empty-source') {
      showToast('La lista origen no tiene ítems');
      return;
    }
    showToast('No se pudo copiar la lista');
    return;
  }

  closeModal('copyListOverlay');
  render();

  if (result.mode === 'replace') {
    showToast(`✅ Lista reemplazada (${result.added} ítems)`);
  } else if (result.added === 0) {
    showToast('Nada que copiar: ya estaban todos');
  } else if (result.skipped > 0) {
    showToast(`✅ ${result.added} copiados, ${result.skipped} ya existían`);
  } else {
    showToast(`✅ ${result.added} ítems copiados`);
  }
}

/* ────────────────────────────────────────────────────────────────────────────
   EVENTOS
──────────────────────────────────────────────────────────────────────────── */
function bindEvents() {
  const list = $('list');
  let drag = null;

  function placeDraggedItem(clientY) {
    if (!drag?.active || !list) return;

    const siblings = [...list.querySelectorAll('.item:not(.isDragging)')];
    const next = siblings.find(item => {
      const rect = item.getBoundingClientRect();
      return clientY < rect.top + rect.height / 2;
    });

    if (next) list.insertBefore(drag.item, next);
    else list.appendChild(drag.item);
  }

  function stopDragAutoScroll() {
    if (!drag?.scrollFrame) return;
    cancelAnimationFrame(drag.scrollFrame);
    drag.scrollFrame = null;
  }

  function updateDragAutoScroll() {
    if (!drag?.active || !list) return;

    const rect = list.getBoundingClientRect();
    const edgeSize = Math.min(84, rect.height / 3);
    const topDistance = drag.lastY - rect.top;
    const bottomDistance = rect.bottom - drag.lastY;
    let direction = 0;
    let intensity = 0;

    if (topDistance < edgeSize) {
      direction = -1;
      intensity = 1 - Math.max(topDistance, 0) / edgeSize;
    } else if (bottomDistance < edgeSize) {
      direction = 1;
      intensity = 1 - Math.max(bottomDistance, 0) / edgeSize;
    }

    if (!direction) {
      stopDragAutoScroll();
      return;
    }

    const previousScrollTop = list.scrollTop;
    list.scrollTop += direction * (4 + intensity * 16);
    placeDraggedItem(drag.lastY);

    if (list.scrollTop !== previousScrollTop) {
      drag.scrollFrame = requestAnimationFrame(updateDragAutoScroll);
    } else {
      drag.scrollFrame = null;
    }
  }

  function syncDragAutoScroll() {
    stopDragAutoScroll();
    updateDragAutoScroll();
  }

  function clearDragTimer() {
    if (!drag?.timer) return;
    clearTimeout(drag.timer);
    drag.timer = null;
  }

  function finishDrag(event, cancelled = false) {
    if (!drag || event.pointerId !== drag.pointerId) return;
    clearDragTimer();
    stopDragAutoScroll();

    if (drag.active) {
      drag.item.classList.remove('isDragging');
      list?.classList.remove('isReordering');
      drag.handle.releasePointerCapture?.(event.pointerId);

      if (cancelled) {
        renderItems();
      } else {
        const orderedIds = [...list.querySelectorAll('.item')].map(item => item.dataset.id);
        if (reorderActiveItems(orderedIds)) showToast('Orden guardado');
      }
    }

    drag = null;
  }

  list?.addEventListener('pointerdown', event => {
    const handle = event.target.closest('.itemDragHandle');
    const item = handle?.closest('.item');
    if (!handle || !item || event.button > 0) return;

    drag = {
      pointerId: event.pointerId,
      handle,
      item,
      startX: event.clientX,
      startY: event.clientY,
      lastY: event.clientY,
      active: false,
      timer: setTimeout(() => {
        if (!drag || drag.pointerId !== event.pointerId) return;
        drag.active = true;
        handle.setPointerCapture?.(event.pointerId);
        item.classList.add('isDragging');
        list.classList.add('isReordering');
        navigator.vibrate?.(25);
      }, 320)
    };
  });

  list?.addEventListener('pointermove', event => {
    if (!drag || event.pointerId !== drag.pointerId) return;

    if (!drag.active) {
      if (Math.hypot(event.clientX - drag.startX, event.clientY - drag.startY) > 8) {
        clearDragTimer();
        drag = null;
      }
      return;
    }

    event.preventDefault();
    drag.lastY = event.clientY;
    placeDraggedItem(drag.lastY);
    syncDragAutoScroll();
  });

  list?.addEventListener('pointerup', event => finishDrag(event));
  list?.addEventListener('pointercancel', event => finishDrag(event, true));

  // Delegación global
  document.addEventListener('click', event => {
    if (event.target.classList.contains('modalOverlay')) {
      closeModal(event.target.id);
      return;
    }

    const actionEl = event.target.closest('[data-action]');
    if (!actionEl) return;

    const action = actionEl.dataset.action;
    const id = actionEl.dataset.id;

    switch (action) {
      case 'delete-item': {
        if (deleteItem(id)) {
          render();
          showToast('Ítem eliminado');
        }
        break;
      }

      case 'edit-item': {
        openEditItemModal(id, actionEl);
        break;
      }

      case 'duplicate-item': {
        openDuplicateModal(id, actionEl);
        break;
      }

      case 'compare-add': {
        doCompareAdd(actionEl.dataset.side || '');
        break;
      }

      case 'compare-toggle-all': {
        doCompareToggleAll(actionEl.dataset.side || '');
        break;
      }

      case 'select-list': {
        if (selectList(id)) {
          closeModal('listsOverlay');
          render();
        }
        break;
      }

      case 'delete-list': {
        const list = state.lists.find(entry => entry.id === id);
        if (!list) return;

        if (state.lists.length <= 1) {
          showToast('Debes conservar al menos una lista');
          return;
        }

        const ok = confirm(`¿Eliminar la lista "${list.name}" con todos sus ítems?`);
        if (!ok) return;

        if (deleteList(id)) {
          render();
          showToast('Lista eliminada');
        }
        break;
      }
    }
  });

  // Abrir modales
  on('btnAddFooter', 'click', () => {
    if (getActiveList().closed) {
      const list = getActiveList();
      return startTrip([list.id], list.name.slice(0, 27) + ' · ' + new Date().toLocaleDateString('es-CO'));
    }
    openAddModal($('btnAddFooter'));
  });
  on('btnSettings', 'click', () => openListsModal($('btnSettings')));
  on('tripPill', 'click', () => openListsModal($('tripPill')));

  // Cerrar modales
  on('btnCloseAdd', 'click', () => closeModal('addOverlay'));
  on('btnCloseEdit', 'click', () => closeModal('editOverlay'));
  on('btnCloseDuplicate', 'click', () => closeModal('duplicateOverlay'));
  on('btnCloseCopyList', 'click', () => closeModal('copyListOverlay'));
  on('btnCloseLists', 'click', () => closeModal('listsOverlay'));

  // Copiar lista completa
  on('btnOpenCopyList', 'click', () => openCopyListModal($('btnOpenCopyList')));
  on('btnConfirmCopyList', 'click', doCopyList);

  // Comparar listas
  on('btnOpenCompare', 'click', () => openCompareModal($('btnOpenCompare')));
  on('btnCloseCompare', 'click', () => closeModal('compareOverlay'));
  on('compareListA', 'change', renderCompare);
  on('compareListB', 'change', renderCompare);

  // Crear ítem
  on('btnCreate', 'click', doAddItem);
  on('newName', 'keydown', event => {
    if (event.key === 'Enter') {
      event.preventDefault();
      doAddItem();
    }
    if (event.key === 'Escape') {
      closeModal('addOverlay');
    }
  });
  on('newEmoji', 'keydown', event => {
    if (event.key === 'Enter') {
      event.preventDefault();
      doAddItem();
    }
    if (event.key === 'Escape') {
      closeModal('addOverlay');
    }
  });
  on('newItemList', 'keydown', event => {
    if (event.key === 'Escape') {
      closeModal('addOverlay');
    }
  });

  // Editar ítem
  on('btnSaveEditItem', 'click', doEditItem);
  on('editItemName', 'keydown', event => {
    if (event.key === 'Enter') {
      event.preventDefault();
      doEditItem();
    }
    if (event.key === 'Escape') {
      closeModal('editOverlay');
    }
  });

  // Duplicar ítem
  on('btnConfirmDuplicate', 'click', doDuplicateItem);
  on('duplicateItemList', 'keydown', event => {
    if (event.key === 'Enter') {
      event.preventDefault();
      doDuplicateItem();
    }
    if (event.key === 'Escape') {
      closeModal('duplicateOverlay');
    }
  });

  // Crear lista
  on('btnCreateList', 'click', doAddList);
  on('newListName', 'keydown', event => {
    if (event.key === 'Enter') {
      event.preventDefault();
      doAddList();
    }
    if (event.key === 'Escape') {
      closeModal('listsOverlay');
    }
  });
  on('newListIcon', 'keydown', event => {
    if (event.key === 'Enter') {
      event.preventDefault();
      doAddList();
    }
    if (event.key === 'Escape') {
      closeModal('listsOverlay');
    }
  });

  bindTripEvents();

  // Respaldos
  on('btnExportData', 'click', () => {
    const backup = exportData();
    const total = backup?.meta?.itemsCount ?? summarizeState(state).items;
    showToast(`Respaldo exportado (${total} ítems)`);
  });

  on('btnImportData', 'click', () => {
    const input = $('importFileInput');
    if (!input) return;

    input.value = '';
    input.click();
  });

  on('importFileInput', 'change', async event => {
    const input = event.currentTarget;
    const file = input?.files?.[0];
    if (!file) return;

    await importFromFile(file);

    if (input) input.value = '';
  });

  // Sesión
  on('btnLoginGoogle', 'click', loginWithGoogle);
  on('btnLogout', 'click', logout);

  // Escape global
  document.addEventListener('keydown', event => {
    if (event.key !== 'Escape') return;
    closeAllModals();
  });
}

/* ────────────────────────────────────────────────────────────────────────────
   VERSIONES MEZCLADAS
   Si el HTML dice una versión y este archivo otra, no seguimos adelante
   fingiendo que todo está bien: limpiamos las cachés y recargamos una vez.
   El candado en sessionStorage garantiza que sea UNA vez y no un ciclo de
   recargas, que sería peor que el bug.
──────────────────────────────────────────────────────────────────────────── */
function readHtmlBuild() {
  return document.querySelector('meta[name="app-build"]')?.content?.trim() || '';
}

async function healMixedBuild() {
  const htmlBuild = readHtmlBuild();
  if (!htmlBuild || htmlBuild === APP_BUILD) return false;

  const attempt = `${htmlBuild}->${APP_BUILD}`;

  try {
    // Si ya intentamos reparar esta misma combinación, no insistimos: algo
    // más está mal y una recarga infinita no lo va a arreglar.
    if (sessionStorage.getItem(BUILD_HEAL_KEY) === attempt) {
      console.warn(`Versiones mezcladas sin poder repararse (HTML ${htmlBuild} / JS ${APP_BUILD}).`);
      showToast('La app quedó a medio actualizar. Ciérrala y ábrela de nuevo.', 6000);
      return false;
    }

    sessionStorage.setItem(BUILD_HEAL_KEY, attempt);
  } catch {
    // Sin sessionStorage no podemos garantizar una sola recarga: mejor avisar
    // que arriesgar un ciclo.
    showToast('La app quedó a medio actualizar. Ciérrala y ábrela de nuevo.', 6000);
    return false;
  }

  console.warn(`Versiones mezcladas (HTML ${htmlBuild} / JS ${APP_BUILD}): limpiando cachés y recargando.`);
  showToast('Actualizando la app…', 4000);

  try {
    const keys = await caches.keys();
    await Promise.all(keys.map(key => caches.delete(key)));
  } catch (error) {
    console.warn('No se pudieron limpiar las cachés:', error);
  }

  setTimeout(() => window.location.reload(), 400);
  return true;
}

/* ────────────────────────────────────────────────────────────────────────────
   INIT
──────────────────────────────────────────────────────────────────────────── */
async function init() {
  // Antes de nada: si esta pantalla es una mezcla de dos despliegues, no vale
  // la pena arrancar la sesión ni tocar Firestore. Y si la comprobación misma
  // falla, arrancamos igual: nunca puede ser ella la que deje la app muerta.
  try {
    if (await healMixedBuild()) return;
  } catch (error) {
    console.warn('No se pudo verificar la versión del build:', error);
  }

  bindEvents();
  initAuth();

  // Con el debounce, un cambio puede quedar en el aire si cierran la app.
  // visibilitychange es más confiable que beforeunload en móvil.
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') flushPendingSaveNow();
  });
  window.addEventListener('pagehide', flushPendingSaveNow);
}

init().catch(error => console.error('Fallo al iniciar:', error));
