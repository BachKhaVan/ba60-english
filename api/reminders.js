// /api/reminders
//   GET                      → { settings, vapidPublicKey, pushConfigured }
//   PUT  {settings}          → lưu giờ nhắc
//   POST ?action=subscribe   {endpoint, keys:{p256dh, auth}}  → gắn thiết bị này vào tài khoản
//   POST ?action=unsubscribe {endpoint}                       → bỏ thiết bị này
//   POST ?action=test                                          → gửi thông báo thử
import { query } from "./_lib/db.js";
import { handle, send, readBody, getQuery, allowMethods, HttpError } from "./_lib/http.js";
import { requireUser } from "./_lib/auth.js";
import { sendToUser, pushEnabled } from "./_lib/push.js";

const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d(:[0-5]\d)?$/;
const DEFAULTS = {
  enabled: false, remind_time: "19:00", second_time: null,
  weekdays: [0, 1, 2, 3, 4, 5, 6], timezone: "Asia/Ho_Chi_Minh", skip_if_done: true,
};

function outSettings(r) {
  const s = r || DEFAULTS;
  return {
    enabled: Boolean(s.enabled),
    remindTime: String(s.remind_time).slice(0, 5),
    secondTime: s.second_time ? String(s.second_time).slice(0, 5) : "",
    weekdays: (s.weekdays || []).map(Number),
    timezone: s.timezone,
    skipIfDone: s.skip_if_done !== false,
  };
}

function validTimezone(tz) {
  try { new Intl.DateTimeFormat("en-US", { timeZone: tz }); return true; } catch { return false; }
}

export default handle(async (req, res) => {
  allowMethods(req, "GET", "PUT", "POST");
  const user = await requireUser(req);

  if (req.method === "GET") {
    const rows = await query(
      `select enabled, remind_time::text, second_time::text, weekdays, timezone, skip_if_done
       from reminder_settings where user_id = $1`,
      [user.id],
    );
    const devices = await query("select count(*)::int as n from push_subscriptions where user_id = $1", [user.id]);
    return send(res, 200, {
      settings: outSettings(rows[0]),
      devices: devices[0].n,
      pushConfigured: pushEnabled(),
      vapidPublicKey: process.env.VAPID_PUBLIC_KEY || "",
    });
  }

  const body = await readBody(req);

  if (req.method === "PUT") {
    const s = body.settings || {};
    const remindTime = String(s.remindTime || "19:00");
    const secondTime = s.secondTime ? String(s.secondTime) : null;
    if (!TIME_RE.test(remindTime) || (secondTime && !TIME_RE.test(secondTime))) throw new HttpError(400, "Giờ nhắc không hợp lệ.");
    const weekdays = [...new Set((Array.isArray(s.weekdays) ? s.weekdays : []).map(Number))]
      .filter((n) => Number.isInteger(n) && n >= 0 && n <= 6).sort();
    if (!weekdays.length) throw new HttpError(400, "Hãy chọn ít nhất 1 ngày trong tuần.");
    const timezone = validTimezone(s.timezone) ? String(s.timezone) : "Asia/Ho_Chi_Minh";
    const rows = await query(
      `insert into reminder_settings as r (user_id, enabled, remind_time, second_time, weekdays, timezone, skip_if_done)
       values ($1, $2, $3::time, $4::time, $5::smallint[], $6, $7)
       on conflict (user_id) do update set
         enabled = excluded.enabled, weekdays = excluded.weekdays, timezone = excluded.timezone,
         skip_if_done = excluded.skip_if_done,
         -- đổi giờ → cho phép nhắc lại trong hôm nay theo giờ mới
         last_sent_1 = case when r.remind_time is distinct from excluded.remind_time then null else r.last_sent_1 end,
         last_sent_2 = case when r.second_time is distinct from excluded.second_time then null else r.last_sent_2 end,
         remind_time = excluded.remind_time, second_time = excluded.second_time, updated_at = now()
       returning enabled, remind_time::text, second_time::text, weekdays, timezone, skip_if_done`,
      [user.id, Boolean(s.enabled), remindTime, secondTime, weekdays, timezone, s.skipIfDone !== false],
    );
    return send(res, 200, { settings: outSettings(rows[0]) });
  }

  // POST actions
  const action = String(getQuery(req).action || "");
  if (action === "subscribe") {
    const endpoint = String(body.endpoint || "");
    const keys = body.keys || {};
    if (!/^https:\/\//.test(endpoint) || !keys.p256dh || !keys.auth) throw new HttpError(400, "Thông tin thiết bị không hợp lệ.");
    await query(
      `insert into push_subscriptions (endpoint, user_id, p256dh, auth, user_agent) values ($1, $2, $3, $4, $5)
       on conflict (endpoint) do update set user_id = excluded.user_id, p256dh = excluded.p256dh,
         auth = excluded.auth, user_agent = excluded.user_agent, created_at = now()`,
      [endpoint, user.id, String(keys.p256dh), String(keys.auth), String(req.headers["user-agent"] || "").slice(0, 250)],
    );
    return send(res, 200, { ok: true });
  }
  if (action === "unsubscribe") {
    await query("delete from push_subscriptions where endpoint = $1 and user_id = $2", [String(body.endpoint || ""), user.id]);
    return send(res, 200, { ok: true });
  }
  if (action === "test") {
    const result = await sendToUser(user.id, {
      title: "🔔 Thông báo thử thành công!",
      body: "Thiết bị này sẽ nhận nhắc học tiếng Anh mỗi ngày đúng giờ bạn chọn.",
      tag: "ba60-test",
    });
    return send(res, 200, { ok: true, ...result });
  }
  throw new HttpError(404, "Không có thao tác: " + action);
});
