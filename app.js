(function(){
  "use strict";

  var APP_VERSION = "0.13.6";
  var INDEX_VERSION = 2;          // 索引の作り方を変えたら上げる(古い索引は作り直す)
  var MAX_HITS = 1000;

  var pdfjsLib = window.pdfjsLib;
  pdfjsLib.GlobalWorkerOptions.workerSrc = "lib/pdfjs/pdf.worker.min.js";
  // ワーカーは自分の場所を基準に読みに行くので、絶対URLで渡す
  var DOC_OPTS = {
    cMapUrl: new URL("lib/pdfjs/cmaps/", location.href).href,
    cMapPacked: true,
    standardFontDataUrl: new URL("lib/pdfjs/standard_fonts/", location.href).href
  };
  // pdf.js は渡したバッファをワーカーへ移すので、呼び出し側では使い回さない
  function loadDoc(buf){
    var opts = Object.assign({data: new Uint8Array(buf)}, DOC_OPTS);
    return pdfjsLib.getDocument(opts).promise;
  }

  /* ---------- IndexedDB ----------
     books: 書名・最後のページなどの小さな情報(ページをめくるたびに書く)
     files: PDF本体(追加したときだけ書く)
     texts: 検索用の索引
     kv:    バックアップから読み込んだが、まだPDFがない本の情報など */
  var DB_NAME = "bunko", DB_VER = 2;   // 2: covers(表紙)を追加
  var dbPromise = null;
  function openDB(){
    if(dbPromise) return dbPromise;
    var p = dbPromise = new Promise(function(res, rej){
      var r = indexedDB.open(DB_NAME, DB_VER);
      r.onupgradeneeded = function(){
        var db = r.result;
        ["books","files","texts","kv","covers"].forEach(function(n){
          if(!db.objectStoreNames.contains(n)) db.createObjectStore(n, {keyPath:"id"});
        });
      };
      r.onsuccess = function(){
        var db = r.result;
        // 新しい版が保存先の作りを変えようとしたら、こちらは身を引いて開き直す
        db.onversionchange = function(){ db.close(); if(dbPromise === p) dbPromise = null; location.reload(); };
        // 接続が切れたとき(iPhone で長く裏に回したあとなど)は、この接続を捨てる。次の保存が開き直す(0.10.3)
        db.onclose = function(){ if(dbPromise === p) dbPromise = null; };
        res(db);
      };
      r.onerror = function(){ if(dbPromise === p) dbPromise = null; rej(r.error); };
      // 古い版がホーム画面のアプリやほかのタブで開いたままだと、保存先の作りを変えられずに止まる
      r.onblocked = function(){
        shelf.innerHTML = '<div class="empty-state"><p class="big">古い版が開いたままです</p>' +
          '<p>ホーム画面のDIGITALテキストと、ほかのタブで開いているDIGITALテキストを<br>すべて閉じてから、開き直してください。</p></div>';
      };
    });
    return p;
  }
  // 失敗したら、接続だけ開き直して一度だけやり直す。書き込みは1つの transaction に全部入れているので、二重にならない。
  // 容量不足(QuotaExceededError)と、渡した値の複製の失敗(DataCloneError)は、開き直しても直らないのでやり直さない
  function tx(stores, mode, fn){
    var used = null;
    function run(){
      used = openDB();
      return used.then(function(db){
        return new Promise(function(res, rej){
          var t = db.transaction(stores, mode);
          var result;
          var r = fn(t);
          if(r){
            var prev = r.onsuccess;
            r.onsuccess = function(e){
              result = r.result;
              if(prev) prev.call(this, e);
            };
          }
          t.oncomplete = function(){ res(result); };
          t.onerror = function(){ rej(t.error || new Error("Transaction error")); };
          t.onabort = function(){ rej(t.error || new Error("Transaction aborted")); };
        });
      });
    }
    return run().catch(function(err){
      if(err && (err.name === "QuotaExceededError" || err.name === "DataCloneError")) throw err;
      if(dbPromise === used){
        var old = dbPromise; dbPromise = null;
        old.then(function(d){ try{ d.close(); }catch(e){} }, function(){});
      }
      return openDB().then(run, function(){ throw err; });   // 開き直せなければ、元の失敗を返す
    });
  }
  // 画面に出せる保存の失敗の案内(.catch の先に置く)。続けて失敗しても、30秒に1回だけ出す
  var lastDbToast = 0;
  function dbFail(err){
    console.error(err);
    if(Date.now() - lastDbToast < 30000) return;
    lastDbToast = Date.now();
    toast(err && err.name === "QuotaExceededError"
      ? "端末に保存できませんでした(容量が足りません)"
      : "端末に保存できませんでした。アプリを閉じて開き直してください", 4500);
  }
  function dbGet(s, id){ return tx(s, "readonly", function(t){ return t.objectStore(s).get(id); }); }
  function dbAll(s){ return tx(s, "readonly", function(t){ return t.objectStore(s).getAll(); }); }
  function dbPut(s, rec){ return tx(s, "readwrite", function(t){ return t.objectStore(s).put(rec); }); }
  function dbDeleteBook(id){
    return tx(["books","files","texts","covers"], "readwrite", function(t){
      t.objectStore("books").delete(id);
      t.objectStore("files").delete(id);
      t.objectStore("texts").delete(id);
      t.objectStore("covers").delete(id);
    });
  }

  /* ---------- 小物 ---------- */
  function $(id){ return document.getElementById(id); }
  function escapeHtml(s){
    return String(s == null ? "" : s).replace(/[&<>"']/g, function(c){
      return ({"&":"&amp;","<":"&lt;",">":"&gt;","\"":"&quot;","'":"&#39;"})[c];
    });
  }
  function hashIndex(str, mod){
    var h = 0;
    for(var i=0;i<str.length;i++){ h = (h*31 + str.charCodeAt(i)) | 0; }
    return (Math.abs(h) % mod) + 1;
  }
  function toast(msg, ms){
    var t = $("toast");
    t.textContent = msg;
    t.classList.add("show");
    clearTimeout(toast._tid);
    toast._tid = setTimeout(function(){ t.classList.remove("show"); }, ms || 2200);
  }
  function fmtMB(bytes){ return (bytes / 1048576).toFixed(bytes < 10485760 ? 1 : 0) + " MB"; }
  function today(){
    var d = new Date();
    function p(n){ return (n < 10 ? "0" : "") + n; }
    return d.getFullYear() + "-" + p(d.getMonth()+1) + "-" + p(d.getDate());
  }

  // 捨てる canvas は大きさを0にして、メモリを早く返す(iPad の Safari は、捨てただけでは返さないことがある)
  function releaseCanvases(el){
    el.querySelectorAll("canvas").forEach(function(c){ c.width = 0; c.height = 0; });
  }

  var modalOpen = false, closeActiveModal = null;
  function showModal(html, wire){
    if(closeActiveModal) closeActiveModal();
    var back = $("modal-back"), sheet = $("modal-sheet");
    sheet.innerHTML = html;
    back.classList.add("active");
    modalOpen = true;
    var closed = false;
    function close(){
      if(closed) return;
      closed = true;
      back.classList.remove("active");
      back.removeEventListener("click", onBack);
      modalOpen = false;
      if(closeActiveModal === close) closeActiveModal = null;
      flushPendingResize();
    }
    function onBack(e){ if(e.target === back) close(); }
    back.addEventListener("click", onBack);
    closeActiveModal = close;
    if(wire) wire(sheet, close);
    return close;
  }

  /* ---------- 表示モード ---------- */
  function lsGet(k, d){ try{ var v = localStorage.getItem(k); return v === null ? d : v; }catch(e){ return d; } }
  function lsSet(k, v){ try{ localStorage.setItem(k, v); }catch(e){} }

  var THEME_ICONS = {
    system: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 3a9 9 0 0 0 0 18z" fill="currentColor" stroke="none"/></svg>',
    light: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41"/></svg>',
    dark: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/></svg>'
  };
  var THEME_LABELS = { system: "表示モード: 端末に合わせる", light: "表示モード: ライト", dark: "表示モード: ダーク" };
  function applyTheme(pref){
    if(pref === "system") document.documentElement.removeAttribute("data-theme");
    else document.documentElement.setAttribute("data-theme", pref);
    var tBtn = $("theme-toggle");
    tBtn.innerHTML = THEME_ICONS[pref] || THEME_ICONS.system;
    var tLabel = THEME_LABELS[pref] || THEME_LABELS.system;
    tBtn.title = tLabel;
    tBtn.setAttribute("aria-label", tLabel);
    setTimeout(function(){
      var bg = getComputedStyle(document.documentElement).getPropertyValue("--bg-page").trim();
      if(bg) $("theme-color-meta").setAttribute("content", bg);
    }, 0);
  }
  $("theme-toggle").addEventListener("click", function(){
    var cur = lsGet("bunko-theme", "system");
    var next = cur === "system" ? "light" : (cur === "light" ? "dark" : "system");
    lsSet("bunko-theme", next);
    applyTheme(next);
  });
  applyTheme(lsGet("bunko-theme", "system"));

  /* ---------- 検索用の文字の整え方 ----------
     改行・空白を抜き、全角/半角と大文字/小文字をそろえる。
     索引・検索語・ページ上のハイライトで、すべて同じ関数を通す。 */
  var WS = /[\s​‌‍⁠﻿­]/g;
  function normStr(s){ return s.normalize("NFKC").toLowerCase().replace(WS, ""); }
  // withMap のとき、整えた後の1文字ごとに [元の文字のかたまり番号, かたまり内の位置] を持つ
  function buildNorm(items, withMap){
    var out = [], map = withMap ? [] : null;
    for(var i=0;i<items.length;i++){
      var str = items[i].str;
      if(!str) continue;
      var off = 0;
      for(var ch of str){
        var n = normStr(ch);
        for(var k=0;k<n.length;k++){
          out.push(n[k]);
          if(map) map.push(i, off, ch.length);
        }
        off += ch.length;
      }
    }
    return {text: out.join(""), map: map};
  }
  function findAll(hay, needle, limitEnd){
    var res = [], p = hay.indexOf(needle);
    while(p !== -1 && p < limitEnd){
      res.push(p);
      p = hay.indexOf(needle, p + needle.length);
    }
    return res;
  }

  /* ---------- 画面の切り替えと「戻る」 ----------
     Android の戻るボタンでアプリが閉じないよう、ビューア・検索を履歴に積む */
  function showView(name){
    $("view-library").classList.toggle("active", name === "library");
    $("view-viewer").classList.toggle("active", name === "viewer");
  }
  function pushUi(name){ try{ history.pushState({bunko: name}, ""); }catch(e){} }
  function uiBack(){
    if(history.state && history.state.bunko) history.back();
    else handleBack();
  }
  function handleBack(){
    if(modalOpen){ if(closeActiveModal) closeActiveModal(); else { $("modal-back").classList.remove("active"); modalOpen = false; } return; }
    if($("search-overlay").classList.contains("active")){ closeSearchOverlay(); return; }
    if($("toc-overlay").classList.contains("active")){ $("toc-overlay").classList.remove("active"); flushPendingResize(); return; }
    if($("view-viewer").classList.contains("active")) closeViewer();
  }
  window.addEventListener("popstate", handleBack);

  /* ---------- 本棚 ---------- */
  var shelf = $("shelf");
  var fileInput = $("file-input");
  $("add-btn").addEventListener("click", function(){ fileInput.click(); });

  /* 表紙: 1ページ目を小さな画像にして covers に保存する(本棚を開くたびに描き直さないため) */
  var COVER_W = 360;
  var coverUrls = [];
  function makeCover(doc){
    return doc.getPage(1).then(function(page){
      var vp = page.getViewport({scale: COVER_W / page.getViewport({scale:1}).width});
      var canvas = document.createElement("canvas");
      canvas.width = Math.floor(vp.width);
      canvas.height = Math.floor(vp.height);
      return page.render({canvasContext: canvas.getContext("2d"), viewport: vp}).promise.then(function(){
        return new Promise(function(res){ canvas.toBlob(res, "image/jpeg", 0.82); });
      });
    });
  }
  // 表紙がまだない本(表紙の機能より前に追加した本)は、本棚を開いたときに1冊ずつ作る
  var coverQueue = Promise.resolve();
  function backfillCover(b, box){
    coverQueue = coverQueue.then(function(){
      return dbGet("files", b.id).then(function(f){
        if(!f) return null;
        return loadDoc(f.data).then(function(doc){
          return makeCover(doc).then(function(blob){ doc.destroy(); return blob; }, function(err){ doc.destroy(); throw err; });
        });
      }).then(function(blob){
        if(!blob) return;
        return tx(["books","covers"], "readwrite", function(t){
          var req = t.objectStore("books").get(b.id);
          req.onsuccess = function(){
            if(req.result) t.objectStore("covers").put({id: b.id, blob: blob});
          };
          return req;
        }).then(function(exists){ if(exists) showCover(box, blob); });
      }).catch(function(err){ console.error(err); });
    });
  }
  function showCover(box, blob){
    var url = URL.createObjectURL(blob);
    coverUrls.push(url);
    var img = document.createElement("img");
    img.alt = "";
    img.src = url;
    box.innerHTML = "";
    box.appendChild(img);
  }
  // 書名が2行に収まらないときは、前を省略して後ろ(「テキスト2」など)を残す
  function fitTitle(el, title){
    el.textContent = title;
    if(el.scrollHeight <= el.clientHeight + 1) return;
    for(var i = 1; i < title.length; i++){
      el.textContent = "…" + title.slice(i);
      if(el.scrollHeight <= el.clientHeight + 1) return;
    }
  }

  /* 書名の頭の「27目標」: 年度が付いている本がすべて同じ年度のときだけ、表示から外す(本当の書名は変えない)。
     異なる年度が混ざったときは、どれがどの年度か分かるように、そのまま出す。
     年度が付いていない本(補助資料など)が混ざっても、年度付きの本が1種類だけなら隠したままにする。 */
  var YEAR_RE = /^[\s　]*([0-9０-９]{2})[\s　]*目標[\s　_＿\-－・]*/;
  var hiddenYear = null;
  function yearOf(title){
    var m = String(title || "").match(YEAR_RE);
    return m ? m[1].normalize("NFKC") : null;
  }
  function computeHiddenYear(books){
    var found = null;
    for(var i = 0; i < books.length; i++){
      var y = yearOf(books[i].title);
      if(!y) continue;
      if(!found) found = y;
      else if(found !== y) return null;
    }
    return found;
  }
  function updateHiddenYear(books){
    hiddenYear = computeHiddenYear(books);
  }
  function displayTitle(title, hy){
    var y = hy !== undefined ? hy : hiddenYear;
    if(!y) return title;
    var rest = title.replace(YEAR_RE, "");
    return rest || title;
  }
  function bookDisplayTitle(b, hy){
    if(b && typeof b.displayName === "string" && b.displayName.trim()) return b.displayName.trim();
    return displayTitle((b && b.title) || "", hy);
  }

  /* 本棚の表示: 最近読んだ順 / 科目ごと(右上のボタンで切り替え、端末ごとに覚える) */
  // 見出しを並べる順
  var SUBJECTS = ["財務会計論(理論)", "財務会計論(計算)", "財務会計論", "管理会計論", "監査論", "企業法", "租税法", "経営学", "英語対策"];
  // 書名から科目を決める順。別の科目の言葉を含みやすいものを先に見る
  // (監査論の「財務諸表監査」、経営学の「経営財務」、管理会計論の「経営意思決定」など)
  var SUBJECT_RULES = [
    ["監査論", /監査/],
    ["管理会計論", /管理会計|原価/],
    ["経営学", /経営/],
    ["租税法", /租税|税法|法人税|所得税|消費税/],
    ["企業法", /企業法|会社法|商法|金融商品取引法|金商法/],
    // 財務会計論は理論と計算に分ける。どちらの言葉もない書名は「財務会計論」にまとめる
    ["財務会計論(理論)", /(財務|財表).*理論|理論.*(財務|財表)/],
    ["財務会計論(計算)", /簿記|(財務|財表).*計算|計算.*(財務|財表)/],
    ["財務会計論", /財務|財表/],
    ["英語対策", /英語|english|toeic|toefl/i]
  ];
  function subjectOf(title){
    var t = String(title || "").normalize("NFKC");
    for(var i = 0; i < SUBJECT_RULES.length; i++){ if(SUBJECT_RULES[i][1].test(t)) return SUBJECT_RULES[i][0]; }
    return "その他";
  }
  function bookSubject(b){
    if(b && typeof b.subject === "string" && b.subject.trim()) return b.subject.trim();
    return subjectOf((b && b.title) || "");
  }
  function collectCustomSubjects(books){
    var map = {};
    (books || []).forEach(function(b){
      var s = b && typeof b.subject === "string" ? b.subject.trim() : "";
      if(s && s !== "その他" && SUBJECTS.indexOf(s) === -1) map[s] = true;
    });
    return Object.keys(map).sort(function(a, b){
      return a.normalize("NFKC").localeCompare(b.normalize("NFKC"), "ja", {numeric: true});
    });
  }
  function orderedSubjects(books){
    return SUBJECTS.concat(collectCustomSubjects(books)).concat(["その他"]);
  }

  /* タグ: 正規化・集計・複数AND絞り込み */
  function normalizeTag(raw){
    return String(raw == null ? "" : raw).trim().replace(/^[#＃]+/, "").trim();
  }
  function normalizeTags(list){
    if(!Array.isArray(list)) return [];
    var out = [], seen = {};
    list.forEach(function(raw){
      var t = normalizeTag(raw);
      if(!t) return;
      var k = normStr(t);
      if(!k || seen[k]) return;
      seen[k] = true;
      out.push(t);
    });
    return out;
  }
  function collectTags(books){
    var map = {};
    (books || []).forEach(function(b){
      normalizeTags(b && b.tags).forEach(function(t){
        var k = normStr(t);
        if(!map[k]) map[k] = {name: t, count: 0};
        map[k].count++;
      });
    });
    return Object.keys(map).map(function(k){ return map[k]; }).sort(function(a, b){
      return a.name.normalize("NFKC").localeCompare(b.name.normalize("NFKC"), "ja", {numeric: true});
    });
  }
  function filterBooksByTags(books, selectedTags){
    var sel = normalizeTags(selectedTags);
    if(!sel.length) return (books || []).slice();
    var keys = sel.map(normStr);
    return (books || []).filter(function(b){
      var bKeys = {};
      normalizeTags(b && b.tags).forEach(function(t){ bKeys[normStr(t)] = true; });
      return keys.every(function(k){ return !!bKeys[k]; });
    });
  }

  var activeTags = [];
  function pruneActiveTags(books){
    if(!activeTags.length) return;
    var avail = {};
    collectTags(books).forEach(function(t){ avail[normStr(t.name)] = true; });
    activeTags = activeTags.filter(function(t){ return !!avail[normStr(t)]; });
  }
  function renderFilterBar(){
    var btn = $("filter-btn");
    var bar = $("filter-bar");
    if(btn) btn.classList.toggle("active", activeTags.length > 0);
    if(!bar) return;
    bar.innerHTML = "";
    if(!activeTags.length){ bar.hidden = true; return; }
    bar.hidden = false;
    activeTags.forEach(function(t){
      var pill = document.createElement("button");
      pill.type = "button";
      pill.className = "filter-pill";
      pill.textContent = "#" + t + " ×";
      pill.title = "タップして絞り込みを外す";
      pill.addEventListener("click", function(){
        var k = normStr(t);
        activeTags = activeTags.filter(function(x){ return normStr(x) !== k; });
        renderShelf();
      });
      bar.appendChild(pill);
    });
    var clr = document.createElement("button");
    clr.type = "button";
    clr.className = "filter-clear";
    clr.textContent = "すべて解除";
    clr.addEventListener("click", function(){
      activeTags = [];
      renderShelf();
    });
    bar.appendChild(clr);
  }
  $("filter-btn").addEventListener("click", openFilterSheet);

  var shelfMode = lsGet("bunko-shelf-mode", "recent");
  var MODE_ICONS = {
    recent: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></svg>',
    subject: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 7a2 2 0 0 1 2-2h5l2 2h7a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7z"/></svg>'
  };
  function updateModeBtn(){
    var b = $("mode-btn");
    b.innerHTML = shelfMode === "subject" ? MODE_ICONS.recent : MODE_ICONS.subject;
    var label = shelfMode === "subject" ? "最近読んだ順にする" : "科目ごとにする";
    b.title = label;
    b.setAttribute("aria-label", label);
  }
  $("mode-btn").addEventListener("click", function(){
    shelfMode = shelfMode === "subject" ? "recent" : "subject";
    lsSet("bunko-shelf-mode", shelfMode);
    updateModeBtn();
    renderShelf();
  });
  updateModeBtn();

  function renderShelf(){
    return Promise.all([dbAll("books"), dbAll("covers")]).then(function(r){
      var books = r[0];
      updateHiddenYear(books);
      pruneActiveTags(books);
      renderFilterBar();
      var covers = {};
      r[1].forEach(function(c){ covers[c.id] = c.blob; });
      // 最近読んだ順(まだ開いていない本は、追加した順でその後ろ)
      books.sort(function(a,b){ return (b.lastOpenedAt || 0) - (a.lastOpenedAt || 0) || b.addedAt - a.addedAt; });
      coverUrls.forEach(function(u){ URL.revokeObjectURL(u); });
      coverUrls = [];
      shelf.innerHTML = "";
      if(books.length === 0){
        var e = document.createElement("div");
        e.className = "empty-state";
        e.innerHTML = '<p class="big">まだテキストがありません</p><p>右上の「＋」からPDFを追加してください</p>';
        shelf.appendChild(e);
        return;
      }
      var shown = filterBooksByTags(books, activeTags);
      if(shown.length === 0){
        var e2 = document.createElement("div");
        e2.className = "empty-state";
        e2.innerHTML = '<p class="big">該当するテキストがありません</p><p>選択中のタグすべてに一致する教材はありません</p>' +
          '<p style="margin-top:14px;"><button type="button" class="modal-btn plain" id="empty-clear-filter" style="flex:none;padding:10px 18px;">絞り込みを解除</button></p>';
        shelf.appendChild(e2);
        e2.querySelector("#empty-clear-filter").addEventListener("click", function(){
          activeTags = [];
          renderShelf().catch(dbFail);
        });
        return;
      }
      var titles = [];
      function addBook(b){
        var el = document.createElement("div");
        el.className = "book";
        var pct = (b.numPages && b.lastPage) ? Math.min(100, Math.round((b.lastPage / b.numPages) * 100)) : 0;
        var label = !b.numPages ? "読み込み失敗" : (b.lastOpenedAt ? "p." + b.lastPage + " / " + b.numPages : "全" + b.numPages + "ページ");
        var noteCount = getActiveNotesForBook(b).length;
        var noteBadge = noteCount > 0 ? '<span class="book-note-badge" title="付箋 ' + noteCount + '件"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M15.5 3H8.5L7 9l-3 3v2h7v7l1 1 1-1v-7h7v-2l-3-3-1.5-6z"/></svg>' + noteCount + '</span>' : '';
        el.innerHTML =
          '<div class="cover" style="background:var(--spine-' + (b.color || 1) + ')"></div>' +
          '<div class="progress"><i style="width:' + pct + '%"></i></div>' +
          '<div class="book-title"></div>' +
          '<div class="book-meta"><span>' + label + '</span>' + noteBadge + '</div>';
        var box = el.querySelector(".cover");
        if(covers[b.id]) showCover(box, covers[b.id]);
        else if(b.numPages) backfillCover(b, box);
        titles.push([el.querySelector(".book-title"), bookDisplayTitle(b)]);
        var pressTimer = null, longPressed = false, lastTouchAt = 0;
        function startPress(){
          clearTimeout(pressTimer);
          longPressed = false;
          pressTimer = setTimeout(function(){ longPressed = true; openBookEditSheet(b.id); }, 500);
        }
        function cancelPress(){ clearTimeout(pressTimer); }
        el.addEventListener("touchstart", function(){ lastTouchAt = Date.now(); startPress(); }, {passive:true});
        el.addEventListener("touchend", function(){ lastTouchAt = Date.now(); cancelPress(); });
        el.addEventListener("touchmove", cancelPress);
        el.addEventListener("touchcancel", cancelPress);
        el.addEventListener("mousedown", function(){ if(Date.now() - lastTouchAt < 700) return; startPress(); });
        el.addEventListener("mouseup", cancelPress);
        el.addEventListener("mouseleave", cancelPress);
        el.addEventListener("contextmenu", function(e){ e.preventDefault(); });
        el.addEventListener("click", function(){ if(longPressed){ longPressed = false; return; } openBook(b.id); });
        shelf.appendChild(el);
      }
      if(shelfMode === "subject"){
        // 科目ごと: 科目の見出しの下に、表示名の順(テキスト1 → テキスト2 → 問題集)で並べる
        var groups = {};
        shown.forEach(function(b){ var s = bookSubject(b); (groups[s] = groups[s] || []).push(b); });
        orderedSubjects(books).forEach(function(name){
          var list = groups[name];
          if(!list) return;
          list.sort(function(a, b){ return bookDisplayTitle(a).normalize("NFKC").localeCompare(bookDisplayTitle(b).normalize("NFKC"), "ja", {numeric: true}); });
          var h = document.createElement("div");
          h.className = "shelf-head";
          h.innerHTML = escapeHtml(name) + '<span>' + list.length + '冊</span>';
          shelf.appendChild(h);
          list.forEach(addBook);
        });
      } else {
        shown.forEach(addBook);
      }
      titles.forEach(function(x){ fitTitle(x[0], x[1]); });
    });
  }

  function openFilterSheet(){
    dbAll("books").then(function(books){
      pruneActiveTags(books);
      var tags = collectTags(books);
      if(!tags.length){
        showModal(
          '<h2>タグで絞り込む</h2>' +
          '<p class="note">まだタグが付いている教材はありません。本棚の長押し、または表示中のタイトルをタップしてタグを付けられます。</p>' +
          '<button type="button" class="modal-btn plain" id="fs-close" style="width:100%;">閉じる</button>',
          function(sheet, close){
            sheet.querySelector("#fs-close").addEventListener("click", close);
          }
        );
        return;
      }
      function isSelected(name){
        var k = normStr(name);
        return activeTags.some(function(t){ return normStr(t) === k; });
      }
      var chipsHtml = tags.map(function(t){
        return '<button type="button" class="tag-chip' + (isSelected(t.name) ? ' active' : '') + '" data-tag="' + escapeHtml(t.name) + '">' +
          '#' + escapeHtml(t.name) + '<span>' + t.count + '</span></button>';
      }).join("");
      showModal(
        '<h2>タグで絞り込む（すべて含む）</h2>' +
        '<p class="note" id="fs-summary"></p>' +
        '<div class="tag-chips" id="fs-chips">' + chipsHtml + '</div>' +
        '<div class="modal-row">' +
        '<button type="button" class="modal-btn plain" id="fs-clear">すべて解除</button>' +
        '<button type="button" class="modal-btn primary" id="fs-close">閉じる</button>' +
        '</div>',
        function(sheet, close){
          var summary = sheet.querySelector("#fs-summary");
          var clearBtn = sheet.querySelector("#fs-clear");
          var chips = sheet.querySelectorAll(".tag-chip");
          function sync(){
            var matched = filterBooksByTags(books, activeTags).length;
            summary.textContent = activeTags.length
              ? "選択中の " + activeTags.length + "件に一致: " + matched + " / " + books.length + "冊"
              : "全 " + books.length + "冊を表示中（複数選ぶとすべて含む教材に絞り込めます）";
            clearBtn.disabled = activeTags.length === 0;
            chips.forEach(function(ch){
              ch.classList.toggle("active", isSelected(ch.dataset.tag));
            });
          }
          chips.forEach(function(ch){
            ch.addEventListener("click", function(){
              var tag = ch.dataset.tag;
              var k = normStr(tag);
              if(isSelected(tag)) activeTags = activeTags.filter(function(t){ return normStr(t) !== k; });
              else activeTags = activeTags.concat([tag]);
              sync();
              renderShelf();
            });
          });
          clearBtn.addEventListener("click", function(){
            activeTags = [];
            sync();
            renderShelf();
          });
          sheet.querySelector("#fs-close").addEventListener("click", close);
          sync();
        }
      );
    }).catch(dbFail);
  }

  function openBookEditSheet(bookId, opts){
    dbAll("books").then(function(allBooks){
      var b = allBooks.filter(function(x){ return x.id === bookId; })[0];
      if(!b) return;
      updateHiddenYear(allBooks);
      var defaultShown = displayTitle(b.title || "");
      var initialName = (typeof b.displayName === "string" && b.displayName.trim()) ? b.displayName.trim() : defaultShown;
      var autoSub = subjectOf(b.title);
      var curSub = (typeof b.subject === "string" && b.subject.trim()) ? b.subject.trim() : "";
      var subOptions = '<option value="">自動（判定: ' + escapeHtml(autoSub) + '）</option>' +
        orderedSubjects(allBooks).map(function(s){
          return '<option value="' + escapeHtml(s) + '"' + (curSub === s ? ' selected' : '') + '>' + escapeHtml(s) + '</option>';
        }).join("") +
        '<option value="__new__">＋ 新しい科目を追加…</option>';
      var allKnownTags = collectTags(allBooks).map(function(t){ return t.name; });
      var selectedMap = {};
      normalizeTags(b.tags).forEach(function(t){ selectedMap[normStr(t)] = t; });

      showModal(
        '<h2>本の編集</h2>' +
        '<div class="field-label"><span>表示名</span><button type="button" class="link-btn" id="be-reset-name">元の名前に戻す</button></div>' +
        '<input type="text" id="be-name" value="' + escapeHtml(initialName) + '">' +
        '<p class="field-hint">元のファイル名: ' + escapeHtml(b.title) + '</p>' +
        '<div class="field-label"><span>科目</span></div>' +
        '<select class="modal-select" id="be-subject">' + subOptions + '</select>' +
        '<input type="text" id="be-subject-new" placeholder="新しい科目名を入力" style="display:none;">' +
        '<div class="field-label"><span>タグ</span></div>' +
        '<div class="tag-chips" id="be-tags"></div>' +
        '<div class="tag-add-row">' +
        '<input type="text" id="be-tag-input" placeholder="新しいタグを追加">' +
        '<button type="button" class="modal-btn plain" id="be-tag-add">追加</button>' +
        '</div>' +
        '<div class="modal-row">' +
        '<button type="button" class="modal-btn plain" id="be-cancel">キャンセル</button>' +
        '<button type="button" class="modal-btn primary" id="be-save">保存</button>' +
        '</div>' +
        '<div class="sheet-danger-zone">' +
        '<button type="button" class="modal-btn danger-outline" id="be-delete">このテキストを削除</button>' +
        '</div>',
        function(sheet, close){
          var nameInput = sheet.querySelector("#be-name");
          var resetBtn = sheet.querySelector("#be-reset-name");
          var subSelect = sheet.querySelector("#be-subject");
          var subNew = sheet.querySelector("#be-subject-new");
          var tagsBox = sheet.querySelector("#be-tags");
          var tagInput = sheet.querySelector("#be-tag-input");
          var tagAddBtn = sheet.querySelector("#be-tag-add");
          var resetName = false;

          nameInput.addEventListener("input", function(){ resetName = false; });
          resetBtn.addEventListener("click", function(){
            nameInput.value = defaultShown;
            resetName = true;
          });
          subSelect.addEventListener("change", function(){
            var isNew = subSelect.value === "__new__";
            subNew.style.display = isNew ? "" : "none";
            if(isNew) subNew.focus();
          });

          function renderTagChips(){
            tagsBox.innerHTML = "";
            allKnownTags.forEach(function(t){
              var k = normStr(t);
              var btn = document.createElement("button");
              btn.type = "button";
              btn.className = "tag-chip" + (selectedMap[k] ? " active" : "");
              btn.textContent = "#" + t;
              btn.addEventListener("click", function(){
                if(selectedMap[k]) delete selectedMap[k];
                else selectedMap[k] = t;
                renderTagChips();
              });
              tagsBox.appendChild(btn);
            });
          }
          function addInputTag(){
            var t = normalizeTag(tagInput.value);
            if(!t) return;
            var k = normStr(t);
            var existing = allKnownTags.filter(function(x){ return normStr(x) === k; })[0];
            if(!existing){
              allKnownTags.push(t);
              existing = t;
            }
            selectedMap[k] = existing;
            tagInput.value = "";
            renderTagChips();
          }
          renderTagChips();
          tagAddBtn.addEventListener("click", addInputTag);
          tagInput.addEventListener("keydown", function(e){
            if(e.key === "Enter" && !(e.isComposing || e.keyCode === 229)){
              e.preventDefault();
              addInputTag();
            }
          });

          sheet.querySelector("#be-cancel").addEventListener("click", close);
          sheet.querySelector("#be-save").addEventListener("click", function(){
            var subVal = subSelect.value;
            if(subVal === "__new__"){
              subVal = subNew.value.trim();
              if(!subVal || subVal === "__new__"){
                toast(subVal === "__new__" ? "その科目名は使えません" : "新しい科目名を入力してください");
                subNew.focus();
                return;
              }
            }
            addInputTag();
            var finalTags = normalizeTags(Object.keys(selectedMap).map(function(k){ return selectedMap[k]; }));
            var v = nameInput.value.trim();
            var clearName = !v || resetName || (!b.displayName && v === defaultShown);
            dbGet("books", b.id).then(function(rec){
              if(!rec) return;
              if(clearName) delete rec.displayName;
              else rec.displayName = v;
              if(!subVal) delete rec.subject;
              else rec.subject = subVal;
              if(finalTags.length) rec.tags = finalTags;
              else delete rec.tags;
              return dbPut("books", rec).then(function(){
                if(currentBook && currentBook.id === rec.id){
                  if(rec.displayName) currentBook.displayName = rec.displayName; else delete currentBook.displayName;
                  if(rec.subject) currentBook.subject = rec.subject; else delete currentBook.subject;
                  if(rec.tags) currentBook.tags = rec.tags; else delete currentBook.tags;
                  $("viewer-title").textContent = bookDisplayTitle(currentBook);
                }
              });
            }).then(function(){
              close();
              toast("保存しました");
              return renderShelf();
            }).catch(dbFail);
          });
          sheet.querySelector("#be-delete").addEventListener("click", function(){
            close();
            openDeleteConfirm(b, opts);
          });
        }
      );
    }).catch(dbFail);
  }
  function openDeleteConfirm(b, opts){
    showModal(
      '<h2>「' + escapeHtml(bookDisplayTitle(b)) + '」を削除しますか？</h2>' +
      '<p class="note">この操作は取り消せません。</p>' +
      '<div class="modal-row">' +
      '<button type="button" class="modal-btn plain" id="ms-cancel">キャンセル</button>' +
      '<button type="button" class="modal-btn danger" id="ms-del">削除する</button>' +
      '</div>',
      function(sheet, close){
        sheet.querySelector("#ms-cancel").addEventListener("click", close);
        var delBtn = sheet.querySelector("#ms-del");
        delBtn.addEventListener("click", function(){
          if(delBtn.disabled) return;
          delBtn.disabled = true;
          if(currentBook && currentBook.id === b.id){
            clearTimeout(saveTimer); saveTimer = null;
          }
          dbDeleteBook(b.id).then(function(){
            close();
            if(currentBook && currentBook.id === b.id){
              currentBook = null;
              if(opts && opts.fromViewer) uiBack();
              else closeViewer();
            } else {
              renderShelf().catch(dbFail);
            }
            toast("削除しました");
          }).catch(function(err){
            delBtn.disabled = false;
            console.error(err);
            toast("削除できませんでした。アプリを閉じて開き直してください", 4500);
          });
        });
      }
    );
  }

  fileInput.addEventListener("change", function(){
    var files = Array.prototype.slice.call(fileInput.files || []);
    fileInput.value = "";
    addFiles(files);
  });
  // PDFを本棚に足す。1冊だけのときは、足したあと(すでにあればその本を)開く(open が true のとき)
  var addQueue = Promise.resolve();
  function addFiles(files, open, onDoneItem){
    if(!files || files.length === 0) return Promise.resolve(0);
    var run = addQueue.then(function(){
      toast("追加しています…", 60000);
      var added = 0, skipped = 0, failed = 0, lastId = null;
      var chain = Promise.resolve();
      files.forEach(function(entry){
        var f = entry && entry.file ? entry.file : entry;
        chain = chain.then(function(){
          return addBookFromFile(f).then(function(r){
            if(r.status === "added"){ added++; lastId = r.id; }
            else if(r.status === "dup"){ skipped++; lastId = r.id; }
            else failed++;
            if(onDoneItem && (r.status !== "failed" || !r.retryable)) return onDoneItem(entry, r);
          });
        });
      });
      return chain.then(function(){ return renderShelf().catch(dbFail); }).then(function(){
        var msg = [];
        if(added) msg.push(added + "冊を追加しました");
        if(skipped) msg.push(skipped + "冊はすでに本棚にあります");
        if(failed) msg.push(failed + "冊は追加できませんでした");
        toast(msg.join("／"), 3500);
        if(added) requestPersist();
        if(open && files.length === 1 && lastId) openBook(lastId);
        return failed;
      });
    });
    addQueue = run.catch(function(err){ dbFail(err); return files.length; });
    return addQueue;
  }

  function addBookFromFile(file){
    var buf, meta;
    return file.arrayBuffer().then(function(b){
      buf = b;
      return loadDoc(buf.slice(0));
    }).then(function(doc){
      var fp = (doc.fingerprints && doc.fingerprints[0]) || null;
      var numPages = doc.numPages;
      var cover = null;
      return makeCover(doc).catch(function(err){ console.error(err); return null; }).then(function(blob){
        cover = blob;
        doc.destroy();
        return Promise.all([dbAll("books"), fp ? dbGet("kv", "pending") : Promise.resolve(null)]);
      }).then(function(res){
        var books = res[0], pendRec = res[1];
        var same = fp ? books.filter(function(x){ return x.fingerprint === fp; })[0] : null;
        if(same) return {status: "dup", id: same.id};
        var title = file.name.replace(/\.pdf$/i, "");
        meta = {
          id: "b_" + Date.now() + "_" + Math.random().toString(36).slice(2,8),
          title: title, addedAt: Date.now(), lastOpenedAt: 0,
          lastPage: 1, numPages: numPages, fingerprint: fp,
          size: buf.byteLength, color: hashIndex(title, 6)
        };
        var nextPend = null;
        if(fp && pendRec && Array.isArray(pendRec.items)){
          var m = pendRec.items.filter(function(x){ return x && x.fingerprint === fp; })[0];
          if(m){
            applyBackupFields(meta, m);
            nextPend = {id: "pending", items: pendRec.items.filter(function(x){ return x !== m; })};
          }
        }
        return tx(["books","files","covers","kv"], "readwrite", function(t){
          t.objectStore("files").put({id: meta.id, data: buf});
          t.objectStore("books").put(meta);
          if(cover) t.objectStore("covers").put({id: meta.id, blob: cover});
          if(nextPend) t.objectStore("kv").put(nextPend);
        }).then(function(){ return {status: "added", id: meta.id}; });
      });
    }).catch(function(err){
      console.error(err);
      var retryable = !!(err && err.name === "QuotaExceededError");
      if(retryable) toast("保存容量が足りません", 4000);
      return {status: "failed", id: null, retryable: retryable};
    });
  }

  function upsertBookFromDrive(file, info){
    var buf;
    return file.arrayBuffer().then(function(b){
      buf = b;
      return loadDoc(buf.slice(0));
    }).then(function(doc){
      var fp = (doc.fingerprints && doc.fingerprints[0]) || null;
      var numPages = doc.numPages;
      return makeCover(doc).catch(function(err){ console.error(err); return null; }).then(function(cover){
        doc.destroy();
        var title = file.name.replace(/\.pdf$/i, "");
        return dbAll("books").then(function(books){
          var targetId = info && info.existingBook ? info.existingBook.id : null;
          var same = (targetId && books.filter(function(x){ return x.id === targetId; })[0]) ||
            books.filter(function(x){
              return (info && info.driveFileId && x.driveFileId === info.driveFileId) || (fp && x.fingerprint === fp);
            })[0];
          if(same){
            var merged = Object.assign({}, same, {
              title: title,
              numPages: numPages,
              lastPage: Math.min(same.lastPage || 1, numPages),
              fingerprint: fp,
              size: buf.byteLength,
              driveFileId: info.driveFileId,
              driveMd5: info.driveMd5 || "",
              driveModifiedTime: info.driveModifiedTime || ""
            });
            if(info.subject && !merged.subject) merged.subject = info.subject;
            return tx(["books","files","covers","texts"], "readwrite", function(t){
              t.objectStore("files").put({id: merged.id, data: buf});
              t.objectStore("books").put(merged);
              if(cover) t.objectStore("covers").put({id: merged.id, blob: cover});
              t.objectStore("texts").delete(merged.id);
            }).then(function(){ return {status: "updated", id: merged.id}; });
          }
          var meta = {
            id: "b_" + Date.now() + "_" + Math.random().toString(36).slice(2,8),
            title: title, addedAt: Date.now(), lastOpenedAt: 0,
            lastPage: 1, numPages: numPages, fingerprint: fp,
            size: buf.byteLength, color: hashIndex(title, 6),
            driveFileId: info.driveFileId,
            driveMd5: info.driveMd5 || "",
            driveModifiedTime: info.driveModifiedTime || ""
          };
          if(info && info.subject) meta.subject = info.subject;
          return tx(["books","files","covers"], "readwrite", function(t){
            t.objectStore("files").put({id: meta.id, data: buf});
            t.objectStore("books").put(meta);
            if(cover) t.objectStore("covers").put({id: meta.id, blob: cover});
          }).then(function(){ return {status: "added", id: meta.id}; });
        });
      });
    }).catch(function(err){
      console.error(err);
      return {status: "failed", id: null};
    });
  }

  var driveSyncPromise = null;
  function triggerDriveSync(){
    var drv = window.__digitalTextDrive;
    if(!drv){ toast("Drive同期モジュールの読み込み中です", 2500); return Promise.resolve(); }
    return (typeof drv.waitForAuthReady === "function" ? drv.waitForAuthReady() : Promise.resolve()).then(function(){
      if(!drv.getCurrentAuthUser()){
        openDriveSettingsModal();
        return;
      }
      openDriveBrowserModal();
    });
  }

  function runDriveSyncNow(onAfter){
    var drv = window.__digitalTextDrive;
    if(driveSyncPromise){
      toast("一覧を更新中です…", 2000);
      return driveSyncPromise.then(function(res){
        if(res && typeof onAfter === "function") onAfter(res);
        return res;
      });
    }
    var btn = $("sync-drive-btn");
    if(btn) btn.disabled = true;
    requestPersist();
    driveSyncPromise = drv.runDriveSync({
      getLocalBooks: function(){ return dbAll("books"); },
      upsertFromDrive: upsertBookFromDrive,
      linkLocalBook: function(localBook, remote){
        var patched = Object.assign({}, localBook, {
          driveFileId: remote.id,
          driveMd5: remote.md5Checksum || "",
          driveModifiedTime: remote.modifiedTime || ""
        });
        if(remote.subject && !patched.subject) patched.subject = remote.subject;
        return dbPut("books", patched).then(function(){ return true; });
      },
      onProgress: function(msg){ toast(msg, 2500); }
    }).then(function(res){
      return renderShelf().then(function(){
        var msg = "一覧更新完了（Drive " + res.totalRemote + "件）";
        if(res.linked) msg += " / 既存本を自動紐づけ " + res.linked + "件";
        if(res.updated) msg += " / 保存済み更新 " + res.updated + "件";
        if(res.failed) msg += " / 更新失敗 " + res.failed + "件";
        toast(msg, 4000);
        return res;
      });
    }).catch(function(err){
      toast(err && err.message ? err.message : "Drive の一覧取得に失敗しました", 4500);
      return null;
    }).finally(function(){
      driveSyncPromise = null;
      if(btn) btn.disabled = false;
    });
    return driveSyncPromise.then(function(res){
      if(res && typeof onAfter === "function") onAfter(res);
      return res;
    });
  }

  function openDriveBrowserModal(opts){
    opts = opts || {};
    var drv = window.__digitalTextDrive;
    if(!drv){ toast("Drive同期モジュールの読み込み中です", 2500); return; }
    var cached = typeof drv.getCachedCatalog === "function" ? drv.getCachedCatalog() : { items: [], syncedAt: "" };
    var catalogItems = cached.items || [];
    var syncedAt = cached.syncedAt || drv.getLastSyncAt() || "";
    var filterQuery = typeof opts.initialQuery === "string" ? opts.initialQuery : "";
    var activeDownloads = {};
    var isRefreshing = false;

    var body =
      '<h2>Google Drive から教材を選ぶ</h2>' +
      '<div class="drive-browser-bar">' +
      '<input type="search" id="db-search" placeholder="教材名・科目で絞り込み" autocomplete="off">' +
      '<button class="drive-mini-btn plain" id="db-refresh">更新</button>' +
      '<button class="drive-mini-btn plain" id="db-settings">設定</button>' +
      '</div>' +
      '<p class="drive-summary" id="db-summary"></p>' +
      '<div class="drive-list" id="db-list"></div>' +
      '<button class="modal-btn plain block" id="db-close">閉じる</button>';

    showModal(body, function(sheet, close){
      var listEl = sheet.querySelector("#db-list");
      var summaryEl = sheet.querySelector("#db-summary");
      var searchEl = sheet.querySelector("#db-search");
      var refreshBtn = sheet.querySelector("#db-refresh");
      var closed = false;
      function isClosed(){ return closed || sheet.isConnected === false; }

      function closeModal(){ closed = true; close(); }
      sheet.querySelector("#db-close").addEventListener("click", closeModal);
      sheet.querySelector("#db-settings").addEventListener("click", function(){
        closeModal();
        openDriveSettingsModal();
      });

      function renderCatalog(){
        if(isClosed()) return Promise.resolve();
        return dbAll("books").then(function(localBooks){
          if(isClosed()) return;
          var downloadedCount = 0;
          var byId = {};
          for(var i = 0; i < localBooks.length; i++){
            if(localBooks[i].driveFileId) byId[localBooks[i].driveFileId] = localBooks[i];
          }
          for(var j = 0; j < catalogItems.length; j++){
            if(byId[catalogItems[j].id]) downloadedCount++;
          }
          summaryEl.textContent =
            "Drive " + catalogItems.length + "件 / この端末に保存済み " + downloadedCount + "件" +
            (syncedAt ? "（" + syncedAt + "）" : "");

          var groups = drv.groupRemoteCatalog(catalogItems, localBooks, filterQuery);
          if(!groups.length){
            var emptyMsg = isRefreshing
              ? "一覧を読み込んでいます…"
              : (catalogItems.length ? "条件に一致する教材がありません。" : "Drive フォルダに PDF が見つかりません。「更新」で再取得できます。");
            listEl.innerHTML = '<p class="note">' + emptyMsg + '</p>';
            return;
          }
          var html = "";
          for(var g = 0; g < groups.length; g++){
            var grp = groups[g];
            html += '<div class="drive-group-title">' + escapeHtml(grp.groupName) + '（' + grp.items.length + '）</div>';
            for(var k = 0; k < grp.items.length; k++){
              var it = grp.items[k];
              var busy = Boolean(activeDownloads[it.id]);
              var metaParts = [];
              if(it.folderPath && it.folderPath !== it.groupName) metaParts.push(it.folderPath);
              if(it.sizeText) metaParts.push(it.sizeText);
              var metaHtml = metaParts.length ? '<span>' + escapeHtml(metaParts.join(" ・ ")) + '</span>' : '';
              if(it.downloaded){
                metaHtml += it.needsUpdate
                  ? '<span class="drive-badge update">更新あり</span>'
                  : '<span class="drive-badge saved">保存済み</span>';
              }
              html +=
                '<div class="drive-item" data-drive-id="' + escapeHtml(it.id) + '">' +
                '<div class="drive-item-info">' +
                '<div class="drive-item-title">' + escapeHtml(it.displayName) + '</div>' +
                '<div class="drive-item-meta">' + metaHtml + '</div>' +
                '</div>' +
                '<div class="drive-item-actions">';
              if(it.downloaded){
                if(it.needsUpdate){
                  html += '<button class="drive-mini-btn primary" data-act="dl" data-id="' + escapeHtml(it.id) + '"' + (busy ? " disabled" : "") + '>' + (busy ? "更新中…" : "更新") + '</button>';
                } else {
                  html += '<button class="drive-mini-btn primary" data-act="open" data-book-id="' + escapeHtml(it.localBookId) + '">開く</button>';
                }
                html += '<button class="drive-mini-btn plain" data-act="remove" data-book-id="' + escapeHtml(it.localBookId) + '"' + (busy ? " disabled" : "") + '>削除</button>';
              } else {
                html += '<button class="drive-mini-btn primary" data-act="dl" data-id="' + escapeHtml(it.id) + '"' + (busy ? " disabled" : "") + '>' + (busy ? "取得中…" : "ダウンロード") + '</button>';
              }
              html += '</div></div>';
            }
          }
          listEl.innerHTML = html;
        });
      }

      searchEl.addEventListener("input", function(){
        filterQuery = searchEl.value || "";
        renderCatalog();
      });

      listEl.addEventListener("click", function(ev){
        var btn = ev.target && ev.target.closest ? ev.target.closest("button[data-act]") : null;
        if(!btn) return;
        var act = btn.getAttribute("data-act");
        if(act === "open"){
          var bookId = btn.getAttribute("data-book-id");
          if(bookId){ closeModal(); openBook(bookId); }
          return;
        }
        if(act === "remove"){
          var delId = btn.getAttribute("data-book-id");
          if(!delId) return;
          dbGet("books", delId).then(function(book){
            if(!book){ renderCatalog(); return; }
            showModal(
              '<h2>「' + escapeHtml(bookDisplayTitle(book)) + '」をこの端末から削除しますか？</h2>' +
              '<p class="note">この端末に保存された PDF・最終閲覧ページ・タグ等の読書状態が削除されます。Google Drive 上の元ファイルは残ります。</p>' +
              '<div class="modal-row">' +
              '<button type="button" class="modal-btn plain" id="drv-del-cancel">キャンセル</button>' +
              '<button type="button" class="modal-btn danger" id="drv-del-go">端末から削除</button>' +
              '</div>',
              function(cSheet, cClose){
                cSheet.querySelector("#drv-del-cancel").addEventListener("click", function(){
                  cClose();
                  openDriveBrowserModal({ initialQuery: filterQuery });
                });
                var goBtn = cSheet.querySelector("#drv-del-go");
                goBtn.addEventListener("click", function(){
                  if(goBtn.disabled) return;
                  goBtn.disabled = true;
                  if(currentBook && currentBook.id === book.id){
                    if(currentDoc){ currentDoc.destroy(); currentDoc = null; }
                    currentBook = null;
                  }
                  dbDeleteBook(book.id).then(function(){
                    cClose();
                    toast("この端末から削除しました（Drive の元ファイルは残ります）", 3000);
                    return renderShelf();
                  }).then(function(){
                    openDriveBrowserModal({ initialQuery: filterQuery });
                  }).catch(function(err){
                    goBtn.disabled = false;
                    toast("削除に失敗しました: " + (err && err.message ? err.message : ""), 3500);
                  });
                });
              }
            );
          }).catch(dbFail);
          return;
        }
        if(act === "dl"){
          var driveId = btn.getAttribute("data-id");
          var target = null;
          for(var i = 0; i < catalogItems.length; i++){
            if(catalogItems[i].id === driveId){ target = catalogItems[i]; break; }
          }
          if(!target || activeDownloads[driveId]) return;
          activeDownloads[driveId] = true;
          renderCatalog();
          requestPersist();
          drv.downloadOneFromDrive(target, {
            getLocalBooks: function(){ return dbAll("books"); },
            upsertFromDrive: upsertBookFromDrive,
            onProgress: function(msg){ toast(msg, 2500); }
          }).then(function(res){
            delete activeDownloads[driveId];
            if(res && res.status === "failed"){
              toast("ダウンロード後の保存に失敗しました", 3500);
            } else {
              toast("端末に保存しました: " + target.name.replace(/\.pdf$/i, ""), 3000);
            }
            return renderShelf();
          }).then(renderCatalog).catch(function(err){
            delete activeDownloads[driveId];
            toast(err && err.message ? err.message : "ダウンロードに失敗しました", 4000);
            renderCatalog();
          });
        }
      });

      function doRefresh(){
        isRefreshing = true;
        refreshBtn.disabled = true;
        if(!catalogItems.length) renderCatalog();
        runDriveSyncNow(function(res){
          if(res && Array.isArray(res.catalog)){
            catalogItems = res.catalog;
            syncedAt = res.syncedAt || syncedAt;
          }
        }).finally(function(){
          isRefreshing = false;
          if(!isClosed()){
            refreshBtn.disabled = false;
            renderCatalog();
          }
        });
      }

      if(filterQuery) searchEl.value = filterQuery;
      refreshBtn.addEventListener("click", doRefresh);
      var shouldAuto = typeof drv.shouldAutoRefreshCatalog === "function"
        ? drv.shouldAutoRefreshCatalog(cached, { forceRefresh: Boolean(opts.forceRefresh) })
        : (Boolean(opts.forceRefresh) || catalogItems.length === 0);
      renderCatalog();
      if(shouldAuto) doRefresh();
    });
  }

  function openDriveSettingsModal(){
    var drv = window.__digitalTextDrive;
    if(!drv){ toast("Drive同期モジュールの読み込み中です", 2500); return; }
    var user = drv.getCurrentAuthUser();
    var rootId = drv.getConfiguredRootFolderId();
    var lastSync = drv.getLastSyncAt();
    var body = '<h2>Google Drive 連携設定</h2>';
    if(user){
      body +=
        '<table class="info-table">' +
        '<tr><td>ログイン中</td><td>' + escapeHtml(user.email || user.uid) + '</td></tr>' +
        '<tr><td>前回一覧同期</td><td>' + escapeHtml(lastSync || "未実行") + '</td></tr>' +
        '</table>' +
        '<div class="field"><label for="ds-root-id">ルートフォルダ ID（空なら共有フォルダを自動検出）</label>' +
        '<input type="text" id="ds-root-id" value="' + escapeHtml(rootId) + '" placeholder="自動検出（任意入力）" autocomplete="off"></div>' +
        '<button class="modal-btn primary block" id="ds-open-browser">Drive から教材を選ぶ</button>' +
        '<button class="modal-btn plain block" id="ds-save-root">フォルダ ID を保存</button>' +
        '<button class="modal-btn plain block" id="ds-logout">ログアウト</button>' +
        '<button class="modal-btn plain" id="ds-close" style="width:100%;">閉じる</button>';
    } else {
      body +=
        '<p class="note">Trace と同じ Firebase アカウントで一度ログインすると、以降は再ログインなしで Google Drive の教材フォルダ一覧を同期し、この端末に入れたい PDF だけ選んでダウンロードできます。</p>' +
        '<div class="field"><label for="ds-email">メールアドレス</label><input type="email" id="ds-email" autocomplete="username"></div>' +
        '<div class="field"><label for="ds-pass">パスワード</label><input type="password" id="ds-pass" autocomplete="current-password"></div>' +
        '<button class="modal-btn primary block" id="ds-login">ログイン</button>' +
        '<button class="modal-btn plain" id="ds-close" style="width:100%;">閉じる</button>';
    }
    showModal(body, function(sheet, close){
      sheet.querySelector("#ds-close").addEventListener("click", close);
      if(user){
        sheet.querySelector("#ds-save-root").addEventListener("click", function(){
          drv.setConfiguredRootFolderId(sheet.querySelector("#ds-root-id").value);
          toast("フォルダ ID を保存しました");
        });
        sheet.querySelector("#ds-open-browser").addEventListener("click", function(){
          drv.setConfiguredRootFolderId(sheet.querySelector("#ds-root-id").value);
          close();
          openDriveBrowserModal();
        });
        sheet.querySelector("#ds-logout").addEventListener("click", function(){
          drv.logoutDriveAuth().then(function(){
            close();
            toast("ログアウトしました");
          });
        });
      } else {
        var loginBtnEl = sheet.querySelector("#ds-login");
        loginBtnEl.addEventListener("click", function(){
          var email = sheet.querySelector("#ds-email").value;
          var pass = sheet.querySelector("#ds-pass").value;
          if(!email || !pass){ toast("メールアドレスとパスワードを入力してください"); return; }
          loginBtnEl.disabled = true;
          drv.loginWithEmail(email, pass).then(function(){
            close();
            toast("ログインしました。Drive 一覧を開きます…");
            openDriveBrowserModal();
          }).catch(function(err){
            loginBtnEl.disabled = false;
            toast("ログインに失敗しました: " + (err && err.message ? err.message : ""), 4000);
          });
        });
      }
    });
  }

  var syncDriveBtn = $("sync-drive-btn");
  if(syncDriveBtn) syncDriveBtn.addEventListener("click", triggerDriveSync);
  function bindDriveModule(){
    var drv = window.__digitalTextDrive;
    if(!drv || typeof drv.initDriveAuth !== "function") return;
    drv.initDriveAuth();
    if(typeof drv.onRemoteNotesChange === "function"){
      drv.onRemoteNotesChange(function(info){
        syncCurrentBookNotesWithCloud();
        if(info && info.serverReady) flushPendingNotesSync();
      });
    }
    window.addEventListener("online", function(){
      syncCurrentBookNotesWithCloud();
      flushPendingNotesSync();
    });
  }
  if(window.__digitalTextDrive && typeof window.__digitalTextDrive.initDriveAuth === "function"){
    bindDriveModule();
  } else {
    window.addEventListener("load", bindDriveModule);
  }

  function requestPersist(){
    if(navigator.storage && navigator.storage.persist){
      navigator.storage.persisted().then(function(p){
        if(!p) return navigator.storage.persist();
      }).catch(function(){});
    }
  }

  /* ---------- ビューア ---------- */
  var currentBook = null, currentDoc = null, currentIndex = null, indexPromise = null;
  var pageAnchor = 1;
  var rawSpread = lsGet("bunko-spread", "auto");
  var spreadMode = rawSpread === "1" ? "spread" : (rawSpread === "0" ? "single" : (rawSpread === "spread" || rawSpread === "single" || rawSpread === "auto" ? rawSpread : "auto"));
  var spreadCover = lsGet("bunko-spread-cover", "1") !== "0";
  var pageWrap = $("page-wrap"), pageArea = $("page-area");
  var pageSlider = $("page-slider"), pageIndicator = $("page-indicator");
  var viewerHeader = $("viewer-header"), viewerFooter = $("viewer-footer");
  var spreadBtn = $("spread-btn"), coverBtn = $("cover-btn");
  var SPREAD_LABELS = { auto: "自動", spread: "見開き", single: "1頁" };
  function isSpread(){
    if(spreadMode === "spread") return true;
    if(spreadMode === "single") return false;
    return pageArea.clientWidth >= 700 && pageArea.clientWidth > pageArea.clientHeight;
  }
  function updateSpreadUi(){
    var sp = isSpread();
    spreadBtn.textContent = SPREAD_LABELS[spreadMode];
    spreadBtn.classList.toggle("active", spreadMode === "spread" || (spreadMode === "auto" && sp));
    coverBtn.hidden = !sp;
    coverBtn.classList.toggle("active", spreadCover);
  }
  updateSpreadUi();

  // 検索の状態
  var activeQuery = "", activeLabel = "", hits = [], hitCursor = -1;

  var openSeq = 0;
  function openBook(id){
    var myOpen = ++openSeq;
    Promise.all([dbGet("books", id), dbGet("files", id), dbGet("texts", id)]).then(function(r){
      if(myOpen !== openSeq) return;
      var meta = r[0], file = r[1], texts = r[2];
      if(!meta) return;
      cancelRenders();
      clearTimeout(detailTimer);
      detailTasks.forEach(function(t){ try{ t.cancel(); }catch(e){} });
      detailTasks = [];
      if(currentDoc){ currentDoc.destroy(); currentDoc = null; }
      currentBook = meta;
      currentBook.lastOpenedAt = Date.now();
      syncCurrentBookNotesWithCloud();
      // 開けなかったときも、閉じるときに別の本のページ番号で上書きしないよう、この本の位置で初期化する
      pageAnchor = Math.min(Math.max(1, meta.lastPage || 1), meta.numPages || 1);
      currentIndex = (texts && texts.v === INDEX_VERSION) ? texts.pages : null;
      indexPromise = null;
      outlinePromise = null;
      clearHits();
      clearTimeout(searchTimer);
      searchInput.value = ""; searchResults.innerHTML = ""; searchStatus.textContent = "";
      tocList.innerHTML = ""; tocStatus.textContent = "";
      $("viewer-title").textContent = bookDisplayTitle(meta);
      var wasViewer = $("view-viewer").classList.contains("active");
      showView("viewer");
      if(!wasViewer) pushUi("viewer");
      pageWrap.classList.remove("show");
      releaseCanvases(pageWrap);
      pageWrap.innerHTML = '<div class="load-msg">開いています…</div>';
      pageWrap.classList.add("show");
      if(!file || !meta.numPages){
        pageWrap.innerHTML = '<div class="load-msg">このPDFを開けませんでした。<br>ファイルが壊れているか、非対応の形式です。</div>';
        return;
      }
      loadDoc(file.data).then(function(doc){
        if(myOpen !== openSeq || currentBook !== meta){ doc.destroy(); return; }
        currentDoc = doc;
        pageAnchor = Math.min(Math.max(1, meta.lastPage || 1), doc.numPages);
        updateSpreadUi();
        resetZoom();
        renderPages();
      }).catch(function(err){
        if(myOpen !== openSeq || currentBook !== meta) return;
        console.error(err);
        pageWrap.innerHTML = '<div class="load-msg">読み込み中にエラーが発生しました。</div>';
      });
    }).catch(dbFail);
  }

  function closeViewer(){
    openSeq++;
    setSelectMode(false);
    setNoteMode(false);
    clearTimeout(saveTimer); saveTimer = null;
    if(currentBook){ currentBook.lastPage = pageAnchor; dbPut("books", currentBook).catch(dbFail); }
    cancelRenders();
    // 高精細の描き直しが、閉じたあとに破棄済みの本へ走らないよう止める
    clearTimeout(detailTimer);
    detailTasks.forEach(function(t){ try{ t.cancel(); }catch(e){} });
    detailTasks = [];
    renderInfo = null; gesture = null;
    sliderDrag = null; clearTimeout(sliderRenderTimer); sliderRenderTimer = null;
    lastRenderW = 0; lastRenderH = 0; pendingResize = false;
    clearTimeout(resizeTimer); resizeTimer = null;
    if(currentDoc){ currentDoc.destroy(); currentDoc = null; }
    currentBook = null; currentIndex = null; indexPromise = null; outlinePromise = null;
    clearHits();
    clearTimeout(searchTimer); searchTimer = null;
    searchOverlay.classList.remove("active"); searchInput.blur();
    searchInput.value = ""; searchResults.innerHTML = ""; searchStatus.textContent = "";
    tocSeq++; tocOverlay.classList.remove("active");
    tocList.innerHTML = ""; tocStatus.textContent = "";
    setUiHidden(false);
    showView("library");
    renderShelf().catch(dbFail);
  }
  $("back-btn").addEventListener("click", uiBack);
  $("viewer-title").addEventListener("click", function(){
    if(currentBook) openBookEditSheet(currentBook.id, {fromViewer: true});
  });

  // 見開きは 表紙あり: 1 / 2-3 / 4-5 …、表紙なし: 1-2 / 3-4 / 5-6 …
  function spreadAnchor(p){
    if(spreadCover) return (p <= 1) ? 1 : (p % 2 === 0 ? p : p - 1);
    return (p % 2 === 1) ? p : p - 1;
  }
  function pagesShown(anchor, numPages){
    if(!isSpread()) return [anchor];
    var left = spreadAnchor(anchor);
    if(spreadCover && left <= 1) return [1];
    var arr = [left];
    if(left + 1 <= numPages) arr.push(left + 1);
    return arr;
  }

  var renderSeq = 0, runningTasks = [];
  function cancelRenders(){
    runningTasks.forEach(function(t){ try{ t.cancel(); }catch(e){} });
    runningTasks = [];
  }

  function renderPages(){
    if(!currentDoc) return;
    var seq = ++renderSeq;
    cancelRenders();
    clearTimeout(detailTimer);
    detailTasks.forEach(function(t){ try{ t.cancel(); }catch(e){} });
    detailTasks = [];
    var doc = currentDoc;
    var numPages = doc.numPages;
    var pages = pagesShown(pageAnchor, numPages);
    // 余白は付けず、画面いっぱいまで使う
    var containerW = pageArea.clientWidth;
    var containerH = pageArea.clientHeight;
    if(containerW <= 0 || containerH <= 0) return;
    lastRenderW = containerW;
    lastRenderH = containerH;
    var count = pages.length, gap = 2;   // 見開きの2ページの間の線の太さ(index.html の .page-wrap の gap と同じにする)
    var dpr = window.devicePixelRatio || 1;
    var z = zoom;
    // 選択モードで選んでいる範囲は、描き直したあとに選び直す
    var restoreSel = null;
    if(selectMode){ restoreSel = pendingSel || saveSelection(); pendingSel = null; }
    var textJobs = [];

    if(!sliderDrag || !sliderDrag.active) sliderSet(pages[0], numPages);
    pageIndicator.textContent = (pages.length === 2 ? pages[0] + "–" + pages[1] : pages[0]) + " / " + numPages;
    saveProgress();

    Promise.all(pages.map(function(p){ return doc.getPage(p); })).then(function(pageObjs){
      if(seq !== renderSeq) return;
      var baseVps = pageObjs.map(function(p){ return p.getViewport({scale:1}); });
      var sumW = baseVps.reduce(function(s, vp){ return s + vp.width; }, 0);
      var maxH = baseVps.reduce(function(m, vp){ return Math.max(m, vp.height); }, 0);
      var fit = Math.min((containerW - gap * (count - 1)) / Math.max(1, sumW), containerH / Math.max(1, maxH));
      var scale = fit * z;
      fitW = sumW * fit + gap * (count - 1);
      fitH = maxH * fit;

      var frag = document.createDocumentFragment();
      var boxes = [], minD = dpr;
      var jobs = pageObjs.map(function(page, i){
        var viewport = page.getViewport({scale: scale});
        var box = document.createElement("div");
        box.className = "pg";
        box.dataset.page = pages[i];
        box.style.width = Math.floor(viewport.width) + "px";
        box.style.height = Math.floor(viewport.height) + "px";
        // 大きく拡大したときは、端末のメモリに収まるよう解像度を抑える
        var d = Math.min(dpr, Math.sqrt(MAX_CANVAS_PX / count / (viewport.width * viewport.height)));
        minD = Math.min(minD, d);
        boxes.push(box);
        var canvas = document.createElement("canvas");
        canvas.width = Math.floor(viewport.width * d);
        canvas.height = Math.floor(viewport.height * d);
        canvas.style.width = Math.floor(viewport.width) + "px";
        canvas.style.height = Math.floor(viewport.height) + "px";
        var layer = document.createElement("div");
        layer.className = "hl-layer";
        box.appendChild(canvas);
        box.appendChild(layer);
        frag.appendChild(box);
        var task = page.render({
          canvasContext: canvas.getContext("2d"),
          viewport: viewport,
          transform: d !== 1 ? [d,0,0,d,0,0] : null
        });
        runningTasks.push(task);
        if(activeQuery) drawHighlights(page, pages[i], viewport, layer, seq);
        if(selectMode) textJobs.push(addTextLayer(page, viewport, box));
        return task.promise;
      });

      Promise.all(jobs).then(function(){
        if(seq !== renderSeq){ releaseCanvases(frag); return; }
        pageWrap.classList.remove("show");
        releaseCanvases(pageWrap);
        pageWrap.innerHTML = "";
        pageWrap.appendChild(frag);
        renderNotePins();
        pageWrap.classList.add("show");
        renderedZoom = z;
        clampPan();
        applyTransform();
        renderInfo = {seq: seq, pages: pageObjs, scale: scale, boxes: boxes, dLow: minD < dpr * 0.99, dpr: dpr};
        scheduleDetail();
        if(restoreSel){
          Promise.all(textJobs).then(function(){
            if(seq === renderSeq && selectMode) restoreSelection(restoreSel);
          });
        }
      }).catch(function(err){
        releaseCanvases(frag);
        if(err && err.name === "RenderingCancelledException") return;
        console.error(err);
      });
    }).catch(function(err){
      if(seq !== renderSeq) return;
      console.error(err);
      pageWrap.innerHTML = '<div class="load-msg">このページを読み込めませんでした。</div>';
      pageWrap.classList.add("show");
    });
  }

  /* 見えている部分だけを高い解像度で重ねて描く
     ページ全体の画像は、画素数の上限(iPad の Safari は超えると真っ白になる)のため、
     大きく拡大すると解像度を下げて描いている。止まったあとで、画面に見えている範囲だけを
     画面の細かさいっぱいで描き、ページ画像と印(ハイライト)の間に重ねる。 */
  var renderInfo = null, detailTimer = null, detailSeq = 0, detailTasks = [];
  function scheduleDetail(){
    clearTimeout(detailTimer);
    detailTimer = setTimeout(renderDetail, 200);
  }
  function renderDetail(){
    var info = renderInfo;
    if(!info || info.seq !== renderSeq || !info.dLow) return;
    if(gesture || zoom !== renderedZoom){ scheduleDetail(); return; }
    var my = ++detailSeq;
    detailTasks.forEach(function(t){ try{ t.cancel(); }catch(e){} });
    detailTasks = [];
    var ar = pageArea.getBoundingClientRect();
    var dpr = info.dpr;
    info.boxes.forEach(function(box, i){
      var br = box.getBoundingClientRect();
      var x1 = Math.max(br.left, ar.left), y1 = Math.max(br.top, ar.top);
      var x2 = Math.min(br.right, ar.right), y2 = Math.min(br.bottom, ar.bottom);
      var old = box.querySelector("canvas.detail");
      if(x2 - x1 < 1 || y2 - y1 < 1){ if(old){ old.width = 0; old.height = 0; old.remove(); } return; }
      // ページの中での、見えている範囲(CSS の px)
      var vx = Math.floor(x1 - br.left), vy = Math.floor(y1 - br.top);
      var vw = Math.ceil(x2 - br.left) - vx, vh = Math.ceil(y2 - br.top) - vy;
      var d = Math.min(dpr, Math.sqrt(MAX_CANVAS_PX / Math.max(1, info.boxes.length) / Math.max(1, vw * vh)));
      var c = document.createElement("canvas");
      c.className = "detail";
      c.width = Math.max(1, Math.floor(vw * d));
      c.height = Math.max(1, Math.floor(vh * d));
      c.style.left = vx + "px"; c.style.top = vy + "px";
      c.style.width = vw + "px"; c.style.height = vh + "px";
      var task = info.pages[i].render({
        canvasContext: c.getContext("2d"),
        viewport: info.pages[i].getViewport({scale: info.scale}),
        transform: [d, 0, 0, d, -vx * d, -vy * d]
      });
      detailTasks.push(task);
      task.promise.then(function(){
        if(my !== detailSeq || info.seq !== renderSeq){ c.width = 0; c.height = 0; return; }
        var prev = box.querySelector("canvas.detail");
        if(prev){ prev.width = 0; prev.height = 0; prev.remove(); }
        box.insertBefore(c, box.querySelector(".hl-layer"));
      }).catch(function(err){
        c.width = 0; c.height = 0;
        if(err && err.name === "RenderingCancelledException") return;
        console.error(err);
      });
    });
  }

  var saveTimer = null;
  function flushProgress(){
    if(!saveTimer || !currentBook) return;
    clearTimeout(saveTimer); saveTimer = null;
    currentBook.lastPage = pageAnchor;
    dbPut("books", currentBook).catch(dbFail);
  }
  function saveProgress(){
    if(!currentBook) return;
    currentBook.lastPage = pageAnchor;
    var rec = currentBook;
    clearTimeout(saveTimer);
    saveTimer = setTimeout(function(){ saveTimer = null; dbPut("books", rec).catch(dbFail); }, 400);
  }
  window.addEventListener("pagehide", flushProgress);
  document.addEventListener("visibilitychange", function(){ if(document.visibilityState === "hidden") flushProgress(); });

  function goTo(p){
    if(!currentDoc) return;
    p = Math.min(Math.max(1, p), currentDoc.numPages);
    pageAnchor = p;
    resetZoom();
    renderPages();
  }
  function goNext(){
    if(!currentDoc) return;
    var n = currentDoc.numPages;
    if(!isSpread()){ if(pageAnchor < n) goTo(pageAnchor + 1); }
    else {
      var left = spreadAnchor(pageAnchor);
      if(spreadCover && left === 1){ if(n >= 2) goTo(2); }
      else if(left + 2 <= n) goTo(left + 2);
    }
  }
  function goPrev(){
    if(!currentDoc) return;
    if(!isSpread()){ if(pageAnchor > 1) goTo(pageAnchor - 1); }
    else {
      var left = spreadAnchor(pageAnchor);
      if(left <= 1) return;
      if(spreadCover) goTo(left <= 2 ? 1 : left - 2);
      else goTo(Math.max(1, left - 2));
    }
  }
  $("nav-next").addEventListener("click", function(e){
    if(Date.now() < suppressClickUntil) return;
    var pin = findNotePinAtPoint(e);
    if(pin){ e.stopPropagation(); openNotePinElement(pin); return; }
    goNext();
  });
  $("nav-prev").addEventListener("click", function(e){
    if(Date.now() < suppressClickUntil) return;
    var pin = findNotePinAtPoint(e);
    if(pin){ e.stopPropagation(); openNotePinElement(pin); return; }
    goPrev();
  });
  document.addEventListener("keydown", function(e){
    if(modalOpen || !$("view-viewer").classList.contains("active") || $("search-overlay").classList.contains("active") || $("toc-overlay").classList.contains("active")) return;
    var tag = e.target && e.target.tagName;
    if(tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
    if(e.key === "ArrowRight" || e.key === "PageDown") goNext();
    else if(e.key === "ArrowLeft" || e.key === "PageUp") goPrev();
  });

  var SPREAD_ORDER = ["auto", "spread", "single"];
  spreadBtn.addEventListener("click", function(){
    spreadMode = SPREAD_ORDER[(SPREAD_ORDER.indexOf(spreadMode) + 1) % SPREAD_ORDER.length];
    lsSet("bunko-spread", spreadMode);
    updateSpreadUi();
    goTo(pageAnchor);
  });
  coverBtn.addEventListener("click", function(){
    spreadCover = !spreadCover;
    lsSet("bunko-spread-cover", spreadCover ? "1" : "0");
    updateSpreadUi();
    goTo(pageAnchor);
  });

  /* ページのスライダー
     触れただけでは動かさず、指が横に動いたときだけページを動かす。
     Android のジェスチャー(下の端から上へスワイプしてホームへ)で、ページが飛ばないようにするため。 */
  var sliderThumb = $("slider-thumb"), sliderFill = $("slider-fill");
  var sliderDrag = null, sliderRenderTimer = null;
  function sliderSet(p, max){
    var r = max > 1 ? (p - 1) / (max - 1) : 0;
    sliderFill.style.width = (r * 100) + "%";
    sliderThumb.style.left = "calc(10px + (100% - 20px) * " + r + ")";
  }
  function sliderPageAt(x){
    var rect = pageSlider.getBoundingClientRect();
    var r = Math.min(1, Math.max(0, (x - rect.left - 10) / Math.max(1, rect.width - 20)));
    return 1 + Math.round(r * (currentDoc.numPages - 1));
  }
  pageSlider.addEventListener("pointerdown", function(e){
    if(!currentDoc || e.button > 0) return;
    sliderDrag = {id: e.pointerId, x: e.clientX, y: e.clientY, active: false, page: pagesShown(pageAnchor, currentDoc.numPages)[0]};
  });
  pageSlider.addEventListener("pointermove", function(e){
    var d = sliderDrag;
    if(!d || e.pointerId !== d.id || !currentDoc) return;
    if(!d.active){
      var dx = Math.abs(e.clientX - d.x), dy = Math.abs(e.clientY - d.y);
      if(dy > 8 && dy >= dx){ sliderDrag = null; return; }   // 縦の動きは無視
      if(dx <= 8) return;
      d.active = true;
      try{ pageSlider.setPointerCapture(e.pointerId); }catch(err){}
      pageSlider.classList.add("dragging");
    }
    var p = sliderPageAt(e.clientX);
    if(p === d.page) return;
    d.page = p;
    sliderSet(p, currentDoc.numPages);
    pageIndicator.textContent = p + " / " + currentDoc.numPages;
    // 動かしている間も、少し間引いてページを描く
    if(!sliderRenderTimer){
      sliderRenderTimer = setTimeout(function(){
        sliderRenderTimer = null;
        if(sliderDrag && sliderDrag.active) goTo(sliderDrag.page);
      }, 200);
    }
  });
  function sliderEnd(e){
    var d = sliderDrag;
    if(!d || e.pointerId !== d.id) return;
    sliderDrag = null;
    pageSlider.classList.remove("dragging");
    clearTimeout(sliderRenderTimer); sliderRenderTimer = null;
    if(d.active) goTo(d.page);
  }
  pageSlider.addEventListener("pointerup", sliderEnd);
  pageSlider.addEventListener("pointercancel", sliderEnd);

  /* ---------- 拡大 ----------
     ブラウザの拡大は止めて、アプリがページだけを拡大する。
     ピンチ中は描いた画像を引き伸ばして見せ、指を離したらその倍率で描き直してくっきりさせる。
     zoom: 見た目の倍率 / renderedZoom: 今の画像を描いた倍率 / panX, panY: 中央からのずれ(px) */
  var MIN_ZOOM = 1, MAX_ZOOM = 4;
  var MAX_CANVAS_PX = 16777216;
  var zoom = 1, renderedZoom = 1, panX = 0, panY = 0, fitW = 0, fitH = 0;
  function isZoomed(){ return zoom > 1.01; }
  function applyTransform(){
    var k = zoom / renderedZoom;
    pageWrap.style.transform = "translate(" + panX + "px," + panY + "px)" + (k !== 1 ? " scale(" + k + ")" : "");
    pageArea.classList.toggle("zoomed", isZoomed());
  }
  function clampPan(){
    var mx = Math.max(0, (fitW * zoom - pageArea.clientWidth) / 2);
    var my = Math.max(0, (fitH * zoom - pageArea.clientHeight) / 2);
    panX = Math.min(mx, Math.max(-mx, panX));
    panY = Math.min(my, Math.max(-my, panY));
  }
  function resetZoom(){ zoom = 1; panX = 0; panY = 0; }

  // ページの上の指の操作: ピンチ=拡大、拡大中の1本指=位置を動かす、等倍のスワイプ=ページをめくる、ダブルタップ=等倍に戻す
  var gesture = null, lastTap = null, suppressClickUntil = 0;
  function areaPoint(t){
    var r = pageArea.getBoundingClientRect();
    return {x: t.clientX - r.left - r.width / 2, y: t.clientY - r.top - r.height / 2};
  }
  /* 選択モードでも、1本指で見える位置を動かせるようにする。
     ただし、選んだ範囲の端のつまみを動かしているとき(=選択を広げているとき)は動かさない。
     つまみの動きは端末が扱っていてアプリからは見えないので、
     「選んだ範囲の端の近くで触れた」か「指を動かしている間に選択が変わった」で見分ける。 */
  var selVersion = 0;
  document.addEventListener("selectionchange", function(){ selVersion++; });
  function hasSelection(){
    var s = window.getSelection();
    return !!(s && s.rangeCount && !s.isCollapsed);
  }
  function nearSelectionEnd(t){
    if(!hasSelection()) return false;
    var rects = window.getSelection().getRangeAt(0).getClientRects();
    if(!rects.length) return false;
    var a = rects[0], b = rects[rects.length - 1];
    var R = 44;
    return (Math.abs(t.clientX - a.left) < R && t.clientY > a.top - R && t.clientY < a.bottom + R) ||
           (Math.abs(t.clientX - b.right) < R && t.clientY > b.top - R && t.clientY < b.bottom + R);
  }

  pageArea.addEventListener("touchstart", function(e){
    if(!currentDoc) return;
    if(selectMode && e.touches.length === 1 && nearSelectionEnd(e.touches[0])){ gesture = null; return; }
    if(e.touches.length === 2){
      var a = areaPoint(e.touches[0]), b = areaPoint(e.touches[1]);
      gesture = {type: "pinch", z0: zoom, px0: panX, py0: panY,
        fx: (a.x + b.x) / 2, fy: (a.y + b.y) / 2, d0: Math.hypot(a.x - b.x, a.y - b.y) || 1};
      // 2本指で触れた時点で端末が選択を外すことがあるので、先に覚えておく
      if(selectMode) pendingSel = saveSelection() || pendingSel;
      e.preventDefault();
    } else if(e.touches.length === 1 && !gesture){
      var t = e.touches[0];
      gesture = {type: "one", x0: t.clientX, y0: t.clientY, px0: panX, py0: panY, moved: false, t0: Date.now(), sel: selVersion};
    }
  }, {passive: false});
  pageArea.addEventListener("touchmove", function(e){
    var g = gesture;
    if(!g) return;
    if(g.type === "pinch" && e.touches.length >= 2){
      var a = areaPoint(e.touches[0]), b = areaPoint(e.touches[1]);
      var d = Math.hypot(a.x - b.x, a.y - b.y);
      var fx = (a.x + b.x) / 2, fy = (a.y + b.y) / 2;
      zoom = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, g.z0 * d / g.d0));
      // ピンチを始めたときに指の間にあった点が、今の指の間に来るように動かす
      panX = fx - (zoom / g.z0) * (g.fx - g.px0);
      panY = fy - (zoom / g.z0) * (g.fy - g.py0);
      clampPan();
      applyTransform();
      e.preventDefault();
    } else if(g.type === "one" && e.touches.length === 1){
      var t = e.touches[0];
      var dx = t.clientX - g.x0, dy = t.clientY - g.y0;
      if(Math.abs(dx) > 8 || Math.abs(dy) > 8) g.moved = true;
      if(selectMode){
        // 指を動かしている間に選択が変わった → 選択を広げている。動かした分を戻して、以後は動かさない
        if(g.sel !== selVersion && hasSelection()){
          panX = g.px0; panY = g.py0;
          clampPan();
          applyTransform();
          gesture = null;
          return;
        }
        // 端末の文字選択を邪魔しないよう、preventDefault はしない
        if(isZoomed()){
          panX = g.px0 + dx; panY = g.py0 + dy;
          clampPan();
          applyTransform();
        }
        return;
      }
      if(isZoomed()){
        panX = g.px0 + dx; panY = g.py0 + dy;
        clampPan();
        applyTransform();
        e.preventDefault();
      }
    }
  }, {passive: false});
  pageArea.addEventListener("touchend", function(e){
    var g = gesture;
    if(!g) return;
    if(g.type === "pinch"){
      if(e.touches.length >= 2) return;
      gesture = null;
      suppressClickUntil = Date.now() + 400;
      if(!isZoomed()) resetZoom();
      if(zoom !== renderedZoom) renderPages();
      else {
        clampPan(); applyTransform(); scheduleDetail();
        if(pendingSel){ if(!hasSelection()) restoreSelection(pendingSel); pendingSel = null; }
      }
      return;
    }
    gesture = null;
    // 選択モードでは、めくる・ダブルタップはしない(動かしたあとの描き直しだけ)
    if(selectMode){
      if(g.moved && isZoomed()) scheduleDetail();
      return;
    }
    var t = e.changedTouches[0];
    var dx = t.clientX - g.x0, dy = t.clientY - g.y0;
    if(g.moved){
      suppressClickUntil = Date.now() + 400;
      if(isZoomed()) scheduleDetail();
      if(!isZoomed() && Math.abs(dx) > 45 && Math.abs(dx) > Math.abs(dy)){ if(dx < 0) goNext(); else goPrev(); }
      lastTap = null;
      return;
    }
    // 付箋ピンのタップはダブルタップ判定から除外
    if(findNotePinAtPoint(e) || findNotePinAtPoint(t)){ lastTap = null; return; }
    // ダブルタップ: 拡大しているときだけ等倍に戻す(拡大はしない)
    var now = Date.now();
    if(lastTap && now - lastTap.t < 320 && Math.hypot(t.clientX - lastTap.x, t.clientY - lastTap.y) < 30){
      lastTap = null;
      if(isZoomed()){ suppressClickUntil = Date.now() + 400; resetZoom(); renderPages(); }
    } else {
      lastTap = {t: now, x: t.clientX, y: t.clientY};
    }
  });
  pageArea.addEventListener("touchcancel", function(){
    var g = gesture;
    gesture = null;
    if(!g) return;
    if(g.type === "pinch"){
      if(!isZoomed()) resetZoom();
      if(zoom !== renderedZoom) renderPages();
      else {
        clampPan(); applyTransform(); scheduleDetail();
        if(pendingSel){ if(!hasSelection()) restoreSelection(pendingSel); pendingSel = null; }
      }
    } else if(g.moved && isZoomed()){
      scheduleDetail();
    }
  });

  // ブラウザ自体の拡大を止める(iPad の Safari は viewport の指定を無視するため)
  document.addEventListener("gesturestart", function(e){ e.preventDefault(); });
  document.addEventListener("touchmove", function(e){
    if(e.touches.length > 1) e.preventDefault();
  }, {passive: false});

  /* ---------- 文字の選択(コピー用) ----------
     上のバーの「選択」を押している間だけ、ページに文字の層を重ねて、長押し・なぞりで選べるようにする。
     その間は、めくる・拡大・中央タップの操作を止める(文字を選ぶ指の動きとぶつかるため)。 */
  var selectMode = false;
  function addTextLayer(page, viewport, box){
    var div = document.createElement("div");
    div.className = "textLayer";
    div.style.setProperty("--scale-factor", viewport.scale);
    box.appendChild(div);
    return page.getTextContent().then(function(tc){
      if(!div.isConnected || !selectMode) return;
      return pdfjsLib.renderTextLayer({textContentSource: tc, container: div, viewport: viewport, textDivs: []}).promise;
    }).catch(function(err){ console.error(err); });
  }
  function setSelectMode(v){
    if(selectMode === v) return;
    if(v) setNoteMode(false);
    selectMode = v;
    $("select-btn").classList.toggle("active", v);
    pageArea.classList.toggle("selecting", v);
    if(v){
      var info = renderInfo;
      if(info && info.seq === renderSeq){
        info.boxes.forEach(function(box, i){
          if(!box.querySelector(".textLayer")) addTextLayer(info.pages[i], info.pages[i].getViewport({scale: info.scale}), box);
        });
      }
      toast("文字を長押しして選び、コピーできます");
    } else {
      pageWrap.querySelectorAll(".textLayer").forEach(function(d){ d.remove(); });
      try{ window.getSelection().removeAllRanges(); }catch(e){}
    }
  }
  $("select-btn").addEventListener("click", function(){ setSelectMode(!selectMode); });

  // 選んでいる範囲を「どのページの、何番目の文字のかたまりの、何文字目か」で覚える。
  // 描き直した文字の層は中身も並びも同じなので、同じ番号で選び直せる。
  var pendingSel = null;
  function selPoint(node, offset){
    var el = node.nodeType === 3 ? node.parentNode : node;
    var span = el && el.closest ? el.closest(".textLayer span") : null;
    if(!span) return null;
    var layer = span.closest(".textLayer");
    var spans = layer.querySelectorAll("span");
    return {
      page: layer.parentNode.dataset.page,
      idx: Array.prototype.indexOf.call(spans, span),
      off: node.nodeType === 3 ? offset : (offset > 0 ? span.textContent.length : 0)
    };
  }
  function saveSelection(){
    if(!hasSelection()) return null;
    var r = window.getSelection().getRangeAt(0);
    var a = selPoint(r.startContainer, r.startOffset), b = selPoint(r.endContainer, r.endOffset);
    return (a && b) ? {a: a, b: b} : null;
  }
  function selNode(p){
    var box = pageWrap.querySelector('.pg[data-page="' + p.page + '"]');
    var layer = box && box.querySelector(".textLayer");
    var span = layer && layer.querySelectorAll("span")[p.idx];
    if(!span) return null;
    var tn = span.firstChild && span.firstChild.nodeType === 3 ? span.firstChild : span;
    return {node: tn, off: tn === span ? 0 : Math.min(p.off, tn.length)};
  }
  function restoreSelection(s){
    var a = selNode(s.a), b = selNode(s.b);
    if(!a || !b) return;
    try{
      var r = document.createRange();
      r.setStart(a.node, a.off);
      r.setEnd(b.node, b.off);
      var sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(r);
    }catch(e){ console.error(e); }
  }
  // コピーするとき、日本語の行の途中の改行(PDFの行の折り返し)を外して、1つの文にする
  document.addEventListener("copy", function(e){
    if(!selectMode || modalOpen || !e.clipboardData) return;
    if($("search-overlay").classList.contains("active") || $("toc-overlay").classList.contains("active")) return;
    var sel = window.getSelection();
    if(!sel || !sel.rangeCount) return;
    var node = sel.getRangeAt(0).commonAncestorContainer;
    var el = node && node.nodeType === 3 ? node.parentNode : node;
    if(!el || !el.closest || !el.closest(".textLayer")) return;
    var text = String(sel || "");
    if(!text) return;
    e.clipboardData.setData("text/plain", text.replace(/([^\x00-\x7F])\n+(?=[^\x00-\x7F])/g, "$1"));
    e.preventDefault();
  });

  // 中央タップで UI を隠す
  var uiHidden = false;
  function setUiHidden(v){
    uiHidden = v;
    viewerHeader.classList.toggle("hidden-ui", v);
    viewerFooter.classList.toggle("hidden-ui", v);
    // 全画面のときは、ページの影を消す
    pageArea.classList.toggle("fullscreen", v);
  }
  pageArea.addEventListener("click", function(e){
    var pinBtn = findNotePinAtPoint(e);
    if(pinBtn){
      e.stopPropagation();
      openNotePinElement(pinBtn);
      return;
    }
    if(noteMode){
      if(Date.now() < suppressClickUntil) return;
      var pgBox = e.target && e.target.closest ? e.target.closest(".pg") : null;
      if(!pgBox) return;
      var rect = pgBox.getBoundingClientRect();
      if(rect.width <= 0 || rect.height <= 0) return;
      var rx = (e.clientX - rect.left) / rect.width;
      var ry = (e.clientY - rect.top) / rect.height;
      var pgNum = Number(pgBox.dataset.page) || pageAnchor;
      setNoteMode(false);
      openStickyNoteModal({ page: pgNum, x: rx, y: ry, color: "yellow", memo: "" });
      return;
    }
    if(e.target.closest(".nav-zone")) return;
    if(selectMode) return;
    if(Date.now() < suppressClickUntil) return;
    setUiHidden(!uiHidden);
  });

  /* ---------- 付箋・しおり（PDF無改変・Firestore 2重キー同期） ---------- */
  var noteMode = false;
  var flashNoteId = null;

  function setNoteMode(v){
    if(noteMode === v) return;
    if(v) setSelectMode(false);
    noteMode = v;
    var btn = $("note-mode-btn");
    if(btn) btn.classList.toggle("active", v);
    pageArea.classList.toggle("note-mode", v);
    if(v) toast("付箋を貼りたい場所をタップしてください", 2500);
  }
  var noteModeBtn = $("note-mode-btn");
  if(noteModeBtn) noteModeBtn.addEventListener("click", function(){ setNoteMode(!noteMode); });

  function findNotePinAtPoint(ev){
    if(!ev) return null;
    if(ev.target && ev.target.closest){
      var direct = ev.target.closest(".note-pin");
      if(direct) return direct;
    }
    if(typeof document.elementsFromPoint === "function" && Number.isFinite(ev.clientX) && Number.isFinite(ev.clientY)){
      var els = document.elementsFromPoint(ev.clientX, ev.clientY) || [];
      for(var i = 0; i < els.length; i++){
        var el = els[i];
        if(el && el.closest){
          var pin = el.closest(".note-pin");
          if(pin) return pin;
        }
      }
    }
    return null;
  }

  function openNotePinElement(pinBtn){
    if(!pinBtn || !currentBook) return;
    var nid = pinBtn.getAttribute("data-note-id");
    var existing = getActiveNotesForBook(currentBook).filter(function(x){ return x.id === nid; })[0];
    if(existing) openStickyNoteModal(existing);
  }

  function escapeAttrSelector(v){
    var str = String(v || "");
    if(typeof CSS !== "undefined" && typeof CSS.escape === "function") return CSS.escape(str);
    return str.replace(/["\\]/g, "\\$&");
  }

  function getActiveNotesForBook(book){
    if(!book || !Array.isArray(book.notes)) return [];
    var drv = window.__digitalTextDrive;
    if(drv && typeof drv.activeStickyNotes === "function"){
      return drv.activeStickyNotes(book.notes);
    }
    return book.notes.filter(function(n){ return n && !n.deleted; })
      .sort(function(a, b){ return (a.page - b.page) || (a.y - b.y); });
  }

  function renderNotePins(){
    if(!currentBook) return;
    var active = getActiveNotesForBook(currentBook);
    var boxes = pageWrap.querySelectorAll(".pg[data-page]");
    var flashedRendered = false;
    for(var i = 0; i < boxes.length; i++){
      var box = boxes[i];
      var old = box.querySelector(".note-layer");
      if(old) old.remove();
      var pNum = Number(box.dataset.page);
      var pageNotes = active.filter(function(n){ return n.page === pNum; });
      if(!pageNotes.length) continue;
      var layer = document.createElement("div");
      layer.className = "note-layer";
      for(var j = 0; j < pageNotes.length; j++){
        var n = pageNotes[j];
        var isFlash = Boolean(flashNoteId && flashNoteId === n.id);
        if(isFlash) flashedRendered = true;
        var pin = document.createElement("button");
        pin.type = "button";
        pin.className = "note-pin note-c-" + (n.color || "yellow") + (isFlash ? " flash" : "");
        pin.style.left = (n.x * 100) + "%";
        pin.style.top = (n.y * 100) + "%";
        pin.setAttribute("data-note-id", n.id);
        pin.setAttribute("aria-label", "付箋 p." + n.page + (n.memo ? " " + n.memo : ""));
        pin.title = n.memo || ("p." + n.page + " の付箋");
        pin.textContent = "✎";
        layer.appendChild(pin);
      }
      box.appendChild(layer);
    }
    if(flashNoteId && flashedRendered){
      var fid = flashNoteId;
      flashNoteId = null;
      setTimeout(function(){
        var el = pageWrap.querySelector('.note-pin[data-note-id="' + escapeAttrSelector(fid) + '"]');
        if(el) el.classList.remove("flash");
      }, 1100);
    }
  }

  var flushingPendingNotes = false;
  var notesSyncEpochByBook = Object.create(null);
  function getBookNotesEpoch(bookId){
    return bookId ? (notesSyncEpochByBook[bookId] || 0) : 0;
  }
  function bumpBookNotesEpoch(bookId){
    if(!bookId) return 0;
    var next = (notesSyncEpochByBook[bookId] || 0) + 1;
    notesSyncEpochByBook[bookId] = next;
    return next;
  }
  function mergeNotesSafe(drv, a, b){
    if(drv && typeof drv.mergeStickyNotes === "function"){
      return drv.mergeStickyNotes(Array.isArray(a) ? a : [], Array.isArray(b) ? b : []);
    }
    return Array.isArray(a) ? a : (Array.isArray(b) ? b : []);
  }

  function flushPendingNotesSync(){
    var drv = window.__digitalTextDrive;
    if(flushingPendingNotes || !drv || typeof drv.saveBookNotesToCloud !== "function") return;
    if(!drv.getCurrentAuthUser || !drv.getCurrentAuthUser()) return;
    if(typeof drv.isNotesServerReady === "function" && !drv.isNotesServerReady()) return;
    flushingPendingNotes = true;
    dbAll("books").then(function(books){
      var dirty = (books || []).filter(function(b){ return b && b.notesPendingSync; });
      return dirty.reduce(function(chain, b){
        return chain.then(function(){
          var liveBook = (currentBook && currentBook.id === b.id) ? currentBook : b;
          var myEpoch = getBookNotesEpoch(liveBook.id);
          var localNotes = Array.isArray(liveBook.notes) ? liveBook.notes : [];
          return drv.saveBookNotesToCloud(liveBook, localNotes).then(function(res){
            if(res && res.ok){
              var targetBook = (currentBook && currentBook.id === liveBook.id) ? currentBook : liveBook;
              var curNotes = Array.isArray(targetBook.notes) ? targetBook.notes : localNotes;
              var mergedAfter = Array.isArray(res.notes) ? mergeNotesSafe(drv, curNotes, res.notes) : curNotes;
              targetBook.notes = mergedAfter;
              if(getBookNotesEpoch(targetBook.id) === myEpoch){
                targetBook.notesPendingSync = false;
              }
              if(currentBook && currentBook.id === targetBook.id){
                renderNotePins();
              }
              return dbPut("books", targetBook).catch(dbFail);
            }
          }).catch(function(err){
            console.error("flushPendingNotesSync failed:", liveBook.title, err);
          });
        });
      }, Promise.resolve());
    }).catch(dbFail).then(function(){
      flushingPendingNotes = false;
    });
  }

  function syncCurrentBookNotesWithCloud(){
    var book = currentBook;
    var drv = window.__digitalTextDrive;
    if(!book || !drv || typeof drv.getRemoteNotesForBook !== "function") return;
    if(!drv.getCurrentAuthUser || !drv.getCurrentAuthUser()) return;
    var localNotes = Array.isArray(book.notes) ? book.notes : [];
    var remoteNotes = drv.getRemoteNotesForBook(book);
    if(!localNotes.length && !remoteNotes.length && !book.notesPendingSync) return;
    var merged = drv.mergeStickyNotes(localNotes, remoteNotes);
    var localSig = drv.notesSignature(localNotes);
    var remoteSig = drv.notesSignature(remoteNotes);
    var mergedSig = drv.notesSignature(merged);
    if(mergedSig !== localSig){
      book.notes = merged;
      dbPut("books", book).catch(dbFail);
      if(currentBook && currentBook.id === book.id) renderNotePins();
    }
    // 初回サーバースナップショット到着前はクラウド書き込みを行わず、ドキュメント分裂を防ぐ
    var serverReady = typeof drv.isNotesServerReady === "function" ? drv.isNotesServerReady() : false;
    if(serverReady && (mergedSig !== remoteSig || book.notesPendingSync) && typeof drv.saveBookNotesToCloud === "function"){
      var myEpoch = getBookNotesEpoch(book.id);
      drv.saveBookNotesToCloud(book, merged).then(function(res){
        if(res && res.ok){
          var mergedAfter = Array.isArray(res.notes) ? mergeNotesSafe(drv, book.notes, res.notes) : book.notes;
          if(drv.notesSignature(mergedAfter) !== drv.notesSignature(book.notes)){
            book.notes = mergedAfter;
            if(currentBook && currentBook.id === book.id) renderNotePins();
          }
          if(getBookNotesEpoch(book.id) === myEpoch){
            book.notesPendingSync = false;
          }
          dbPut("books", book).catch(dbFail);
        } else if(mergedSig !== remoteSig){
          book.notesPendingSync = true;
          dbPut("books", book).catch(dbFail);
        }
      }).catch(function(err){
        console.error("saveBookNotesToCloud failed:", err);
        book.notesPendingSync = true;
        dbPut("books", book).catch(dbFail);
      });
    }
  }

  function persistBookNotes(book, nextNotes){
    var drv = window.__digitalTextDrive;
    var remote = (drv && typeof drv.getRemoteNotesForBook === "function")
      ? drv.getRemoteNotesForBook(book)
      : [];
    var merged = (drv && typeof drv.mergeStickyNotes === "function")
      ? drv.mergeStickyNotes(nextNotes, remote)
      : nextNotes;
    var myEpoch = bumpBookNotesEpoch(book.id);
    book.notes = merged;
    book.notesPendingSync = true;
    renderNotePins();
    return dbPut("books", book).then(function(){
      if(drv && drv.getCurrentAuthUser && drv.getCurrentAuthUser() && typeof drv.saveBookNotesToCloud === "function"){
        return drv.saveBookNotesToCloud(book, merged).then(function(res){
          if(res && res.ok){
            var mergedAfter = Array.isArray(res.notes) ? mergeNotesSafe(drv, book.notes, res.notes) : book.notes;
            if(typeof drv.notesSignature === "function"){
              if(drv.notesSignature(mergedAfter) !== drv.notesSignature(book.notes)){
                book.notes = mergedAfter;
                if(currentBook && currentBook.id === book.id) renderNotePins();
              }
            }
            if(getBookNotesEpoch(book.id) === myEpoch){
              book.notesPendingSync = false;
            }
            return dbPut("books", book).catch(dbFail).then(function(){ return { ok: true, pending: false }; });
          }
          if(res && res.pending){
            toast("端末に保存しました（オンライン復帰後に自動同期します）", 3000);
            return { ok: false, pending: true };
          }
          return { ok: false, pending: false };
        }).catch(function(err){
          console.error("Firestore note save failed:", err);
          toast("端末に保存しました（クラウド同期に失敗しました）", 3200);
          return { ok: false, pending: true };
        });
      }
      return { ok: true, pending: false };
    }).catch(function(err){
      dbFail(err);
      return { ok: false, pending: false };
    });
  }

  function openStickyNoteModal(target){
    if(!currentBook) return;
    var book = currentBook;
    var isEdit = Boolean(target && target.id);
    var selectedColor = (target && target.color) || "yellow";
    var colors = [
      { id: "yellow", label: "黄" },
      { id: "pink", label: "ピンク" },
      { id: "blue", label: "青" },
      { id: "green", label: "緑" }
    ];
    var colorHtml = '<div class="note-colors">';
    for(var i = 0; i < colors.length; i++){
      var c = colors[i];
      colorHtml += '<button type="button" class="note-color-btn note-c-' + c.id + (selectedColor === c.id ? " active" : "") + '" data-color="' + c.id + '" aria-label="' + c.label + '"></button>';
    }
    colorHtml += '</div>';
    var body =
      '<h2>' + (isEdit ? "付箋を編集" : "付箋を貼る") + '（p.' + escapeHtml(target.page) + '）</h2>' +
      '<div class="field"><label>色</label>' + colorHtml + '</div>' +
      '<div class="field"><label for="sn-memo">メモ（空でもしおりとして保存可）</label>' +
      '<textarea id="sn-memo" class="note-textarea" maxlength="500" placeholder="論点メモ・確認ポイントなど">' + escapeHtml(target.memo || "") + '</textarea></div>' +
      '<div class="modal-row" style="margin-bottom:10px;">' +
      '<button class="modal-btn primary" id="sn-save">保存</button>' +
      (isEdit ? '<button class="modal-btn danger" id="sn-del">削除</button>' : '') +
      '</div>' +
      '<button class="modal-btn plain block" id="sn-cancel">キャンセル</button>';

    showModal(body, function(sheet, close){
      var memoEl = sheet.querySelector("#sn-memo");
      sheet.querySelector("#sn-cancel").addEventListener("click", close);
      sheet.querySelectorAll(".note-color-btn").forEach(function(b){
        b.addEventListener("click", function(){
          selectedColor = b.getAttribute("data-color") || "yellow";
          sheet.querySelectorAll(".note-color-btn").forEach(function(x){
            x.classList.toggle("active", x === b);
          });
        });
      });
      sheet.querySelector("#sn-save").addEventListener("click", function(){
        var drv = window.__digitalTextDrive;
        var now = Date.now();
        var list = Array.isArray(book.notes) ? book.notes.slice() : [];
        var noteObj = {
          id: isEdit ? target.id : ("n_" + now + "_" + Math.random().toString(36).slice(2, 8)),
          page: target.page,
          x: Math.round(Math.min(0.97, Math.max(0.03, Number(target.x) || 0.85)) * 1000) / 1000,
          y: Math.round(Math.min(0.97, Math.max(0.03, Number(target.y) || 0.12)) * 1000) / 1000,
          color: selectedColor,
          memo: (memoEl.value || "").trim().slice(0, 500),
          createdAt: isEdit && target.createdAt ? target.createdAt : now,
          updatedAt: now,
          deleted: false
        };
        var next = list.filter(function(x){ return x && x.id !== noteObj.id; });
        next.push(noteObj);
        if(drv && typeof drv.estimateNotesPayloadBytes === "function" && drv.MAX_NOTES_PAYLOAD_BYTES){
          if(drv.estimateNotesPayloadBytes(next) > drv.MAX_NOTES_PAYLOAD_BYTES){
            toast("この教材の付箋データ容量が上限に達しているため追加できません", 3200);
            return;
          }
        }
        close();
        persistBookNotes(book, next).then(function(res){
          if(!res || !res.pending){
            toast(isEdit ? "付箋を更新しました" : "付箋を貼りました", 2000);
          }
        });
      });
      var delBtn = sheet.querySelector("#sn-del");
      if(delBtn){
        delBtn.addEventListener("click", function(){
          var now = Date.now();
          var list = Array.isArray(book.notes) ? book.notes.slice() : [];
          var next = list.filter(function(x){ return x && x.id !== target.id; });
          next.push({ id: target.id, deleted: true, updatedAt: now });
          close();
          persistBookNotes(book, next).then(function(){
            toast("付箋を削除しました", 2000);
          });
        });
      }
    });
  }

  function openNotesListModal(){
    if(!currentBook || !currentDoc) return;
    var book = currentBook;
    var active = getActiveNotesForBook(book);
    var drv = window.__digitalTextDrive;
    var synced = Boolean(drv && drv.getCurrentAuthUser && drv.getCurrentAuthUser());
    var body =
      '<h2>付箋一覧（' + active.length + '件）</h2>' +
      '<p class="note">' + (synced ? "Firebase ログイン中：付箋は全端末で自動同期されます。" : "オフライン／ローカル保存中（Drive 設定でログインすると全端末へ自動同期されます）") + '</p>' +
      '<button class="modal-btn primary block" id="nl-add-here">＋ 今のページ（p.' + pageAnchor + '）に付箋を追加</button>' +
      '<div class="note-list" id="nl-list">';
    if(!active.length){
      body += '<p class="note">まだ付箋がありません。上の「付箋」ボタンからページ上の好きな場所をタップしても貼れます。</p>';
    } else {
      for(var i = 0; i < active.length; i++){
        var n = active[i];
        body +=
          '<div class="note-list-item" data-note-id="' + escapeHtml(n.id) + '" data-page="' + n.page + '">' +
          '<span class="note-list-dot note-c-' + escapeHtml(n.color || "yellow") + '"></span>' +
          '<div class="note-list-body">' +
          '<div class="note-list-pg">p.' + n.page + '</div>' +
          '<div class="note-list-memo">' + escapeHtml(n.memo || "（しおり）") + '</div>' +
          '</div></div>';
      }
    }
    body += '</div><button class="modal-btn plain block" id="nl-close">閉じる</button>';

    showModal(body, function(sheet, close){
      sheet.querySelector("#nl-close").addEventListener("click", close);
      sheet.querySelector("#nl-add-here").addEventListener("click", function(){
        close();
        openStickyNoteModal({ page: pageAnchor, x: 0.88, y: 0.12, color: "yellow", memo: "" });
      });
      sheet.querySelector("#nl-list").addEventListener("click", function(ev){
        var row = ev.target && ev.target.closest ? ev.target.closest(".note-list-item") : null;
        if(!row) return;
        var p = Number(row.getAttribute("data-page"));
        flashNoteId = row.getAttribute("data-note-id");
        close();
        if(p >= 1){
          var alreadyShown = pageWrap.querySelector('.pg[data-page="' + p + '"]');
          if(alreadyShown){
            renderNotePins();
          } else {
            goTo(p);
          }
        }
      });
    });
  }
  var notesListBtn = $("notes-list-btn");
  if(notesListBtn) notesListBtn.addEventListener("click", openNotesListModal);

  var resizeTimer = null, lastRenderW = 0, lastRenderH = 0, pendingResize = false;
  function isViewerObscured(){
    return modalOpen || $("search-overlay").classList.contains("active") || $("toc-overlay").classList.contains("active");
  }
  function flushPendingResize(){
    if(!pendingResize || !currentDoc || isViewerObscured()) return;
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(applyResize, 150);
  }
  function applyResize(){
    if(!currentDoc) return;
    if(document.visibilityState === "hidden" || isViewerObscured()){ pendingResize = true; return; }
    var w = pageArea.clientWidth, h = pageArea.clientHeight;
    if(w <= 0 || h <= 0) return;
    pendingResize = false;
    if(w === lastRenderW && h === lastRenderH){ updateSpreadUi(); return; }
    updateSpreadUi();
    resetZoom();
    renderPages();
  }
  window.addEventListener("resize", function(){
    clearTimeout(resizeTimer);
    if(document.visibilityState === "hidden"){ pendingResize = true; return; }
    resizeTimer = setTimeout(applyResize, 150);
  });
  document.addEventListener("visibilitychange", function(){
    if(document.visibilityState === "visible" && pendingResize){
      clearTimeout(resizeTimer);
      resizeTimer = setTimeout(applyResize, 150);
    }
  });

  /* ---------- 目次(PDFに埋め込まれたアウトライン) ---------- */
  var outlinePromise = null;
  var tocOverlay = $("toc-overlay"), tocList = $("toc-list"), tocStatus = $("toc-status");

  // アウトラインを {title, page, children, depth} の木にする。page は1始まり(移動先がなければ null)
  function loadOutline(){
    if(outlinePromise) return outlinePromise;
    var doc = currentDoc;
    outlinePromise = doc.getOutline().then(function(items){
      var nodes = [];
      function resolvePage(dest){
        var p = typeof dest === "string" ? doc.getDestination(dest) : Promise.resolve(dest);
        return p.then(function(d){
          if(!Array.isArray(d) || d[0] == null) return null;
          if(typeof d[0] === "number") return d[0] + 1;
          return doc.getPageIndex(d[0]).then(function(i){ return i + 1; });
        }).catch(function(){ return null; });
      }
      function build(list, depth){
        return Promise.all((list || []).map(function(it){
          return Promise.all([it.dest ? resolvePage(it.dest) : Promise.resolve(null), build(it.items, depth + 1)])
            .then(function(r){
              var n = {title: (it.title || "").trim() || "(無題)", page: r[0], children: r[1], depth: depth};
              return n;
            });
        }));
      }
      return build(items, 0).then(function(tree){
        (function walk(list, parent){
          list.forEach(function(n){ n.parent = parent; n.idx = nodes.length; nodes.push(n); walk(n.children, n); });
        })(tree, null);
        return {tree: tree, nodes: nodes};
      });
    }).catch(function(err){
      console.error(err);
      outlinePromise = null;
      throw err;
    });
    return outlinePromise;
  }

  // 今の位置: 表示中の最後のページ以前で始まる項目のうち、いちばん後ろのもの
  function currentTocNode(nodes){
    var last = pagesShown(pageAnchor, currentDoc.numPages).slice(-1)[0];
    var best = null;
    nodes.forEach(function(n){
      if(n.page != null && n.page <= last && (!best || n.page >= best.page)) best = n;
    });
    return best;
  }

  var tocSeq = 0;
  $("toc-btn").addEventListener("click", function(){
    if(!currentDoc) return;
    var doc = currentDoc, myToc = ++tocSeq;
    var wasActive = tocOverlay.classList.contains("active");
    tocOverlay.classList.add("active");
    if(!wasActive) pushUi("toc");
    tocList.innerHTML = "";
    tocStatus.textContent = "読み込み中…";
    loadOutline().then(function(o){
      if(myToc !== tocSeq || currentDoc !== doc || !tocOverlay.classList.contains("active")) return;
      if(o.nodes.length === 0){ tocStatus.textContent = "このPDFにはアウトラインがありません"; return; }
      tocStatus.textContent = "";
      renderToc(o);
    }).catch(function(){
      if(myToc !== tocSeq || currentDoc !== doc || !tocOverlay.classList.contains("active")) return;
      tocStatus.textContent = "アウトラインを読み込めませんでした";
    });
  });
  $("toc-close").addEventListener("click", uiBack);

  function renderToc(o){
    tocList.innerHTML = "";
    var cur = currentTocNode(o.nodes);
    // 最初は2階層目まで開き、今の位置の上の階層も開いておく
    var open = {};
    o.nodes.forEach(function(n){ if(n.depth < 1) open[n.idx] = true; });
    for(var p = cur && cur.parent; p; p = p.parent) open[p.idx] = true;

    var frag = document.createDocumentFragment();
    var curEl = null;
    (function add(list, container){
      list.forEach(function(n){
        var li = document.createElement("li");
        var row = document.createElement("div");
        row.className = "toc-row" + (n === cur ? " cur" : "") + (n.page == null ? " nolink" : "");
        row.style.paddingLeft = (4 + n.depth * 18) + "px";
        var tog = document.createElement("button");
        tog.className = "toc-tog";
        var title = document.createElement("span");
        title.className = "toc-title";
        title.textContent = n.title;
        var pg = document.createElement("span");
        pg.className = "toc-pg";
        pg.textContent = n.page != null ? n.page : "";
        row.appendChild(tog); row.appendChild(title); row.appendChild(pg);
        li.appendChild(row);
        if(n.children.length){
          var sub = document.createElement("ul");
          sub.hidden = !open[n.idx];
          tog.textContent = sub.hidden ? "▸" : "▾";
          tog.addEventListener("click", function(e){
            e.stopPropagation();
            sub.hidden = !sub.hidden;
            tog.textContent = sub.hidden ? "▸" : "▾";
          });
          add(n.children, sub);
          li.appendChild(sub);
        } else {
          tog.disabled = true;
        }
        if(n.page != null){
          row.addEventListener("click", function(){
            uiBack();
            setUiHidden(false);
            goTo(n.page);
          });
        }
        if(n === cur) curEl = row;
        container.appendChild(li);
      });
    })(o.tree, frag);
    tocList.appendChild(frag);
    if(curEl) curEl.scrollIntoView({block: "center"});
  }

  /* ---------- 検索 ---------- */
  var searchOverlay = $("search-overlay"), searchInput = $("search-input");
  var searchStatus = $("search-status"), searchResults = $("search-results");

  $("search-btn").addEventListener("click", function(){
    var wasActive = searchOverlay.classList.contains("active");
    searchOverlay.classList.add("active");
    if(!wasActive) pushUi("search");
    searchStatus.textContent = "";
    setTimeout(function(){ searchInput.focus(); searchInput.select(); }, 50);
    if(!currentIndex && currentDoc) ensureIndex().catch(function(){});
  });
  $("search-close").addEventListener("click", uiBack);
  function closeSearchOverlay(){ searchOverlay.classList.remove("active"); searchInput.blur(); flushPendingResize(); }

  function ensureIndex(){
    if(currentIndex) return Promise.resolve(currentIndex);
    if(indexPromise) return indexPromise;
    var doc = currentDoc, book = currentBook;
    if(!doc) return Promise.reject(new Error("no doc"));
    var pages = [], i = 1;
    function step(){
      if(currentDoc !== doc) throw new Error("closed");
      if(i > doc.numPages){
        return tx(["books","texts"], "readwrite", function(t){
          var req = t.objectStore("books").get(book.id);
          req.onsuccess = function(){
            if(req.result) t.objectStore("texts").put({id: book.id, v: INDEX_VERSION, pages: pages});
          };
          return req;
        }).catch(function(e){ console.error(e); })
          .then(function(){
            if(currentDoc !== doc) throw new Error("closed");
            currentIndex = pages; searchStatus.textContent = ""; return pages;
          });
      }
      searchStatus.textContent = "検索用の索引を作成中… " + i + " / " + doc.numPages + "(初回のみ)";
      return doc.getPage(i).then(function(page){
        return page.getTextContent();
      }).then(function(content){
        pages.push(buildNorm(content.items, false).text);
        i++;
        return step();
      });
    }
    indexPromise = step().catch(function(err){
      indexPromise = null;
      throw err;
    });
    return indexPromise;
  }

  var searchTimer = null;
  searchInput.addEventListener("input", function(){
    clearTimeout(searchTimer);
    searchTimer = setTimeout(function(){ runSearch(searchInput.value); }, 250);
  });
  searchInput.addEventListener("keydown", function(e){
    // 日本語入力の変換を確定する Enter では、検索も、欄から抜けることもしない(0.10.4)。
    // Safari は isComposing を正しく返さないことがあるので、変換中の keyCode 229 も見る(Modern Web Guidance「ime-safe-enter-submit」)
    if(e.key === "Enter" && !(e.isComposing || e.keyCode === 229)){ clearTimeout(searchTimer); runSearch(searchInput.value); searchInput.blur(); }
  });

  function runSearch(raw){
    var q = normStr(raw);
    if(!q){ searchResults.innerHTML = ""; if(currentIndex) searchStatus.textContent = ""; return; }
    var doc = currentDoc;
    ensureIndex().then(function(pages){
      if(currentDoc !== doc || normStr(searchInput.value) !== q) return;   // 本が変わった／打ち直された
      var found = [];
      for(var i=0;i<pages.length && found.length < MAX_HITS;i++){
        var cur = pages[i], next = pages[i+1] || "";
        // 次のページの先頭を足して、ページをまたぐ語も拾う
        var hay = cur + next.slice(0, q.length - 1);
        var ctx = cur + next.slice(0, Math.max(40, q.length + 30));
        var ps = findAll(hay, q, cur.length);
        for(var j=0;j<ps.length && found.length < MAX_HITS;j++){
          var pos = ps[j];
          var s = Math.max(0, pos - 18);
          var e = Math.min(ctx.length, pos + q.length + 30);
          found.push({
            page: i + 1, pos: pos,
            snippet: (s > 0 ? "…" : "") + escapeHtml(ctx.slice(s, pos)) +
              "<b>" + escapeHtml(ctx.slice(pos, pos + q.length)) + "</b>" +
              escapeHtml(ctx.slice(pos + q.length, e)) + (e < ctx.length ? "…" : "")
          });
        }
      }
      showResults(q, found);
    }).catch(function(err){
      if(err && err.message === "closed") return;
      console.error(err);
      searchStatus.textContent = "索引を作れませんでした";
    });
  }

  function showResults(q, found){
    searchResults.innerHTML = "";
    if(found.length === 0){
      searchStatus.textContent = "「" + searchInput.value.trim() + "」に一致する結果はありません";
      return;
    }
    searchStatus.textContent = (found.length >= MAX_HITS ? MAX_HITS + "件以上" : found.length + "件") + "ヒットしました";
    var frag = document.createDocumentFragment();
    found.forEach(function(h, idx){
      var li = document.createElement("li");
      li.innerHTML = '<div class="snip">' + h.snippet + '</div><div class="pg-no">' + h.page + ' ページ</div>';
      li.addEventListener("click", function(){
        activeQuery = q; activeLabel = searchInput.value.trim(); hits = found; hitCursor = idx;
        updateHitBar();
        uiBack();
        setUiHidden(false);
        goTo(h.page);
      });
      frag.appendChild(li);
    });
    searchResults.appendChild(frag);
  }

  function updateHitBar(){
    var on = !!activeQuery && hits.length > 0;
    $("hit-bar").classList.toggle("active", on);
    if(!on) return;
    $("hit-q").textContent = "「" + activeLabel + "」";
    $("hit-count").textContent = (hitCursor + 1) + " / " + hits.length;
    $("hit-prev").disabled = hitCursor <= 0;
    $("hit-next").disabled = hitCursor >= hits.length - 1;
  }
  function clearHits(){
    activeQuery = ""; hits = []; hitCursor = -1;
    updateHitBar();
  }
  $("hit-prev").addEventListener("click", function(){
    if(hitCursor > 0){ hitCursor--; updateHitBar(); goTo(hits[hitCursor].page); }
  });
  $("hit-next").addEventListener("click", function(){
    if(hitCursor < hits.length - 1){ hitCursor++; updateHitBar(); goTo(hits[hitCursor].page); }
  });
  $("hit-clear").addEventListener("click", function(){
    clearHits();
    pageWrap.querySelectorAll(".hl-layer").forEach(function(l){ l.innerHTML = ""; });
  });

  /* ---------- ページ上のハイライト ---------- */
  function drawHighlights(page, pageNo, viewport, layer, seq){
    var q = activeQuery;
    page.getTextContent().then(function(content){
      if(seq !== renderSeq || q !== activeQuery) return;
      var nm = buildNorm(content.items, true);
      var cur = nm.text, map = nm.map;
      var idx = currentIndex || [];
      var k = q.length - 1;
      // 前後のページの端を足して、ページをまたぐ語のこちら側も塗る
      var prevTail = k > 0 ? (idx[pageNo - 2] || "").slice(-k) : "";
      var nextHead = k > 0 ? (idx[pageNo] || "").slice(0, k) : "";
      var hay = prevTail + cur + nextHead;
      var off = prevTail.length;
      var curHit = hits[hitCursor];
      var sameAsIndex = idx[pageNo - 1] === cur;
      var ps = findAll(hay, q, hay.length);
      var frag = document.createDocumentFragment();
      ps.forEach(function(p0){
        var a = Math.max(p0, off) - off;
        var b = Math.min(p0 + q.length, off + cur.length) - off;
        if(a >= b) return;
        var isCur = !!curHit && sameAsIndex && curHit.page === pageNo && curHit.pos === p0 - off;
        rectsFor(content.items, map, a, b, viewport).forEach(function(r){
          var el = document.createElement("i");
          if(isCur) el.className = "cur";
          el.style.left = r[0] + "px"; el.style.top = r[1] + "px";
          el.style.width = r[2] + "px"; el.style.height = r[3] + "px";
          frag.appendChild(el);
        });
      });
      layer.appendChild(frag);
    }).catch(function(err){ console.error(err); });
  }

  // 整えた文字列の [a, b) を、元の文字のかたまりごとの長方形に直す
  function rectsFor(items, map, a, b, viewport){
    var rects = [], j = a;
    while(j < b){
      var item = map[j*3], s = map[j*3+1], e = s + map[j*3+2];
      var j2 = j + 1;
      while(j2 < b && map[j2*3] === item){
        e = map[j2*3+1] + map[j2*3+2];
        j2++;
      }
      var r = itemRect(items[item], s, e, viewport);
      if(r) rects.push(r);
      j = j2;
    }
    return rects;
  }
  function itemRect(item, s, e, viewport){
    var t = item.transform, len = item.str.length || 1;
    var fontH = Math.hypot(t[2], t[3]) || item.height || 10;
    var x1, x2, y1, y2;
    if(Math.abs(t[1]) < 1e-3 && Math.abs(t[2]) < 1e-3){
      // 横書き: 文字幅は均等とみなして按分する
      x1 = t[4] + item.width * (s / len);
      x2 = t[4] + item.width * (e / len);
      y1 = t[5] - fontH * 0.22;
      y2 = t[5] + fontH * 0.88;
    } else {
      // 回転・縦書きは、かたまり全体を囲う
      x1 = t[4]; x2 = t[4] + Math.max(item.width, fontH);
      y1 = t[5] - Math.max(item.height, fontH); y2 = t[5] + fontH;
    }
    var v = viewport.convertToViewportRectangle([x1, y1, x2, y2]);
    var L = Math.min(v[0], v[2]), T = Math.min(v[1], v[3]);
    return [L, T, Math.abs(v[2] - v[0]), Math.abs(v[3] - v[1])];
  }

  /* ---------- 設定・バックアップ ---------- */
  $("settings-btn").addEventListener("click", openSettings);
  var importInput = $("import-input");

  function openSettings(){
    var est = (navigator.storage && navigator.storage.estimate) ? navigator.storage.estimate().catch(function(){ return null; }) : Promise.resolve(null);
    var per = (navigator.storage && navigator.storage.persisted) ? navigator.storage.persisted().catch(function(){ return null; }) : Promise.resolve(null);
    Promise.all([est, per, dbAll("books")]).then(function(r){
      var e = r[0], p = r[1], books = r[2];
      var total = books.reduce(function(s, b){ return s + (b.size || 0); }, 0);
      var offline = !!(navigator.serviceWorker && navigator.serviceWorker.controller);
      showModal(
        '<h2>設定</h2>' +
        '<table class="info-table">' +
        '<tr><td>本棚</td><td>' + books.length + '冊・PDF ' + fmtMB(total) + '</td></tr>' +
        (e ? '<tr><td>保存容量(使用/上限の目安)</td><td>' + fmtMB(e.usage || 0) + ' / ' + fmtMB(e.quota || 0) + '</td></tr>' : '') +
        '<tr><td>データの保護</td><td>' + (p === true ? '有効' : p === false ? '無効(容量不足のとき消される可能性)' : '不明') + '</td></tr>' +
        '<tr><td>オフライン</td><td>' + (offline ? '準備完了' : '未準備') + '</td></tr>' +
        '</table>' +
        '<button class="modal-btn primary block" id="ms-drive">Google Drive 自動同期の設定</button>' +
        '<button class="modal-btn plain block" id="ms-export">バックアップを書き出す</button>' +
        '<button class="modal-btn plain block" id="ms-import">バックアップを読み込む</button>' +
        '<p class="note">バックアップに入るのは、書名・表示名・科目・タグ・付箋・最後に読んだページ・表示の設定だけです。PDFは入りません。機種変更のときは、新しい端末でPDFを追加し、このファイルを読み込んでください(順番はどちらが先でもかまいません)。</p>' +
        '<button class="modal-btn plain" id="ms-close" style="width:100%;">閉じる</button>' +
        '<div class="about"><div class="about-name">DIGITALテキスト</div>' +
        '<div>バージョン ' + APP_VERSION + '</div>' +
        '<div>© 2026 taichi-tools</div></div>',
        function(sheet, close){
          sheet.querySelector("#ms-close").addEventListener("click", close);
          sheet.querySelector("#ms-drive").addEventListener("click", function(){ close(); openDriveSettingsModal(); });
          sheet.querySelector("#ms-export").addEventListener("click", function(){ exportBackup(); });
          sheet.querySelector("#ms-import").addEventListener("click", function(){ close(); importInput.click(); });
        }
      );
    }).catch(dbFail);
  }

  function prepareBackupBook(b){
    var out = {
      fingerprint: b.fingerprint, title: b.title,
      lastPage: b.lastPage, numPages: b.numPages, size: b.size
    };
    if(typeof b.displayName === "string" && b.displayName.trim()) out.displayName = b.displayName.trim();
    if(typeof b.subject === "string" && b.subject.trim()) out.subject = b.subject.trim();
    var tags = normalizeTags(b.tags);
    if(tags.length) out.tags = tags;
    if(Array.isArray(b.notes) && b.notes.length) out.notes = b.notes;
    return out;
  }
  function applyBackupFields(target, src){
    if(!src || typeof src !== "object") return target;
    if(typeof src.title === "string" && src.title.trim()) target.title = src.title;
    if(typeof src.lastPage === "number" && isFinite(src.lastPage) && src.lastPage >= 1){
      var lp = Math.floor(src.lastPage);
      target.lastPage = target.numPages ? Math.min(lp, target.numPages) : lp;
    }
    if(typeof src.displayName === "string"){
      var dn = src.displayName.trim();
      if(dn) target.displayName = dn;
      else delete target.displayName;
    }
    if(typeof src.subject === "string"){
      var sub = src.subject.trim();
      if(sub && sub !== "__new__") target.subject = sub;
      else if(!sub) delete target.subject;
    }
    if(Array.isArray(src.tags)){
      var tags = normalizeTags(src.tags.filter(function(t){ return typeof t === "string"; }));
      if(tags.length) target.tags = tags;
      else delete target.tags;
    }
    if(Array.isArray(src.notes) && src.notes.length){
      var drv = window.__digitalTextDrive;
      var curNotes = Array.isArray(target.notes) ? target.notes : [];
      var prevSig = (drv && typeof drv.notesSignature === "function") ? drv.notesSignature(curNotes) : "";
      var cleanIncoming = src.notes.filter(function(n){ return n && typeof n === "object" && typeof n.id === "string" && n.id.trim(); });
      if(drv && typeof drv.normalizeStickyNote === "function"){
        cleanIncoming = cleanIncoming.map(function(n){ return drv.normalizeStickyNote(n); }).filter(Boolean);
      }
      var mergedNotes = (drv && typeof drv.mergeStickyNotes === "function")
        ? drv.mergeStickyNotes(curNotes, cleanIncoming)
        : curNotes.concat(cleanIncoming);
      target.notes = mergedNotes;
      var nextSig = (drv && typeof drv.notesSignature === "function") ? drv.notesSignature(mergedNotes) : "";
      if(!prevSig || nextSig !== prevSig){
        target.notesPendingSync = true;
      }
    }
    return target;
  }

  function exportBackup(){
    Promise.all([dbAll("books"), dbGet("kv", "pending")]).then(function(r){
      var books = r[0].map(prepareBackupBook);
      // まだPDFを入れていない本の情報も引き継ぐ
      var pend = (r[1] && r[1].items) || [];
      pend.forEach(function(x){
        if(!books.some(function(b){ return b.fingerprint === x.fingerprint; })) books.push(prepareBackupBook(x));
      });
      var data = {
        app: "bunko", format: 1, exportedAt: new Date().toISOString(),
        settings: {theme: lsGet("bunko-theme", "system"), spread: spreadMode, spreadCover: spreadCover},
        books: books
      };
      saveTextFile("bunko-backup-" + today() + ".json", JSON.stringify(data, null, 1));
    }).catch(dbFail);
  }

  function saveTextFile(name, text){
    var blob = new Blob([text], {type: "application/json"});
    var isIOS = /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
    var file = null;
    try{ file = new File([blob], name, {type: "application/json"}); }catch(e){}
    if(isIOS && file && navigator.canShare && navigator.canShare({files: [file]})){
      navigator.share({files: [file]}).catch(function(err){
        if(err && err.name !== "AbortError") download();
      });
      return;
    }
    download();
    function download(){
      var a = document.createElement("a");
      a.href = URL.createObjectURL(blob);
      a.download = name;
      document.body.appendChild(a);
      a.click();
      setTimeout(function(){ URL.revokeObjectURL(a.href); a.remove(); }, 5000);
      toast("書き出しました");
    }
  }

  importInput.addEventListener("change", function(){
    var f = importInput.files && importInput.files[0];
    importInput.value = "";
    if(!f) return;
    f.text().then(function(text){
      var data = JSON.parse(text);
      if(!data || data.app !== "bunko" || !Array.isArray(data.books)) throw new Error("format");
      return importBackup(data);
    }).catch(function(err){
      console.error(err);
      toast("このファイルは読み込めません", 3500);
    });
  });

  var VALID_THEMES = {system: true, light: true, dark: true};
  function importBackup(data){
    if(data.settings && typeof data.settings === "object"){
      if(typeof data.settings.theme === "string" && VALID_THEMES[data.settings.theme]){
        lsSet("bunko-theme", data.settings.theme); applyTheme(data.settings.theme);
      }
      if(data.settings.spread === true || data.settings.spread === "spread") spreadMode = "spread";
      else if(data.settings.spread === false || data.settings.spread === "single") spreadMode = "single";
      else if(data.settings.spread === "auto") spreadMode = "auto";
      lsSet("bunko-spread", spreadMode);
      if(typeof data.settings.spreadCover === "boolean"){
        spreadCover = data.settings.spreadCover;
        lsSet("bunko-spread-cover", spreadCover ? "1" : "0");
      }
      updateSpreadUi();
    }
    return Promise.all([dbAll("books"), dbGet("kv", "pending")]).then(function(r){
      var local = r[0];
      var pend = (r[1] && Array.isArray(r[1].items)) ? r[1].items : [];
      var applied = 0, waiting = 0, puts = [];
      data.books.forEach(function(x){
        if(!x || typeof x !== "object" || typeof x.fingerprint !== "string" || !x.fingerprint.trim()) return;
        var fp = x.fingerprint;
        var m = local.filter(function(b){ return b.fingerprint === fp; })[0];
        if(m){
          applyBackupFields(m, x);
          if(!m.numPages) m.lastPage = 1;
          puts.push(m);
          applied++;
        } else {
          pend = pend.filter(function(p){ return p && p.fingerprint !== fp; });
          var np = (typeof x.numPages === "number" && isFinite(x.numPages) && x.numPages > 0) ? Math.floor(x.numPages) : undefined;
          var sz = (typeof x.size === "number" && isFinite(x.size) && x.size >= 0) ? x.size : undefined;
          pend.push(applyBackupFields({fingerprint: fp, numPages: np, size: sz}, x));
          waiting++;
        }
      });
      return tx(["books","kv"], "readwrite", function(t){
        puts.forEach(function(m){ t.objectStore("books").put(m); });
        t.objectStore("kv").put({id: "pending", items: pend});
      }).then(function(){
        renderShelf().catch(dbFail);
        var msg = applied + "冊に反映しました";
        if(waiting) msg += "／" + waiting + "冊は、PDFを追加したときに反映します";
        toast(msg, 4500);
      });
    });
  }

  /* ---------- 起動 ---------- */
  /* 更新のお知らせ
     新しい版は裏で受け取る。受け取り終えたら画面の下に知らせて、タップでその場で切り替える
     (以前は「2回開き直す」必要があり、分かりにくかった。2026-09-28 のレビューで指摘)。
     アプリに戻ってきたときにも、新しい版がないか確かめる。 */
  var swReg = null;
  function showUpdateBar(){
    if($("update-bar")) return;
    var bar = document.createElement("div");
    bar.id = "update-bar";
    bar.innerHTML = '<span>新しいバージョンがあります</span><button class="update-go">更新</button><button class="update-x" aria-label="閉じる">×</button>';
    bar.querySelector(".update-go").addEventListener("click", function(){
      // 読んでいた本は、読み込み直したあとに開き直す
      var done = Promise.resolve();
      if(currentBook){
        currentBook.lastPage = pageAnchor;
        try{ sessionStorage.setItem("bunko-reopen", currentBook.id); }catch(e){}
        done = dbPut("books", currentBook).catch(function(){});
      }
      done.then(function(){ location.reload(); });
    });
    bar.querySelector(".update-x").addEventListener("click", function(){ bar.remove(); });
    document.body.appendChild(bar);
  }
  if("serviceWorker" in navigator && location.protocol !== "file:"){
    var hadController = !!navigator.serviceWorker.controller;
    navigator.serviceWorker.register("sw.js").then(function(reg){ swReg = reg; reg.update().catch(function(){}); }).catch(function(err){ console.error(err); });
    // 新しい版が働き始めた(初めて開いたときは除く)
    navigator.serviceWorker.addEventListener("controllerchange", function(){
      if(hadController) showUpdateBar();
      hadController = true;
    });
    document.addEventListener("visibilitychange", function(){
      if(document.visibilityState === "visible" && swReg) swReg.update().catch(function(){});
    });
  }
  // Android の共有メニューから受け取ったPDFを取り出す(sw.js が入れ物「share-inbox」に置き、?share=件数 で開き直す)
  function takeShared(){
    var m = /[?&]share=(\d+)/.exec(location.search);
    if(m){
      try{ window.history.replaceState(null, "", location.pathname); }catch(e){}
      if(m[1] === "0") toast("共有されたPDFを受け取れませんでした", 3500);
    }
    if(!window.caches) return Promise.resolve([]);
    return caches.has("share-inbox").then(function(exists){
      if(!exists) return [];
      return caches.open("share-inbox").then(function(c){
      return c.keys().then(function(keys){
        if(!keys.length) return [];
        keys.sort(function(a, b){ return a.url < b.url ? -1 : (a.url > b.url ? 1 : 0); });
        return Promise.all(keys.map(function(k){
          return c.match(k).then(function(r){
            if(!r) return null;
            return r.blob().then(function(b){
              var rawName = r.headers.get("X-Name") || "shared.pdf";
              var name = "shared.pdf";
              try{ name = decodeURIComponent(rawName); }catch(e){ name = rawName; }
              return {key: k, file: new File([b], name, {type: "application/pdf"})};
            });
          }).catch(function(err){ console.error(err); return null; });
        })).then(function(items){ return items.filter(Boolean); });
      });
      });
    }).catch(function(err){ console.error(err); return []; });
  }
  renderShelf().catch(dbFail).then(function(){
    return takeShared();
  }).then(function(shared){
    if(shared.length){
      // 取り込めたエントリだけを個別削除する(失敗分や並行共有分は失わない)
      addFiles(shared, true, function(entry){
        if(!entry || !entry.key || !window.caches) return;
        return caches.open("share-inbox").then(function(c){ return c.delete(entry.key); }).catch(function(){});
      });
      return;
    }
    var dlParams = new URLSearchParams(location.search);
    var dlDoc = (dlParams.get("doc") || "").trim();
    var dlPageRaw = Number(dlParams.get("page"));
    var dlPage = (Number.isInteger(dlPageRaw) && dlPageRaw >= 1) ? dlPageRaw : null;
    if(dlDoc){
      return dbAll("books").then(function(books){
        var target = books.filter(function(b){ return b.driveFileId === dlDoc || b.id === dlDoc; })[0];
        if(target){
          try{
            var cleanUrl = new URL(location.href);
            cleanUrl.searchParams.delete("doc");
            cleanUrl.searchParams.delete("page");
            var qs = cleanUrl.searchParams.toString();
            history.replaceState(history.state, "", cleanUrl.pathname + (qs ? "?" + qs : "") + cleanUrl.hash);
          }catch(e){}
          if(dlPage && dlPage <= (target.numPages || dlPage)){
            target.lastPage = dlPage;
            return tx("books", "readwrite", function(t){ t.objectStore("books").put(target); }).then(function(){ openBook(target.id); });
          }
          openBook(target.id);
        } else {
          toast("指定された教材が端末にありません。Drive 同期を実行してください。", 4000);
        }
      });
    }
    var reopen = null;
    try{ reopen = sessionStorage.getItem("bunko-reopen"); sessionStorage.removeItem("bunko-reopen"); }catch(e){}
    if(reopen) openBook(reopen);
  }).catch(dbFail);

  // テスト用に内部の関数を出しておく(画面の動作には使わない)
  window.__bunko = {
    normStr: normStr, buildNorm: buildNorm, findAll: findAll,
    yearOf: yearOf, computeHiddenYear: computeHiddenYear, displayTitle: displayTitle, bookDisplayTitle: bookDisplayTitle,
    subjectOf: subjectOf, bookSubject: bookSubject, collectCustomSubjects: collectCustomSubjects, orderedSubjects: orderedSubjects,
    normalizeTag: normalizeTag, normalizeTags: normalizeTags, collectTags: collectTags, filterBooksByTags: filterBooksByTags,
    prepareBackupBook: prepareBackupBook, applyBackupFields: applyBackupFields
  };
})();
