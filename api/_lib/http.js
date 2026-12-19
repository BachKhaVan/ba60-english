// Tiện ích HTTP dùng chung cho các API
export class HttpError extends Error {
  constructor(status, message, extra) {
    super(message);
    this.status = status;
    this.extra = extra;
  }
}

export function send(res, status, data) {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.end(JSON.stringify(data));
}

export function getQuery(req) {
  if (req.query && typeof req.query === "object") return req.query;
  return Object.fromEntries(new URL(req.url, "http://localhost").searchParams);
}

export async function readBody(req) {
  if (req.body && typeof req.body === "object" && !Buffer.isBuffer(req.body)) return req.body;
  let raw = "";
  if (typeof req.body === "string") raw = req.body;
  else if (Buffer.isBuffer(req.body)) raw = req.body.toString("utf8");
  else {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    raw = Buffer.concat(chunks).toString("utf8");
  }
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch {
    throw new HttpError(400, "Dữ liệu gửi lên không phải JSON hợp lệ.");
  }
}

export function allowMethods(req, ...methods) {
  if (!methods.includes(req.method)) throw new HttpError(405, "Phương thức không được hỗ trợ: " + req.method);
}

/** Bọc handler: bắt lỗi và trả JSON {error} thống nhất */
export function handle(fn) {
  return async (req, res) => {
    try {
      await fn(req, res);
    } catch (e) {
      const status = e instanceof HttpError ? e.status : 500;
      if (status >= 500) console.error(e);
      send(res, status, { error: (e && e.message) || "Lỗi máy chủ", ...(e && e.extra ? e.extra : {}) });
    }
  };
}
