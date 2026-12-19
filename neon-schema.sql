-- =====================================================================
--  LỘ TRÌNH TIẾNG ANH BA 60 NGÀY — CƠ SỞ DỮ LIỆU (PostgreSQL / Neon)
--  Neon Console → SQL Editor → dán TOÀN BỘ file này → Run.
--  Chạy lại nhiều lần không mất dữ liệu.
-- =====================================================================

-- 1) TÀI KHOẢN
create table if not exists users (
  id             uuid primary key default gen_random_uuid(),
  email          text not null unique,
  password_hash  text not null,                 -- bcrypt
  display_name   text not null default '',
  token_version  integer not null default 0,    -- tăng lên = đăng xuất mọi thiết bị
  failed_logins  integer not null default 0,
  locked_until   timestamptz,
  created_at     timestamptz not null default now()
);

-- 2) TRẠNG THÁI NGƯỜI DÙNG: XP, streak, ngày đang học, ghi chú chung
create table if not exists user_stats (
  user_id          uuid primary key references users(id) on delete cascade,
  xp               integer not null default 0 check (xp >= 0),
  streak           integer not null default 0 check (streak >= 0),
  last_active_date date,                         -- ngày gần nhất hoàn thành bài (tính streak)
  current_day      integer,                      -- ngày nên học tiếp theo (61 = xong lộ trình)
  current_title    text,
  merge_queue      jsonb not null default '[]'::jsonb,
  note             text not null default '',     -- ghi chú chung / mục tiêu của bạn
  revision         integer not null default 0,   -- tăng mỗi lần lưu, dùng để đồng bộ nhiều thiết bị
  updated_at       timestamptz not null default now()
);

-- 3) TIẾN ĐỘ TỪNG NGÀY (1..60)
--    status : pending | done
--    tag    : null | studied_ahead (học trước) | merged_in (buổi gộp/học bù 4 tiếng) | merged_out (đã dời sang ngày sau)
--    absorbed : các ngày đã được gộp vào ngày này (lịch học bù)
--    task_done: danh sách nhiệm vụ đã tick, theo đúng thứ tự checklist hiển thị
create table if not exists day_progress (
  user_id      uuid not null references users(id) on delete cascade,
  day_no       integer not null check (day_no between 1 and 60),
  status       text not null default 'pending' check (status in ('pending','done')),
  tag          text check (tag in ('studied_ahead','merged_in','merged_out')),
  absorbed     integer[] not null default '{}',
  task_done    boolean[] not null default '{}',
  note         text not null default '',         -- ghi chú riêng cho ngày học
  completed_at timestamptz,
  updated_at   timestamptz not null default now(),
  primary key (user_id, day_no)
);

-- 4) CÂU MẪU ĐÃ THUỘC (key dạng "ngày_thứtự", vd "12_3")
create table if not exists learned_phrases (
  user_id    uuid not null references users(id) on delete cascade,
  phrase_key text not null check (phrase_key ~ '^[0-9]{1,2}_[0-9]{1,2}$'),
  learned_at timestamptz not null default now(),
  primary key (user_id, phrase_key)
);

-- 5) CÀI ĐẶT NHẮC HỌC
create table if not exists reminder_settings (
  user_id      uuid primary key references users(id) on delete cascade,
  enabled      boolean   not null default false,
  remind_time  time      not null default '19:00',
  second_time  time,                                           -- nhắc lần 2 nếu chưa học
  weekdays     smallint[] not null default '{0,1,2,3,4,5,6}',  -- 0 = CN ... 6 = T7
  timezone     text      not null default 'Asia/Ho_Chi_Minh',
  skip_if_done boolean   not null default true,
  last_sent_1  date,
  last_sent_2  date,
  updated_at   timestamptz not null default now()
);

-- 6) THIẾT BỊ NHẬN THÔNG BÁO ĐẨY
create table if not exists push_subscriptions (
  endpoint   text primary key,
  user_id    uuid not null references users(id) on delete cascade,
  p256dh     text not null,
  auth       text not null,
  user_agent text,
  created_at timestamptz not null default now()
);
create index if not exists push_subscriptions_user_idx on push_subscriptions(user_id);

-- 7) BẢNG XEM NHANH TIẾN ĐỘ (chỉ để đọc trong Neon Console: select * from v_tien_do;)
create or replace view v_tien_do as
select u.email,
       d.day_no                                   as ngay,
       case d.status when 'done' then 'Hoàn thành' else 'Chưa học' end as trang_thai,
       case d.tag when 'studied_ahead' then 'Học trước'
                  when 'merged_in'     then 'Buổi gộp (học bù ' || cardinality(d.absorbed) || ' ngày)'
                  when 'merged_out'    then 'Đã dời sang ngày sau'
                  else '' end             as loai,
       (select count(*) from unnest(d.task_done) t where t) || '/' || cardinality(d.task_done) as nhiem_vu_da_tick,
       d.note                                     as ghi_chu,
       d.completed_at                             as hoan_thanh_luc
from day_progress d join users u on u.id = d.user_id
order by u.email, d.day_no;

-- Xong! Kiểm tra: select table_name from information_schema.tables where table_schema = 'public';
