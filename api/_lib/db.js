// Kết nối Neon qua HTTP (hợp với Vercel Serverless: không giữ kết nối lâu)
import { neon } from "@neondatabase/serverless";
import { HttpError } from "./http.js";

let sql = null;

function client() {
  if (!sql) {
    const url = process.env.DATABASE_URL;
    if (!url) throw new HttpError(500, "Máy chủ chưa có biến môi trường DATABASE_URL (Vercel → Settings → Environment Variables).");
    sql = neon(url);
  }
  return sql;
}

/** Chạy 1 câu SQL có tham số $1, $2... → trả về mảng các dòng */
export async function query(text, params = []) {
  try {
    return await client().query(text, params);
  } catch (e) {
    if (e instanceof HttpError) throw e;
    const msg = String((e && e.message) || e);
    if (/relation .* does not exist/i.test(msg)) {
      throw new HttpError(500, "Chưa tạo bảng dữ liệu: hãy chạy file neon-schema.sql trong Neon → SQL Editor.");
    }
    if (/password authentication failed|getaddrinfo|ENOTFOUND|invalid connection string/i.test(msg)) {
      throw new HttpError(500, "DATABASE_URL không đúng hoặc không kết nối được Neon: " + msg);
    }
    throw e;
  }
}
