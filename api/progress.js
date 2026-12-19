// /api/progress
//   GET  ?rev=N  → { unchanged: true, revision } nếu không đổi, ngược lại { revision, state }
//   PUT  { baseRevision, state, summary } → { revision } | 409 { error, revision, state } nếu thiết bị khác vừa lưu
import { query } from "./_lib/db.js";
import { handle, send, readBody, getQuery, allowMethods, HttpError } from "./_lib/http.js";
import { requireUser } from "./_lib/auth.js";

const TAGS = new Set(["studied_ahead", "merged_in", "merged_out"]);
const toInt = (v, min, max, def = 0) => {
  const n = Math.trunc(Number(v));
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : def;
};

async function loadState(userId) {
  await query("insert into user_stats (user_id) values ($1) on conflict do nothing", [userId]);
  const [stats] = await query(
    `select xp, streak, last_active_date::text as last_active_date, merge_queue, note, revision
     from user_stats where user_id = $1`,
    [userId],
  );
  const days = await query(
    "select day_no, status, tag, absorbed, task_done, note from day_progress where user_id = $1",
    [userId],
  );
  const learned = await query("select phrase_key from learned_phrases where user_id = $1", [userId]);
  const state = {
    days: {},
    mergeQueue: stats.merge_queue || [],
    learned: {},
    streak: stats.streak,
    xp: stats.xp,
    lastActiveDate: stats.last_active_date,
    note: stats.note || "",
  };
  for (const d of days) {
    state.days[d.day_no] = {
      status: d.status, tag: d.tag, absorbed: d.absorbed || [], taskDone: d.task_done || [], note: d.note || "",
    };
  }
  for (const l of learned) state.learned[l.phrase_key] = true;
  return { revision: stats.revision, state };
}

function validate(state) {
  if (!state || typeof state !== "object" || typeof state.days !== "object") {
    throw new HttpError(400, "Dữ liệu tiến trình không hợp lệ.");
  }
  const days = [];
  for (const [k, v] of Object.entries(state.days)) {
    const dayNo = Number(k);
    if (!Number.isInteger(dayNo) || dayNo < 1 || dayNo > 60 || !v || typeof v !== "object") continue;
    days.push({
      day_no: dayNo,
      status: v.status === "done" ? "done" : "pending",
      tag: TAGS.has(v.tag) ? v.tag : null,
      absorbed: (Array.isArray(v.absorbed) ? v.absorbed : [])
        .map(Number).filter((n) => Number.isInteger(n) && n >= 1 && n <= 60).slice(0, 60),
      task_done: (Array.isArray(v.taskDone) ? v.taskDone : []).slice(0, 300).map(Boolean),
      note: String(v.note || "").slice(0, 4000),
    });
  }
  const learned = Object.entries(state.learned || {})
    .filter(([key, val]) => val === true && /^[0-9]{1,2}_[0-9]{1,2}$/.test(key))
    .map(([key]) => key)
    .slice(0, 1000);
  const last = /^\d{4}-\d{2}-\d{2}$/.test(String(state.lastActiveDate || "")) ? state.lastActiveDate : null;
  return {
    days,
    learned,
    xp: toInt(state.xp, 0, 1000000),
    streak: toInt(state.streak, 0, 100000),
    lastActiveDate: last,
    mergeQueue: Array.isArray(state.mergeQueue) ? state.mergeQueue.slice(0, 100) : [],
    note: String(state.note || "").slice(0, 4000),
  };
}

// Ghi toàn bộ tiến trình trong MỘT câu lệnh (nguyên tử): chỉ ghi khi revision trên máy chủ đúng bằng baseRevision
const SAVE_SQL = `
with s as (
  update user_stats
     set xp = $3, streak = $4, last_active_date = $5::date, merge_queue = $6::jsonb, note = $7,
         current_day = $10, current_title = $11, revision = revision + 1, updated_at = now()
   where user_id = $1 and revision = $2
  returning revision
), d as (
  insert into day_progress (user_id, day_no, status, tag, absorbed, task_done, note, completed_at, updated_at)
  select $1, x.day_no, x.status, x.tag, coalesce(x.absorbed, '{}'), coalesce(x.task_done, '{}'), coalesce(x.note, ''),
         case when x.status = 'done' then now() end, now()
    from jsonb_to_recordset($8::jsonb)
         as x(day_no int, status text, tag text, absorbed int[], task_done boolean[], note text)
   where exists (select 1 from s)
  on conflict (user_id, day_no) do update
     set status = excluded.status, tag = excluded.tag, absorbed = excluded.absorbed,
         task_done = excluded.task_done, note = excluded.note,
         completed_at = case when excluded.status = 'done'
                             then coalesce(day_progress.completed_at, now()) else null end,
         updated_at = now()
   where (day_progress.status, day_progress.tag, day_progress.absorbed, day_progress.task_done, day_progress.note)
         is distinct from
         (excluded.status, excluded.tag, excluded.absorbed, excluded.task_done, excluded.note)
), ld as (
  delete from learned_phrases
   where user_id = $1 and exists (select 1 from s) and not (phrase_key = any ($9::text[]))
), li as (
  insert into learned_phrases (user_id, phrase_key)
  select $1, k from unnest($9::text[]) as k
   where exists (select 1 from s)
  on conflict do nothing
)
select revision from s`;

export default handle(async (req, res) => {
  allowMethods(req, "GET", "PUT");
  const user = await requireUser(req);

  if (req.method === "GET") {
    const q = getQuery(req);
    if (q.rev !== undefined && q.rev !== "") {
      const [row] = await query("select revision from user_stats where user_id = $1", [user.id]);
      if (row && row.revision === Number(q.rev)) return send(res, 200, { unchanged: true, revision: row.revision });
    }
    return send(res, 200, await loadState(user.id));
  }

  const body = await readBody(req);
  const v = validate(body.state);
  const summary = body.summary || {};
  const rows = await query(SAVE_SQL, [
    user.id,
    toInt(body.baseRevision, 0, 2147483647),
    v.xp,
    v.streak,
    v.lastActiveDate,
    JSON.stringify(v.mergeQueue),
    v.note,
    JSON.stringify(v.days),
    v.learned,
    toInt(summary.nextDay, 1, 61, 1),
    summary.nextTitle ? String(summary.nextTitle).slice(0, 200) : null,
  ]);
  if (!rows.length) {
    const latest = await loadState(user.id);
    throw new HttpError(409, "Thiết bị khác vừa lưu tiến trình mới hơn.", latest);
  }
  send(res, 200, { revision: rows[0].revision });
});
