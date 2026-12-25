// drive-sync-logic.mjs — DIGITALテキストの Google Drive 一覧同期・選択ダウンロード・ディープリンクの純粋ロジック

/**
 * キャッシュ済みカタログがあるときにモーダル表示ごとの自動フル走査をスキップするか判定する。
 * キャッシュが空（初回）、または明示的に forceRefresh が指定されたときだけ自動取得する。
 */
export function shouldAutoRefreshCatalog(cachedCatalog, { forceRefresh = false } = {}) {
  if (forceRefresh) return true;
  if (!cachedCatalog || !Array.isArray(cachedCatalog.items)) return true;
  return cachedCatalog.items.length === 0;
}

/**
 * Drive 上のPDF一覧とローカル本棚の books 配列を比較し、追加・更新・スキップに分類する。
 */
export function planDriveSyncDiff(remotePdfs, localBooks) {
  const byDriveId = new Map();
  for (const b of localBooks || []) {
    if (b && b.driveFileId) byDriveId.set(b.driveFileId, b);
  }
  const toAdd = [];
  const toUpdate = [];
  const skipped = [];

  for (const r of remotePdfs || []) {
    if (!r || !r.id) continue;
    const existing = byDriveId.get(r.id);
    if (!existing) {
      toAdd.push(r);
    } else if (isRemoteNewer(r, existing)) {
      toUpdate.push({ remote: r, local: existing });
    } else {
      skipped.push(r);
    }
  }
  return { toAdd, toUpdate, skipped };
}

function isRemoteNewer(remote, local) {
  if (!remote || !local) return false;
  if (remote.md5Checksum && local.driveMd5 !== remote.md5Checksum) return true;
  if (!remote.md5Checksum && remote.modifiedTime && local.driveModifiedTime !== remote.modifiedTime) return true;
  return false;
}

/**
 * この端末に既にダウンロード済みの PDF のうち、Drive 側で更新されたものだけを抽出する。
 * （未ダウンロードの PDF は勝手に一括取得しない）
 */
export function planDownloadedUpdates(remotePdfs, localBooks) {
  return planDriveSyncDiff(remotePdfs, localBooks).toUpdate;
}

/**
 * バイト数を読みやすい文字列（KB / MB / GB）へ整形する。
 */
export function formatFileSize(bytes) {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n <= 0) return "";
  if (n < 1024) return `${Math.round(n)} B`;
  if (n < 1024 * 1024) return `${Math.round(n / 1024)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

/**
 * Drive のリモート PDF 一覧に端末保存状態を付与し、科目（直下フォルダ）ごとにグルーピングする。
 */
export function groupRemoteCatalog(remotePdfs, localBooks, query = "") {
  const byDriveId = new Map();
  for (const b of localBooks || []) {
    if (b && b.driveFileId) byDriveId.set(b.driveFileId, b);
  }
  const q = String(query || "").trim().toLowerCase();
  const groupMap = new Map();

  for (const r of remotePdfs || []) {
    if (!r || !r.id) continue;
    const displayName = String(r.name || "").replace(/\.pdf$/i, "");
    const groupName = String(r.subject || "").trim() || "その他";
    const folderPath = String(r.folderPath || groupName).trim();
    if (q) {
      const hay = `${displayName} ${groupName} ${folderPath}`.toLowerCase();
      if (!hay.includes(q)) continue;
    }
    const local = byDriveId.get(r.id) || null;
    const item = {
      ...r,
      displayName,
      groupName,
      folderPath,
      sizeText: formatFileSize(r.size),
      downloaded: Boolean(local),
      needsUpdate: local ? isRemoteNewer(r, local) : false,
      localBookId: local ? local.id : null,
    };
    if (!groupMap.has(groupName)) groupMap.set(groupName, []);
    groupMap.get(groupName).push(item);
  }

  const coll = new Intl.Collator("ja");
  const groups = Array.from(groupMap.entries()).map(([groupName, items]) => ({
    groupName,
    items: items.sort((a, b) => coll.compare(a.displayName, b.displayName)),
  }));
  groups.sort((a, b) => {
    if (a.groupName === "その他") return 1;
    if (b.groupName === "その他") return -1;
    return coll.compare(a.groupName, b.groupName);
  });
  return groups;
}

/**
 * URL クエリパラメータから ?doc=<driveFileId>&page=<N> を解析する。
 */
export function parseDeepLinkParams(search) {
  const params = new URLSearchParams(search || "");
  const doc = (params.get("doc") || "").trim();
  const rawPage = params.get("page");
  const pageNum = rawPage ? Number(rawPage) : null;
  const page = Number.isInteger(pageNum) && pageNum >= 1 ? pageNum : null;
  return { doc: doc || null, page };
}

function normalizePdfBaseName(name) {
  return String(name || "")
    .normalize("NFKC")
    .trim()
    .replace(/\.pdf$/i, "")
    .trim()
    .toLowerCase();
}

/**
 * 既存のローカル本（未紐づけ、または保持している driveFileId が Drive 上から消えた本）を
 * Drive のリモート一覧と「正規化ファイル名＋正確なバイトサイズ」が一意に一致する場合のみ自動紐づけ候補として返す。
 * バイトサイズ単独一致は別教材の誤紐づけ・上書きリスクがあるため自動紐づけしない。
 */
export function planLocalDriveLinks(remotePdfs, localBooks) {
  const remoteList = (remotePdfs || []).filter((r) => r && r.id);
  const remoteIds = new Set(remoteList.map((r) => r.id));

  // 既に有効な driveFileId で紐づいている remoteId は対象外にする
  const claimedRemoteIds = new Set();
  const candidates = [];
  for (const b of localBooks || []) {
    if (!b || !b.id) continue;
    if (b.driveFileId && remoteIds.has(b.driveFileId)) {
      claimedRemoteIds.add(b.driveFileId);
    } else {
      // 未紐づけ、または Drive 側で削除されて孤立した driveFileId を持つ本
      candidates.push(b);
    }
  }

  const availableRemotes = remoteList.filter((r) => !claimedRemoteIds.has(r.id));
  if (candidates.length === 0 || availableRemotes.length === 0) return [];

  const links = [];

  // Pass 1: 正規化ファイル名 + 正確なバイトサイズ一致（最も高確度）
  const remoteByNameSize = new Map();
  for (const r of availableRemotes) {
    const sz = Number(r.size) || 0;
    if (sz <= 0) continue;
    const key = `${normalizePdfBaseName(r.name)}::${sz}`;
    if (!remoteByNameSize.has(key)) remoteByNameSize.set(key, []);
    remoteByNameSize.get(key).push(r);
  }
  const localCountByNameSize = new Map();
  for (const b of candidates) {
    const sz = Number(b.size) || 0;
    if (sz <= 0) continue;
    const key = `${normalizePdfBaseName(b.title)}::${sz}`;
    localCountByNameSize.set(key, (localCountByNameSize.get(key) || 0) + 1);
  }
  for (const b of candidates) {
    const sz = Number(b.size) || 0;
    if (sz <= 0) continue;
    const key = `${normalizePdfBaseName(b.title)}::${sz}`;
    const matches = remoteByNameSize.get(key) || [];
    if (matches.length === 1 && localCountByNameSize.get(key) === 1) {
      const r = matches[0];
      links.push({ local: b, remote: r, reason: b.driveFileId ? "relink_name_size" : "name_size" });
    }
  }

  return links;
}
