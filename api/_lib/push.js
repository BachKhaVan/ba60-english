// Gửi thông báo đẩy (Web Push + VAPID)
import webpush from "web-push";
import { query } from "./db.js";
import { HttpError } from "./http.js";

let configured = false;

export function pushEnabled() {
  return Boolean(process.env.VAPID_PUBLIC_KEY && process.env.VAPID_PRIVATE_KEY);
}

function setup() {
  if (configured) return;
  if (!pushEnabled()) {
    throw new HttpError(503, "Chưa cấu hình thông báo đẩy: thêm VAPID_PUBLIC_KEY và VAPID_PRIVATE_KEY trên Vercel rồi Redeploy.");
  }
  const subject = process.env.VAPID_SUBJECT || "mailto:admin@example.com";
  try {
    webpush.setVapidDetails(subject, process.env.VAPID_PUBLIC_KEY, process.env.VAPID_PRIVATE_KEY);
  } catch (e) {
    throw new HttpError(500, "Khoá VAPID hoặc VAPID_SUBJECT không hợp lệ: " + e.message);
  }
  configured = true;
}

/** Gửi tới mọi thiết bị của 1 người dùng; tự xoá thiết bị đã gỡ/tắt thông báo */
export async function sendToUser(userId, payload) {
  setup();
  const subs = await query("select endpoint, p256dh, auth from push_subscriptions where user_id = $1", [userId]);
  const body = JSON.stringify({ ...payload, url: payload.url || process.env.APP_URL || undefined });
  let sent = 0, removed = 0;
  const errors = [];
  for (const s of subs) {
    try {
      await webpush.sendNotification(
        { endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } },
        body,
        { TTL: 3 * 3600, urgency: "high" },
      );
      sent++;
    } catch (e) {
      if (e.statusCode === 404 || e.statusCode === 410) {
        await query("delete from push_subscriptions where endpoint = $1", [s.endpoint]);
        removed++;
      } else {
        errors.push(`${e.statusCode || ""} ${e.body || e.message}`.trim());
      }
    }
  }
  return { devices: subs.length, sent, removed, errors };
}
