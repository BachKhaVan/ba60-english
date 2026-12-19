<div align="center">

<img src="icons/icon-192.png" width="96" alt="BA 60 Days logo">

# BA 60 Days — English Speaking Roadmap for Business Analyst Interviews

**A gamified, offline-friendly PWA that guides learners through a 60-day English speaking plan for Business Analyst job interviews — with accounts, cross-device sync and daily push reminders.**

<!-- Thay link demo bên dưới bằng link Vercel của bạn -->
[**🚀 Live demo**](https://ba60-english.vercel.app) · [Features](#-features) · [Architecture](#-architecture) · [Getting started](#-getting-started)

![JavaScript](https://img.shields.io/badge/JavaScript-ES2022-F7DF1E?logo=javascript&logoColor=black)
![Node.js](https://img.shields.io/badge/Node.js-Serverless-339933?logo=nodedotjs&logoColor=white)
![Vercel](https://img.shields.io/badge/Vercel-Functions%20%26%20Cron-000000?logo=vercel&logoColor=white)
![PostgreSQL](https://img.shields.io/badge/PostgreSQL-Neon-4169E1?logo=postgresql&logoColor=white)
![PWA](https://img.shields.io/badge/PWA-installable-5A0FC8?logo=pwa&logoColor=white)
![Web Push](https://img.shields.io/badge/Web%20Push-VAPID-FF6F00)
![License](https://img.shields.io/badge/license-MIT-58cc02)

</div>

---

## 📸 Screenshots

| Learning path (desktop) |
|:---:|
| <img src="docs/screenshots/dashboard.jpg" alt="Dashboard with streak, XP, level and the 60-day learning path" width="760"> |

| Sign in | Daily checklist | Flashcards | Push reminders |
|:---:|:---:|:---:|:---:|
| <img src="docs/screenshots/login.jpg" width="190" alt="Sign-in screen"> | <img src="docs/screenshots/day-checklist.jpg" width="190" alt="Daily task checklist"> | <img src="docs/screenshots/flashcard.jpg" width="190" alt="Phrase flashcards"> | <img src="docs/screenshots/reminders.jpg" width="190" alt="Reminder settings"> |

---

## ✨ Features

**Learning**
- 🗺️ **60-day curriculum** in 8 themed weeks — from self-introduction to full mock BA interviews (STAR method, requirements, stakeholders, data, Agile).
- ✅ **Daily checklists** with time estimates; a day is completed only when every task is ticked.
- 📦 **Busy-day rescheduling** — postpone a day and its tasks merge into the next one (a "4-hour catch-up session").
- 🚀 **Study ahead** — finish future days early without breaking the schedule.
- 🔊 **Text-to-speech** for every model phrase (slow & normal speed) and 🎙️ **voice recording** to self-review pronunciation.
- 🗂️ **Flashcards** with "learned / not yet" filtering and shuffle.
- ⏱️ **Pomodoro timer** supporting 25/50-minute focus blocks and 2-hour / 4-hour sessions.
- 📝 **Personal notes** per day plus a global goal note.

**Gamification**
- 🔥 Daily streak, ⭐ XP, level titles and achievement badges.

**Platform**
- 👤 **Email + password accounts** (bcrypt) with change password, password reset and "sign out everywhere".
- 🔄 **Cross-device sync** (laptop ↔ phone) with optimistic concurrency and automatic conflict merging.
- 📴 **Offline-first** — progress is cached locally and pushed when the connection returns.
- 🔔 **Daily push reminders** (Web Push/VAPID + cron) — personalised with today's lesson and streak, a second nudge if you haven't studied, and auto-skip once you have.
- 📅 **Calendar export** — Google Calendar recurring event or `.ics` file with alarms.
- 📲 **Installable PWA** on Android, iOS and desktop.

---

## 🏗 Architecture

```mermaid
flowchart LR
    subgraph Client["📱 Browser / PWA"]
        UI["index.html + app.js<br/>(vanilla JS)"]
        LS[("localStorage<br/>offline cache")]
        SW["Service Worker<br/>(cache + push)"]
    end
    subgraph Vercel["▲ Vercel"]
        AUTH["/api/auth"]
        PROG["/api/progress"]
        REM["/api/reminders"]
        CRON["/api/cron"]
        SCHED(["Vercel Cron"])
    end
    DB[("🐘 PostgreSQL<br/>Neon")]
    PUSH["Push services<br/>(FCM / APNs / Mozilla)"]

    UI <-->|"JSON + HttpOnly cookie"| AUTH
    UI <-->|"GET ?rev / PUT baseRevision"| PROG
    UI <--> REM
    UI <--> LS
    AUTH & PROG & REM & CRON <-->|"SQL over HTTPS"| DB
    SCHED -->|"Bearer CRON_SECRET"| CRON
    CRON & REM -->|"Web Push (VAPID)"| PUSH
    PUSH --> SW
```

### Data model

```mermaid
erDiagram
    users ||--|| user_stats : has
    users ||--o{ day_progress : tracks
    users ||--o{ learned_phrases : learns
    users ||--o| reminder_settings : configures
    users ||--o{ push_subscriptions : "receives on"

    users {
        uuid id PK
        text email UK
        text password_hash
        int token_version
    }
    user_stats {
        int xp
        int streak
        date last_active_date
        int revision
    }
    day_progress {
        int day_no PK
        text status
        text tag
        int_array absorbed
        bool_array task_done
        text note
    }
    learned_phrases {
        text phrase_key PK
    }
    reminder_settings {
        time remind_time
        time second_time
        smallint_array weekdays
        text timezone
    }
    push_subscriptions {
        text endpoint PK
        text p256dh
        text auth
    }
```

### How sync works
1. Each save sends the full progress with the `baseRevision` the device last saw.
2. The server writes everything in **one atomic SQL statement** (data-modifying CTEs) **only if** the revision still matches, then increments it.
3. If another device saved first, the API returns **409 + the latest state**; the client **merges** both (progress only moves forward, task ticks are OR-ed, newest note wins) and retries.
4. Devices poll a lightweight `GET /api/progress?rev=N` endpoint (returns `{unchanged:true}` when nothing changed) every 15 s and whenever the app regains focus.

### Security
- Passwords hashed with **bcrypt**; sessions are **HMAC-SHA256 signed tokens** in `HttpOnly`, `Secure`, `SameSite=Lax` cookies.
- `token_version` revocation: changing/resetting the password or "sign out everywhere" invalidates every other session.
- Login lockout after repeated failures, constant-time secret comparison.
- All SQL is parameterised; every payload is validated server-side; the database is never exposed to the browser.

---

## 🧰 Tech stack

| Layer | Technology |
|---|---|
| Frontend | HTML, CSS, vanilla JavaScript, Web Speech API, MediaRecorder API, Service Worker, Web App Manifest |
| Backend | Vercel Serverless Functions (Node.js, ES modules) |
| Database | PostgreSQL on Neon (`@neondatabase/serverless` HTTP driver) |
| Auth | `bcryptjs` + signed session cookies |
| Notifications | `web-push` (VAPID) + Vercel Cron |

---

## 📁 Project structure

```
├── index.html                 # App shell (auth, learning path, modals)
├── css/                       # style.css (UI), account.css (auth, sync, reminders)
├── js/
│   ├── data.js                # 60-day curriculum: tasks + model phrases
│   └── app.js                 # UI logic, sync engine, offline cache, reminders
├── api/                       # Vercel Serverless Functions
│   ├── auth.js                # register / login / logout / change & reset password
│   ├── progress.js            # load & save progress (optimistic concurrency)
│   ├── reminders.js           # reminder settings, device subscription, test push
│   ├── cron.js                # scheduled reminder dispatcher
│   └── _lib/                  # db, http, auth, push helpers
├── neon-schema.sql            # PostgreSQL schema
├── sw.js, manifest.webmanifest
├── tools/tao-khoa-vapid.html  # in-browser VAPID key generator
└── vercel.json                # cron schedule + headers
```

---

## 🚀 Getting started

1. **Database** — create a free project on [Neon](https://neon.com) and run [`neon-schema.sql`](neon-schema.sql) in the SQL Editor.
2. **Deploy** — import this repository into [Vercel](https://vercel.com) (Framework preset: *Other*).
3. **Environment variables** (Vercel → Settings → Environment Variables):

| Variable | Required | Description |
|---|:---:|---|
| `DATABASE_URL` | ✅ | Neon connection string |
| `SESSION_SECRET` | – | Secret for signing sessions (falls back to a hash of `DATABASE_URL`) |
| `ALLOW_SIGNUP` | – | Set to `false` to disable new registrations |
| `RESET_SECRET` | – | Recovery code used to reset a forgotten password |
| `VAPID_PUBLIC_KEY` / `VAPID_PRIVATE_KEY` | push | Generate with `tools/tao-khoa-vapid.html` |
| `VAPID_SUBJECT` | push | `mailto:you@example.com` |
| `CRON_SECRET` | push | Protects `/api/cron` |
| `APP_URL` | – | Public URL opened when a notification is tapped |

A step-by-step guide in Vietnamese is available in [`HUONG-DAN.html`](HUONG-DAN.html).

---

## 🗺 Roadmap
- [ ] Speech-to-text pronunciation scoring
- [ ] Weekly progress report
- [ ] Spaced-repetition scheduling for flashcards
- [ ] Dark mode

## 📄 License
[MIT](LICENSE)
