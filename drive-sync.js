// drive-sync.js — DIGITALテキスト用 Google Drive 一覧同期・端末別選択ダウンロードモジュール
// 短命アクセストークンはメモリ上のみに保持し、localStorage / IndexedDB には保存しない。
import {
  initializeApp,
  initializeAuth,
  initializeFirestore,
  persistentLocalCache,
  persistentMultipleTabManager,
  indexedDBLocalPersistence,
  browserLocalPersistence,
  onAuthStateChanged,
  signInWithEmailAndPassword,
  signOut,
  collection,
  doc,
  runTransaction,
  onSnapshot,
} from "./lib/firebase.js";
import {
  NOTE_COLORS,
  MAX_NOTES_PAYLOAD_BYTES,
  makeNoteDocId,
  chooseNoteDocId,
  resolveRemoteNoteDoc,
  normalizeStickyNote,
  mergeStickyNotes,
  estimateNotesPayloadBytes,
  activeStickyNotes,
  pageStickyNotes,
  notesSignature,
} from "./notes-logic.mjs";
import { firebaseConfig } from "./firebase-config.js";
import {
  formatFileSize,
  groupRemoteCatalog,
  parseDeepLinkParams,
  planDownloadedUpdates,
  planDriveSyncDiff,
  planLocalDriveLinks,
  shouldAutoRefreshCatalog,
} from "./drive-sync-logic.mjs";

export const ISSUE_DRIVE_TOKEN_URL =
  "https://asia-northeast1-taichi-trace.cloudfunctions.net/issueDriveToken";
const DRIVE_API_BASE = "https://www.googleapis.com/drive/v3/files";
const FOLDER_MIME = "application/vnd.google-apps.folder";
const PDF_MIME = "application/pdf";
const ROOT_FOLDER_STORAGE_KEY = "digital-text-drive-root-id";
const LAST_SYNC_STORAGE_KEY = "digital-text-drive-last-sync";
const CATALOG_STORAGE_KEY = "digital-text-drive-catalog";
const DRIVE_ID_RE = /^[A-Za-z0-9_-]{1,200}$/;
const PREFERRED_ROOT_NAMES = ["27年目標テキスト", "DIGITALテキスト", "Bunko"];

export { formatFileSize, groupRemoteCatalog, parseDeepLinkParams, planDownloadedUpdates, planDriveSyncDiff, planLocalDriveLinks, shouldAutoRefreshCatalog };

// ---- ブラウザ実行用コントローラ ----

let fbApp = null;
let fbAuth = null;
let fbDb = null;
let currentUser = null;
let notesUnsub = null;
let notesRetryTimer = null;
let notesServerReady = false;
let notesServerReadyResolve = null;
let notesServerReadyPromise = null;
const remoteNoteDocs = new Map();
const notesListeners = new Set();
const NOTES_COLLECTION = "digital_text_notes";
let authReadyResolve = null;
const authReadyPromise = new Promise((r) => { authReadyResolve = r; });
let memDriveToken = null;
let memDriveTokenExpiresAt = 0;

function resetNotesServerReady() {
  notesServerReady = false;
  notesServerReadyPromise = new Promise((resolve) => {
    notesServerReadyResolve = resolve;
  });
}
resetNotesServerReady();

function markNotesServerReady() {
  if (notesServerReady) return;
  notesServerReady = true;
  if (notesServerReadyResolve) {
    notesServerReadyResolve(true);
    notesServerReadyResolve = null;
  }
}

export function isNotesServerReady() {
  return notesServerReady;
}

async function waitForNotesServerReady(timeoutMs = 8000) {
  if (notesServerReady) return true;
  if (typeof navigator !== "undefined" && navigator.onLine === false) return false;
  if (!notesServerReadyPromise) return false;
  let timer = null;
  try {
    const res = await Promise.race([
      notesServerReadyPromise,
      new Promise((resolve) => {
        timer = setTimeout(() => resolve(false), timeoutMs);
      }),
    ]);
    return Boolean(res);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function lsGet(k, d = "") {
  try {
    const v = localStorage.getItem(k);
    return v === null ? d : v;
  } catch {
    return d;
  }
}

function lsSet(k, v) {
  try {
    localStorage.setItem(k, v);
  } catch {}
}

export function getConfiguredRootFolderId() {
  return lsGet(ROOT_FOLDER_STORAGE_KEY, "").trim();
}

export function setConfiguredRootFolderId(folderId) {
  lsSet(ROOT_FOLDER_STORAGE_KEY, String(folderId || "").trim());
}

export function getLastSyncAt() {
  return lsGet(LAST_SYNC_STORAGE_KEY, "");
}

export function getCachedCatalog() {
  try {
    const raw = lsGet(CATALOG_STORAGE_KEY, "");
    if (!raw) return { items: [], syncedAt: "" };
    const parsed = JSON.parse(raw);
    if (!parsed || !Array.isArray(parsed.items)) return { items: [], syncedAt: "" };
    return { items: parsed.items, syncedAt: String(parsed.syncedAt || "") };
  } catch {
    return { items: [], syncedAt: "" };
  }
}

function saveCachedCatalog(items, syncedAt) {
  try {
    const slim = (items || []).map((r) => ({
      id: r.id,
      name: r.name,
      size: Number(r.size) || 0,
      md5Checksum: r.md5Checksum || "",
      modifiedTime: r.modifiedTime || "",
      subject: r.subject || "",
      folderPath: r.folderPath || "",
    }));
    lsSet(CATALOG_STORAGE_KEY, JSON.stringify({ syncedAt, items: slim }));
  } catch {}
}

function ensureFirebaseAuth() {
  if (fbAuth) return fbAuth;
  fbApp = initializeApp(firebaseConfig);
  fbAuth = initializeAuth(fbApp, {
    persistence: [indexedDBLocalPersistence, browserLocalPersistence],
  });
  return fbAuth;
}

function ensureFirestore() {
  if (fbDb) return fbDb;
  ensureFirebaseAuth();
  try {
    fbDb = initializeFirestore(fbApp, {
      localCache: persistentLocalCache({ tabManager: persistentMultipleTabManager() }),
    });
  } catch {
    fbDb = initializeFirestore(fbApp, {});
  }
  return fbDb;
}

function notifyNotesListeners() {
  const info = { serverReady: notesServerReady };
  for (const fn of notesListeners) {
    try { fn(info); } catch (err) { console.error(err); }
  }
}

let notesSubscribedUid = null;

function startNotesSubscription(uid = currentUser?.uid || null) {
  if (notesUnsub && notesSubscribedUid === uid) return;
  if (notesUnsub && notesSubscribedUid !== uid) {
    stopNotesSubscription();
  }
  notesSubscribedUid = uid;
  if (notesRetryTimer) {
    clearTimeout(notesRetryTimer);
    notesRetryTimer = null;
  }
  try {
    const db = ensureFirestore();
    notesUnsub = onSnapshot(
      collection(db, NOTES_COLLECTION),
      { includeMetadataChanges: true },
      (snap) => {
        remoteNoteDocs.clear();
        snap.forEach((docSnap) => {
          const data = docSnap.data();
          if (data) remoteNoteDocs.set(docSnap.id, { ...data, docId: docSnap.id });
        });
        if (!snap.metadata || !snap.metadata.fromCache) {
          markNotesServerReady();
        }
        notifyNotesListeners();
      },
      (err) => {
        console.error("Firestore notes snapshot error:", err);
        notesUnsub = null;
        notesSubscribedUid = null;
        if (currentUser && !notesRetryTimer) {
          notesRetryTimer = setTimeout(() => {
            notesRetryTimer = null;
            if (currentUser && !notesUnsub) startNotesSubscription(currentUser.uid);
          }, 10000);
        }
      }
    );
  } catch (err) {
    notesUnsub = null;
    notesSubscribedUid = null;
    console.error("Firestore notes init error:", err);
  }
}

function stopNotesSubscription() {
  if (notesRetryTimer) {
    clearTimeout(notesRetryTimer);
    notesRetryTimer = null;
  }
  if (notesUnsub) {
    try { notesUnsub(); } catch {}
    notesUnsub = null;
  }
  notesSubscribedUid = null;
  resetNotesServerReady();
  remoteNoteDocs.clear();
  notifyNotesListeners();
}

export function onRemoteNotesChange(fn) {
  if (typeof fn !== "function") return () => {};
  notesListeners.add(fn);
  return () => { notesListeners.delete(fn); };
}

export function getRemoteNotesForBook(book) {
  const matched = resolveRemoteNoteDoc(book, Array.from(remoteNoteDocs.values()));
  return matched && Array.isArray(matched.notes) ? matched.notes : [];
}

function isOfflineTransactionError(err) {
  const code = String(err?.code || "").toLowerCase();
  return code === "unavailable" || code === "failed-precondition" || code === "aborted";
}

/**
 * 付箋を Firestore へ安全に同期する。
 * - オフライン時・初回サーバースナップショット未到着時は書き込まず { ok: false, pending: true } を返す
 *   （ローカル IndexedDB の notesPendingSync で保持し、オンライン復帰＋スナップショット確定後に runTransaction でマージ保存する）。
 * - 常に runTransaction でサーバー最新配列とロストレスマージしてから書き込むため、
 *   他端末の更新を上書きせず、旧キーのドキュメント分裂も起こさない。
 */
export async function saveBookNotesToCloud(book, notes) {
  if (!currentUser || !book) {
    return { ok: false, pending: false, reason: "unauthenticated", notes: mergeStickyNotes(notes, []) };
  }
  if (typeof navigator !== "undefined" && navigator.onLine === false) {
    return { ok: false, pending: true, reason: "offline", notes: mergeStickyNotes(notes, []) };
  }
  const ready = await waitForNotesServerReady(8000);
  if (!ready) {
    return { ok: false, pending: true, reason: "snapshot_pending", notes: mergeStickyNotes(notes, []) };
  }

  const db = ensureFirestore();
  const existingDocs = Array.from(remoteNoteDocs.values());
  const docId = chooseNoteDocId(book, existingDocs);
  const cachedRemote = getRemoteNotesForBook(book);
  const preMerged = mergeStickyNotes(notes, cachedRemote);
  const docRef = doc(db, NOTES_COLLECTION, docId);

  const buildPayload = (finalNotes) => ({
    docId,
    fingerprint: book.fingerprint || "",
    driveFileId: book.driveFileId || "",
    title: book.title || "",
    size: Number(book.size) || 0,
    notes: finalNotes,
    updatedAt: Date.now(),
  });

  try {
    let committedPayload = null;
    await runTransaction(db, async (tx) => {
      const snap = await tx.get(docRef);
      const serverNotes = snap.exists() && Array.isArray(snap.data()?.notes) ? snap.data().notes : [];
      const merged = mergeStickyNotes(preMerged, serverNotes);
      if (estimateNotesPayloadBytes(merged) > MAX_NOTES_PAYLOAD_BYTES) {
        throw new Error("付箋データ容量の上限に達したためクラウド保存できません");
      }
      committedPayload = buildPayload(merged);
      tx.set(docRef, committedPayload, { merge: true });
    });
    if (committedPayload) {
      remoteNoteDocs.set(docId, committedPayload);
      return { ok: true, pending: false, docId, notes: committedPayload.notes };
    }
    return { ok: false, pending: true, reason: "empty_commit", notes: preMerged };
  } catch (err) {
    if (isOfflineTransactionError(err)) {
      return { ok: false, pending: true, reason: "offline", notes: preMerged };
    }
    throw err;
  }
}

export function initDriveAuth(onStateChange) {
  const auth = ensureFirebaseAuth();
  return onAuthStateChanged(auth, (user) => {
    currentUser = user || null;
    if (user) {
      if (notesSubscribedUid && notesSubscribedUid !== user.uid) {
        memDriveToken = null;
        memDriveTokenExpiresAt = 0;
        stopNotesSubscription();
      }
      startNotesSubscription(user.uid);
    } else {
      memDriveToken = null;
      memDriveTokenExpiresAt = 0;
      stopNotesSubscription();
    }
    if (authReadyResolve) {
      authReadyResolve(currentUser);
      authReadyResolve = null;
    }
    if (typeof onStateChange === "function") {
      onStateChange(currentUser);
    }
  });
}

export function waitForAuthReady() {
  return authReadyPromise;
}

export function getCurrentAuthUser() {
  return currentUser;
}

export async function loginWithEmail(email, password) {
  const auth = ensureFirebaseAuth();
  const cred = await signInWithEmailAndPassword(auth, email.trim(), password);
  currentUser = cred.user;
  return currentUser;
}

export async function logoutDriveAuth() {
  const auth = ensureFirebaseAuth();
  memDriveToken = null;
  memDriveTokenExpiresAt = 0;
  currentUser = null;
  stopNotesSubscription();
  await signOut(auth);
}

async function fetchDriveAccessToken(forceRefresh = false) {
  if (!forceRefresh && memDriveToken && Date.now() < memDriveTokenExpiresAt - 30000) {
    return memDriveToken;
  }
  if (!currentUser) {
    throw new Error("先に設定画面から Firebase アカウントでログインしてください");
  }
  const requestToken = async (forceIdRefresh) => {
    const idToken = await currentUser.getIdToken(forceIdRefresh);
    return fetch(ISSUE_DRIVE_TOKEN_URL, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${idToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ app: "digital-text" }),
    });
  };

  let res = await requestToken(false);
  if (res.status === 401) {
    res = await requestToken(true);
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data?.accessToken) {
    throw new Error(data?.error || `Drive トークン取得に失敗しました (HTTP ${res.status})`);
  }
  memDriveToken = data.accessToken;
  memDriveTokenExpiresAt = Date.now() + (Number(data.expiresInSec) || 3600) * 1000;
  return memDriveToken;
}

async function driveFetch(url, { as = "json", retryAuth = true } = {}) {
  const token = await fetchDriveAccessToken(false);
  let res = await fetch(url, {
    method: "GET",
    headers: { Authorization: `Bearer ${token}` },
  });
  if (res.status === 401 && retryAuth) {
    memDriveToken = null;
    memDriveTokenExpiresAt = 0;
    const fresh = await fetchDriveAccessToken(true);
    res = await fetch(url, {
      method: "GET",
      headers: { Authorization: `Bearer ${fresh}` },
    });
  }
  if (!res.ok) {
    throw new Error(`Google Drive API エラー (HTTP ${res.status})`);
  }
  return as === "blob" ? res.blob() : res.json();
}

async function listDriveFiles(q) {
  const out = [];
  let pageToken = "";
  const fields = "nextPageToken,files(id,name,mimeType,size,md5Checksum,modifiedTime,parents)";
  do {
    const url =
      `${DRIVE_API_BASE}?q=${encodeURIComponent(q)}&fields=${encodeURIComponent(fields)}&pageSize=1000&orderBy=name` +
      (pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : "");
    const data = await driveFetch(url);
    if (Array.isArray(data?.files)) out.push(...data.files);
    pageToken = data?.nextPageToken || "";
  } while (pageToken);
  return out;
}

/**
 * 共有された教材ルートフォルダを自動検出する（未指定時のフォールバック）。
 * 1) 優先名（27年目標テキスト / DIGITALテキスト / Bunko）があれば採用
 * 2) 共有フォルダが1件だけなら名前変更後でも自動で採用
 */
async function resolveRootFolderId() {
  const configured = getConfiguredRootFolderId();
  if (configured) return configured;

  const sharedFolders = await listDriveFiles(
    `sharedWithMe=true and mimeType='${FOLDER_MIME}' and trashed=false`
  );
  for (const name of PREFERRED_ROOT_NAMES) {
    const hit = sharedFolders.find((f) => f && f.name === name);
    if (hit && DRIVE_ID_RE.test(hit.id)) {
      setConfiguredRootFolderId(hit.id);
      return hit.id;
    }
  }
  if (sharedFolders.length === 1 && DRIVE_ID_RE.test(sharedFolders[0].id)) {
    setConfiguredRootFolderId(sharedFolders[0].id);
    return sharedFolders[0].id;
  }
  throw new Error(
    "共有された教材フォルダが見つかりません。設定画面でフォルダ ID を入力するか、対象フォルダをサービスアカウントへ共有してください。"
  );
}

/**
 * ルートフォルダ配下のPDF一覧を、直下サブフォルダ名（科目名）と階層パス付きで収集する。
 */
export async function listRemoteDigitalTexts() {
  const rootId = await resolveRootFolderId();
  if (!DRIVE_ID_RE.test(rootId)) {
    throw new Error("ルートフォルダ ID の形式が不正です。設定画面で正しい Google Drive フォルダ ID を確認してください。");
  }
  const rootChildren = await listDriveFiles(`'${rootId}' in parents and trashed=false`);

  const pdfs = [];
  const subFolders = [];
  for (const item of rootChildren) {
    if (item.mimeType === PDF_MIME) {
      pdfs.push({ ...item, size: Number(item.size) || 0, subject: "", folderPath: "" });
    } else if (item.mimeType === FOLDER_MIME) {
      subFolders.push(item);
    }
  }

  // サブフォルダ配下（最大3階層まで走査、直下サブフォルダ名を科目として採用）
  for (const folder of subFolders) {
    if (!DRIVE_ID_RE.test(folder.id)) continue;
    const subjectName = folder.name || "";
    const queue = [{ id: folder.id, depth: 1, path: subjectName }];
    const visited = new Set([folder.id]);
    while (queue.length > 0) {
      const { id: parentId, depth, path } = queue.shift();
      if (!DRIVE_ID_RE.test(parentId)) continue;
      const children = await listDriveFiles(`'${parentId}' in parents and trashed=false`);
      for (const child of children) {
        if (child.mimeType === PDF_MIME) {
          pdfs.push({ ...child, size: Number(child.size) || 0, subject: subjectName, folderPath: path });
        } else if (child.mimeType === FOLDER_MIME && depth < 3 && DRIVE_ID_RE.test(child.id) && !visited.has(child.id)) {
          visited.add(child.id);
          queue.push({ id: child.id, depth: depth + 1, path: `${path} / ${child.name || ""}` });
        }
      }
    }
  }

  return pdfs;
}

export async function downloadRemotePdf(driveFileId) {
  const url = `${DRIVE_API_BASE}/${encodeURIComponent(driveFileId)}?alt=media`;
  return driveFetch(url, { as: "blob" });
}

/**
 * 選択した1冊の PDF を Google Drive からダウンロードして端末へ保存（または更新）する。
 */
export async function downloadOneFromDrive(remote, { getLocalBooks, upsertFromDrive, onProgress }) {
  if (typeof navigator !== "undefined" && navigator.onLine === false) {
    throw new Error("オフラインのためダウンロードできません");
  }
  if (!remote || !DRIVE_ID_RE.test(String(remote.id || ""))) {
    throw new Error("ダウンロード対象のファイル ID が不正です");
  }
  if (typeof onProgress === "function") {
    onProgress(`ダウンロード中: ${remote.name}`);
  }
  const localBooks = typeof getLocalBooks === "function" ? await getLocalBooks() : [];
  const existing = (localBooks || []).find((b) => b && b.driveFileId === remote.id) || null;
  const blob = await downloadRemotePdf(remote.id);
  const file = new File([blob], remote.name || "document.pdf", { type: PDF_MIME });
  return upsertFromDrive(file, {
    driveFileId: remote.id,
    driveMd5: remote.md5Checksum || "",
    driveModifiedTime: remote.modifiedTime || "",
    subject: remote.subject || "",
    existingBook: existing,
  });
}

/**
 * Drive の最新PDF一覧（カタログ）を同期し、この端末に保存済みのPDFだけ更新があれば自動で差し替える。
 * 未ダウンロードのPDFは自動取得せず、ユーザーが画面から選んだものだけダウンロードする。
 */
export async function runDriveSync({ getLocalBooks, upsertFromDrive, linkLocalBook, onProgress }) {
  if (typeof navigator !== "undefined" && navigator.onLine === false) {
    throw new Error("オフラインのため同期できません");
  }
  if (typeof onProgress === "function") onProgress("Drive の教材一覧を確認中…");
  let [remotePdfs, localBooks] = await Promise.all([
    listRemoteDigitalTexts(),
    getLocalBooks(),
  ]);

  const nowStr = new Date().toLocaleString("ja-JP");
  lsSet(LAST_SYNC_STORAGE_KEY, nowStr);
  saveCachedCatalog(remotePdfs, nowStr);

  // 既存ローカル本（未紐づけ・Drive側再アップで孤立した本）を再ダウンロードなしで自動紐づけ
  let linked = 0;
  if (typeof linkLocalBook === "function") {
    const autoLinks = planLocalDriveLinks(remotePdfs, localBooks);
    for (const pair of autoLinks) {
      try {
        const ok = await linkLocalBook(pair.local, pair.remote);
        if (ok) linked++;
      } catch (err) {
        console.error("Drive auto-link failed:", pair.local?.title, err);
      }
    }
    if (linked > 0) {
      localBooks = await getLocalBooks();
    }
  }

  const toUpdate = planDownloadedUpdates(remotePdfs, localBooks);
  let updated = 0;
  let failed = 0;

  for (let i = 0; i < toUpdate.length; i++) {
    const { remote, local } = toUpdate[i];
    if (typeof onProgress === "function") {
      onProgress(`保存済みPDFを更新中 (${i + 1}/${toUpdate.length}): ${remote.name}`);
    }
    try {
      const blob = await downloadRemotePdf(remote.id);
      const file = new File([blob], remote.name, { type: PDF_MIME });
      const res = await upsertFromDrive(file, {
        driveFileId: remote.id,
        driveMd5: remote.md5Checksum || "",
        driveModifiedTime: remote.modifiedTime || "",
        subject: remote.subject || "",
        existingBook: local,
      });
      if (res?.status === "updated") updated++;
      else if (res?.status === "failed") failed++;
    } catch (err) {
      console.error("Drive PDF update failed:", remote.name, err);
      failed++;
    }
  }

  return {
    totalRemote: remotePdfs.length,
    catalog: remotePdfs,
    linked,
    updated,
    failed,
    syncedAt: nowStr,
  };
}

// app.js（通常スクリプト）から利用するためのブリッジを window に公開
if (typeof window !== "undefined") {
  window.__digitalTextDrive = {
    initDriveAuth,
    waitForAuthReady,
    getCurrentAuthUser,
    loginWithEmail,
    logoutDriveAuth,
    getConfiguredRootFolderId,
    setConfiguredRootFolderId,
    getLastSyncAt,
    getCachedCatalog,
    downloadOneFromDrive,
    runDriveSync,
    groupRemoteCatalog,
    formatFileSize,
    parseDeepLinkParams,
    shouldAutoRefreshCatalog,
    NOTE_COLORS,
    MAX_NOTES_PAYLOAD_BYTES,
    makeNoteDocId,
    chooseNoteDocId,
    isNotesServerReady,
    getRemoteNotesForBook,
    saveBookNotesToCloud,
    onRemoteNotesChange,
    mergeStickyNotes,
    estimateNotesPayloadBytes,
    activeStickyNotes,
    pageStickyNotes,
    normalizeStickyNote,
    notesSignature,
  };
}
