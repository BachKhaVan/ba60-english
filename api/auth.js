// /api/auth?action=me | register | login | logout | logout-all | change-password | reset-password | profile
import { query } from "./_lib/db.js";
import { handle, send, readBody, getQuery, allowMethods, HttpError } from "./_lib/http.js";
import {
  requireUser, setSessionCookie, clearSessionCookie, hashPassword, checkPassword, publicUser, safeEqual,
} from "./_lib/auth.js";

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const MAX_FAILS = 8;
const LOCK_MINUTES = 10;

function cleanEmail(v) {
  const email = String(v || "").trim().toLowerCase();
  if (!EMAIL_RE.test(email) || email.length > 200) throw new HttpError(400, "Email không hợp lệ.");
  return email;
}
function cleanPassword(v, label = "Mật khẩu") {
  const pw = String(v || "");
  if (pw.length < 6) throw new HttpError(400, `${label} cần ít nhất 6 ký tự.`);
  if (pw.length > 72) throw new HttpError(400, `${label} tối đa 72 ký tự.`);
  return pw;
}
function cleanName(v, email) {
  const name = String(v || "").trim().slice(0, 40);
  return name || email.split("@")[0];
}

const actions = {
  async me(req, res) {
    allowMethods(req, "GET");
    const user = await requireUser(req);
    send(res, 200, { user: publicUser(user) });
  },

  async register(req, res) {
    allowMethods(req, "POST");
    if (String(process.env.ALLOW_SIGNUP || "true").toLowerCase() === "false") {
      throw new HttpError(403, "Đăng ký tài khoản mới đang bị tắt (ALLOW_SIGNUP=false).");
    }
    const body = await readBody(req);
    const email = cleanEmail(body.email);
    const password = cleanPassword(body.password);
    const name = cleanName(body.displayName, email);
    const hash = await hashPassword(password);
    const rows = await query(
      `insert into users (email, password_hash, display_name) values ($1, $2, $3)
       on conflict (email) do nothing
       returning id, email, display_name, token_version`,
      [email, hash, name],
    );
    if (!rows.length) throw new HttpError(409, "Email này đã có tài khoản. Hãy đăng nhập.");
    const user = rows[0];
    await query("insert into user_stats (user_id) values ($1) on conflict do nothing", [user.id]);
    setSessionCookie(req, res, user);
    send(res, 201, { user: publicUser(user) });
  },

  async login(req, res) {
    allowMethods(req, "POST");
    const body = await readBody(req);
    const email = cleanEmail(body.email);
    const password = String(body.password || "");
    const rows = await query(
      `select id, email, display_name, token_version, password_hash, failed_logins,
              (locked_until is not null and locked_until > now()) as locked
       from users where email = $1`,
      [email],
    );
    const user = rows[0];
    if (user && user.locked) {
      throw new HttpError(429, `Bạn nhập sai quá nhiều lần. Đợi ${LOCK_MINUTES} phút rồi thử lại.`);
    }
    const ok = user ? await checkPassword(password, user.password_hash) : false;
    if (!ok) {
      if (user) {
        await query(
          `update users set
             locked_until  = case when failed_logins + 1 >= $2::int then now() + make_interval(mins => $3::int) else locked_until end,
             failed_logins = case when failed_logins + 1 >= $2::int then 0 else failed_logins + 1 end
           where id = $1`,
          [user.id, MAX_FAILS, LOCK_MINUTES],
        );
      }
      throw new HttpError(401, "Sai email hoặc mật khẩu.");
    }
    await query("update users set failed_logins = 0, locked_until = null where id = $1", [user.id]);
    await query("insert into user_stats (user_id) values ($1) on conflict do nothing", [user.id]);
    setSessionCookie(req, res, user);
    send(res, 200, { user: publicUser(user) });
  },

  async logout(req, res) {
    allowMethods(req, "POST");
    clearSessionCookie(req, res);
    send(res, 200, { ok: true });
  },

  async "logout-all"(req, res) {
    allowMethods(req, "POST");
    const user = await requireUser(req);
    await query("update users set token_version = token_version + 1 where id = $1", [user.id]);
    clearSessionCookie(req, res);
    send(res, 200, { ok: true });
  },

  async "change-password"(req, res) {
    allowMethods(req, "POST");
    const user = await requireUser(req);
    const body = await readBody(req);
    const current = String(body.currentPassword || "");
    const next = cleanPassword(body.newPassword, "Mật khẩu mới");
    const rows = await query("select password_hash from users where id = $1", [user.id]);
    if (!(await checkPassword(current, rows[0].password_hash))) throw new HttpError(400, "Mật khẩu hiện tại không đúng.");
    if (current === next) throw new HttpError(400, "Mật khẩu mới phải khác mật khẩu hiện tại.");
    const updated = await query(
      `update users set password_hash = $2, token_version = token_version + 1
       where id = $1 returning id, email, display_name, token_version`,
      [user.id, await hashPassword(next)],
    );
    // Thiết bị này giữ đăng nhập; các thiết bị khác phải đăng nhập lại bằng mật khẩu mới
    setSessionCookie(req, res, updated[0]);
    send(res, 200, { ok: true });
  },

  async "reset-password"(req, res) {
    allowMethods(req, "POST");
    const secret = process.env.RESET_SECRET;
    if (!secret) {
      throw new HttpError(403, "Chưa bật khôi phục mật khẩu: thêm biến RESET_SECRET trên Vercel rồi Redeploy (xem hướng dẫn).");
    }
    const body = await readBody(req);
    const email = cleanEmail(body.email);
    const next = cleanPassword(body.newPassword, "Mật khẩu mới");
    if (!safeEqual(String(body.resetCode || ""), secret)) throw new HttpError(400, "Mã khôi phục không đúng.");
    const rows = await query(
      `update users set password_hash = $2, token_version = token_version + 1, failed_logins = 0, locked_until = null
       where email = $1 returning id, email, display_name, token_version`,
      [email, await hashPassword(next)],
    );
    if (!rows.length) throw new HttpError(404, "Không có tài khoản nào với email này.");
    setSessionCookie(req, res, rows[0]);
    send(res, 200, { user: publicUser(rows[0]) });
  },

  async profile(req, res) {
    allowMethods(req, "POST");
    const user = await requireUser(req);
    const body = await readBody(req);
    const name = cleanName(body.displayName, user.email);
    const rows = await query(
      "update users set display_name = $2 where id = $1 returning id, email, display_name, token_version",
      [user.id, name],
    );
    send(res, 200, { user: publicUser(rows[0]) });
  },
};

export default handle(async (req, res) => {
  const action = String(getQuery(req).action || "");
  const fn = actions[action];
  if (!fn) throw new HttpError(404, "Không có thao tác: " + action);
  await fn(req, res);
});
