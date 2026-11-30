/* =====================================================================
 *  hbcloud.js  航空隊 送受信モジュール（Firebase Realtime Database・REST）
 *  ブリーフィングアプリ・ナビアプリ（rescue-nav）共通。ライブラリ不要。
 *
 *  ・ログイン：隊員1人1アカウント（メールアドレス＋パスワード）。
 *    データベースの members/{UID} に名前が登録されたアカウントだけが使える。
 *  ・送信：hb/msgs に「最新の1件だけ」を置く（送信のたびに前の送信は消える）。
 *  ・有効時間：送信ボタンを押してから ttlMin 分（既定60分）。過ぎた送信は
 *    受け取った端末・送った端末のどれかが削除し、受信の案内も出さない。
 *  ・受信確認：受け取った端末は hb/msgs/{id}/acks に「受信・反映・あとで」を書き込む。
 *    送った端末はそれを見て、ナビアプリが受信・反映したかを表示し、受信がなければ警報を出す。
 *  ・オンライン表示：受け取る端末は1分ごとに hb/online に「開いている」ことを書き込む。
 *  仕様は「Firebase送受信仕様（hbc1）」を参照。
 * ===================================================================== */
(function () {
  "use strict";
  if (window.HBCloud) return;

  const LS = "hbCloud.";
  const K_AUTH = LS + "auth.v1", K_DEV = LS + "device.v1", K_SENT = LS + "sent.v1", K_SEEN = LS + "seen.v1", K_TRACK = LS + "track.v1";
  const lsGet = (k, d) => { try { const v = localStorage.getItem(k); return v ? JSON.parse(v) : d; } catch (e) { return d; } };
  const lsSet = (k, v) => { try { if (v === null || v === undefined) localStorage.removeItem(k); else localStorage.setItem(k, JSON.stringify(v)); } catch (e) { /* 保存不可 */ } };
  const esc = (s) => String(s === null || s === undefined ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const p2 = (n) => (n < 10 ? "0" : "") + n;
  const hm = (ms) => { const d = new Date(ms); return p2(d.getHours()) + ":" + p2(d.getMinutes()); };
  const hms = (ms) => { const d = new Date(ms); return hm(ms) + ":" + p2(d.getSeconds()); };
  const SV = { ".sv": "timestamp" };   // サーバー時刻

  let C = null;                  // 設定
  let A = lsGet(K_AUTH, null);   // { uid, email, refresh, name }
  let tok = null, tokExp = 0, refreshing = null;
  let offset = 0;                // サーバー時刻 − この端末の時刻（ms）
  let msgs = {};                 // hb/msgs の内容
  let conn = { ok: 0, err: "", errAt: 0 };
  const listeners = [];
  const now = () => Date.now() + offset;
  const expAt = (m) => m.sentAt + (+m.ttlMin || C.ttlMin) * 60000;

  /* ---------- 端末 ---------- */
  function device() {
    let d = lsGet(K_DEV, null);
    if (!d || !d.id) { d = { id: Math.random().toString(36).slice(2, 8), label: "" }; lsSet(K_DEV, d); }
    return d;
  }
  const devLabel = () => device().label || (C && C.defaultDevice) || "";
  const myKey = () => C.app + "_" + A.uid + "_" + device().id;

  /* ---------- 通知（アプリのトーストがあれば使う） ---------- */
  function notice(t, isErr) {
    if (C && C.onNotice) { try { C.onNotice(t, isErr); return; } catch (e) { /* 下へ */ } }
    let el = document.getElementById("hbcNotice");
    if (!el) { el = document.createElement("div"); el.id = "hbcNotice"; el.className = "hbc-notice"; document.body.appendChild(el); }
    el.textContent = t; el.classList.toggle("err", !!isErr); el.classList.add("show");
    clearTimeout(notice.t); notice.t = setTimeout(() => el.classList.remove("show"), 3500);
  }

  /* ---------- ログイン ---------- */
  const AUTH_MSG = {
    INVALID_LOGIN_CREDENTIALS: "メールアドレスかパスワードが違います", EMAIL_NOT_FOUND: "メールアドレスかパスワードが違います",
    INVALID_PASSWORD: "メールアドレスかパスワードが違います", INVALID_EMAIL: "メールアドレスの形が正しくありません",
    USER_DISABLED: "このアカウントは停止されています", TOO_MANY_ATTEMPTS_TRY_LATER: "失敗が続いたため一時的にログインできません。しばらく待ってください",
    MISSING_PASSWORD: "パスワードを入力してください"
  };
  async function jpost(url, body, form) {
    const r = await fetch(url, {
      method: "POST", cache: "no-store",
      headers: { "Content-Type": form ? "application/x-www-form-urlencoded" : "application/json" },
      body: form ? body : JSON.stringify(body)
    });
    const j = await r.json().catch(() => ({}));
    return { r, j };
  }
  async function signIn(email, pw) {
    let res;
    try { res = await jpost((C.authUrl || "https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=") + encodeURIComponent(C.apiKey), { email, password: pw, returnSecureToken: true }); }
    catch (e) { throw new Error("通信できません（インターネット接続を確認してください）"); }
    const { r, j } = res;
    if (!r.ok) { const code = ((j.error && j.error.message) || "").split(" ")[0]; throw new Error(AUTH_MSG[code] || "ログインできません（" + (code || r.status) + "）"); }
    A = { uid: j.localId, email: j.email || email, refresh: j.refreshToken, name: "" };
    tok = j.idToken; tokExp = Date.now() + (+j.expiresIn || 3600) * 1000;
    try { await loadMember(); }
    catch (e) { A = null; tok = null; throw e; }
    lsSet(K_AUTH, A);
    started = false; start();
    emit();
  }
  function signOut(expired) {
    if (A && tok) { const k = myKey(); db("DELETE", "hb/online/" + k).catch(() => {}); }
    A = null; tok = null; tokExp = 0; lsSet(K_AUTH, null);
    stopWatch(); msgs = {}; hideBanner();
    if (expired) notice("ログインの有効期限が切れました。📡 からもう一度ログインしてください" + (typeof expired === "string" ? "（" + expired + "）" : ""), true);
    emit();
  }
  async function token() {
    if (!A) throw new Error("ログインしていません");
    if (tok && Date.now() < tokExp - 300000) return tok;
    if (!refreshing) refreshing = (async () => {
      let res;
      try { res = await jpost((C.tokenUrl || "https://securetoken.googleapis.com/v1/token?key=") + encodeURIComponent(C.apiKey), "grant_type=refresh_token&refresh_token=" + encodeURIComponent(A.refresh), true); }
      catch (e) { throw new Error("通信できません"); }
      const { r, j } = res;
      if (!r.ok) {
        const code = ((j.error && j.error.message) || "").split(" ")[0];
        // ログインし直しが必要なときだけログアウトする（それ以外はログインを残して原因を表示）
        if (["TOKEN_EXPIRED", "INVALID_REFRESH_TOKEN", "USER_DISABLED", "USER_NOT_FOUND", "INVALID_GRANT_TYPE", "MISSING_REFRESH_TOKEN"].indexOf(code) >= 0) {
          signOut(code); throw new Error("ログインの有効期限が切れました（" + code + "）");
        }
        const e = new Error("ログインを確認できません（HTTP " + r.status + (code ? "・" + code : "") + "）");
        conn.err = e.message; conn.errAt = Date.now();
        if (!token.warned) { token.warned = 1; notice("📡 " + e.message + "。この表示を担当者に伝えてください", true); }
        throw e;
      }
      tok = j.id_token; tokExp = Date.now() + (+j.expires_in || 3600) * 1000;
      if (j.refresh_token && j.refresh_token !== A.refresh) { A.refresh = j.refresh_token; lsSet(K_AUTH, A); }
      return tok;
    })().finally(() => { refreshing = null; });
    return refreshing;
  }
  async function loadMember() {
    const m = await db("GET", "members/" + A.uid);
    if (m === null || m === undefined || m === false) {
      const e = new Error("このアカウントは隊員として登録されていません。管理者に次のUIDを伝えて登録してもらってください：" + A.uid);
      e.notMember = true; throw e;
    }
    A.name = typeof m === "string" ? m : (m && m.name) || A.email;
  }

  /* ---------- データベース（REST） ---------- */
  async function db(method, path, body, ms) {
    const ctrl = new AbortController(), tm = setTimeout(() => ctrl.abort(), ms || 10000);
    try {
      const t = await token();
      const url = C.databaseURL.replace(/\/+$/, "") + "/" + path + ".json?auth=" + encodeURIComponent(t);
      const r = await fetch(url, { method, cache: "no-store", signal: ctrl.signal, body: body === undefined ? undefined : JSON.stringify(body), keepalive: method === "DELETE" });
      const j = await r.json().catch(() => null);
      if (!r.ok) {
        const e = new Error(r.status === 401 || r.status === 403 ? "権限がありません（隊員の登録・データベースのルールを確認してください）" : "HTTP " + r.status + (j && j.error ? "：" + j.error : ""));
        e.status = r.status; throw e;
      }
      conn.ok = Date.now(); conn.err = "";
      return j;
    } catch (e) {
      if (e.name === "AbortError") e = new Error("通信がタイムアウトしました");
      else if (e instanceof TypeError) e = new Error("通信できません（インターネット接続を確認してください）");
      if (!e.status) { conn.err = e.message; conn.errAt = Date.now(); }
      throw e;
    } finally { clearTimeout(tm); }
  }

  /* ---------- 受信の監視（ストリーミング＋定期確認） ---------- */
  let es = null, esRetry = null, pollT = null, fastUntil = 0, started = false, purged = {};
  function emit() { const m = current(); listeners.forEach((f) => { try { f(m, msgs); } catch (e) { console.error(e); } }); }
  function current() {
    let best = null;
    Object.keys(msgs || {}).forEach((id) => {
      const m = msgs[id];
      if (m && typeof m.sentAt === "number" && now() < expAt(m) && (!best || m.sentAt > best.sentAt)) best = Object.assign({}, m, { id });
    });
    return best;
  }
  function purge() {   // 有効時間を過ぎた送信を削除する
    Object.keys(msgs || {}).forEach((id) => {
      const m = msgs[id];
      if (!m || typeof m.sentAt !== "number" || now() < expAt(m)) return;
      if (T && T.id === id) { T.sentAt = m.sentAt; lsSet(K_TRACK, T); }
      delete msgs[id];
      if (!purged[id]) { purged[id] = 1; db("DELETE", "hb/msgs/" + id).catch(() => { purged[id] = 0; }); }
    });
  }
  async function refresh() {
    if (!A) return;
    try { const j = await db("GET", "hb/msgs"); msgs = j && typeof j === "object" ? j : {}; purge(); resumeTrack(); }
    catch (e) { if (e.status === 401 || e.status === 403) { /* 登録が外された等 */ } }
    emit();
  }
  // この端末から送った有効な送信があり、受信確認を表示していなければ再開する（閉じて開き直したとき）
  function resumeTrack() {
    if (T || C.app !== "brief") return;
    const m = current(), f = m && m.from;
    if (!m || m.cancelAt || !f || f.uid !== A.uid || !f.devId || f.devId !== device().id) return;
    if (resumeTrack.done === m.id) return;
    resumeTrack.done = m.id;
    T = { id: m.id, at: m.sentAt - offset, online: [], payload: { sum: m.sum }, silenced: false, min: false, sentAt: m.sentAt };
    lsSet(K_TRACK, T);
    setTimeout(trackOn, 0);
  }
  let kickT = null;
  const kick = () => { conn.ok = Date.now(); clearTimeout(kickT); kickT = setTimeout(refresh, 120); };
  async function openES() {
    closeES();
    if (!A || typeof EventSource === "undefined" || C.noStream) return;
    let t; try { t = await token(); } catch (e) { esLater(15000); return; }
    try { es = new EventSource(C.databaseURL.replace(/\/+$/, "") + "/hb/msgs.json?auth=" + encodeURIComponent(t)); }
    catch (e) { es = null; return; }
    const me = es;
    es.addEventListener("put", kick); es.addEventListener("patch", kick);
    es.addEventListener("keep-alive", () => { conn.ok = Date.now(); });
    es.addEventListener("auth_revoked", () => { tok = null; esLater(500); });
    es.addEventListener("cancel", () => { closeES(); esLater(30000); });
    es.onerror = () => { if (me.readyState === 2) esLater(10000); };
    clearTimeout(openES.t); openES.t = setTimeout(openES, 45 * 60000);   // トークンの有効期限前につなぎ直す
  }
  function esLater(ms) { closeES(); clearTimeout(esRetry); esRetry = setTimeout(openES, ms); }
  function closeES() { if (es) { try { es.close(); } catch (e) { /* */ } es = null; } }
  function poll() {
    clearTimeout(pollT);
    if (!A) return;
    pollT = setTimeout(async () => { await refresh(); poll(); }, Date.now() < fastUntil ? (C.fastPollMs || 3000) : (C.pollMs || 30000));
  }
  function stopWatch() { closeES(); clearTimeout(esRetry); clearTimeout(pollT); clearTimeout(presT); started = false; }

  /* ---------- オンライン（受け取る端末が開いている） ---------- */
  let presT = null;
  async function presence() {
    clearTimeout(presT);
    if (!A || !C.receive) return;
    presT = setTimeout(presence, 60000);
    if (document.visibilityState === "hidden") return;
    try {
      const t0 = Date.now();
      const j = await db("PUT", "hb/online/" + myKey(), { app: C.app, uid: A.uid, name: A.name, dev: devLabel(), at: SV });
      let at = j && typeof j.at === "number" ? j.at : await db("GET", "hb/online/" + myKey() + "/at");
      const t1 = Date.now();
      if (typeof at === "number" && t1 - t0 < 4000) offset = at - (t0 + t1) / 2;
    } catch (e) { /* 次の回に */ }
  }
  async function online() {
    const j = (await db("GET", "hb/online")) || {};
    const lim = now() - (C.onlineMin || 3) * 60000;
    return Object.keys(j).map((k) => Object.assign({ key: k }, j[k])).filter((o) => o && typeof o.at === "number" && o.at >= lim);
  }

  function start() {
    if (started || !A || !C || !configured()) return;
    started = true;
    refresh(); openES(); poll(); presence();
  }
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState !== "visible" || !A || !C) return;
    refresh(); presence();
    if (!es || es.readyState === 2) openES();
  });
  window.addEventListener("online", () => { if (A && C) { refresh(); openES(); } });
  window.addEventListener("pagehide", () => {
    if (!A || !C || !C.receive || !tok || Date.now() > tokExp) return;
    try { fetch(C.databaseURL.replace(/\/+$/, "") + "/hb/online/" + myKey() + ".json?auth=" + encodeURIComponent(tok), { method: "DELETE", keepalive: true }); } catch (e) { /* */ }
  });

  /* ---------- 受信確認（acks） ---------- */
  function ack(m, fields) {
    const body = Object.assign({ id: m.id, uid: A.uid, app: C.app, name: A.name, dev: devLabel() }, fields);
    return db("PATCH", "hb/msgs/" + m.id + "/acks/" + myKey(), body).catch((e) => {
      // 通信できなければ少し後にもう一度（受信確認は大事なので）
      if (!e.status) setTimeout(() => { if (A && msgs[m.id]) ack(m, fields); }, 8000);
    });
  }

  /* ======================= 受け取る側 ======================= */
  let R = null, seen = lsGet(K_SEEN, {}), bannerId = null;
  const saveSeen = () => { const ids = Object.keys(seen); if (ids.length > 30) ids.slice(0, ids.length - 30).forEach((k) => delete seen[k]); lsSet(K_SEEN, seen); };
  const sentByMe = (id) => {
    if ((lsGet(K_SENT, []) || []).indexOf(id) >= 0) return true;
    const m = msgs[id], f = m && m.from;   // ブラウザのデータが消えても、同じアカウント・同じ端末の送信は受け取らない
    return !!(f && A && f.uid === A.uid && f.devId && f.devId === device().id);
  };
  function receiver(opts) { R = opts || {}; C.receive = true; listeners.push(onRecv); if (A) { presence(); emit(); } }
  async function onRecv(m) {
    // 取り消された送信を反映済みなら、取り消しを知らせる
    const cancelled = Object.keys(msgs || {}).map((id) => Object.assign({ id }, msgs[id]))
      .filter((x) => x.cancelAt && seen[x.id] && seen[x.id].st === "applied" && !seen[x.id].cancelSeen && now() < expAt(x));
    if (cancelled.length) { showCancel(cancelled[0]); return; }
    if (!m || m.cancelAt || sentByMe(m.id)) { hideBanner(); return; }
    const s = seen[m.id] || (seen[m.id] = {});
    if (!s.recv) { s.recv = Date.now(); saveSeen(); ack(m, { recvAt: SV }); }
    if (s.st === "applied") { hideBanner(); return; }
    if (s.busy) return;
    if (!s.st) {
      const busy = !!(R.isBusy && R.isBusy()), empty = !!(R.isEmpty && R.isEmpty());
      if (!busy && empty) { doApply(m, true); return; }
      showBanner(m, false);
    } else showBanner(m, bannerId === m.id && !document.querySelector(".hbc-banner.mini") ? false : true);
  }
  async function doApply(m, auto) {
    const s = seen[m.id] || (seen[m.id] = {});
    s.busy = 1;
    try { await R.apply(m); }
    catch (e) {
      s.busy = 0; ack(m, { errAt: SV, err: String(e.message || e).slice(0, 200) });
      notice("受信した情報を反映できませんでした：" + (e.message || e), true); showBanner(m, false); return;
    }
    s.busy = 0; s.st = "applied"; s.at = Date.now(); saveSeen();
    ack(m, { appliedAt: SV, auto: !!auto });
    hideBanner();
    notice("📡 受信した情報を反映しました（" + hm(m.sentAt) + " 送信・" + (m.from && m.from.name || "") + "）");
  }
  function later(m) { const s = seen[m.id] || (seen[m.id] = {}); s.st = "later"; saveSeen(); ack(m, { laterAt: SV }); showBanner(m, true); }
  function bannerEl() {
    let el = document.getElementById("hbcBanner");
    if (!el) { el = document.createElement("div"); el.id = "hbcBanner"; document.body.appendChild(el); }
    return el;
  }
  function hideBanner() { const el = document.getElementById("hbcBanner"); if (el) el.remove(); bannerId = null; }
  function leftTxt(m) { const l = Math.max(0, Math.ceil((expAt(m) - now()) / 60000)); return "あと" + l + "分有効（" + hm(expAt(m)) + "まで）"; }
  function fromTxt(m) { const f = m.from || {}; return esc(f.name || "") + (f.dev ? "・" + esc(f.dev) : ""); }
  function showBanner(m, mini) {
    const el = bannerEl(); bannerId = m.id;
    el.className = "hbc-banner" + (mini ? " mini" : "");
    if (mini) {
      el.innerHTML = '<button type="button" class="hbc-mini">📡 未反映の受信あり（' + hm(m.sentAt) + " 送信・" + leftTxt(m).replace(/（.*/, "") + "）</button>";
      el.querySelector("button").onclick = () => showBanner(m, false);
      return;
    }
    const busy = !!(R.isBusy && R.isBusy());
    let sum = ""; try { sum = R.summary ? R.summary(m) : esc((m.sum && m.sum.text) || ""); } catch (e) { sum = ""; }
    el.innerHTML = '<div class="hbc-b-h">📡 新しい情報を受信しました</div>' +
      '<div class="hbc-b-m">' + hm(m.sentAt) + " 送信・" + fromTxt(m) + '　<span class="hbc-left">' + leftTxt(m) + "</span></div>" +
      (sum ? '<div class="hbc-b-s">' + sum + "</div>" : "") +
      (busy ? '<div class="hbc-b-w">⚠ 案内中です。反映すると今のルートが入れ替わります</div>' : "") +
      '<div class="hbc-b-btns"><button type="button" class="hbc-btn hbc-go">反映する</button><button type="button" class="hbc-btn hbc-later">あとで</button></div>';
    el.querySelector(".hbc-go").onclick = () => doApply(m, false);
    el.querySelector(".hbc-later").onclick = () => later(m);
  }
  function showCancel(x) {
    const el = bannerEl(); bannerId = x.id;
    el.className = "hbc-banner cancel";
    el.innerHTML = '<div class="hbc-b-h">⛔ 反映した送信が取り消されました</div>' +
      '<div class="hbc-b-m">' + hm(x.sentAt) + " 送信・" + fromTxt(x) + " → " + hm(x.cancelAt) + " 取り消し（" + esc(x.cancelBy || "") + "）</div>" +
      '<div class="hbc-b-w">画面の内容（救助現場・経由地など）が正しいか確認してください</div>' +
      '<div class="hbc-b-btns"><button type="button" class="hbc-btn hbc-go">確認しました</button></div>';
    el.querySelector(".hbc-go").onclick = () => {
      seen[x.id].cancelSeen = 1; saveSeen(); ack(x, { cancelSeenAt: SV }); hideBanner(); emit();
    };
  }
  setInterval(() => {   // 残り時間の表示更新・期限切れの削除
    if (!A || !C) return;
    const before = Object.keys(msgs || {}).length;
    purge();
    if (Object.keys(msgs || {}).length !== before) emit();
    const el = document.getElementById("hbcBanner");
    if (el && bannerId && msgs[bannerId]) { const s = el.querySelector(".hbc-left"); if (s) s.textContent = leftTxt(Object.assign({ id: bannerId }, msgs[bannerId])); }
    else if (el && bannerId && !msgs[bannerId]) hideBanner();
  }, 10000);

  /* ======================= 送る側 ======================= */
  let T = lsGet(K_TRACK, null);   // { id, at, online:[…], payload, silenced }
  async function send(payload) {
    if (!A) throw new Error("ログインしていません");
    let on = [];
    try { on = (await online()).filter((o) => o.key !== myKey()); } catch (e) { /* 送信は続ける */ }
    const id = new Date().toISOString().replace(/[-:T.Z]/g, "").slice(0, 14) + "-" + Math.random().toString(36).slice(2, 6);
    const m = Object.assign({ v: 1, id, sentAt: SV, ttlMin: C.ttlMin, from: { uid: A.uid, name: A.name, dev: devLabel(), app: C.app, devId: device().id } }, payload);
    const t0 = Date.now();
    await db("PUT", "hb/msgs", { [id]: m });            // 前の送信は消え、この1件だけになる
    const t1 = Date.now();
    try { const at = await db("GET", "hb/msgs/" + id + "/sentAt"); if (typeof at === "number" && t1 - t0 < 4000) offset = at - (t0 + t1) / 2; } catch (e) { /* */ }
    const sent = lsGet(K_SENT, []); sent.push(id); lsSet(K_SENT, sent.slice(-20));
    T = { id, at: Date.now(), online: on.map((o) => ({ key: o.key, app: o.app, name: o.name, dev: o.dev })), payload, silenced: false, min: false };
    lsSet(K_TRACK, T);
    await refresh();
    trackOn();
    return id;
  }
  async function cancelSend() {
    if (!T) return;
    await db("PATCH", "hb/msgs/" + T.id, { cancelAt: SV, cancelBy: A.name });
    await refresh(); renderTrack();
  }
  function trackOn() { fastUntil = Infinity; poll(); renderTrack(); }
  function trackOff() { T = null; lsSet(K_TRACK, null); fastUntil = 0; stopBeep(); const el = document.getElementById("hbcTrack"); if (el) el.remove(); emit(); }

  // 状態の判定（受信確認）
  function trackState() {
    if (!T) return null;
    const m = msgs[T.id] ? Object.assign({ id: T.id }, msgs[T.id]) : null;
    const elapsed = (Date.now() - T.at) / 1000;
    const st = { m, elapsed, navs: [], briefs: [], lv: "wait", head: "", hint: "" };
    if (!m) {
      const newer = current();
      if (newer && newer.id !== T.id) { st.lv = "gone"; st.head = "別の送信（" + hm(newer.sentAt) + "・" + ((newer.from && newer.from.name) || "") + "）に置き換わりました"; return st; }
      st.lv = (T.sentAt ? now() >= T.sentAt + C.ttlMin * 60000 - 30000 : elapsed > C.ttlMin * 60 - 30) ? "exp" : "gone";
      st.head = st.lv === "exp" ? "有効時間（" + C.ttlMin + "分）が過ぎたため削除しました" : "送信が見つかりません（削除されました）";
      if (!T.navOk) st.hint = "⚠ この送信はナビアプリに反映されませんでした";
      return st;
    }
    if (T.sentAt !== m.sentAt) { T.sentAt = m.sentAt; lsSet(K_TRACK, T); }
    const acks = Object.keys(m.acks || {}).map((k) => Object.assign({ key: k }, m.acks[k])).filter((a) => a.id === m.id);
    const rows = (app) => {
      const list = acks.filter((a) => a.app === app);
      T.online.filter((o) => o.app === app && !list.some((a) => a.key === o.key)).forEach((o) => list.push({ key: o.key, app, name: o.name, dev: o.dev, missing: true }));
      return list;
    };
    st.navs = rows("nav"); st.briefs = rows("brief");
    const nav = st.navs.filter((a) => !a.missing);
    const applied = nav.filter((a) => a.appliedAt), alertSec = C.ackAlertSec || 60;
    const commErr = conn.err && Date.now() - conn.ok > 30000;
    if (m.cancelAt) {
      st.lv = "cancel"; st.head = "⛔ 取り消しました（" + hm(m.cancelAt) + "）";
      const need = st.navs.concat(st.briefs).filter((a) => a.appliedAt && !a.cancelSeenAt);
      st.hint = need.length ? "反映済みの端末が取り消しを確認していません：" + need.map((a) => a.name + (a.dev ? "（" + a.dev + "）" : "")).join("、") : "反映済みの端末は取り消しを確認しました";
    } else if (applied.length) {
      if (!T.navOk) { T.navOk = true; lsSet(K_TRACK, T); }
      const miss = st.navs.filter((a) => a.missing && elapsed >= alertSec);
      st.lv = miss.length ? "warn" : "ok";
      st.head = "✅ ナビアプリに反映されました";
      if (miss.length) st.hint = "受信していないナビアプリがあります：" + miss.map((a) => a.name + (a.dev ? "（" + a.dev + "）" : "")).join("、");
    } else if (nav.length) {
      st.lv = "warn";
      st.head = nav.some((a) => a.errAt) ? "⚠ ナビアプリで反映できませんでした" : nav.some((a) => a.laterAt) ? "⚠ ナビアプリは受信済み・「あとで」が選ばれました" : "⏳ ナビアプリが受信しました（反映待ち）";
      st.hint = "ナビアプリの画面で「反映する」を押すよう伝えてください";
    } else if (elapsed >= alertSec || !T.online.some((o) => o.app === "nav")) {
      st.lv = "alert";
      st.head = "🚨 ナビアプリが受信していません";
      st.hint = (T.online.some((o) => o.app === "nav") ? "" : "送信時にナビアプリを開いている端末がありませんでした。") +
        "無線・電話でナビアプリ（iPad）の状況を確認してください。iPadのスリープ・ログイン切れ・電波を確認し、受信できない場合はQRで渡してください";
    } else { st.lv = "wait"; st.head = "⏳ ナビアプリの受信を待っています（" + Math.floor(elapsed) + "秒）"; }
    if (commErr && st.lv !== "ok" && st.lv !== "cancel") { st.lv = st.lv === "alert" ? "alert" : "warn"; st.hint = "⚠ このPCが通信できないため、受信を確認できません（" + conn.err + "）。" + st.hint; }
    return st;
  }
  function ackRow(a) {
    const who = esc(a.name || "") + (a.dev ? '<span class="hbc-dev">（' + esc(a.dev) + "）</span>" : "");
    let s;
    if (a.missing) s = '<span class="hbc-bad">未受信</span>';
    else {
      const parts = ["受信 " + hms(a.recvAt || 0)];
      if (a.appliedAt) parts.push('<span class="hbc-good">反映 ' + hms(a.appliedAt) + (a.auto ? "（自動）" : "") + "</span>");
      else if (a.errAt) parts.push('<span class="hbc-bad">反映できず</span>');
      else if (a.laterAt) parts.push('<span class="hbc-warn">あとで ' + hm(a.laterAt) + "</span>");
      else parts.push('<span class="hbc-warn">反映待ち</span>');
      if (a.cancelSeenAt) parts.push("取り消し確認 " + hm(a.cancelSeenAt));
      s = parts.join("　");
    }
    return "<tr><td>" + who + "</td><td>" + s + "</td></tr>";
  }
  let lastLv = "";
  function renderTrack() {
    if (!T) return;
    const st = trackState();
    let el = document.getElementById("hbcTrack");
    if (!el) { el = document.createElement("div"); el.id = "hbcTrack"; document.body.appendChild(el); }
    el.className = "hbc-track lv-" + st.lv + (T.min ? " min" : "");
    const m = st.m, sum = T.payload && T.payload.sum;
    if (T.min) {
      el.innerHTML = '<button type="button" class="hbc-t-mini">' + esc(st.head) + "</button>";
      el.querySelector("button").onclick = () => { T.min = false; lsSet(K_TRACK, T); renderTrack(); };
    } else {
      const done = st.lv === "exp" || st.lv === "gone";
      el.innerHTML = '<div class="hbc-t-top"><b>📡 送信の受信確認</b><span>' +
        (done ? "" : '<button type="button" class="hbc-x" data-a="min" title="小さくする">—</button>') +
        (done || st.lv === "ok" || st.lv === "cancel" ? '<button type="button" class="hbc-x" data-a="close" title="閉じる">×</button>' : "") + "</span></div>" +
        '<div class="hbc-t-head">' + esc(st.head) + "</div>" +
        (st.hint ? '<div class="hbc-t-hint">' + esc(st.hint) + "</div>" : "") +
        '<div class="hbc-t-meta">送信 ' + hms(m ? m.sentAt : T.at) + "（" + esc(A ? A.name : "") + (devLabel() ? "・" + esc(devLabel()) : "") + "）" +
        (m ? "　" + leftTxt(m) : "") + "</div>" +
        (sum ? '<div class="hbc-t-meta">' + esc(sum.text || "") + "</div>" : "") +
        (done ? "" : '<table class="hbc-t-tbl"><tr><th colspan="2">ナビアプリ</th></tr>' +
          (st.navs.length ? st.navs.map(ackRow).join("") : '<tr><td colspan="2" class="hbc-bad">受信した端末はまだありません</td></tr>') +
          (st.briefs.length ? '<tr><th colspan="2">ブリーフィングアプリ</th></tr>' + st.briefs.map(ackRow).join("") : "") + "</table>") +
        '<div class="hbc-t-btns">' +
        (st.lv === "alert" && !T.silenced ? '<button type="button" class="hbc-btn hbc-red" data-a="silence">🔕 警報音を止める</button>' : "") +
        (!done && st.lv !== "cancel" ? '<button type="button" class="hbc-btn" data-a="resend">🔁 もう一度送る</button>' : "") +
        (C.onQr ? '<button type="button" class="hbc-btn" data-a="qr">📱 QRで渡す</button>' : "") +
        (!done && st.lv !== "cancel" ? '<button type="button" class="hbc-btn hbc-ghost" data-a="cancel">⛔ 送信を取り消す</button>' : "") +
        "</div>";
      el.querySelectorAll("[data-a]").forEach((b) => { b.onclick = () => trackAction(b.dataset.a, b); });
    }
    // 警報音・タブの表示
    if (st.lv === "alert" && !T.silenced) startBeep(); else stopBeep();
    document.title = st.lv === "alert" ? "🚨 ナビ未受信 — " + baseTitle : baseTitle;
    if (st.lv !== lastLv) { lastLv = st.lv; if (st.lv === "alert" && T.min) { T.min = false; renderTrack(); } emit(); }
    if (st.lv === "exp" || st.lv === "gone") fastUntil = 0;
  }
  let baseTitle = document.title;
  async function trackAction(a, b) {
    if (a === "min") { T.min = true; lsSet(K_TRACK, T); renderTrack(); }
    else if (a === "close") trackOff();
    else if (a === "silence") { T.silenced = true; lsSet(K_TRACK, T); renderTrack(); }
    else if (a === "qr") { if (C.onQr) C.onQr(); }
    else if (a === "resend") {
      b.disabled = true;
      try { const p = C.onResend ? C.onResend() : T.payload; await send(p || T.payload); notice("もう一度送信しました"); }
      catch (e) { notice("送信できませんでした：" + e.message, true); b.disabled = false; }
    } else if (a === "cancel") {
      if (!b.dataset.sure) { b.dataset.sure = "1"; b.textContent = "⛔ 本当に取り消す（もう一度押す）"; setTimeout(() => { if (b.isConnected) { delete b.dataset.sure; b.textContent = "⛔ 送信を取り消す"; } }, 5000); return; }
      b.disabled = true;
      try { await cancelSend(); notice("送信を取り消しました"); } catch (e) { notice("取り消せませんでした：" + e.message, true); b.disabled = false; }
    }
  }
  listeners.push(() => { if (T) renderTrack(); });
  setInterval(() => { if (T) renderTrack(); }, 1000);

  // 警報音（Web Audio）
  let actx = null, beepT = null;
  function unlockAudio() { try { if (!actx) actx = new (window.AudioContext || window.webkitAudioContext)(); if (actx.state === "suspended") actx.resume(); } catch (e) { /* */ } }
  function beepOnce() {
    if (!actx) return;
    [0, 0.35, 0.7].forEach((d) => {
      const o = actx.createOscillator(), g = actx.createGain(); o.type = "square"; o.frequency.value = 960;
      g.gain.setValueAtTime(0.0001, actx.currentTime + d); g.gain.exponentialRampToValueAtTime(0.25, actx.currentTime + d + 0.02);
      g.gain.exponentialRampToValueAtTime(0.0001, actx.currentTime + d + 0.25);
      o.connect(g); g.connect(actx.destination); o.start(actx.currentTime + d); o.stop(actx.currentTime + d + 0.27);
    });
  }
  function startBeep() { if (beepT) return; beepOnce(); beepT = setInterval(beepOnce, 15000); }
  function stopBeep() { if (beepT) { clearInterval(beepT); beepT = null; } }
  document.addEventListener("pointerdown", unlockAudio, true);

  /* ======================= ログイン画面・状態表示 ======================= */
  function chipState() {
    if (!configured()) return { cls: "off", t: "📡 未設定" };
    if (!A) return { cls: "out", t: "📡 ログイン" };
    if (T) { const s = trackState(); if (s) { const map = { alert: "alert", warn: "warn", wait: "wait", ok: "ok", cancel: "warn" }; if (map[s.lv]) return { cls: map[s.lv], t: "📡 " + (s.lv === "alert" ? "ナビ未受信" : s.lv === "ok" ? "ナビ反映済" : s.lv === "wait" ? "受信待ち" : s.lv === "cancel" ? "取り消し" : "要確認") }; } }
    if (conn.err && Date.now() - conn.ok > 30000) return { cls: "warn", t: "📡 通信できません" };
    return { cls: "in", t: "📡 " + A.name };
  }
  const chips = [];
  function mountChip(el) {
    if (!el) return;
    chips.push(el);
    el.addEventListener("click", () => openLogin());
    paintChips();
  }
  function paintChips() { const s = chipState(); chips.forEach((el) => { if (!("base" in el.dataset)) el.dataset.base = el.className; el.className = (el.dataset.base + " hbc-chip " + s.cls).trim(); el.textContent = s.t; el.title = "送受信（Firebase）のログイン・状態"; }); }
  listeners.push(paintChips);
  setInterval(paintChips, 5000);

  function openLogin(after) {
    let el = document.getElementById("hbcLogin");
    if (el) el.remove();
    el = document.createElement("div"); el.id = "hbcLogin"; el.className = "hbc-modal";
    const d = device();
    let body;
    if (!configured()) {
      body = "<p>Firebase の設定がありません。config.js の <b>firebase</b>（apiKey・databaseURL）を設定してください。</p>";
    } else if (!A) {
      body = '<label>メールアドレス<input type="email" id="hbcEmail" autocomplete="username" value="' + esc(lsGet(LS + "lastEmail", "")) + '"></label>' +
        '<label>パスワード<input type="password" id="hbcPw" autocomplete="current-password"></label>' +
        '<label>この端末の名前<input type="text" id="hbcDev" placeholder="例：操縦士用PC、iPad1号" value="' + esc(d.label) + '"></label>' +
        '<p class="hbc-note">隊員1人1アカウントです。パスワードはこの端末に保存しません（ログイン状態のみ保存）。</p>' +
        '<div class="hbc-b-btns"><button type="button" class="hbc-btn hbc-go" id="hbcDo">ログイン</button><button type="button" class="hbc-btn hbc-ghost" data-close>閉じる</button></div>';
    } else {
      body = "<p>ログイン中：<b>" + esc(A.name) + "</b>（" + esc(A.email) + "）</p>" +
        '<label>この端末の名前<input type="text" id="hbcDev" placeholder="例：操縦士用PC、iPad1号" value="' + esc(d.label) + '"></label>' +
        '<p id="hbcConn" class="hbc-note">' + connTxt() + "</p>" +
        '<div id="hbcOnline" class="hbc-note">開いている端末を確認中…</div>' +
        (T && !document.getElementById("hbcTrack") ? "" : "") +
        '<div class="hbc-b-btns"><button type="button" class="hbc-btn" id="hbcSaveDev">端末名を保存</button>' +
        (T ? '<button type="button" class="hbc-btn" id="hbcShowTrack">受信確認を表示</button>' : "") +
        '<button type="button" class="hbc-btn hbc-ghost" id="hbcOut">ログアウト</button><button type="button" class="hbc-btn hbc-ghost" data-close>閉じる</button></div>';
    }
    el.innerHTML = '<div class="hbc-card"><div class="hbc-b-h">📡 送受信（Firebase）</div>' + body + '<div id="hbcMsg" class="hbc-msg"></div></div>';
    document.body.appendChild(el);
    const close = () => el.remove();
    el.addEventListener("click", (e) => { if (e.target === el || e.target.hasAttribute("data-close")) close(); });
    const msg = (t, bad) => { const m = el.querySelector("#hbcMsg"); m.textContent = t; m.classList.toggle("err", !!bad); };
    const saveDev = () => { const v = (el.querySelector("#hbcDev").value || "").trim().slice(0, 20); const dd = device(); dd.label = v; lsSet(K_DEV, dd); presence(); };
    const doBtn = el.querySelector("#hbcDo");
    if (doBtn) {
      const go = async () => {
        const em = el.querySelector("#hbcEmail").value.trim(), pw = el.querySelector("#hbcPw").value;
        if (!em || !pw) { msg("メールアドレスとパスワードを入力してください", true); return; }
        saveDev(); lsSet(LS + "lastEmail", em);
        doBtn.disabled = true; msg("ログインしています…");
        try { await signIn(em, pw); el.querySelector("#hbcPw").value = ""; close(); notice("ログインしました：" + A.name); if (typeof after === "function") after(); }
        catch (e) { msg(e.message, true); doBtn.disabled = false; }
      };
      doBtn.onclick = go;
      setTimeout(() => { const f = el.querySelector(el.querySelector("#hbcEmail").value ? "#hbcPw" : "#hbcEmail"); if (f) f.focus(); }, 50);
      el.querySelector("#hbcPw").addEventListener("keydown", (e) => { if (e.key === "Enter") go(); });
    }
    const sd = el.querySelector("#hbcSaveDev"); if (sd) sd.onclick = () => { saveDev(); msg("端末名を保存しました"); };
    const out = el.querySelector("#hbcOut"); if (out) out.onclick = () => { signOut(); close(); notice("ログアウトしました"); };
    const shT = el.querySelector("#hbcShowTrack"); if (shT) shT.onclick = () => { T.min = false; renderTrack(); close(); };
    if (A && configured()) online().then((list) => {
      const o = el.querySelector("#hbcOnline"); if (!o) return;
      const f = (app, label) => { const l = list.filter((x) => x.app === app); return label + "：" + (l.length ? l.map((x) => esc(x.name) + (x.dev ? "（" + esc(x.dev) + "）" : "")).join("、") : "なし"); };
      o.innerHTML = "開いている端末（" + (C.onlineMin || 3) + "分以内）<br>" + f("nav", "ナビアプリ") + "<br>" + f("brief", "ブリーフィングアプリ");
    }).catch((e) => { const o = el.querySelector("#hbcOnline"); if (o) o.textContent = "開いている端末を確認できません：" + e.message; });
  }
  // 送信の確認画面（送る内容・開いているナビアプリを見てから送る）
  function openSend(payload) {
    if (!configured()) { openLogin(); return; }
    if (!A) { openLogin(() => openSend(payload)); notice("送信するには先にログインしてください", true); return; }
    unlockAudio();
    let el = document.getElementById("hbcLogin"); if (el) el.remove();
    el = document.createElement("div"); el.id = "hbcLogin"; el.className = "hbc-modal";
    const prev = current();
    el.innerHTML = '<div class="hbc-card"><div class="hbc-b-h">📡 ナビアプリ・ブリーフィングアプリへ送信</div>' +
      '<div class="hbc-b-s">' + esc((payload.sum && payload.sum.text) || "") + "</div>" +
      '<div id="hbcOnline" class="hbc-note">開いている端末を確認中…</div>' +
      '<p class="hbc-note">送信者：' + esc(A.name) + (devLabel() ? "（" + esc(devLabel()) + "）" : "") + "　有効時間：送信から" + C.ttlMin + "分（過ぎると削除）" +
      (prev ? "<br>前の送信（" + hm(prev.sentAt) + "・" + esc((prev.from && prev.from.name) || "") + "）は消えます" : "") + "</p>" +
      '<div class="hbc-b-btns"><button type="button" class="hbc-btn hbc-go" id="hbcDo">送信する</button><button type="button" class="hbc-btn hbc-ghost" data-close>やめる</button></div>' +
      '<div id="hbcMsg" class="hbc-msg"></div></div>';
    document.body.appendChild(el);
    el.addEventListener("click", (e) => { if (e.target === el || e.target.hasAttribute("data-close")) el.remove(); });
    online().then((list) => {
      const o = el.querySelector("#hbcOnline"); if (!o) return;
      const nav = list.filter((x) => x.app === "nav" && x.key !== myKey()), br = list.filter((x) => x.app === "brief" && x.key !== myKey());
      const nm = (l) => l.map((x) => esc(x.name) + (x.dev ? "（" + esc(x.dev) + "）" : "")).join("、");
      o.innerHTML = (nav.length ? "開いているナビアプリ：" + nm(nav) : '<span class="hbc-bad">⚠ ナビアプリを開いている端末がありません。送信はできますが、受信が確認できるまで警報が出ます</span>') +
        (br.length ? "<br>開いているブリーフィングアプリ：" + nm(br) : "");
    }).catch((e) => { const o = el.querySelector("#hbcOnline"); if (o) o.innerHTML = '<span class="hbc-bad">⚠ 通信できません：' + esc(e.message) + "</span>"; });
    const b = el.querySelector("#hbcDo");
    b.onclick = async () => {
      b.disabled = true; const mm = el.querySelector("#hbcMsg"); mm.textContent = "送信しています…"; mm.classList.remove("err");
      try { await send(payload); el.remove(); notice("📡 送信しました。受信確認を表示しています"); }
      catch (e) { mm.textContent = "送信できませんでした：" + e.message + "（QRで渡してください）"; mm.classList.add("err"); b.disabled = false; }
    };
  }
  function connTxt() {
    if (conn.err && Date.now() - conn.ok > 30000) return "⚠ 通信できません：" + esc(conn.err);
    return conn.ok ? "通信：正常（" + hms(conn.ok) + " 確認）" : "通信：確認中";
  }

  /* ---------- データの取り出し ---------- */
  function b64urlText(s) {
    s = String(s || "").replace(/-/g, "+").replace(/_/g, "/"); while (s.length % 4) s += "=";
    const bin = atob(s), u8 = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
    return new TextDecoder("utf-8").decode(u8);
  }
  // ナビアプリ用：救助現場までのルート（iPad連携仕様 hb1 と同じ内容）
  function readHb1(m) {
    const obj = JSON.parse(b64urlText(m.hb1));
    if (obj.v !== 1 || !Array.isArray(obj.p) || obj.p.length < 2) throw new Error("対応していない形式です");
    const points = obj.p.map((q, i) => {
      const [kind, name, lat, lon] = q;
      if (["B", "W", "S"].indexOf(kind) < 0 || !isFinite(lat) || !isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) throw new Error("地点 " + (i + 1) + " が不正です");
      return { order: i + 1, kind, name, lat, lon };
    });
    if (points[0].kind !== "B" || points[points.length - 1].kind !== "S") throw new Error("ルートの並びが不正です");
    return { createdAt: obj.t, points };
  }
  const readHbf = (m) => JSON.parse(b64urlText(m.hbf));

  /* ---------- 見た目 ---------- */
  const CSS = `
.hbc-chip{cursor:pointer}
.hbc-chip.off{opacity:.6}
.hbc-chip.in{border-color:#30d158!important}
.hbc-chip.out{border-style:dashed!important}
.hbc-chip.wait{border-color:#32d4ff!important;color:#32d4ff!important}
.hbc-chip.ok{border-color:#30d158!important;color:#30d158!important}
.hbc-chip.warn{border-color:#ff9f0a!important;color:#ff9f0a!important}
.hbc-chip.alert{background:#ff3b30!important;border-color:#ff3b30!important;color:#fff!important;animation:hbcBlink 1s steps(2) infinite}
@keyframes hbcBlink{50%{opacity:.45}}
.hbc-banner,.hbc-track,.hbc-modal,.hbc-notice{font-family:"BIZ UDPGothic","Meiryo UI","Hiragino Sans",sans-serif;color:#f2f6fa;font-size:18px;line-height:1.5}
.hbc-banner{position:fixed;left:50%;top:12px;transform:translateX(-50%);z-index:99990;width:min(640px,calc(100vw - 24px));background:#13324a;border:3px solid #32d4ff;border-radius:14px;padding:14px 18px;box-shadow:0 10px 40px rgba(0,0,0,.6)}
.hbc-banner.cancel{background:#4a1512;border-color:#ff3b30}
.hbc-banner.mini{width:auto;top:auto;bottom:16px;left:16px;transform:none;padding:0;border-width:2px;background:#13324a}
.hbc-mini{font:inherit;font-weight:700;color:#32d4ff;background:none;border:0;padding:10px 16px;cursor:pointer}
.hbc-b-h{font-size:1.2em;font-weight:800;margin-bottom:4px}
.hbc-b-m{color:#b3c2d1}
.hbc-b-s{margin:8px 0;padding:8px 10px;background:rgba(0,0,0,.25);border-radius:8px}
.hbc-b-w{margin:8px 0;color:#ffd60a;font-weight:700}
.hbc-b-btns,.hbc-t-btns{display:flex;flex-wrap:wrap;gap:10px;margin-top:12px}
.hbc-btn{font:inherit;font-weight:700;min-height:48px;padding:8px 18px;border-radius:10px;border:2px solid #3d5064;background:#243140;color:#f2f6fa;cursor:pointer}
.hbc-btn:disabled{opacity:.5;cursor:default}
.hbc-btn.hbc-go{background:#30d158;border-color:#30d158;color:#06210f;min-width:160px}
.hbc-btn.hbc-red{background:#ff3b30;border-color:#ff3b30;color:#fff}
.hbc-btn.hbc-ghost{background:transparent}
.hbc-track{position:fixed;right:16px;bottom:16px;z-index:99980;width:min(470px,calc(100vw - 32px));background:#19222d;border:3px solid #32d4ff;border-radius:14px;padding:12px 16px;box-shadow:0 10px 40px rgba(0,0,0,.6);max-height:calc(100vh - 32px);overflow:auto}
.hbc-track.min{width:auto;padding:0}
.hbc-t-mini{font:inherit;font-weight:800;background:none;border:0;color:inherit;padding:10px 16px;cursor:pointer}
.hbc-track.lv-ok{border-color:#30d158}.hbc-track.lv-ok .hbc-t-head{color:#30d158}
.hbc-track.lv-warn,.hbc-track.lv-cancel{border-color:#ff9f0a}.hbc-track.lv-warn .hbc-t-head,.hbc-track.lv-cancel .hbc-t-head{color:#ff9f0a}
.hbc-track.lv-wait .hbc-t-head{color:#32d4ff}
.hbc-track.lv-alert{border-color:#ff3b30;background:#3a1412;animation:hbcFlash 1s steps(2) infinite}
.hbc-track.lv-alert .hbc-t-head{color:#fff}
.hbc-track.lv-alert.min{background:#ff3b30}
@keyframes hbcFlash{50%{border-color:#ffd60a}}
.hbc-track.lv-exp,.hbc-track.lv-gone{border-color:#3d5064}
.hbc-t-top{display:flex;justify-content:space-between;align-items:center;color:#b3c2d1}
.hbc-x{font:inherit;font-size:1.1em;background:none;border:0;color:#b3c2d1;cursor:pointer;padding:2px 10px}
.hbc-t-head{font-size:1.25em;font-weight:800;margin:6px 0}
.hbc-t-hint{font-weight:700;color:#ffd60a;margin-bottom:6px}
.hbc-t-meta{color:#b3c2d1;font-size:.9em}
.hbc-t-tbl{width:100%;border-collapse:collapse;margin-top:8px;font-size:.92em}
.hbc-t-tbl th{text-align:left;color:#b3c2d1;border-bottom:1px solid #3d5064;padding:4px 0}
.hbc-t-tbl td{padding:5px 6px 5px 0;border-bottom:1px solid #2a3846;vertical-align:top}
.hbc-dev{color:#b3c2d1}
.hbc-good{color:#30d158;font-weight:700}.hbc-warn{color:#ff9f0a;font-weight:700}.hbc-bad{color:#ff6259;font-weight:800}
.hbc-modal{position:fixed;inset:0;z-index:99995;background:rgba(0,0,0,.55);display:flex;align-items:center;justify-content:center}
.hbc-card{width:min(520px,calc(100vw - 24px));background:#19222d;border:2px solid #3d5064;border-radius:14px;padding:18px 22px}
.hbc-card label{display:block;margin:10px 0;color:#b3c2d1}
.hbc-card input{display:block;width:100%;box-sizing:border-box;font:inherit;margin-top:4px;padding:10px 12px;border-radius:8px;border:2px solid #7d93a8;background:#dde6ef;color:#0d1824}
.hbc-note{color:#b3c2d1;font-size:.88em}
.hbc-msg{margin-top:10px;font-weight:700;color:#30d158}.hbc-msg.err{color:#ff6259}
.hbc-notice{position:fixed;left:50%;bottom:24px;transform:translateX(-50%);z-index:99999;background:#30d158;color:#06210f;font-weight:700;padding:12px 20px;border-radius:10px;opacity:0;pointer-events:none;transition:opacity .2s}
.hbc-notice.show{opacity:1}.hbc-notice.err{background:#ff9f0a}
@media print{.hbc-banner,.hbc-track,.hbc-modal,.hbc-notice{display:none!important}}
`;
  function injectCss() { if (document.getElementById("hbcCss")) return; const s = document.createElement("style"); s.id = "hbcCss"; s.textContent = CSS; document.head.appendChild(s); }

  /* ---------- 公開 ---------- */
  function configured() { return !!(C && C.apiKey && C.databaseURL); }
  function init(cfg) {
    C = Object.assign({ app: "brief", ttlMin: 60, ackAlertSec: 60, onlineMin: 3, receive: false }, cfg || {});
    C.ttlMin = Math.max(1, +C.ttlMin || 60);
    injectCss();
    if (A && !A.refresh) A = null;
    if (configured() && A) { start(); if (T) trackOn(); }
    else if (T) { T = null; lsSet(K_TRACK, null); }
    paintChips();
  }
  window.HBCloud = {
    init, configured, signedIn: () => !!A, user: () => (A ? { uid: A.uid, name: A.name, email: A.email, device: devLabel() } : null),
    openLogin, openSend, signOut, send, receiver, mountChip, online, readHb1, readHbf, now,
    onChange: (f) => { listeners.push(f); }, current, refresh,
    tracking: () => !!T
  };
})();
