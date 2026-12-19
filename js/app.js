/* =====================================================================
   LỘ TRÌNH TIẾNG ANH BA 60 NGÀY — LOGIC ỨNG DỤNG (bản Neon + Vercel)
   - Đăng ký / đăng nhập / đổi mật khẩu (API /api/auth, cookie HttpOnly)
   - Tiến trình lưu PostgreSQL (Neon) qua /api/progress, localStorage làm cache khi mất mạng
   - Đồng bộ máy tính ↔ điện thoại: tự kiểm tra thay đổi mỗi 15 giây + khi mở lại app
   - Nhắc lịch: thông báo đẩy (/api/reminders, /api/cron) + Google Calendar / file .ics
   ===================================================================== */
const $ = (id) => document.getElementById(id);
const POLL_MS = 15000;

/* ============== GỌI API ============== */
class ApiError extends Error {
  constructor(status, message, data){ super(message); this.status = status; this.data = data || {}; }
}
async function api(path, { method = "GET", body } = {}){
  let res;
  try{
    res = await fetch(path, {
      method,
      credentials: "same-origin",
      cache: "no-store",
      headers: body !== undefined ? { "Content-Type": "application/json" } : {},
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
  }catch(e){
    throw new ApiError(0, "Không kết nối được máy chủ. Kiểm tra mạng rồi thử lại.");
  }
  let data = {};
  try{ data = await res.json(); }catch(e){ /* không phải JSON */ }
  if(!res.ok){
    let msg = data.error || `Lỗi máy chủ (${res.status})`;
    if(res.status === 404 && !data.error) msg = "Không tìm thấy API. Hãy mở app bằng link Vercel (không mở file trực tiếp hay GitHub Pages).";
    throw new ApiError(res.status, msg, data);
  }
  return data;
}

/* ============== STATE ============== */
const LEGACY_KEY = "ba60_tracker_state_v1"; // khoá của bản HTML cũ
function defaultState(){
  const days = {};
  DAYS.forEach(d=>{
    days[d.d] = {
      status: "pending", // pending | done
      tag: null, // null | studied_ahead | merged_in | merged_out
      absorbed: [], // day numbers absorbed into this one (if merged_in)
      taskDone: new Array(d.tasks.length).fill(false),
      note: "",
    };
  });
  return { days, mergeQueue: [], learned: {}, streak: 0, xp: 0, lastActiveDate: null, note: "" };
}
function normalizeState(parsed){
  const base = defaultState();
  parsed = parsed || {};
  for(const k in parsed.days||{}){
    if(base.days[k]) base.days[k] = Object.assign(base.days[k], parsed.days[k]);
  }
  base.mergeQueue = parsed.mergeQueue || [];
  base.learned = parsed.learned || {};
  base.streak = parsed.streak || 0;
  base.xp = parsed.xp || 0;
  base.lastActiveDate = parsed.lastActiveDate || null;
  base.note = parsed.note || "";
  return base;
}
let state = defaultState();

/* ============== LƯU & ĐỒNG BỘ ============== */
let currentUser = null;      // { id, email, displayName }
let revision = 0;            // phiên bản tiến trình trên máy chủ mà máy này đang có
let dirty = false;           // có thay đổi chưa lưu lên máy chủ
let saving = false, saveAgain = false, saveTimer = null, retryTimer = null, pollTimer = null;
let lastSyncError = "";

const cacheKey = (uid) => "ba60_cache_v3_" + uid;
const LAST_USER_KEY = "ba60_last_user";
function writeCache(){
  if(!currentUser) return;
  try{
    localStorage.setItem(cacheKey(currentUser.id), JSON.stringify({ state, revision, dirty }));
    localStorage.setItem(LAST_USER_KEY, JSON.stringify(currentUser));
  }catch(e){}
}
function readCache(uid){
  try{ const raw = localStorage.getItem(cacheKey(uid)); return raw ? JSON.parse(raw) : null; }catch(e){ return null; }
}
function buildSummary(){
  const cad = currentActiveDay();
  const d = cad <= 60 ? getDay(cad) : null;
  return { nextDay: cad, nextTitle: d ? d.title : null };
}

// Được gọi sau MỌI thay đổi tiến trình (giữ tên cũ để logic học không phải sửa)
function saveState(){
  if(!currentUser) return;
  dirty = true;
  writeCache();
  setSyncStatus("saving");
  clearTimeout(saveTimer);
  saveTimer = setTimeout(flushSave, 600);
}

// Gộp tiến trình khi 2 thiết bị cùng sửa: tiến độ chỉ tiến lên, không mất ngày đã học
function mergeStates(server, local){
  const out = normalizeState(server);
  DAYS.forEach(({ d })=>{
    const s = out.days[d], l = local.days[d];
    if(!l) return;
    const doneEither = s.status === "done" || l.status === "done";
    const take = (l.status === "done" || s.status !== "done") ? l : s;
    const absorbed = [...new Set([...(s.absorbed||[]), ...(l.absorbed||[])])].sort((a,b)=>a-b);
    const len = Math.max(s.taskDone.length, l.taskDone.length);
    const taskDone = Array.from({ length: len }, (_, i)=>{
      const si = s.taskDone.length - len + i, li = l.taskDone.length - len + i; // căn theo cuối (nhiệm vụ của chính ngày)
      return Boolean((si >= 0 && s.taskDone[si]) || (li >= 0 && l.taskDone[li]));
    });
    out.days[d] = {
      status: doneEither ? "done" : "pending",
      tag: take.tag || s.tag || l.tag || null,
      absorbed, taskDone,
      note: (l.note || "").length >= (s.note || "").length ? (l.note || "") : (s.note || ""),
    };
  });
  out.learned = { ...out.learned };
  for(const k in local.learned) out.learned[k] = local.learned[k]; // thao tác mới nhất trên máy này thắng
  out.xp = Math.max(out.xp || 0, local.xp || 0);
  if((local.lastActiveDate || "") > (out.lastActiveDate || "")){
    out.lastActiveDate = local.lastActiveDate; out.streak = local.streak;
  } else if(local.lastActiveDate === out.lastActiveDate){
    out.streak = Math.max(out.streak || 0, local.streak || 0);
  }
  out.note = (local.note || "").length >= (out.note || "").length ? local.note : out.note;
  out.mergeQueue = local.mergeQueue || out.mergeQueue;
  return out;
}

async function flushSave(){
  clearTimeout(saveTimer);
  if(!currentUser || !dirty) return;
  if(saving){ saveAgain = true; return; }
  if(!navigator.onLine){ setSyncStatus("offline"); return; }
  saving = true;
  const uid = currentUser.id;
  dirty = false;
  try{
    for(let attempt = 0; attempt < 3; attempt++){
      try{
        const r = await api("/api/progress", { method: "PUT", body: { baseRevision: revision, state, summary: buildSummary() } });
        if(currentUser && currentUser.id === uid){ revision = r.revision; }
        break;
      }catch(e){
        if(e.status === 409 && e.data && e.data.state){
          // thiết bị khác vừa lưu → gộp rồi lưu lại
          state = mergeStates(e.data.state, state);
          revision = e.data.revision;
          render(); refreshOpenDayModal();
          continue;
        }
        throw e;
      }
    }
    lastSyncError = "";
    writeCache();
    setSyncStatus(dirty ? "saving" : "saved");
  }catch(e){
    dirty = true;
    writeCache();
    if(e.status === 401) return sessionExpired();
    lastSyncError = e.message;
    setSyncStatus(navigator.onLine && e.status !== 0 ? "error" : "offline");
    clearTimeout(retryTimer);
    retryTimer = setTimeout(flushSave, 8000);
  }finally{
    saving = false;
    if(saveAgain){ saveAgain = false; flushSave(); }
  }
}

// Hỏi máy chủ có tiến trình mới hơn không (do thiết bị khác lưu)
async function pullLatest(silent){
  if(!currentUser || saving) return;
  if(dirty){ flushSave(); return; }
  try{
    const r = await api("/api/progress?rev=" + revision);
    if(!r.unchanged && r.revision !== revision && !dirty){
      const first = revision === 0 && !r.state;
      state = normalizeState(r.state);
      revision = r.revision;
      writeCache();
      render();
      refreshOpenDayModal();
      if(!silent && !first) showMiniToast("🔄 Đã cập nhật tiến trình từ thiết bị khác");
    }
    lastSyncError = "";
    setSyncStatus("saved");
  }catch(e){
    if(e.status === 401) return sessionExpired();
    lastSyncError = e.message;
    setSyncStatus(navigator.onLine && e.status !== 0 ? "error" : "offline");
  }
}
function startPolling(){
  stopPolling();
  pollTimer = setInterval(()=>{ if(document.visibilityState === "visible") pullLatest(false); }, POLL_MS);
}
function stopPolling(){ clearInterval(pollTimer); pollTimer = null; }

function setSyncStatus(kind){
  const chip = $("openAccount"); if(!chip) return;
  const map = {
    saved:   ["☁️", "Đã lưu",   "Mọi thay đổi đã được lưu lên tài khoản. Thiết bị khác (cùng tài khoản) tự cập nhật trong vài giây."],
    saving:  ["⏳", "Đang lưu…", "Đang lưu thay đổi lên tài khoản…"],
    offline: ["📴", "Offline",  "Đang mất mạng. Tiến trình vẫn được giữ trên máy này và sẽ tự lưu lên tài khoản khi có mạng lại."],
    error:   ["⚠️", "Chưa lưu", "Chưa lưu được lên máy chủ, app sẽ tự thử lại. Chi tiết lỗi: "],
  };
  const [ic, txt, detail] = map[kind] || map.saved;
  chip.className = "stat-chip sync " + kind;
  $("syncIcon").textContent = ic;
  $("syncText").textContent = txt;
  $("syncDetail").textContent = detail + (kind === "error" ? lastSyncError : "");
}

document.addEventListener("visibilitychange", ()=>{
  if(!currentUser) return;
  if(document.visibilityState === "visible") pullLatest(false);
  else if(dirty) flushSave();
});
window.addEventListener("online", ()=>{ if(currentUser){ dirty ? flushSave() : pullLatest(false); } });
window.addEventListener("offline", ()=>{ if(currentUser) setSyncStatus("offline"); });
window.addEventListener("pagehide", ()=>{
  // cố gửi nốt thay đổi khi đóng app
  if(currentUser && dirty){
    try{
      fetch("/api/progress", { method: "PUT", keepalive: true, credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ baseRevision: revision, state, summary: buildSummary() }) });
    }catch(e){}
  }
});

/* ============== MÀN HÌNH ============== */
function showScreen(name){
  ["loadingScreen","authScreen","appScreen"].forEach(id=>{ $(id).hidden = (id !== name + "Screen"); });
  if(name !== "app") document.querySelectorAll(".modal-backdrop.open").forEach(m=>m.classList.remove("open"));
}

/* ============== ĐĂNG NHẬP / ĐĂNG KÝ ============== */
function authMsg(text, kind){
  const el = $("authMsg");
  if(!text){ el.hidden = true; return; }
  el.hidden = false; el.className = "auth-msg " + (kind || "err"); el.textContent = text;
}
function showAuth(view, msg, kind){
  showScreen("auth");
  $("authTabs").hidden = (view === "forgot");
  document.querySelectorAll(".auth-tab").forEach(t=>t.classList.toggle("active", t.dataset.view === view));
  document.querySelectorAll("#authScreen .auth-form").forEach(f=>{ f.hidden = f.dataset.view !== view; });
  authMsg(msg, kind);
}
document.querySelectorAll(".auth-tab").forEach(t=> t.addEventListener("click", ()=> showAuth(t.dataset.view)));
document.querySelectorAll("[data-goto]").forEach(b=> b.addEventListener("click", ()=>{
  if(b.dataset.goto === "forgot") $("forgotEmail").value = $("loginEmail").value;
  showAuth(b.dataset.goto);
}));
document.querySelectorAll("[data-eye]").forEach(b=> b.addEventListener("click", ()=>{
  const inp = $(b.dataset.eye);
  inp.type = inp.type === "password" ? "text" : "password";
  b.classList.toggle("on", inp.type === "text");
}));
async function withBusy(form, fn){
  const btn = form.querySelector('button[type=submit]');
  const old = btn.textContent;
  btn.disabled = true; btn.textContent = "Đang xử lý…";
  try{ await fn(); } finally { btn.disabled = false; btn.textContent = old; }
}
const validEmail = (s)=> /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s);

$("loginForm").addEventListener("submit", (e)=>{
  e.preventDefault();
  const email = $("loginEmail").value.trim(), password = $("loginPassword").value;
  if(!validEmail(email)) return authMsg("Email không hợp lệ.");
  if(!password) return authMsg("Hãy nhập mật khẩu.");
  withBusy(e.target, async ()=>{
    authMsg("");
    try{
      const r = await api("/api/auth?action=login", { method: "POST", body: { email, password } });
      $("loginPassword").value = "";
      enterApp(r.user);
    }catch(err){ authMsg(err.message); }
  });
});

$("signupForm").addEventListener("submit", (e)=>{
  e.preventDefault();
  const displayName = $("signupName").value.trim();
  const email = $("signupEmail").value.trim();
  const p1 = $("signupPassword").value, p2 = $("signupPassword2").value;
  if(!validEmail(email)) return authMsg("Email không hợp lệ.");
  if(p1.length < 6) return authMsg("Mật khẩu cần ít nhất 6 ký tự.");
  if(p1 !== p2) return authMsg("Hai mật khẩu không khớp nhau.");
  withBusy(e.target, async ()=>{
    authMsg("");
    try{
      const r = await api("/api/auth?action=register", { method: "POST", body: { email, password: p1, displayName } });
      e.target.reset();
      enterApp(r.user);
    }catch(err){ authMsg(err.message); }
  });
});

$("forgotForm").addEventListener("submit", (e)=>{
  e.preventDefault();
  const email = $("forgotEmail").value.trim();
  const resetCode = $("forgotCode").value.trim();
  const p1 = $("forgotPassword").value, p2 = $("forgotPassword2").value;
  if(!validEmail(email)) return authMsg("Email không hợp lệ.");
  if(!resetCode) return authMsg("Hãy nhập mã khôi phục (RESET_SECRET bạn đặt trên Vercel).");
  if(p1.length < 6) return authMsg("Mật khẩu mới cần ít nhất 6 ký tự.");
  if(p1 !== p2) return authMsg("Hai mật khẩu không khớp nhau.");
  withBusy(e.target, async ()=>{
    try{
      const r = await api("/api/auth?action=reset-password", { method: "POST", body: { email, resetCode, newPassword: p1 } });
      e.target.reset();
      showToast("Đã đặt mật khẩu mới 🔑", "Các thiết bị khác sẽ phải đăng nhập lại bằng mật khẩu mới.");
      enterApp(r.user);
    }catch(err){ authMsg(err.message); }
  });
});

function sessionExpired(){
  teardownUser();
  try{ localStorage.removeItem(LAST_USER_KEY); }catch(e){}
  showAuth("login", "Phiên đăng nhập đã hết hạn hoặc mật khẩu vừa được đổi ở thiết bị khác. Hãy đăng nhập lại.", "info");
}

async function enterApp(user){
  if(currentUser && currentUser.id !== user.id) teardownUser();
  currentUser = user;
  showScreen("loading");
  $("loadingText").textContent = "Đang tải tiến trình của bạn…";
  $("loadingRetry").hidden = true;

  const cache = readCache(user.id);
  let data = null, fetchErr = null;
  try{ data = await api("/api/progress"); }catch(e){ fetchErr = e; }
  if(!currentUser || currentUser.id !== user.id) return; // đã đăng xuất trong lúc chờ
  if(fetchErr && fetchErr.status === 401) return sessionExpired();

  let offerLegacy = false;
  if(fetchErr){
    if(cache){
      state = normalizeState(cache.state); revision = cache.revision || 0; dirty = !!cache.dirty;
      lastSyncError = fetchErr.message;
    } else {
      $("loadingText").textContent = "⚠️ Không tải được tiến trình: " + fetchErr.message;
      $("loadingRetry").hidden = false;
      return;
    }
  } else {
    const serverState = normalizeState(data.state);
    const serverEmpty = data.revision === 0;
    if(cache && cache.dirty){
      // máy này có thay đổi offline chưa lưu → gộp với bản trên máy chủ rồi lưu
      state = cache.revision === data.revision ? normalizeState(cache.state) : mergeStates(data.state, normalizeState(cache.state));
      revision = data.revision; dirty = true;
    } else {
      state = serverState; revision = data.revision; dirty = false;
    }
    offerLegacy = serverEmpty && !dirty && !!readLegacyLocal();
  }
  writeCache();
  showScreen("app");
  activePhase = currentActiveDay() <= 60 ? phaseOf(currentActiveDay()) : 2;
  render();
  renderAccountInfo();
  startPolling();
  setSyncStatus(fetchErr ? (navigator.onLine && fetchErr.status !== 0 ? "error" : "offline") : (dirty ? "saving" : "saved"));
  if(dirty) flushSave();
  if(offerLegacy) setTimeout(offerLegacyImport, 400);
  setupPush(); // gắn lại thiết bị này vào tài khoản (nếu đã cho phép thông báo)
}
$("loadingRetry").addEventListener("click", ()=>{ if(currentUser) enterApp(currentUser); else boot(); });

function teardownUser(){
  stopPolling();
  clearTimeout(saveTimer); clearTimeout(retryTimer);
  currentUser = null;
  state = defaultState(); revision = 0; dirty = false;
  remindLoaded = null; pushInfo = null;
}

function renderAccountInfo(){
  if(!currentUser) return;
  $("helloLine").textContent = "Xin chào, " + currentUser.displayName + " 👋 · Phản xạ phỏng vấn BA · Hướng 6.0–6.5";
  $("accountEmail").textContent = currentUser.email;
  $("nameInput").value = currentUser.displayName;
  $("goalNote").value = state.note || "";
}

/* ---- Tài khoản: đổi tên, ghi chú, đổi mật khẩu, đăng xuất ---- */
$("openAccount").addEventListener("click", ()=>{
  renderAccountInfo();
  $("changePwStatus").textContent = "";
  $("legacyImportStatus").textContent = "";
  $("accountModalBackdrop").classList.add("open");
});
$("syncNowBtn").addEventListener("click", async ()=>{
  setSyncStatus("saving");
  if(dirty) await flushSave(); else await pullLatest(true);
  if(!dirty && !lastSyncError) showMiniToast("✅ Đã đồng bộ");
});
$("nameForm").addEventListener("submit", async (e)=>{
  e.preventDefault();
  const name = $("nameInput").value.trim();
  if(!name) return;
  try{
    const r = await api("/api/auth?action=profile", { method: "POST", body: { displayName: name } });
    currentUser = r.user; writeCache(); renderAccountInfo();
    showMiniToast("✅ Đã lưu tên hiển thị");
  }catch(err){ showMiniToast("⚠️ " + err.message); }
});
let noteTimer = null;
$("goalNote").addEventListener("input", ()=>{
  clearTimeout(noteTimer);
  noteTimer = setTimeout(()=>{ state.note = $("goalNote").value.slice(0, 4000); saveState(); }, 700);
});
$("changePwForm").addEventListener("submit", (e)=>{
  e.preventDefault();
  const st = $("changePwStatus");
  const cur = $("pwCurrent").value, p1 = $("pwNew").value, p2 = $("pwNew2").value;
  if(!cur) return st.textContent = "❌ Hãy nhập mật khẩu hiện tại.";
  if(p1.length < 6) return st.textContent = "❌ Mật khẩu mới cần ít nhất 6 ký tự.";
  if(p1 !== p2) return st.textContent = "❌ Hai mật khẩu mới không khớp nhau.";
  if(p1 === cur) return st.textContent = "❌ Mật khẩu mới phải khác mật khẩu hiện tại.";
  withBusy(e.target, async ()=>{
    st.textContent = "";
    try{
      await api("/api/auth?action=change-password", { method: "POST", body: { currentPassword: cur, newPassword: p1 } });
      e.target.reset();
      st.textContent = "✅ Đã đổi mật khẩu. Các thiết bị khác sẽ phải đăng nhập lại bằng mật khẩu mới.";
    }catch(err){ st.textContent = "❌ " + err.message; }
  });
});
$("logoutBtn").addEventListener("click", ()=> logout(false));
$("logoutAllBtn").addEventListener("click", ()=>{
  if(confirm("Đăng xuất tài khoản khỏi TẤT CẢ thiết bị (máy tính, điện thoại…)?")) logout(true);
});
async function logout(all){
  if(dirty) await flushSave();
  // thiết bị này thôi nhận nhắc của tài khoản này
  try{
    const reg = await getSwReg();
    const sub = reg && await reg.pushManager.getSubscription();
    if(sub){ await api("/api/reminders?action=unsubscribe", { method: "POST", body: { endpoint: sub.endpoint } }); await sub.unsubscribe(); }
  }catch(e){}
  const uid = currentUser && currentUser.id;
  try{ await api("/api/auth?action=" + (all ? "logout-all" : "logout"), { method: "POST" }); }catch(e){}
  try{ if(uid) localStorage.removeItem(cacheKey(uid)); localStorage.removeItem(LAST_USER_KEY); }catch(e){}
  teardownUser();
  showAuth("login", all ? "Đã đăng xuất khỏi mọi thiết bị." : "Đã đăng xuất.", "ok");
}

/* ---- Chuyển dữ liệu từ bản HTML cũ ---- */
function decodeLegacy(str){
  return JSON.parse(decodeURIComponent(escape(atob(str.trim()))));
}
function readLegacyLocal(){
  try{
    const raw = localStorage.getItem(LEGACY_KEY);
    if(!raw) return null;
    const s = normalizeState(JSON.parse(raw));
    return (s.xp > 0 || doneCountOf(s) > 0 || Object.keys(s.learned).length) ? s : null;
  }catch(e){ return null; }
}
function doneCountOf(s){ return DAYS.filter(d=>s.days[d.d].status==="done").length; }
function offerLegacyImport(){
  const legacy = readLegacyLocal();
  if(!legacy) return;
  if(confirm(`Trình duyệt này còn tiến trình của bản cũ (${doneCountOf(legacy)} ngày hoàn thành, ${legacy.xp} XP). Chuyển vào tài khoản của bạn luôn không?`)){
    state = legacy; saveState(); render();
    showToast("Đã chuyển dữ liệu 📥", "Tiến trình cũ đã được lưu vào tài khoản và đồng bộ mọi thiết bị.");
  }
}
$("legacyImportBtn").addEventListener("click", ()=>{
  const btn = $("legacyImportBtn"), st = $("legacyImportStatus");
  const raw = $("legacyImportBox").value;
  if(!raw.trim()){ st.textContent = "Hãy dán mã đồng bộ vào ô bên trên trước."; return; }
  let parsed;
  try{ parsed = decodeLegacy(raw); if(!parsed || typeof parsed !== "object" || !parsed.days) throw 0; }
  catch(e){ st.textContent = "❌ Mã không hợp lệ. Hãy copy lại đúng toàn bộ mã từ bản cũ."; return; }
  if(btn.dataset.confirming !== "1"){
    btn.dataset.confirming = "1";
    btn.textContent = "⚠️ Bấm lần nữa để ghi đè";
    st.textContent = `Mã hợp lệ: ${doneCountOf(normalizeState(parsed))} ngày hoàn thành, ${parsed.xp||0} XP. Tiến trình hiện tại của tài khoản sẽ bị thay thế.`;
    setTimeout(()=>{ btn.dataset.confirming = ""; btn.textContent = "⬇ Nhập tiến trình cũ"; }, 6000);
    return;
  }
  state = normalizeState(parsed);
  saveState(); render();
  btn.dataset.confirming = ""; btn.textContent = "⬇ Nhập tiến trình cũ";
  $("legacyImportBox").value = "";
  st.textContent = "✅ Đã nhập và lưu vào tài khoản!";
  showToast("Đã chuyển dữ liệu 📥", "Tiến trình cũ đã được lưu vào tài khoản và đồng bộ mọi thiết bị.");
});

/* ============== LOGIC HỌC (giữ nguyên từ bản gốc) ============== */
function todayStr(){
  const t = new Date();
  return t.getFullYear()+"-"+String(t.getMonth()+1).padStart(2,"0")+"-"+String(t.getDate()).padStart(2,"0");
}
function dateDiffDays(a,b){
  const da = new Date(a+"T00:00:00"), db = new Date(b+"T00:00:00");
  return Math.round((db-da)/86400000);
}
function registerActivityToday(){
  const t = todayStr();
  if(state.lastActiveDate === t) return;
  if(!state.lastActiveDate){ state.streak = 1; }
  else{
    const diff = dateDiffDays(state.lastActiveDate, t);
    if(diff === 1) state.streak += 1;
    else if(diff > 1) state.streak = 1;
  }
  state.lastActiveDate = t;
}

function getDay(n){ return DAYS.find(d=>d.d===n); }
function currentActiveDay(){
  for(const d of DAYS){ if(state.days[d.d].status === "pending") return d.d; }
  return 61; // all done
}
function effectiveTasks(dayNum){
  const sd = state.days[dayNum];
  const day = getDay(dayNum);
  let list = [];
  (sd.absorbed||[]).forEach(an=>{
    const ad = getDay(an);
    ad.tasks.forEach((t,i)=> list.push({text:t.t, min:t.m, src:an, srcIdx:i}));
  });
  day.tasks.forEach((t,i)=> list.push({text:t.t, min:t.m, src:dayNum, srcIdx:i}));
  return list;
}
function effectiveMinutes(dayNum){
  return effectiveTasks(dayNum).reduce((s,t)=>s+t.min,0);
}
function dayTaskDoneArray(dayNum){
  const sd = state.days[dayNum];
  const need = effectiveTasks(dayNum).length;
  if(sd.taskDone.length !== need){
    const old = sd.taskDone;
    sd.taskDone = new Array(need).fill(false);
    for(let i=1;i<=old.length && i<=need;i++){ sd.taskDone[need-i] = old[old.length-i]; }
  }
  return sd.taskDone;
}

/* ============== XP / LEVEL ============== */
const LEVELS = [
  {min:0, name:"Mới bắt đầu (band tham khảo ~3.5)"},
  {min:7, name:"Tự tin giới thiệu bản thân"},
  {min:21, name:"Phản xạ phỏng vấn BA"},
  {min:36, name:"Sẵn sàng thực chiến"},
  {min:51, name:"Nền tảng hướng 6.0–6.5"},
];
function doneCount(){
  return DAYS.filter(d=>state.days[d.d].status==="done").length;
}
function currentLevel(){
  const dc = doneCount();
  let lvl = LEVELS[0];
  for(const l of LEVELS){ if(dc >= l.min) lvl = l; }
  return lvl;
}

/* ============== COMPLETION / MERGE / STUDY-AHEAD LOGIC ============== */
let currentActiveDayBeforeCompletion = 1;
function completeDay(dayNum){
  const sd = state.days[dayNum];
  const absorbedList = sd.absorbed || [];
  const unitCount = absorbedList.length + 1;
  sd.status = "done";
  if(absorbedList.length) sd.tag = "merged_in";
  else if(!sd.tag) sd.tag = (dayNum > currentActiveDayBeforeCompletion) ? "studied_ahead" : null;
  absorbedList.forEach(an=>{
    state.days[an].status = "done";
    state.days[an].tag = "merged_out";
  });
  state.xp += 50 * unitCount;
  registerActivityToday();
  saveState();
  const remain = remainingHoursInPhase(phaseOf(dayNum));
  showToast("Tuyệt vời! 🎉",
    `Bạn vừa hoàn thành thêm ${Math.round(effectiveMinutes(dayNum)/60*10)/10} giờ thực hành có chủ đích. Còn khoảng ${remain} giờ nữa để hoàn tất mục tiêu phỏng vấn BA trong giai đoạn này!`);
}

function markBusy(dayNum){
  if(dayNum >= 60){ showToast("Không thể dời ⚠️","Đây là ngày cuối cùng của lộ trình, hãy cố gắng hoàn thành khi có thể."); return false; }
  let target = dayNum + 1;
  while(target <= 60 && state.days[target].status === "done"){ target++; }
  if(target > 60){ showToast("Không thể dời ⚠️","Không còn ngày nào phía sau để gộp vào."); return false; }
  const sd = state.days[dayNum];
  sd.status = "done";
  sd.tag = "merged_out";
  const td = state.days[target];
  td.absorbed = (td.absorbed||[]).concat([dayNum]);
  saveState();
  render();
  showToast("Đã dời lịch 📦", `Nhiệm vụ ngày ${dayNum} đã được gộp sang ngày ${target} (buổi học ${Math.round(effectiveMinutes(target)/60)} tiếng).`);
  return true;
}

function phaseOf(dayNum){ return WEEK_META[getDay(dayNum).week].phase; }
function remainingHoursInPhase(phase){
  const list = DAYS.filter(d=>WEEK_META[d.week].phase===phase && state.days[d.d].status!=="done");
  const mins = list.reduce((s,d)=> s + effectiveMinutes(d.d), 0);
  return Math.max(0, Math.round(mins/60));
}

/* ============== BADGES ============== */
function computeBadges(){
  const dc = doneCount();
  return [
    {key:"w1", label:"🏁 Hoàn thành Tuần 1", earned: DAYS.filter(d=>d.week===1).every(d=>state.days[d.d].status==="done")},
    {key:"p1", label:"🎯 Hoàn tất Giai đoạn 1", earned: DAYS.filter(d=>WEEK_META[d.week].phase===1).every(d=>state.days[d.d].status==="done")},
    {key:"streak7", label:"🔥 Streak 7 ngày", earned: state.streak>=7},
    {key:"streak21", label:"🔥 Streak 21 ngày", earned: state.streak>=21},
    {key:"half", label:"🌗 Nửa chặng đường (30 ngày)", earned: dc>=30},
    {key:"all", label:"🏆 Hoàn thành 60 ngày", earned: dc>=60},
  ];
}

/* ============== RENDER ============== */
let activePhase = 1;
let openDayNum = null;

function render(){
  renderHeaderStats();
  renderWeeks();
}

function renderHeaderStats(){
  $("streakVal").textContent = state.streak;
  $("xpVal").textContent = state.xp;
  $("levelName").textContent = currentLevel().name;
  const dc = doneCount();
  $("overallBar").style.width = Math.round(dc/60*100)+"%";
  $("overallText").textContent = `${dc} / 60 ngày hoàn thành`;
  const totalMin = DAYS.filter(d=>state.days[d.d].status==="done" && state.days[d.d].tag!=="merged_out")
    .reduce((s,d)=> s + effectiveMinutes(d.d), 0);
  $("overallHours").textContent = `${Math.round(totalMin/6)/10} giờ thực hành`;
  const bw = $("badgesWrap");
  bw.innerHTML = "";
  computeBadges().forEach(b=>{
    const el = document.createElement("div");
    el.className = "badge"+(b.earned?" earned":"");
    el.textContent = b.label;
    bw.appendChild(el);
  });
  document.querySelectorAll(".tab-btn").forEach(btn=>{
    btn.classList.toggle("active", Number(btn.dataset.phase)===activePhase);
  });
  const banner = $("banner1");
  const cad = currentActiveDay();
  banner.style.display = "flex";
  if(cad<=60){
    const d = getDay(cad);
    const sd = state.days[cad];
    const tagTxt = sd.absorbed && sd.absorbed.length ? ` · 🟠 Ngày gộp (${Math.round(effectiveMinutes(cad)/60)} tiếng, gộp từ ngày ${sd.absorbed.join(", ")})` : "";
    banner.innerHTML = `📌 <span>Hôm nay nên học: <b>Ngày ${cad} — ${escapeHtml(d.title)}</b>${tagTxt}</span>`;
  } else {
    banner.innerHTML = `🎉 <span>Bạn đã hoàn thành toàn bộ 60 ngày! Hãy xem lại Flashcard để ôn tập duy trì phản xạ.</span>`;
  }
}

const UNIT_COLORS = ["green","blue","purple","orange"];
function renderWeeks(){
  const cont = $("weeksContainer");
  cont.innerHTML = "";
  const weeksInPhase = Object.keys(WEEK_META).filter(w=>WEEK_META[w].phase===activePhase).map(Number).sort((a,b)=>a-b);
  const cad = currentActiveDay();
  weeksInPhase.forEach((w,wi)=>{
    const wrap = document.createElement("div");
    wrap.className = "week-block";
    const daysInWeek = DAYS.filter(d=>d.week===w);
    const doneInWeek = daysInWeek.filter(d=>state.days[d.d].status==="done").length;
    const colorClass = UNIT_COLORS[wi % UNIT_COLORS.length];
    const subtitle = WEEK_META[w].title.includes("·") ? WEEK_META[w].title.split("·")[1].trim() : WEEK_META[w].title;
    wrap.innerHTML = `<div class="week-banner banner-${colorClass}">
      <div><div class="wb-label">TUẦN ${w}</div><div class="wb-title">${escapeHtml(subtitle)}</div></div>
      <div class="wb-progress">${doneInWeek}/${daysInWeek.length}</div>
    </div>`;
    const path = document.createElement("div");
    path.className = "path";
    daysInWeek.forEach((d,i)=>{
      const sd = state.days[d.d];
      const node = document.createElement("div");
      let stateClass = "upcoming";
      if(sd.status==="done") stateClass = sd.tag==="studied_ahead" ? "ahead" : "done";
      else if(d.d===cad) stateClass = "today";
      node.className = "day-node " + stateClass + (i%2===0 ? " node-left" : " node-right");
      let sub = "";
      if(d.d===cad) sub = "Hôm nay";
      else if(sd.tag==="studied_ahead") sub = "Đã học trước";
      else if(sd.tag==="merged_in") sub = `Ngày gộp ${Math.round(effectiveMinutes(d.d)/60)}h`;
      else if(sd.status==="done") sub = "Hoàn thành";
      let icon = sd.status==="done" ? (sd.tag==="studied_ahead" ? "★" : "✓") : (d.d===cad ? "▶" : d.d);
      node.innerHTML = `
        <div class="node-circle">${icon}</div>
        <div class="node-label">Ngày ${d.d}<br>${escapeHtml(d.title)}</div>
        ${sub ? `<div class="node-sub">${escapeHtml(sub)}</div>` : ""}
      `;
      node.addEventListener("click", ()=> openDay(d.d));
      path.appendChild(node);
    });
    wrap.appendChild(path);
    cont.appendChild(wrap);
  });
}

function escapeHtml(s){
  return String(s).replace(/[&<>"']/g, c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
}

/* ============== DAY MODAL ============== */
let isRecording = false;
function refreshOpenDayModal(){
  // thiết bị khác vừa cập nhật → vẽ lại ngày đang mở (trừ khi đang ghi âm)
  if(openDayNum && $("dayModalBackdrop").classList.contains("open") && !isRecording && document.activeElement !== $("dayNote")) openDay(openDayNum, true);
}
function openDay(dayNum, keepScroll){
  openDayNum = dayNum;
  const scrollTop = $("dayModalBody").scrollTop;
  currentActiveDayBeforeCompletion = currentActiveDay();
  const d = getDay(dayNum);
  const sd = state.days[dayNum];
  $("dayModalTitle").textContent = `Ngày ${dayNum} — ${d.title}`;
  $("dayModalSub").textContent = WEEK_META[d.week].title;

  const tasks = effectiveTasks(dayNum);
  const taskDone = dayTaskDoneArray(dayNum);
  const isDone = sd.status === "done";
  const isAheadCandidate = (dayNum > currentActiveDayBeforeCompletion) && !isDone;
  const isCurrent = (dayNum === currentActiveDayBeforeCompletion) && !isDone;

  let html = "";
  if(isAheadCandidate){
    html += `<div class="banner">🚀 Bạn đang <b>học trước</b> ngày này. Khi hoàn thành, ngày sẽ được đánh dấu "Đã học trước" và bạn vẫn tiếp tục lịch bình thường ở ngày hiện tại.</div>`;
  }
  if(sd.tag === "merged_in" || (sd.absorbed && sd.absorbed.length)){
    html += `<div class="banner">🟠 Đây là <b>ngày gộp ${Math.round(effectiveMinutes(dayNum)/60)} tiếng</b> (đã gộp nội dung từ ngày ${sd.absorbed.join(", ")} vì bạn từng đánh dấu bận). Cố gắng hoàn thành trọn vẹn nhé!</div>`;
  }
  if(isDone){
    html += `<div class="banner">✅ Ngày này đã hoàn thành${sd.tag==="studied_ahead"?" (học trước)":""}${sd.tag==="merged_out"?" — nội dung đã được gộp sang ngày sau":""}.</div>`;
  }

  const doneN = taskDone.filter(Boolean).length;
  html += `<div class="section-title">✅ Checklist nhiệm vụ (${doneN}/${tasks.length} · ~${Math.round(effectiveMinutes(dayNum)/60*10)/10} giờ)</div>`;
  tasks.forEach((t,i)=>{
    const checked = taskDone[i];
    html += `<div class="task-row ${checked?"checked":""}">
      <input type="checkbox" id="task_${i}" data-idx="${i}" ${checked?"checked":""} ${isDone?"disabled":""}>
      <label for="task_${i}">${escapeHtml(t.text)}${t.src!==dayNum?' <i style="color:var(--muted-light);font-size:11px;">(gộp từ ngày '+t.src+')</i>':''}</label>
      <span class="tmin">${t.min}p</span>
    </div>`;
  });

  html += `<div class="section-title">💬 Câu mẫu ngắn dễ nhớ</div>`;
  d.phrases.forEach((p,i)=>{
    const key = dayNum+"_"+i;
    const learned = !!state.learned[key];
    html += `<div class="phrase-card">
      <div class="phrase-en">${escapeHtml(p.en)}</div>
      <div class="phrase-vi">${escapeHtml(p.vi)}</div>
      <div class="phrase-actions">
        <button class="mini-btn" data-speak="${encodeURIComponent(p.en)}" data-rate="0.75">🐢 Chậm</button>
        <button class="mini-btn" data-speak="${encodeURIComponent(p.en)}" data-rate="1">▶ Bình thường</button>
        <button class="mini-btn ${learned?"learned":""}" data-learn="${key}">${learned?"✓ Đã thuộc":"Đánh dấu đã thuộc"}</button>
      </div>
    </div>`;
  });

  html += `<div class="section-title">🎙 Luyện ghi âm giọng nói</div>
  <div class="recorder-box">
    <div class="rec-row">
      <button class="btn btn-outline" id="recStart"><span class="rec-dot" id="recDot"></span>⏺ Bắt đầu ghi âm</button>
      <button class="btn btn-outline" id="recStop" disabled>⏹ Dừng</button>
    </div>
    <div class="rec-note" id="recNote">Ghi âm lại phần luyện nói của bạn để nghe lại và tự sửa lỗi phát âm.</div>
    <audio id="recAudio" controls style="display:none;"></audio>
  </div>`;

  html += `<div class="section-title">📝 Ghi chú của bạn</div>
  <textarea class="ics-box day-note" id="dayNote" maxlength="4000" placeholder="Từ mới, lỗi phát âm cần sửa, cảm nhận buổi học… (tự lưu & đồng bộ)">${escapeHtml(sd.note || "")}</textarea>`;

  html += `<div class="btn-row">`;
  if(!isDone){
    html += `<button class="btn btn-primary" id="completeDayBtn" ${doneN<tasks.length?"disabled":""}>✓ Hoàn thành ngày này</button>`;
    if(isCurrent){
      html += `<button class="btn btn-warn" id="markBusyBtn">📦 Đánh dấu bận / dời sang ngày sau</button>`;
    }
  } else {
    html += `<button class="btn btn-outline" id="reopenFlash">🗂 Ôn câu mẫu bằng Flashcard</button>`;
  }
  html += `</div>`;

  $("dayModalBody").innerHTML = html;
  bindDayModalEvents(dayNum);
  $("dayModalBackdrop").classList.add("open");
  $("dayModalBody").scrollTop = keepScroll ? scrollTop : 0;
}

function bindDayModalEvents(dayNum){
  const body = $("dayModalBody");
  body.querySelectorAll('input[type=checkbox][data-idx]').forEach(cb=>{
    cb.addEventListener("change", ()=>{
      const idx = Number(cb.dataset.idx);
      const arr = dayTaskDoneArray(dayNum);
      arr[idx] = cb.checked;
      saveState();
      cb.closest(".task-row").classList.toggle("checked", cb.checked);
      const btn = $("completeDayBtn");
      if(btn) btn.disabled = arr.filter(Boolean).length < arr.length;
      const sectionTitle = body.querySelector(".section-title");
      if(sectionTitle) sectionTitle.textContent = `✅ Checklist nhiệm vụ (${arr.filter(Boolean).length}/${arr.length} · ~${Math.round(effectiveMinutes(dayNum)/60*10)/10} giờ)`;
    });
  });

  body.querySelectorAll('[data-speak]').forEach(btn=>{
    btn.addEventListener("click", ()=> speakText(decodeURIComponent(btn.dataset.speak), Number(btn.dataset.rate)));
  });

  body.querySelectorAll('[data-learn]').forEach(btn=>{
    btn.addEventListener("click", ()=>{
      const key = btn.dataset.learn;
      state.learned[key] = !state.learned[key];
      saveState();
      btn.classList.toggle("learned", !!state.learned[key]);
      btn.textContent = state.learned[key] ? "✓ Đã thuộc" : "Đánh dấu đã thuộc";
    });
  });

  const completeBtn = $("completeDayBtn");
  if(completeBtn){
    completeBtn.addEventListener("click", ()=>{
      completeDay(dayNum);
      closeModal($("dayModalBackdrop"));
      render();
    });
  }
  const busyBtn = $("markBusyBtn");
  if(busyBtn){
    busyBtn.addEventListener("click", ()=>{
      if(busyBtn.dataset.confirming === "1"){
        if(markBusy(dayNum)) closeModal($("dayModalBackdrop"));
      } else {
        busyBtn.dataset.confirming = "1";
        busyBtn.textContent = "⚠️ Bấm lần nữa để xác nhận dời sang ngày sau";
        setTimeout(()=>{ busyBtn.dataset.confirming=""; busyBtn.textContent="📦 Đánh dấu bận / dời sang ngày sau"; }, 4000);
      }
    });
  }
  const reopenFlash = $("reopenFlash");
  if(reopenFlash){
    reopenFlash.addEventListener("click", ()=>{
      closeModal($("dayModalBackdrop"));
      openFlashModal();
    });
  }

  const noteBox = $("dayNote");
  let dayNoteTimer = null;
  noteBox.addEventListener("input", ()=>{
    clearTimeout(dayNoteTimer);
    dayNoteTimer = setTimeout(()=>{ state.days[dayNum].note = noteBox.value.slice(0, 4000); saveState(); }, 700);
  });

  // recorder
  let mediaRecorder=null, chunks=[], stream=null;
  const recStart = $("recStart"), recStop = $("recStop"), recDot = $("recDot"), recNote = $("recNote"), recAudio = $("recAudio");
  recStart.addEventListener("click", async ()=>{
    try{
      stream = await navigator.mediaDevices.getUserMedia({audio:true});
      chunks = [];
      mediaRecorder = new MediaRecorder(stream);
      mediaRecorder.ondataavailable = e=>{ if(e.data.size>0) chunks.push(e.data); };
      mediaRecorder.onstop = ()=>{
        const blob = new Blob(chunks, {type: mediaRecorder.mimeType || "audio/webm"});
        recAudio.src = URL.createObjectURL(blob);
        recAudio.style.display = "block";
        stream.getTracks().forEach(t=>t.stop());
        recDot.classList.remove("live");
        isRecording = false;
      };
      mediaRecorder.start();
      isRecording = true;
      recDot.classList.add("live");
      recNote.textContent = "Đang ghi âm... hãy nói to, rõ ràng.";
      recStart.disabled = true;
      recStop.disabled = false;
    }catch(err){
      recNote.textContent = "Không truy cập được micro. Hãy cho phép quyền micro cho trang này trong cài đặt trình duyệt rồi thử lại.";
    }
  });
  recStop.addEventListener("click", ()=>{
    if(mediaRecorder && mediaRecorder.state !== "inactive") mediaRecorder.stop();
    recStart.disabled = false;
    recStop.disabled = true;
    recNote.textContent = "Đã ghi xong — nghe lại bên dưới và tự nhận xét phát âm của bạn.";
  });
}

/* ============== TTS ============== */
// Chuẩn bị câu cho giọng đọc: chỗ trống "___" / "_ _ _" thành một nhịp ngắt thay vì đọc "underscore"
function textForSpeech(text){
  return String(text)
    .replace(/\s*(?:_+\s*)+/g, ", ")   // chỗ trống để tự điền → ngắt nhịp
    .replace(/\s*,(\s*,)+/g, ",")      // gộp dấu phẩy thừa
    .replace(/,\s*([.?!])/g, "$1")     // bỏ dấu phẩy ngay trước dấu chấm câu
    .replace(/\s{2,}/g, " ")
    .trim();
}
function speakText(text, rate){
  try{
    if(!("speechSynthesis" in window)) return;
    window.speechSynthesis.cancel();
    const u = new SpeechSynthesisUtterance(textForSpeech(text));
    u.lang = "en-US";
    u.rate = rate || 1;
    window.speechSynthesis.speak(u);
  }catch(e){}
}

/* ============== TOAST ============== */
let toastTimer=null;
function showToast(title, body){
  const t = $("toast");
  $("toastTitle").textContent = title;
  $("toastBody").textContent = body;
  t.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(()=> t.classList.remove("show"), 7000);
}
function showMiniToast(text){ showToast(text, ""); clearTimeout(toastTimer); toastTimer = setTimeout(()=> $("toast").classList.remove("show"), 2600); }

/* ============== MODAL HELPERS ============== */
function closeModal(backdrop){ backdrop.classList.remove("open"); }
document.querySelectorAll(".modal-backdrop").forEach(bd=>{
  bd.addEventListener("click", (e)=>{ if(e.target===bd) closeModal(bd); });
  bd.querySelectorAll("[data-close]").forEach(btn=> btn.addEventListener("click", ()=>closeModal(bd)));
});
$("dayModalBackdrop").addEventListener("click", ()=>{ if(!$("dayModalBackdrop").classList.contains("open")) openDayNum = null; });

/* ============== TABS ============== */
$("tabPhase1").addEventListener("click", ()=>{ activePhase=1; render(); });
$("tabPhase2").addEventListener("click", ()=>{ activePhase=2; render(); });

$("openToday").addEventListener("click", ()=>{
  const cad = currentActiveDay();
  if(cad<=60){
    activePhase = phaseOf(cad);
    render();
    openDay(cad);
  } else {
    openFlashModal();
  }
});

/* ============== TIMER ============== */
let timerTotalSec = 25*60;
let timerRemaining = 25*60;
let timerRunning = false;
let timerInterval = null;
let pomodoroCycle = 0;
let pomodoroPhase = "work"; // work | break | longbreak
let pomodoroTargetMin = 25;
let longSessionElapsedMin = 0;

function fmt(sec){
  const m = Math.floor(sec/60), s = sec%60;
  return String(m).padStart(2,"0")+":"+String(s).padStart(2,"0");
}
function beep(freq, dur){
  try{
    const ctx = new (window.AudioContext||window.webkitAudioContext)();
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.frequency.value = freq;
    osc.connect(gain); gain.connect(ctx.destination);
    gain.gain.setValueAtTime(0.18, ctx.currentTime);
    osc.start();
    osc.stop(ctx.currentTime + dur);
    setTimeout(()=>ctx.close(), (dur+0.1)*1000);
  }catch(e){}
}
function playAlarm(){ beep(880,0.18); setTimeout(()=>beep(1046,0.22),220); }

function setTimerMode(min){
  pomodoroTargetMin = min;
  if(min <= 50){
    timerTotalSec = min*60;
    timerRemaining = timerTotalSec;
    pomodoroPhase = "work";
    $("timerPhaseLabel").textContent = `Phiên tập trung ${min} phút`;
  } else {
    timerTotalSec = 25*60;
    timerRemaining = timerTotalSec;
    pomodoroCycle = 0;
    pomodoroPhase = "work";
    $("timerPhaseLabel").textContent = `Buổi ${min===240?"gộp 4 tiếng":"2 tiếng"} · Phiên làm việc 1`;
  }
  updateTimerUI();
}
function updateTimerUI(){
  $("timerDisplay").textContent = fmt(timerRemaining);
  const pct = 100 - Math.round(timerRemaining/timerTotalSec*100);
  $("timerBarInner").style.width = pct+"%";
}
function tickTimer(){
  timerRemaining--;
  if(timerRemaining < 0){
    playAlarm();
    if(pomodoroTargetMin <= 50){
      pauseTimer();
      $("timerPhaseLabel").textContent = "Hoàn thành phiên! 🎉";
      timerRemaining = 0;
    } else {
      advancePomodoro();
    }
  }
  updateTimerUI();
}
function advancePomodoro(){
  if(pomodoroPhase === "work"){
    longSessionElapsedMin += 25;
    pomodoroCycle++;
    if(longSessionElapsedMin >= pomodoroTargetMin){
      pauseTimer();
      $("timerPhaseLabel").textContent = "Đã hoàn thành buổi học! 🎉";
      timerRemaining = 0; updateTimerUI();
      return;
    }
    const isLong = pomodoroCycle % 4 === 0;
    pomodoroPhase = isLong ? "longbreak" : "break";
    timerTotalSec = (isLong?15:5)*60;
    timerRemaining = timerTotalSec;
    $("timerPhaseLabel").textContent = isLong ? "Nghỉ dài 15 phút ☕" : "Nghỉ ngắn 5 phút 💧";
  } else {
    pomodoroPhase = "work";
    timerTotalSec = 25*60;
    timerRemaining = timerTotalSec;
    $("timerPhaseLabel").textContent = `Phiên làm việc ${pomodoroCycle+1} (đã học ${longSessionElapsedMin} phút)`;
  }
}
function startTimer(){ if(timerRunning) return; timerRunning = true; timerInterval = setInterval(tickTimer, 1000); }
function pauseTimer(){ timerRunning = false; clearInterval(timerInterval); }
function resetTimer(){ pauseTimer(); longSessionElapsedMin = 0; pomodoroCycle = 0; setTimerMode(pomodoroTargetMin); }

$("timerOpts").addEventListener("click",(e)=>{
  const btn = e.target.closest(".chip-opt");
  if(!btn) return;
  document.querySelectorAll("#timerOpts .chip-opt").forEach(b=>b.classList.remove("active"));
  btn.classList.add("active");
  pauseTimer();
  longSessionElapsedMin = 0; pomodoroCycle = 0;
  setTimerMode(Number(btn.dataset.min));
});
$("timerStart").addEventListener("click", startTimer);
$("timerPause").addEventListener("click", pauseTimer);
$("timerReset").addEventListener("click", resetTimer);
$("openTimer").addEventListener("click", ()=> $("timerModalBackdrop").classList.add("open"));
setTimerMode(25);

/* ============== FLASHCARDS ============== */
let flashDeck = [];
let flashIdx = 0;
let flashFilterTodo = false;

function buildFlashDeck(){
  const list = [];
  DAYS.forEach(d=> d.phrases.forEach((p,i)=>{
    const key = d.d+"_"+i;
    if(flashFilterTodo && state.learned[key]) return;
    list.push({key, en:p.en, vi:p.vi, day:d.d});
  }));
  return list;
}
function renderFlashcard(){
  if(flashDeck.length===0){
    $("flashFront").textContent = "🎉 Không còn thẻ nào!";
    $("flashBack").textContent = "Hãy bỏ lọc 'Chưa thuộc' để xem lại toàn bộ.";
    $("flashCounter").textContent = "0 / 0 thẻ";
    return;
  }
  if(flashIdx >= flashDeck.length) flashIdx = 0;
  if(flashIdx < 0) flashIdx = flashDeck.length-1;
  const card = flashDeck[flashIdx];
  $("flashcard").classList.remove("flipped");
  $("flashFront").textContent = card.en;
  $("flashBack").textContent = card.vi + "  (Ngày "+card.day+")";
  $("flashCounter").textContent = `${flashIdx+1} / ${flashDeck.length} thẻ`;
}
function openFlashModal(){
  flashDeck = buildFlashDeck();
  flashIdx = 0;
  renderFlashcard();
  $("flashModalBackdrop").classList.add("open");
}
$("openFlash").addEventListener("click", openFlashModal);
$("flashcard").addEventListener("click", ()=> $("flashcard").classList.toggle("flipped"));
$("flashNext").addEventListener("click", ()=>{ flashIdx++; renderFlashcard(); });
$("flashPrev").addEventListener("click", ()=>{ flashIdx--; renderFlashcard(); });
$("flashShuffle").addEventListener("click", ()=>{
  for(let i=flashDeck.length-1;i>0;i--){ const j=Math.floor(Math.random()*(i+1)); [flashDeck[i],flashDeck[j]]=[flashDeck[j],flashDeck[i]]; }
  flashIdx=0; renderFlashcard();
});
$("flashFilterAll").addEventListener("click", ()=>{
  flashFilterTodo=false;
  $("flashFilterAll").classList.add("active");
  $("flashFilterTodo").classList.remove("active");
  flashDeck = buildFlashDeck(); flashIdx=0; renderFlashcard();
});
$("flashFilterTodo").addEventListener("click", ()=>{
  flashFilterTodo=true;
  $("flashFilterTodo").classList.add("active");
  $("flashFilterAll").classList.remove("active");
  flashDeck = buildFlashDeck(); flashIdx=0; renderFlashcard();
});
$("flashLearn").addEventListener("click", ()=>{
  if(!flashDeck.length) return;
  state.learned[flashDeck[flashIdx].key] = true;
  saveState();
  if(flashFilterTodo){ flashDeck.splice(flashIdx,1); if(flashIdx>=flashDeck.length) flashIdx=0; }
  renderFlashcard();
  render();
});
$("flashUnlearn").addEventListener("click", ()=>{
  if(!flashDeck.length) return;
  state.learned[flashDeck[flashIdx].key] = false;
  saveState();
  renderFlashcard();
  render();
});

/* ============== NHẮC LỊCH: THÔNG BÁO ĐẨY ============== */
const isIOS = /iphone|ipad|ipod/i.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
const isStandalone = window.matchMedia("(display-mode: standalone)").matches || navigator.standalone === true;
const pushSupported = "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;
const isSecure = location.protocol === "https:" || location.hostname === "localhost" || location.hostname === "127.0.0.1";
let swRegPromise = null;
let remindLoaded = null; // cài đặt nhắc đã tải từ máy chủ
let pushInfo = null;     // { pushConfigured, vapidPublicKey, devices }

if("serviceWorker" in navigator && isSecure){
  swRegPromise = navigator.serviceWorker.register("sw.js").catch(()=>null);
}
async function getSwReg(){
  if(!swRegPromise) return null;
  const reg = await swRegPromise;
  return reg ? navigator.serviceWorker.ready : null;
}
function b64ToUint8(b64){
  const pad = "=".repeat((4 - b64.length % 4) % 4);
  const raw = atob((b64 + pad).replace(/-/g, "+").replace(/_/g, "/"));
  return Uint8Array.from([...raw].map(c=>c.charCodeAt(0)));
}
function sameKey(sub, key){
  try{
    const k = sub.options && sub.options.applicationServerKey;
    if(!k) return true;
    const a = new Uint8Array(k), b = b64ToUint8(key);
    return a.length === b.length && a.every((v,i)=>v===b[i]);
  }catch(e){ return true; }
}
async function loadPushInfo(){
  if(!pushInfo){
    const r = await api("/api/reminders");
    pushInfo = { pushConfigured: r.pushConfigured, vapidPublicKey: r.vapidPublicKey, devices: r.devices };
    remindLoaded = r.settings;
  }
  return pushInfo;
}
async function subscribeThisDevice(){
  const info = await loadPushInfo();
  if(!info.pushConfigured) throw new Error("Máy chủ chưa cấu hình VAPID (Bước 6 trong hướng dẫn).");
  const reg = await getSwReg();
  if(!reg) throw new Error("Trình duyệt chưa sẵn sàng (service worker). Tải lại trang rồi thử lại.");
  let sub = await reg.pushManager.getSubscription();
  if(sub && !sameKey(sub, info.vapidPublicKey)){ await sub.unsubscribe(); sub = null; }
  if(!sub) sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64ToUint8(info.vapidPublicKey) });
  const j = sub.toJSON();
  await api("/api/reminders?action=subscribe", { method: "POST", body: { endpoint: j.endpoint, keys: j.keys } });
  return sub;
}
// Gọi khi đăng nhập: nếu thiết bị đã cho phép thông báo thì gắn lại vào tài khoản hiện tại
async function setupPush(){
  if(!pushSupported || !isSecure || Notification.permission !== "granted") return;
  try{ await subscribeThisDevice(); }catch(e){ console.warn("setupPush", e.message); }
}

async function renderPushStatus(){
  const box = $("pushDeviceStatus"), en = $("pushEnableBtn"), dis = $("pushDisableBtn");
  const set = (cls, html, showEnable, showDisable)=>{
    box.className = "device-status " + cls; box.innerHTML = html;
    en.hidden = !showEnable; dis.hidden = !showDisable;
  };
  let info = null;
  try{ info = await loadPushInfo(); }catch(e){ return set("bad", "⚠️ Không tải được cài đặt nhắc: " + escapeHtml(e.message), false, false); }
  if(!info.pushConfigured) return set("warn", "⚙️ Máy chủ chưa bật thông báo đẩy: cần thêm <b>VAPID_PUBLIC_KEY</b>, <b>VAPID_PRIVATE_KEY</b>, <b>CRON_SECRET</b> trên Vercel (Bước 6 trong hướng dẫn). Trong lúc chờ, dùng <b>Cách 2 · Thêm vào lịch</b> bên dưới nhé.", false, false);
  if(!isSecure) return set("warn", "Thông báo đẩy chỉ chạy khi mở app bằng link <b>https://</b> của Vercel.", false, false);
  if(isIOS && !isStandalone) return set("warn", "📱 <b>iPhone/iPad:</b> phải cài app ra màn hình chính trước:<br>1. Mở trang này bằng <b>Safari</b><br>2. Bấm nút <b>Chia sẻ</b> (ô vuông có mũi tên ↑)<br>3. Chọn <b>Thêm vào MH chính</b><br>4. Mở app từ biểu tượng mới, đăng nhập, rồi vào lại 🔔 Nhắc học.<br><small>(Cần iOS 16.4 trở lên)</small>", false, false);
  if(!pushSupported) return set("bad", "Trình duyệt này không hỗ trợ thông báo đẩy. Trên Android hãy dùng <b>Chrome</b>; trên máy tính dùng Chrome/Edge/Firefox.", false, false);
  if(Notification.permission === "denied") return set("bad", "🚫 Bạn đã <b>chặn</b> thông báo cho trang này. Mở cài đặt trình duyệt → Quyền của trang web → Thông báo → cho phép, rồi tải lại trang.", false, false);
  let sub = null;
  try{ const reg = await getSwReg(); sub = reg && await reg.pushManager.getSubscription(); }catch(e){}
  if(Notification.permission === "granted" && sub) return set("ok", "✅ Thiết bị này <b>đã bật</b> thông báo. Bạn sẽ nhận nhắc học theo giờ cài đặt bên dưới.", false, true);
  set("", "Thiết bị này <b>chưa bật</b> thông báo. Bấm nút dưới đây rồi chọn <b>Cho phép</b>. Làm trên <b>từng</b> thiết bị muốn nhận nhắc (điện thoại, máy tính…).", true, false);
}

$("pushEnableBtn").addEventListener("click", async ()=>{
  const btn = $("pushEnableBtn"); btn.disabled = true;
  try{
    const perm = await Notification.requestPermission();
    if(perm !== "granted"){ showMiniToast("Bạn chưa cho phép thông báo"); return; }
    await subscribeThisDevice();
    if(!$("remEnabled").checked){ $("remEnabled").checked = true; await saveReminder(true); }
    showMiniToast("✅ Đã bật thông báo trên thiết bị này");
  }catch(e){
    $("remStatus").textContent = "❌ " + ((e && e.message) || e);
  }finally{
    btn.disabled = false;
    renderPushStatus();
  }
});
$("pushDisableBtn").addEventListener("click", async ()=>{
  try{
    const reg = await getSwReg();
    const sub = reg && await reg.pushManager.getSubscription();
    if(sub){ await api("/api/reminders?action=unsubscribe", { method: "POST", body: { endpoint: sub.endpoint } }); await sub.unsubscribe(); }
    showMiniToast("Đã tắt thông báo trên thiết bị này");
  }catch(e){ $("remStatus").textContent = "❌ " + ((e && e.message) || e); }
  renderPushStatus();
});

/* ---- Cài đặt giờ nhắc (lưu theo tài khoản) ---- */
function selectedWeekdays(){ return [...document.querySelectorAll("#remWeekdays .wd.on")].map(b=>Number(b.dataset.wd)).sort(); }
document.querySelectorAll("#remWeekdays .wd").forEach(b=> b.addEventListener("click", ()=> b.classList.toggle("on")));

function fillReminderForm(s){
  $("remEnabled").checked = !!s.enabled;
  $("remTime").value = s.remindTime || "19:00";
  $("remTime2").value = s.secondTime || "";
  $("remSkipDone").checked = s.skipIfDone !== false;
  document.querySelectorAll("#remWeekdays .wd").forEach(b=> b.classList.toggle("on", (s.weekdays||[]).includes(Number(b.dataset.wd))));
  $("icsTime").value = $("remTime").value;
}
async function saveReminder(quiet){
  const st = $("remStatus");
  const settings = {
    enabled: $("remEnabled").checked,
    remindTime: $("remTime").value || "19:00",
    secondTime: $("remTime2").value || "",
    weekdays: selectedWeekdays(),
    skipIfDone: $("remSkipDone").checked,
    timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || "Asia/Ho_Chi_Minh",
  };
  if(!settings.weekdays.length){ st.textContent = "❌ Hãy chọn ít nhất 1 ngày trong tuần."; return false; }
  try{
    const r = await api("/api/reminders", { method: "PUT", body: { settings } });
    remindLoaded = r.settings;
    if(!quiet) st.textContent = r.settings.enabled
      ? `✅ Đã lưu! Sẽ nhắc lúc ${r.settings.remindTime}${r.settings.secondTime ? " và " + r.settings.secondTime + " (nếu chưa học)" : ""} trên mọi thiết bị đã bật thông báo.`
      : "✅ Đã lưu. Nhắc hằng ngày đang TẮT.";
    return true;
  }catch(e){ st.textContent = "❌ Không lưu được: " + e.message; return false; }
}
$("remSaveBtn").addEventListener("click", async ()=>{
  const b = $("remSaveBtn"); b.disabled = true;
  try{ await saveReminder(false); } finally { b.disabled = false; }
});
$("pushTestBtn").addEventListener("click", async ()=>{
  const st = $("remStatus"), b = $("pushTestBtn");
  b.disabled = true; st.textContent = "Đang gửi thử…";
  try{
    const r = await api("/api/reminders?action=test", { method: "POST" });
    if(!r.devices) st.textContent = "⚠️ Tài khoản chưa có thiết bị nào bật thông báo. Bấm \"Bật thông báo trên thiết bị này\" trước.";
    else st.textContent = `📨 Đã gửi tới ${r.sent}/${r.devices} thiết bị. Nếu sau ~10 giây chưa thấy, xem mục "Lỗi thường gặp" trong hướng dẫn.` + (r.errors && r.errors.length ? " Lỗi: " + r.errors.join("; ") : "");
  }catch(e){
    st.textContent = "❌ Gửi thử thất bại: " + e.message;
  }finally{ b.disabled = false; }
});

/* ---- Cài app (Android/Chrome) ---- */
let deferredInstall = null;
window.addEventListener("beforeinstallprompt", (e)=>{ e.preventDefault(); deferredInstall = e; $("installAppBtn").hidden = false; });
$("installAppBtn").addEventListener("click", async ()=>{
  if(!deferredInstall) return;
  deferredInstall.prompt();
  await deferredInstall.userChoice;
  deferredInstall = null; $("installAppBtn").hidden = true;
});

/* ============== NHẮC LỊCH: GOOGLE CALENDAR & FILE .ICS ============== */
const APP_URL = location.origin + location.pathname.replace(/index\.html$/, "");
function pad2(n){ return String(n).padStart(2,"0"); }
function defaultStartDate(){
  const t = new Date(); t.setDate(t.getDate()+1);
  return t.getFullYear()+"-"+pad2(t.getMonth()+1)+"-"+pad2(t.getDate());
}
function icsEscape(s){ return String(s).replace(/\\/g,"\\\\").replace(/;/g,"\\;").replace(/,/g,"\\,").replace(/\r?\n/g,"\\n"); }
function icsFold(line){
  // dòng .ics tối đa 75 byte; gập dòng để Lịch iPhone/Outlook đọc chuẩn
  const out = []; let cur = "", bytes = 0;
  for(const ch of line){
    const b = new TextEncoder().encode(ch).length;
    if(bytes + b > (out.length ? 74 : 75)){ out.push(cur); cur = ""; bytes = 0; }
    cur += ch; bytes += b;
  }
  out.push(cur);
  return out.join("\r\n ");
}
function buildIcs(startDate, hour, minute){
  const pendingDays = DAYS.filter(d=> state.days[d.d].status !== "done");
  const base = new Date(startDate+"T00:00:00");
  const now = new Date();
  const stamp = `${now.getUTCFullYear()}${pad2(now.getUTCMonth()+1)}${pad2(now.getUTCDate())}T${pad2(now.getUTCHours())}${pad2(now.getUTCMinutes())}00Z`;
  const lines = ["BEGIN:VCALENDAR","VERSION:2.0","PRODID:-//BA60//EnglishPlan//VI","CALSCALE:GREGORIAN","METHOD:PUBLISH","X-WR-CALNAME:Học tiếng Anh BA 60 ngày"];
  pendingDays.forEach((d,i)=>{
    const dt = new Date(base); dt.setDate(dt.getDate()+i); dt.setHours(hour, minute, 0, 0);
    const end = new Date(dt); end.setMinutes(end.getMinutes()+Math.max(60,effectiveMinutes(d.d)));
    const f = (x)=> `${x.getFullYear()}${pad2(x.getMonth()+1)}${pad2(x.getDate())}T${pad2(x.getHours())}${pad2(x.getMinutes())}00`;
    lines.push("BEGIN:VEVENT",
      `UID:ba60-day${d.d}-${f(dt)}@english-ba-plan`,
      "DTSTAMP:"+stamp,
      "DTSTART:"+f(dt),
      "DTEND:"+f(end),
      "SUMMARY:"+icsEscape(`📚 Ngày ${d.d} – ${d.title}`),
      "DESCRIPTION:"+icsEscape(effectiveTasks(d.d).map(t=>"• "+t.text).join("\n") + (location.protocol==="https:" ? "\n\nMở app: "+APP_URL : "")),
      "BEGIN:VALARM","ACTION:DISPLAY","DESCRIPTION:"+icsEscape("10 phút nữa học tiếng Anh"),"TRIGGER:-PT10M","END:VALARM",
      "BEGIN:VALARM","ACTION:DISPLAY","DESCRIPTION:"+icsEscape("Đến giờ học tiếng Anh!"),"TRIGGER:PT0M","END:VALARM",
      "END:VEVENT");
  });
  lines.push("END:VCALENDAR");
  return lines.map(icsFold).join("\r\n");
}
function gcalUrl(startDate, hour, minute){
  const dt = new Date(startDate+"T00:00:00"); dt.setHours(hour, minute, 0, 0);
  const end = new Date(dt); end.setHours(end.getHours()+2);
  const f = (x)=> `${x.getFullYear()}${pad2(x.getMonth()+1)}${pad2(x.getDate())}T${pad2(x.getHours())}${pad2(x.getMinutes())}00`;
  const remaining = Math.max(1, DAYS.filter(d=> state.days[d.d].status !== "done").length);
  const p = new URLSearchParams({
    action: "TEMPLATE",
    text: "📚 Học tiếng Anh BA (lộ trình 60 ngày)",
    dates: `${f(dt)}/${f(end)}`,
    ctz: Intl.DateTimeFormat().resolvedOptions().timeZone || "Asia/Ho_Chi_Minh",
    details: "Mở app để xem bài hôm nay" + (location.protocol==="https:" ? ": " + APP_URL : "."),
    recur: `RRULE:FREQ=DAILY;COUNT=${remaining}`,
  });
  return "https://calendar.google.com/calendar/render?" + p.toString();
}
function readIcsInputs(){
  const sd = $("icsStartDate").value || defaultStartDate();
  const [h, m] = ($("icsTime").value || "19:00").split(":").map(Number);
  return [sd, h, m];
}
function refreshCalendarLinks(){ $("gcalLink").href = gcalUrl(...readIcsInputs()); }
["icsStartDate","icsTime"].forEach(id=> $(id).addEventListener("change", refreshCalendarLinks));
$("icsGenerate").addEventListener("click", ()=>{
  const data = buildIcs(...readIcsInputs());
  const status = $("icsStatus");
  try{
    const blob = new Blob([data], {type:"text/calendar;charset=utf-8"});
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url; a.download = "lich-hoc-tieng-anh-ba.ics";
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(()=>URL.revokeObjectURL(url), 4000);
    status.textContent = "✅ Đã tạo file lịch. Mở file vừa tải để thêm vào Lịch.";
  }catch(e){
    status.textContent = "❌ Không tải được file trên trình duyệt này.";
  }
});

$("openRemind").addEventListener("click", async ()=>{
  $("remStatus").textContent = "";
  $("icsStatus").textContent = "";
  if(!$("icsStartDate").value) $("icsStartDate").value = defaultStartDate();
  refreshCalendarLinks();
  $("remindModalBackdrop").classList.add("open");
  pushInfo = null; // tải mới mỗi lần mở
  await renderPushStatus();
  if(remindLoaded){ fillReminderForm(remindLoaded); refreshCalendarLinks(); }
});
$("remTime").addEventListener("change", ()=>{ $("icsTime").value = $("remTime").value; refreshCalendarLinks(); });

/* ============== KHỞI ĐỘNG ============== */
async function boot(){
  showScreen("loading");
  $("loadingText").textContent = "Đang mở app…";
  $("loadingRetry").hidden = true;
  try{
    const r = await api("/api/auth?action=me");
    enterApp(r.user);
  }catch(e){
    if(e.status === 401) return showAuth("login");
    // mất mạng: mở bằng dữ liệu đã lưu trên máy (nếu từng đăng nhập)
    let last = null;
    try{ last = JSON.parse(localStorage.getItem(LAST_USER_KEY) || "null"); }catch(_){}
    if(e.status === 0 && last && readCache(last.id)){
      currentUser = last;
      const c = readCache(last.id);
      state = normalizeState(c.state); revision = c.revision || 0; dirty = !!c.dirty;
      showScreen("app");
      activePhase = currentActiveDay() <= 60 ? phaseOf(currentActiveDay()) : 2;
      render(); renderAccountInfo(); setSyncStatus("offline"); startPolling();
      return;
    }
    $("loadingText").textContent = "⚠️ " + e.message;
    $("loadingRetry").hidden = false;
  }
}
boot();
