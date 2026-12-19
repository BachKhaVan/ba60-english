// Đăng nhập gọn nhẹ: mật khẩu băm bcrypt + phiên ký HMAC lưu trong cookie HttpOnly
import crypto from "node:crypto";
import bcrypt from "bcryptjs";
import { query } from "./db.js";
import { HttpError } from "./http.js";

const COOKIE = "ba60_session";
const MAX_AGE = 60 * 24 * 3600; // 60 ngày

function secretKey() {
  // Dùng SESSION_SECRET nếu có; nếu không thì suy ra từ DATABASE_URL (vốn đã bí mật)
  const base = process.env.SESSION_SECRET || process.env.DATABASE_URL;
  if (!base) throw new HttpError(500, "Máy chủ chưa có biến môi trường DATABASE_URL.");
  return crypto.createHash("sha256").update("ba60-session:" + base).digest();
}

const b64 = (buf) => Buffer.from(buf).toString("base64url");

export function signSession(user) {
  const payload = b64(JSON.stringify({ uid: user.id, tv: user.token_version, exp: Math.floor(Date.now() / 1000) + MAX_AGE }));
  const sig = b64(crypto.createHmac("sha256", secretKey()).update(payload).digest());
  return payload + "." + sig;
}

function verifySession(token) {
  if (!token || typeof token !== "string" || !token.includes(".")) return null;
  const [payload, sig] = token.split(".");
  const expected = b64(crypto.createHmac("sha256", secretKey()).update(payload).digest());
  const a = Buffer.from(sig || ""), b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const data = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    if (!data.exp || data.exp < Math.floor(Date.now() / 1000)) return null;
    return data;
  } catch {
    return null;
  }
}

function isHttps(req) {
  const proto = String(req.headers["x-forwarded-proto"] || "");
  return proto.includes("https") || Boolean(req.socket && req.socket.encrypted);
}

export function setSessionCookie(req, res, user) {
  const parts = [`${COOKIE}=${signSession(user)}`, "Path=/", "HttpOnly", "SameSite=Lax", `Max-Age=${MAX_AGE}`];
  if (isHttps(req)) parts.push("Secure");
  res.setHeader("Set-Cookie", parts.join("; "));
}

export function clearSessionCookie(req, res) {
  const parts = [`${COOKIE}=`, "Path=/", "HttpOnly", "SameSite=Lax", "Max-Age=0"];
  if (isHttps(req)) parts.push("Secure");
  res.setHeader("Set-Cookie", parts.join("; "));
}

function readCookie(req, name) {
  const header = req.headers.cookie || "";
  for (const part of header.split(";")) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i).trim() === name) return decodeURIComponent(part.slice(i + 1).trim());
  }
  return null;
}

/** Trả về user đang đăng nhập hoặc ném lỗi 401 */
export async function requireUser(req) {
  const data = verifySession(readCookie(req, COOKIE));
  if (!data) throw new HttpError(401, "Bạn chưa đăng nhập hoặc phiên đã hết hạn.");
  const rows = await query(
    "select id, email, display_name, token_version from users where id = $1",
    [data.uid],
  );
  const user = rows[0];
  if (!user || user.token_version !== data.tv) throw new HttpError(401, "Phiên đăng nhập đã hết hiệu lực, hãy đăng nhập lại.");
  return user;
}

export const hashPassword = (pw) => bcrypt.hash(pw, 10);
export const checkPassword = (pw, hash) => bcrypt.compare(pw, hash);

export function publicUser(u) {
  return { id: u.id, email: u.email, displayName: u.display_name || u.email.split("@")[0] };
}

export function safeEqual(a, b) {
  const x = crypto.createHash("sha256").update(String(a)).digest();
  const y = crypto.createHash("sha256").update(String(b)).digest();
  return crypto.timingSafeEqual(x, y);
}
