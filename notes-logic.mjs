// notes-logic.mjs — DIGITALテキストの付箋・しおり（2重キー同期・ロストレスマージ）の純粋ロジック

export const NOTE_COLORS = ["yellow", "pink", "blue", "green"];
export const MAX_MEMO_LEN = 500;
// Firestore 1ドキュメント上限（1 MiB）に対して安全マージンを持たせた新規追加ガード上限
export const MAX_NOTES_PAYLOAD_BYTES = 850 * 1024;

function sanitizeDocKey(raw) {
  return String(raw || "")
    .trim()
    .replace(/[^A-Za-z0-9_-]/g, "_")
    .slice(0, 120);
}

function sanitizeNoteId(raw) {
  return String(raw || "")
    .trim()
    .replace(/["'\\\r\n\t]/g, "_")
    .slice(0, 120);
}

/**
 * Firestore `digital_text_notes/{docId}` のドキュメント ID を決定する。
 * 主キーは PDF 固有の fingerprint（Drive 誤削除→再アップロードしても不変）。
 */
export function makeNoteDocId(book) {
  if (book && book.fingerprint) return `fp_${sanitizeDocKey(book.fingerprint)}`;
  if (book && book.driveFileId) return `drv_${sanitizeDocKey(book.driveFileId)}`;
  return `loc_${sanitizeDocKey(book && book.id ? book.id : "unknown")}`;
}

function pickNewestDoc(candidates) {
  if (!candidates.length) return null;
  if (candidates.length === 1) return candidates[0];
  return candidates.slice().sort((a, b) => (Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0))[0];
}

/**
 * 2重キー解決:
 * 1) fingerprint 一致（Drive 誤削除→再アップで driveFileId が変わっても付箋が復活する）
 * 2) driveFileId 一致（Drive 上で改訂版 PDF へ上書き更新して fingerprint が変わっても付箋を引き継ぐ）
 * 複数ヒットした場合は updatedAt が最新のドキュメントを優先する。
 */
export function resolveRemoteNoteDoc(book, remoteDocs) {
  if (!book || !Array.isArray(remoteDocs) || remoteDocs.length === 0) return null;
  const matched = [];
  const seen = new Set();
  const pushUnique = (d) => {
    if (!d) return;
    const key = d.docId || `${d.fingerprint || ""}:${d.driveFileId || ""}`;
    if (seen.has(key)) return;
    seen.add(key);
    matched.push(d);
  };
  if (book.fingerprint) {
    for (const d of remoteDocs) {
      if (d && d.fingerprint && d.fingerprint === book.fingerprint) pushUnique(d);
    }
  }
  if (book.driveFileId) {
    for (const d of remoteDocs) {
      if (d && d.driveFileId && d.driveFileId === book.driveFileId) pushUnique(d);
    }
  }
  if (matched.length) return pickNewestDoc(matched);
  const targetId = makeNoteDocId(book);
  return remoteDocs.find((d) => d && d.docId === targetId) || null;
}

/**
 * 保存先の Firestore ドキュメント ID を決定する。
 * 既存ドキュメントが 2重キー（fingerprint または driveFileId）で解決できた場合は、
 * 同一 docId を再利用してドキュメント分裂を防ぐ。
 */
export function chooseNoteDocId(book, remoteDocs) {
  const matched = resolveRemoteNoteDoc(book, remoteDocs);
  if (matched && matched.docId) return String(matched.docId);
  return makeNoteDocId(book);
}

function clampCoord(v, fallback = 0.5) {
  const n = Number(v);
  if (!Number.isFinite(n)) return fallback;
  return Math.round(Math.min(0.97, Math.max(0.03, n)) * 1000) / 1000;
}

function parseFiniteTimestamp(v, fallback) {
  if (v === null || v === undefined || v === "") return fallback;
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

export function normalizeStickyNote(raw) {
  if (!raw || typeof raw !== "object") return null;
  const id = sanitizeNoteId(raw.id);
  if (!id) return null;
  const updatedAt = parseFiniteTimestamp(raw.updatedAt, Date.now());
  if (raw.deleted === true) {
    return { id, deleted: true, updatedAt };
  }
  const pageNum = Math.floor(Number(raw.page));
  if (!Number.isFinite(pageNum) || pageNum < 1) return null;
  const color = NOTE_COLORS.includes(raw.color) ? raw.color : "yellow";
  const memo = String(raw.memo || "").trim().slice(0, MAX_MEMO_LEN);
  const createdAt = parseFiniteTimestamp(raw.createdAt, updatedAt);
  return {
    id,
    page: pageNum,
    x: clampCoord(raw.x, 0.85),
    y: clampCoord(raw.y, 0.12),
    color,
    memo,
    createdAt,
    updatedAt,
    deleted: false,
  };
}

/**
 * ローカルとリモートの付箋配列を ID 単位でロストレスにマージする（新しい updatedAt 優先・削除トゥームストーン対応）。
 * 既存のアクティブ付箋や削除トゥームストーンを無言で切り捨てない。
 */
export function mergeStickyNotes(localNotes, remoteNotes) {
  const map = new Map();
  for (const raw of localNotes || []) {
    const n = normalizeStickyNote(raw);
    if (n) map.set(n.id, n);
  }
  for (const raw of remoteNotes || []) {
    const r = normalizeStickyNote(raw);
    if (!r) continue;
    const prev = map.get(r.id);
    if (!prev) {
      map.set(r.id, r);
    } else if (r.updatedAt > prev.updatedAt) {
      map.set(r.id, r);
    } else if (r.updatedAt === prev.updatedAt && r.deleted && !prev.deleted) {
      map.set(r.id, r);
    }
  }

  const active = [];
  const deleted = [];
  for (const n of map.values()) {
    if (n.deleted) deleted.push(n);
    else active.push(n);
  }
  deleted.sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id));
  active.sort((a, b) => a.page - b.page || a.y - b.y || a.createdAt - b.createdAt || a.id.localeCompare(b.id));
  return [...active, ...deleted];
}

export function estimateNotesPayloadBytes(notes) {
  const json = JSON.stringify(notes || []);
  if (typeof TextEncoder !== "undefined") {
    return new TextEncoder().encode(json).length;
  }
  return unescape(encodeURIComponent(json)).length;
}

export function activeStickyNotes(notes) {
  const out = [];
  for (const raw of notes || []) {
    const n = normalizeStickyNote(raw);
    if (n && !n.deleted) out.push(n);
  }
  out.sort((a, b) => a.page - b.page || a.y - b.y || a.createdAt - b.createdAt || a.id.localeCompare(b.id));
  return out;
}

export function pageStickyNotes(notes, pageNum) {
  const p = Math.floor(Number(pageNum));
  return activeStickyNotes(notes).filter((n) => n.page === p);
}

export function notesSignature(notes) {
  return JSON.stringify(mergeStickyNotes(notes, []));
}
