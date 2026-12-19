// /api/cron — gửi nhắc học tới người đến giờ.
// Gọi bởi Vercel Cron (vercel.json) hoặc cron-job.org, kèm header: Authorization: Bearer <CRON_SECRET>
import { query } from "./_lib/db.js";
import { handle, send, HttpError } from "./_lib/http.js";
import { sendToUser } from "./_lib/push.js";
import { safeEqual } from "./_lib/auth.js";

// Gửi nếu giờ hiện tại nằm trong [giờ hẹn, giờ hẹn + 120 phút) và hôm nay chưa gửi.
// 120 phút để Vercel Cron bản miễn phí (chạy 1 lần/ngày, lệch trong vòng 1 tiếng) vẫn bắt được.
const WINDOW_MIN = 120;
const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

function localNow(timeZone) {
  let tz = timeZone;
  try { new Intl.DateTimeFormat("en-US", { timeZone: tz }); } catch { tz = "Asia/Ho_Chi_Minh"; }
  const p = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", {
      timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", hourCycle: "h23", weekday: "short",
    }).formatToParts(new Date()).map((x) => [x.type, x.value]),
  );
  return {
    date: `${p.year}-${p.month}-${p.day}`,
    minutes: Number(p.hour) * 60 + Number(p.minute),
    weekday: WEEKDAYS.indexOf(p.weekday),
  };
}

function toMinutes(t) {
  if (!t) return null;
  const [h, m] = String(t).split(":").map(Number);
  return Number.isFinite(h) && Number.isFinite(m) ? h * 60 + m : null;
}

const isDue = (now, target, lastSent) =>
  target !== null && lastSent !== now.date && now.minutes >= target && now.minutes < target + WINDOW_MIN;

export default handle(async (req, res) => {
  const secret = process.env.CRON_SECRET;
  const auth = String(req.headers.authorization || "");
  if (!secret || !safeEqual(auth, `Bearer ${secret}`)) throw new HttpError(401, "Sai hoặc thiếu CRON_SECRET.");

  const list = await query(
    `select r.user_id, r.remind_time::text, r.second_time::text, r.weekdays, r.timezone, r.skip_if_done,
            r.last_sent_1::text as last_sent_1, r.last_sent_2::text as last_sent_2,
            s.streak, s.last_active_date::text as last_active_date, s.current_day, s.current_title
       from reminder_settings r
       left join user_stats s on s.user_id = r.user_id
      where r.enabled
        and exists (select 1 from push_subscriptions p where p.user_id = r.user_id)`,
  );

  const report = [];
  for (const r of list) {
    try {
      const now = localNow(r.timezone);
      if (!(r.weekdays || []).map(Number).includes(now.weekday)) continue;
      const due1 = isDue(now, toMinutes(r.remind_time), r.last_sent_1);
      const due2 = isDue(now, toMinutes(r.second_time), r.last_sent_2);
      if (!due1 && !due2) continue;

      const studiedToday = r.last_active_date === now.date;
      const streak = Number(r.streak) || 0;
      const lesson = r.current_day && r.current_day <= 60
        ? `Ngày ${r.current_day}${r.current_title ? " — " + r.current_title : ""}`
        : "Ôn lại Flashcard để giữ phản xạ";

      let payload = null;
      if (due2) {
        if (!studiedToday) {
          payload = {
            title: "⏰ Hôm nay bạn chưa học nè!",
            body: `Còn kịp đó: ${lesson}.` + (streak > 0 ? ` Đừng để mất chuỗi 🔥 ${streak} ngày!` : ""),
            tag: "ba60-reminder",
          };
        }
      } else if (!(r.skip_if_done && studiedToday)) {
        payload = {
          title: "📚 Đến giờ học tiếng Anh rồi!",
          body: `Hôm nay: ${lesson}.` + (streak > 0 ? ` Giữ chuỗi 🔥 ${streak} ngày nhé!` : " Bắt đầu thôi!"),
          tag: "ba60-reminder",
        };
      }

      const result = payload ? await sendToUser(r.user_id, payload) : { skipped: "đã học hôm nay" };
      await query(
        `update reminder_settings set
           last_sent_1 = case when $2 then $4::date else last_sent_1 end,
           last_sent_2 = case when $3 then $4::date else last_sent_2 end
         where user_id = $1`,
        [r.user_id, due1, due2, now.date],
      );
      report.push({ user: r.user_id, ...result });
    } catch (e) {
      report.push({ user: r.user_id, error: e.message });
    }
  }
  send(res, 200, { ok: true, checked: list.length, report });
});
