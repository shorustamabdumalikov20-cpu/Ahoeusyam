import { Bot, InlineKeyboard, Keyboard } from "grammy";
import fs from "node:fs";
import path from "node:path";

// ───────────────────────── Sozlamalar ─────────────────────────
const TOKEN = process.env.BOT_TOKEN;
if (!TOKEN) {
  console.error("BOT_TOKEN topilmadi. .env faylini tekshiring.");
  process.exit(1);
}

const ENV_ADMINS = (process.env.ADMIN_IDS || "")
  .split(",")
  .map((s) => Number(s.trim()))
  .filter(Boolean);

const LESSON_REMIND_MIN = Number(process.env.LESSON_REMIND_MIN || 30);
const MENTION_BATCH = Number(process.env.MENTION_BATCH || 5);
const TZ_OFFSET_H = 5;

const DAYS = [
  "", "Dushanba", "Seshanba", "Chorshanba",
  "Payshanba", "Juma", "Shanba", "Yakshanba"
];

// ───────────────────────── Ma'lumotlar bazasi ─────────────────────────
const DB_DIR = path.resolve("data");
const DB_FILE = path.join(DB_DIR, "db.json");
fs.mkdirSync(DB_DIR, { recursive: true });

const emptyDb = () => ({
  seq: 0,
  users: {},
  admins: [],
  groupAdmins: {},
  groups: [],
  semesters: [],
  lessons: [],
  assignments: [],
  audit: [],
  exams: [],
  sessions: {},
  holidays: [],
  roster: [],
  requests: [],
  chats: [],
  sent: {}
});

let db = emptyDb();

if (fs.existsSync(DB_FILE)) {
  try {
    db = {
      ...emptyDb(),
      ...JSON.parse(fs.readFileSync(DB_FILE, "utf8"))
    };
  } catch (e) {
    console.error("db.json o'qib bo'lmadi:", e.message);
    process.exit(1);
  }
}

db.groupAdmins ??= {};
db.semesters ??= [];
db.assignments ??= [];
db.audit ??= [];

let saveTimer = null;

function save() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    const tmp = DB_FILE + ".tmp";
    fs.writeFileSync(tmp, JSON.stringify(db, null, 2));
    fs.renameSync(tmp, DB_FILE);
  }, 200);
}

const nextId = () => ++db.seq;

// ───────────────────────── Yordamchi funksiyalar ─────────────────────────
const esc = (s) =>
  String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");

const pad = (n) => String(n).padStart(2, "0");

const tNow = () => new Date(Date.now() + TZ_OFFSET_H * 3600e3);

const ymd = (d) =>
  `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;

const dow = (d) => (d.getUTCDay() === 0 ? 7 : d.getUTCDay());

const minutesOf = (d) => d.getUTCHours() * 60 + d.getUTCMinutes();

const addDays = (d, n) =>
  new Date(d.getTime() + n * 86400e3);

const showDate = (s) =>
  s.split("-").reverse().join(".");

const daysBetween = (a, b) =>
  Math.round((Date.parse(b) - Date.parse(a)) / 86400e3);

function parseDate(s) {
  s = s.trim();

  let m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
  let y, mo, d;

  if (m) {
    [, y, mo, d] = m;
  } else if (
    (m = s.match(/^(\d{1,2})[./](\d{1,2})[./](\d{4})$/))
  ) {
    [, d, mo, y] = m;
  } else {
    return null;
  }

  const iso = `${y}-${pad(mo)}-${pad(d)}`;
  const t = new Date(iso + "T00:00:00Z");

  if (isNaN(t) || ymd(t) !== iso) return null;
  return iso;
}

function parseTime(s) {
  const m = s.trim().match(
    /^(\d{1,2}):(\d{2})(?:\s*-\s*(\d{1,2}):(\d{2}))?$/
  );

  if (!m) return null;

  const h = Number(m[1]);
  const mi = Number(m[2]);

  if (h > 23 || mi > 59) return null;

  const start = `${pad(h)}:${pad(mi)}`;
  let label = start;

  if (m[3]) {
    const h2 = Number(m[3]);
    const mi2 = Number(m[4]);

    if (h2 > 23 || mi2 > 59) return null;

    label = `${start}-${pad(h2)}:${pad(mi2)}`;
  }

  return {
    start,
    label,
    min: h * 60 + mi
  };
}

function parseDay(s) {
  s = s.trim().toLowerCase();

  if (/^[1-7]$/.test(s)) return Number(s);

  const keys = [
    "dush", "sesh", "chor", "pay",
    "jum", "shan", "yak"
  ];

  const i = keys.findIndex((k) => s.startsWith(k));
  return i >= 0 ? i + 1 : null;
}

const findGroup = (name) =>
  db.groups.find(
    (g) => g.name.toLowerCase() === String(name).trim().toLowerCase()
  );

const groupName = (id) =>
  db.groups.find((g) => g.id === id)?.name ?? "—";

const isAdmin = (id) =>
  ENV_ADMINS.includes(id) || db.admins.includes(id);

const isGroupAdmin = (id) =>
  Object.values(db.groupAdmins || {}).some(
    (ids) => (ids || []).includes(Number(id))
  );

const canManageGroup = (id, gid) =>
  isAdmin(id) ||
  (db.groupAdmins?.[gid] || []).includes(Number(id));

function audit(action, actor, details = "") {
  db.audit.push({
    at: Date.now(),
    actor: Number(actor),
    action,
    details: String(details).slice(0, 300)
  });

  if (db.audit.length > 5000) {
    db.audit.splice(0, db.audit.length - 5000);
  }

  save();
}

const groupUsers = (gid) =>
  Object.values(db.users).filter(
    (u) => u.group === gid && !u.blocked
  );

// ───────────────────────── Dam olish kunlari ─────────────────────────
const holidayOn = (date) =>
  db.holidays.find((h) => h.from <= date && date <= h.to);

const holLine = (h) =>
  `• <b>${showDate(h.from)}${
    h.to !== h.from ? " — " + showDate(h.to) : ""
  }</b> ${esc(h.name)}`;

function holidaysText() {
  const today = ymd(tNow());

  const list = db.holidays
    .filter((h) => h.to >= today)
    .sort((a, b) => a.from.localeCompare(b.from));

  return list.length
    ? "🏖 <b>Dam olish kunlari</b>\n\n" +
        list.map(holLine).join("\n")
    : "🏖 Rejalashtirilgan dam olish kunlari yo'q.";
}

// ───────────────────────── Talabalar ro'yxati ─────────────────────────
const normName = (s) =>
  String(s || "")
    .toLowerCase()
    .replace(/[\u02BB\u02BC\u2018\u2019\u0060\u00B4']/g, "")
    .replace(/\u00F6/g, "o")
    .replace(/\u015F/g, "sh")
    .replace(/\u00E7/g, "ch")
    .replace(/\u011F/g, "g")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();

function parseRoster(text) {
  const out = [];
  const seen = new Set();

  for (const line of text.replace(/^\uFEFF/, "").split(/\r?\n/)) {
    const sep = line.includes(";")
      ? ";"
      : line.includes("\t")
        ? "\t"
        : ",";

    const cols = line
      .split(sep)
      .map((c) => c.trim().replace(/^"|"$/g, ""));

    if (cols.length < 2) continue;

    const name = cols[0];
    const hemis = cols[cols.length - 1];

    if (
      !/^\d{6,}$/.test(hemis) ||
      name.length < 4 ||
      seen.has(hemis)
    ) continue;

    seen.add(hemis);
    out.push({ name, hemis });
  }

  return out;
}

function findStudents(query) {
  const qt = normName(query)
    .split(" ")
    .filter((t) => t.length >= 2);

  if (qt.length < 2) return null;

  const res = [];

  for (const r of db.roster) {
    const nt = normName(r.name).split(" ");

    if (
      qt.every((q) =>
        nt.some((t) =>
          t === q || (q.length >= 4 && t.startsWith(q))
        )
      )
    ) {
      res.push({ r, extra: nt.length });
    }

    if (res.length >= 40) break;
  }

  return res
    .sort((a, b) => a.extra - b.extra)
    .slice(0, 6)
    .map((x) => x.r);
}

const chatsOf = (gid) =>
  db.chats.filter((c) => c.group === gid);

const fullName = (u) =>
  [u.first_name, u.last_name].filter(Boolean).join(" ");

function rememberMember(chat, u) {
  if (!u || u.is_bot) return;

  chat.members ??= {};

  const cur = chat.members[u.id];

  const next = {
    name: fullName(u),
    username: u.username ?? null
  };

  if (
    !cur ||
    cur.name !== next.name ||
    cur.username !== next.username
  ) {
    chat.members[u.id] = next;
    save();
  }
}

const isMemberStatus = (m) =>
  ["creator", "administrator", "member"].includes(m.status) ||
  (m.status === "restricted" && m.is_member);

async function syncChatMembers(c) {
  c.members ??= {};

  try {
    for (const a of await bot.api.getChatAdministrators(c.id)) {
      rememberMember(c, a.user);
    }
  } catch (e) {}

  for (const u of groupUsers(c.group)) {
    if (c.members[u.id]) continue;

    try {
      const m = await bot.api.getChatMember(c.id, u.id);

      if (isMemberStatus(m)) {
        c.members[u.id] = {
          name: u.name,
          username: u.username
        };
      }
    } catch (e) {}
  }

  save();
}

async function tagMembers(c) {
  const list = Object.entries(c.members || {});

  for (let i = 0; i < list.length; i += MENTION_BATCH) {
    const part = list
      .slice(i, i + MENTION_BATCH)
      .map(([id, m]) =>
        `<a href="tg://user?id=${id}">${esc(m.name || "talaba")}</a>`
      );

    await safeSend(c.id, "👥 " + part.join(", "));
  }
}

const allAdminIds = () =>
  [...new Set([...ENV_ADMINS, ...db.admins])];

// ───────────────────────── Jadval va semestrlar ─────────────────────────
const lessonTypeLabel = (t) => ({
  theory: "📘 Nazariy",
  practice: "🧮 Amaliy",
  seminar: "💬 Seminar"
}[t] || "📚 Dars");

const semesterById = (id) =>
  db.semesters.find((x) => x.id === Number(id));

function semesterForDate(date) {
  const iso = ymd(date);

  return db.semesters.find(
    (x) => x.from <= iso && iso <= x.to
  ) || null;
}

function weekTypeMatches(l, date) {
  if (!l.weekType || l.weekType === "all") return true;

  const sem =
    semesterById(l.semesterId) || semesterForDate(date);

  if (!sem?.from) return true;

  const dateObj = new Date(ymd(date) + "T00:00:00Z");
  const semObj = new Date(sem.from + "T00:00:00Z");

  const dateMonday = addDays(dateObj, -(dow(dateObj) - 1));
  const semMonday = addDays(semObj, -(dow(semObj) - 1));

  const n =
    Math.floor(
      daysBetween(ymd(semMonday), ymd(dateMonday)) / 7
    ) + 1;

  return l.weekType === (n % 2 ? "odd" : "even");
}

const lessonLine = (l, i) =>
  `${i != null ? i + ". " : ""}<b>${esc(l.label)}</b> — ${esc(l.subject)}` +
  `\n${lessonTypeLabel(l.type)}` +
  (l.weekType && l.weekType !== "all"
    ? ` · ${l.weekType === "odd" ? "Toq hafta" : "Juft hafta"}`
    : "") +
  (semesterById(l.semesterId)?.name
    ? ` · ${esc(semesterById(l.semesterId).name)}`
    : "") +
  (l.room ? `, ${esc(l.room)}` : "") +
  (l.teacher ? `\n👤 ${esc(l.teacher)}` : "");

const lessonsOf = (gid, d, date = tNow()) => {
  const activeSem = semesterForDate(date);

  return db.lessons
    .filter((l) =>
      l.group === gid &&
      l.day === d &&
      (!l.semesterId ||
        (activeSem && Number(l.semesterId) === activeSem.id)) &&
      weekTypeMatches(l, date)
    )
    .sort((a, b) => a.min - b.min);
};

function dayText(gid, date) {
  const d = dow(date);
  const list = lessonsOf(gid, d, date);
  const sem = semesterForDate(date);

  const head =
    `📅 <b>${DAYS[d]}, ${showDate(ymd(date))}</b>` +
    (sem ? `\n🎓 ${esc(sem.name)}` : "") +
    "\n\n";

  const hol = holidayOn(ymd(date));

  if (hol) {
    return head + `🏖 Dam olish kuni: <b>${esc(hol.name)}</b>`;
  }

  if (!list.length) return head + "Dars yo'q 🎉";

  return head + list
    .map((l, i) => lessonLine(l, i + 1))
    .join("\n");
}

function weekText(gid) {
  let out =
    `🗓 <b>Haftalik dars jadvali</b> (${esc(groupName(gid))})\n`;

  const now = tNow();
  const sem = semesterForDate(now);

  if (sem) out += `🎓 ${esc(sem.name)}\n`;

  for (let d = 1; d <= 6; d++) {
    const list = lessonsOf(gid, d, now);

    out += `\n<b>${DAYS[d]}</b>\n`;

    out += list.length
      ? list.map((l) => lessonLine(l)).join("\n") + "\n"
      : "— dars yo'q\n";
  }

  return out;
}

const upcomingExams = (gid) =>
  db.exams
    .filter((e) => e.group === gid && e.date >= ymd(tNow()))
    .sort((a, b) =>
      (a.date + a.time).localeCompare(b.date + b.time)
    );

function examLine(e) {
  const left = daysBetween(ymd(tNow()), e.date);

  const when =
    left === 0 ? "bugun" :
    left === 1 ? "ertaga" :
    `${left} kun qoldi`;

  return (
    `• <b>${showDate(e.date)}</b> ${esc(e.time)} — ${esc(e.subject)}` +
    (e.kind ? ` (${esc(e.kind)})` : "") +
    (e.room ? `, ${esc(e.room)}` : "") +
    ` <i>[${when}]</i>`
  );
}

function examsText(gid) {
  const list = upcomingExams(gid);

  if (!list.length) {
    return "📝 Hozircha rejalashtirilgan imtihonlar yo'q.";
  }

  return "📝 <b>Imtihonlar jadvali</b>\n\n" +
    list.map(examLine).join("\n");
}

function sessionText(gid) {
  const s = db.sessions[gid];

  if (!s) return "🎓 Sessiya sanalari hali kiritilmagan.";

  const today = ymd(tNow());
  let status;

  if (today < s.from) {
    status = `Boshlanishiga ${daysBetween(today, s.from)} kun qoldi`;
  } else if (today <= s.to) {
    status = `Sessiya davom etmoqda (tugashiga ${daysBetween(today, s.to)} kun)`;
  } else {
    status = "Sessiya tugagan";
  }

  const subjects = [
    ...new Set(
      db.exams
        .filter((e) =>
          e.group === gid &&
          e.date >= s.from &&
          e.date <= s.to
        )
        .map((e) => e.subject)
    )
  ];

  return (
    `🎓 <b>Sessiya</b>\n${showDate(s.from)} — ${showDate(s.to)}\n` +
    `<i>${status}</i>` +
    (subjects.length
      ? "\n\n<b>Fanlar:</b>\n" +
        subjects.map((x) => "• " + esc(x)).join("\n")
      : "")
  );
}
// ───────────────────────── Bot ─────────────────────────
const bot = new Bot(TOKEN);
const html = { parse_mode: "HTML" };

const flow = new Map();

const MENU_LABELS = [
  "📅 Bugun", "📆 Ertaga", "🗓 Hafta",
  "📝 Imtihon va sessiya", "📌 Topshiriqlar",
  "🆔 HEMIS ID", "⚙️ Sozlamalar", "🔧 Admin"
];

const sflow = new Map();

function menuFor(id) {
  const kb = new Keyboard()
    .text("📅 Bugun").text("📆 Ertaga").text("🗓 Hafta").row()
    .text("📝 Imtihon va sessiya").text("📌 Topshiriqlar").row()
    .text("🆔 HEMIS ID").text("⚙️ Sozlamalar");

  if (isAdmin(id)) kb.row().text("🔧 Admin");

  return kb.resized();
}

bot.use((ctx, next) => {
  const t = ctx.message?.text;

  if (t && ctx.from && (t.startsWith("/") || MENU_LABELS.includes(t))) {
    flow.delete(ctx.from.id);
    sflow.delete(ctx.from.id);
  }

  return next();
});

// ───────────────────────── Guruh a'zolarini kuzatish ─────────────────────────
bot.use((ctx, next) => {
  const chat = db.chats.find((c) => c.id === ctx.chat?.id);

  if (chat) {
    rememberMember(chat, ctx.from);

    ctx.message?.new_chat_members?.forEach((u) =>
      rememberMember(chat, u)
    );

    const left = ctx.message?.left_chat_member;

    if (left && chat.members?.[left.id]) {
      delete chat.members[left.id];
      save();
    }
  }

  return next();
});

bot.on("chat_member", (ctx) => {
  const chat = db.chats.find((c) => c.id === ctx.chat.id);
  if (!chat) return;

  const nm = ctx.chatMember.new_chat_member;

  if (isMemberStatus(nm)) {
    rememberMember(chat, nm.user);
  } else if (chat.members?.[nm.user.id]) {
    delete chat.members[nm.user.id];
    save();
  }
});

// ───────────────────────── Talaba ─────────────────────────
function upsertUser(ctx) {
  const f = ctx.from;

  const u = db.users[f.id] ?? {
    id: f.id,
    group: null,
    remind: true,
    createdAt: Date.now()
  };

  u.name = [f.first_name, f.last_name]
    .filter(Boolean)
    .join(" ");

  u.username = f.username ?? null;
  u.blocked = false;

  db.users[f.id] = u;
  save();

  return u;
}

function groupPicker() {
  const kb = new InlineKeyboard();

  db.groups.forEach((g) =>
    kb.text(g.name, `g:${g.id}`).row()
  );

  return kb;
}

async function askGroup(ctx) {
  if (!db.groups.length) {
    return ctx.reply(
      "Hozircha guruhlar yo'q. Admin guruh qo'shgach, /start ni qayta bosing."
    );
  }

  return ctx.reply(
    "Guruhingizni tanlang:",
    { reply_markup: groupPicker() }
  );
}

async function withGroup(ctx, fn) {
  const linked = db.chats.find(
    (c) => c.id === ctx.chat?.id
  );

  if (linked) {
    return fn({
      id: ctx.from.id,
      group: linked.group,
      remind: false
    });
  }

  const u = db.users[ctx.from.id] ?? upsertUser(ctx);

  if (!u.group) return askGroup(ctx);

  return fn(u);
}

bot.command("start", async (ctx) => {
  if (ctx.chat.type !== "private") {
    return ctx.reply(
      "Jadvalni ko'rish uchun botga shaxsiy chatda /start yozing."
    );
  }

  const u = upsertUser(ctx);

  await ctx.reply(
    `Assalomu alaykum, <b>${esc(ctx.from.first_name)}</b>! 👋\nJadvalni pastdagi tugmalar orqali ko'ring.`,
    {
      ...html,
      reply_markup: menuFor(ctx.from.id)
    }
  );

  if (!u.group) await askGroup(ctx);
});

bot.callbackQuery(/^g:(\d+)$/, async (ctx) => {
  const u = upsertUser(ctx);

  const g = db.groups.find(
    (x) => x.id === Number(ctx.match[1])
  );

  if (!g) {
    return ctx.answerCallbackQuery({
      text: "Guruh topilmadi"
    });
  }

  u.group = g.id;
  save();

  await ctx.answerCallbackQuery({
    text: "Saqlandi ✅"
  });

  await ctx.editMessageText(
    `✅ Guruh: <b>${esc(g.name)}</b>`,
    html
  );
});

// ───────────────────────── Kunlik jadval ─────────────────────────
function dayView(gid, offset) {
  return {
    text: dayText(gid, addDays(tNow(), offset)),
    kb: new InlineKeyboard()
      .text("⬅️ Oldingi kun", `d:${offset - 1}`)
      .text("Keyingi kun ➡️", `d:${offset + 1}`)
  };
}

const sendDay = (offset) => (ctx) =>
  withGroup(ctx, (u) => {
    const v = dayView(u.group, offset);

    return ctx.reply(v.text, {
      ...html,
      reply_markup: v.kb
    });
  });

bot.hears("📅 Bugun", sendDay(0));
bot.hears("📆 Ertaga", sendDay(1));

bot.command("bugun", sendDay(0));
bot.command("ertaga", sendDay(1));

bot.callbackQuery(/^d:(-?\d+)$/, async (ctx) => {
  const u = db.users[ctx.from.id];

  await ctx.answerCallbackQuery();

  if (!u?.group) return;

  const v = dayView(
    u.group,
    Math.max(-60, Math.min(60, Number(ctx.match[1])))
  );

  await ctx.editMessageText(v.text, {
    ...html,
    reply_markup: v.kb
  }).catch(() => {});
});

// ───────────────────────── Haftalik jadval ─────────────────────────
const sendWeek = (ctx) =>
  withGroup(ctx, (u) =>
    ctx.reply(weekText(u.group), html)
  );

bot.hears("🗓 Hafta", sendWeek);
bot.command("hafta", sendWeek);

// ───────────────────────── Topshiriqlar ─────────────────────────
const sendAssignments = (ctx) =>
  withGroup(ctx, (u) => {
    const list = db.assignments
      .filter(
        (a) =>
          a.group === u.group &&
          a.deadline >= ymd(tNow())
      )
      .sort((a, b) =>
        a.deadline.localeCompare(b.deadline)
      );

    const msg = list.length
      ? "📌 <b>Topshiriqlar</b>\n\n" +
        list.map((a) =>
          `• <b>${esc(a.subject)}</b>: ${esc(a.title)}\n` +
          `  Muddat: ${showDate(a.deadline)} ${esc(a.time)}`
        ).join("\n\n")
      : "📌 Hozircha topshiriqlar yo'q.";

    return ctx.reply(msg, html);
  });

bot.command("topshiriq", sendAssignments);
bot.hears("📌 Topshiriqlar", sendAssignments);

// ───────────────────────── Imtihon va sessiya ─────────────────────────
const sendExams = (ctx) =>
  withGroup(ctx, (u) =>
    ctx.reply(
      sessionText(u.group) +
      "\n\n" +
      examsText(u.group) +
      "\n\n" +
      holidaysText(),
      html
    )
  );

bot.hears("📝 Imtihon va sessiya", sendExams);
bot.command("imtihon", sendExams);
bot.command("sessiya", sendExams);

// ───────────────────────── HEMIS ID ─────────────────────────
bot.hears("🆔 HEMIS ID", async (ctx) => {
  const u = db.users[ctx.from.id] ?? upsertUser(ctx);

  if (u.hemis) {
    return ctx.reply(
      `🆔 Sizning HEMIS ID: <code>${u.hemis}</code>`,
      html
    );
  }

  if (!db.roster.length) {
    return ctx.reply(
      "Talabalar ro'yxati hali yuklanmagan. Keyinroq urinib ko'ring."
    );
  }

  if (
    db.requests.some(
      (r) =>
        r.userId === u.id &&
        r.status === "pending"
    )
  ) {
    return ctx.reply(
      "⏳ So'rovingiz admin tomonidan ko'rib chiqilmoqda."
    );
  }

  if (
    db.requests.filter(
      (r) =>
        r.userId === u.id &&
        Date.now() - r.at < 86400e3
    ).length >= 3
  ) {
    return ctx.reply(
      "Bugun juda ko'p so'rov yuborildi. Ertaga urinib ko'ring."
    );
  }

  sflow.set(u.id, "name");

  return ctx.reply(
    "Ism va familiyangizni yozing.\nMasalan: <code>Abdumalikov Sorustam</code>",
    html
  );
});

// ───────────────────────── Sozlamalar ─────────────────────────
function settingsView(u) {
  return {
    text:
      `⚙️ <b>Sozlamalar</b>\nGuruh: <b>${esc(groupName(u.group))}</b>`,

    kb: new InlineKeyboard()
      .text(
        u.remind
          ? "🔔 Eslatmalar: YOQILGAN"
          : "🔕 Eslatmalar: O'CHIRILGAN",
        "s:toggle"
      )
      .row()
      .text("🔁 Guruhni o'zgartirish", "s:group")
  };
}

bot.hears("⚙️ Sozlamalar", (ctx) =>
  withGroup(ctx, (u) => {
    const v = settingsView(u);

    return ctx.reply(v.text, {
      ...html,
      reply_markup: v.kb
    });
  })
);

bot.callbackQuery("s:toggle", async (ctx) => {
  const u = upsertUser(ctx);

  u.remind = !u.remind;

  audit(
    u.remind ? "reminders_on" : "reminders_off",
    u.id,
    groupName(u.group)
  );

  save();

  const v = settingsView(u);

  await ctx.answerCallbackQuery({
    text: u.remind ? "Yoqildi" : "O'chirildi"
  });

  await ctx.editMessageText(v.text, {
    ...html,
    reply_markup: v.kb
  });
});

bot.callbackQuery("s:group", async (ctx) => {
  await ctx.answerCallbackQuery();
  await askGroup(ctx);
});

// ───────────────────────── Guruh chatlarini ulash ─────────────────────────
bot.command("ulash", async (ctx) => {
  if (ctx.chat.type === "private") {
    return ctx.reply(
      "Bu buyruqni guruh chatida yozing: botni guruhga qo'shing va shu yerda /ulash yuboring."
    );
  }

  if (!isAdmin(ctx.from?.id)) {
    return ctx.reply(
      "⛔ Chatni faqat bot adminlari ulay oladi."
    );
  }

  if (!db.groups.length) {
    return ctx.reply(
      "Avval botda guruh yarating."
    );
  }

  const kb = new InlineKeyboard();

  db.groups.forEach((g) =>
    kb.text(g.name, `c:${g.id}`).row()
  );

  return ctx.reply(
    "Bu chat qaysi guruh jadvaliga ulansin?",
    { reply_markup: kb }
  );
});

bot.callbackQuery(/^c:(\d+)$/, async (ctx) => {
  if (!isAdmin(ctx.from.id)) {
    return ctx.answerCallbackQuery({
      text: "⛔ Ruxsat yo'q",
      show_alert: true
    });
  }

  const g = db.groups.find(
    (x) => x.id === Number(ctx.match[1])
  );

  const chat = ctx.callbackQuery.message?.chat;

  if (!g || !chat) return ctx.answerCallbackQuery();

  db.chats = db.chats.filter(
    (c) => c.id !== chat.id
  );

  const entry = {
    id: chat.id,
    group: g.id,
    title: chat.title || "",
    tagAll: false,
    members: {}
  };

  db.chats.push(entry);
  save();

  await ctx.answerCallbackQuery({
    text: "Ulandi ✅"
  });

  await syncChatMembers(entry);

  await ctx.editMessageText(
    `✅ Bu chat <b>${esc(g.name)}</b> guruhiga ulandi.\n` +
    "Endi dars, imtihon va sessiya eslatmalari shu yerga keladi.\n\n" +
    "Buyruqlar: /bugun /ertaga /hafta /imtihon",
    html
  );
});

bot.command("belgila", async (ctx) => {
  if (
    ctx.chat.type === "private" ||
    !isAdmin(ctx.from?.id)
  ) return;

  const c = db.chats.find(
    (x) => x.id === ctx.chat.id
  );

  if (!c) {
    return ctx.reply(
      "Avval /ulash orqali chatni guruhga ulang."
    );
  }

  c.tagAll = !c.tagAll;
  save();

  await syncChatMembers(c);

  return ctx.reply(
    c.tagAll
      ? `📣 Yoqildi. Ma'lum a'zolar (${Object.keys(c.members).length} ta) belgilanadi.`
      : "📣 O'chirildi. A'zolar belgilanmaydi."
  );
});

bot.command("yangila", async (ctx) => {
  if (
    ctx.chat.type === "private" ||
    !isAdmin(ctx.from?.id)
  ) return;

  const c = db.chats.find(
    (x) => x.id === ctx.chat.id
  );

  if (!c) return;

  await syncChatMembers(c);

  return ctx.reply(
    `👥 Ma'lum a'zolar: ${Object.keys(c.members || {}).length} ta`
  );
});

bot.command("uzish", async (ctx) => {
  if (
    ctx.chat.type === "private" ||
    !isAdmin(ctx.from?.id)
  ) return;

  db.chats = db.chats.filter(
    (c) => c.id !== ctx.chat.id
  );

  save();

  return ctx.reply("Bu chat eslatmalardan uzildi.");
});
// ───────────────────────── Admin paneli ─────────────────────────
const adminOnly = async (ctx, next) => {
  if (!isAdmin(ctx.from?.id)) {
    return ctx.reply("⛔ Bu bo'lim faqat adminlar uchun.");
  }
  return next();
};

const adminMenuKb = () =>
  new InlineKeyboard()
    .text("📚 Dars qo'shish", "a:lesson")
    .text("✏️ Darsni o'zgartirish", "a:edit").row()
    .text("🎓 Semestrlar", "a:semesters")
    .text("📝 Topshiriq", "a:assignment").row()
    .text("📝 Imtihon qo'shish", "a:exam")
    .text("🎓 Sessiya sanasi", "a:session").row()
    .text("📢 E'lon yuborish", "a:bc")
    .text("🗑 O'chirish", "a:del").row()
    .text("➕ Guruh qo'shish", "a:group")
    .text("👤 Admin qo'shish", "a:admin").row()
    .text("🧑‍🎓 Guruh sardori", "a:captain")
    .text("📥 Jadval CSV", "a:timetable").row()
    .text("📥 Talabalar ro'yxati", "a:roster")
    .text("📊 Hisobot", "a:stats").row()
    .text("💬 Guruh chatlari", "a:chats");

const openAdmin = (ctx) =>
  ctx.reply("🔧 <b>Admin paneli</b>\nNimani qilamiz?", {
    ...html,
    reply_markup: adminMenuKb()
  });

bot.command("admin", adminOnly, openAdmin);
bot.hears("🔧 Admin", adminOnly, openAdmin);

bot.command("jadvaladmin", async (ctx) => {
  if (!isAdmin(ctx.from.id) && !isGroupAdmin(ctx.from.id)) {
    return ctx.reply("⛔ Jadval boshqarish huquqi yo'q.");
  }

  return ctx.reply("📚 Jadval boshqaruvi", {
    ...html,
    reply_markup: new InlineKeyboard()
      .text("Dars qo'shish", "a:lesson")
      .text("Darsni o'zgartirish", "a:edit").row()
      .text("Darsni bekor qilish", "a:del")
  });
});

const cancelKb = () =>
  new InlineKeyboard().text("❌ Bekor qilish", "a:cancel");

const withCancel = {
  ...html,
  reply_markup: cancelKb()
};

function groupButtons(prefix, withAll = false) {
  const kb = new InlineKeyboard();

  if (withAll) {
    kb.text("👥 Hammaga", `a:${prefix}:all`).row();
  }

  db.groups.forEach((g) =>
    kb.text(g.name, `a:${prefix}:${g.id}`).row()
  );

  return kb.text("❌ Bekor qilish", "a:cancel");
}

function dayButtons() {
  const kb = new InlineKeyboard();

  for (let d = 1; d <= 6; d++) {
    kb.text(DAYS[d], `a:ld:${d}`);

    if (d % 2 === 0) kb.row();
  }

  return kb.text("❌ Bekor qilish", "a:cancel");
}

async function showEditList(ctx, gid) {
  const kb = new InlineKeyboard();

  const list = db.lessons
    .filter((l) => l.group === gid)
    .sort((a, b) => a.day - b.day || a.min - b.min);

  list.forEach((l) =>
    kb.text(
      `✏️ ${DAYS[l.day].slice(0, 3)} ${l.start} ${l.subject}`.slice(0, 60),
      `a:eli:${l.id}`
    ).row()
  );

  kb.text("⬅️ Orqaga", "a:edit")
    .text("🔧 Menyu", "a:menu");

  await ctx.editMessageText(
    list.length ? "O'zgartirish uchun darsni tanlang:" : "Bu guruhda dars yo'q.",
    { reply_markup: kb }
  ).catch(() => {});
}

async function showDelList(ctx, kind, gid) {
  const kb = new InlineKeyboard();
  let n = 0;

  if (kind === "l") {
    const list = db.lessons
      .filter((l) => l.group === gid)
      .sort((a, b) => a.day - b.day || a.min - b.min);

    n = list.length;

    list.forEach((l) =>
      kb.text(
        `🗑 ${DAYS[l.day].slice(0, 3)} ${l.start} ${l.subject}`.slice(0, 60),
        `a:dli:${l.id}`
      ).row()
    );
  } else {
    const list = db.exams
      .filter((e) => e.group === gid)
      .sort((a, b) => a.date.localeCompare(b.date));

    n = list.length;

    list.forEach((e) =>
      kb.text(
        `🗑 ${showDate(e.date)} ${e.subject}`.slice(0, 60),
        `a:dei:${e.id}`
      ).row()
    );
  }

  kb.text("⬅️ Orqaga", "a:del")
    .text("🔧 Menyu", "a:menu");

  await ctx.editMessageText(
    n ? "O'chirish uchun bosing:" : "Bu guruhda hech narsa yo'q.",
    { reply_markup: kb }
  ).catch(() => {});
}

function statsText() {
  const users = Object.values(db.users);
  const active = users.filter((u) => !u.blocked);

  const week = users.filter(
    (u) => Date.now() - u.createdAt < 7 * 86400e3
  ).length;

  const byGroup = db.groups
    .map((g) =>
      `• ${esc(g.name)}: ${groupUsers(g.id).length}`
    )
    .join("\n") || "—";

  return (
    `📊 <b>Statistika</b>\n\n` +
    `👥 Jami foydalanuvchi: ${users.length}\n` +
    `✅ Faol: ${active.length}\n` +
    `🚫 Botni bloklagan: ${users.length - active.length}\n` +
    `🔔 Eslatma yoqilgan: ${active.filter((u) => u.remind).length}\n` +
    `🆕 Oxirgi 7 kunda qo'shilgan: ${week}\n` +
    `❓ Guruhsiz: ${active.filter((u) => !u.group).length}\n\n` +
    `<b>Guruhlar bo'yicha:</b>\n${byGroup}\n\n` +
    `🆔 Talabalar ro'yxatida: ${db.roster.length}\n` +
    `📚 Darslar: ${db.lessons.length}\n` +
    `🎓 Semestrlar: ${db.semesters.length}\n` +
    `📝 Topshiriqlar: ${db.assignments.length}\n` +
    `📝 Imtihonlar: ${db.exams.length}\n` +
    `🏖 Dam olish kunlari: ${db.holidays.length}`
  );
}

async function showHolDel(ctx) {
  const kb = new InlineKeyboard();

  const list = [...db.holidays].sort(
    (a, b) => a.from.localeCompare(b.from)
  );

  list.forEach((h) =>
    kb.text(
      `🗑 ${showDate(h.from)} ${h.name}`.slice(0, 60),
      `a:dhi:${h.id}`
    ).row()
  );

  kb.text("⬅️ Orqaga", "a:del")
    .text("🔧 Menyu", "a:menu");

  await ctx.editMessageText(
    list.length ? "O'chirish uchun bosing:" : "Dam olish kunlari yo'q.",
    { reply_markup: kb }
  ).catch(() => {});
}

// ───────────────────────── Admin tugmalari ─────────────────────────
bot.callbackQuery(/^a:(.+)$/, async (ctx) => {
  const uid = ctx.from.id;
  const rawAction = ctx.match[1].split(":")[0];

  const groupActions = [
    "lesson", "lg", "ld", "lsem", "ltype", "lweek",
    "lmore", "edit", "elg", "eli", "del", "dk",
    "dl", "dli", "menu", "cancel"
  ];

  if (
    !isAdmin(uid) &&
    !(isGroupAdmin(uid) && groupActions.includes(rawAction))
  ) {
    return ctx.answerCallbackQuery({
      text: "⛔ Ruxsat yo'q"
    });
  }

  await ctx.answerCallbackQuery();

  const [act, a, b] = ctx.match[1].split(":");

  if (!isAdmin(uid) && !groupActions.includes(act)) {
    return ctx.answerCallbackQuery({
      text: "⛔ Faqat bosh admin uchun"
    });
  }

  const ask = (text, kb = cancelKb()) =>
    ctx.editMessageText(text, {
      ...html,
      reply_markup: kb
    }).catch(() => {});

  const start = (type, step, data = {}) =>
    flow.set(uid, { type, step, data });

  switch (act) {
    case "menu":
      flow.delete(uid);
      return ask(
        "🔧 <b>Admin paneli</b>\nNimani qilamiz?",
        adminMenuKb()
      );

    case "cancel":
      flow.delete(uid);
      return ask("Bekor qilindi.", adminMenuKb());

    case "lesson":
    case "exam":
    case "session":
    case "bc":
    case "del":
    case "edit":
    case "assignment":
    case "semesters":
    case "captain":
    case "timetable": {
      if (
        act !== "semesters" &&
        !db.groups.length
      ) {
        return ask(
          "Avval guruh qo'shing: ➕ Guruh qo'shish",
          adminMenuKb()
        );
      }

      if (act === "lesson") {
        return ask(
          "Qaysi guruh uchun dars?",
          groupButtons("lg")
        );
      }

      if (act === "edit") {
        return ask(
          "Qaysi guruh jadvalidagi darsni o'zgartiramiz?",
          groupButtons("elg")
        );
      }

      if (act === "assignment") {
        return ask(
          "Topshiriq qaysi guruhga?",
          groupButtons("ag")
        );
      }

      if (act === "semesters") {
        return ask(
          "Semestrni boshqarish",
          new InlineKeyboard()
            .text("➕ Semestr yaratish", "a:semnew").row()
            .text("📋 Mavjud semestrlar", "a:semlist").row()
            .text("⬅️ Menyu", "a:menu")
        );
      }

      if (act === "captain") {
        return ask(
          "Qaysi guruhga sardor tayinlaysiz?",
          groupButtons("capg")
        );
      }

      if (act === "timetable") {
        start("timetable", "file");

        return ask(
          "📥 Jadvalni CSV yoki Excel (.xlsx/.xls) fayl qilib yuboring.\n" +
          "Ustunlar tartibi:\n" +
          "<code>guruh;kun;vaqt;fan;xona;o'qituvchi;semestr;turi;hafta</code>\n\n" +
          "Masalan:\n" +
          "<code>Marketing 26-03;Dush;09:00-10:20;Marketing;204;Aliyev;1-semestr;nazariy;toq</code>"
        );
      }

      if (act === "exam") {
        return ask(
          "Qaysi guruh uchun imtihon?",
          groupButtons("eg")
        );
      }

      if (act === "session") {
        return ask(
          "Qaysi guruh uchun sessiya?",
          groupButtons("sg")
        );
      }

      if (act === "bc") {
        return ask(
          "E'lon kimga yuboriladi?",
          groupButtons("bg", true)
        );
      }

      return ask(
        "Nimani o'chiramiz?",
        new InlineKeyboard()
          .text("📚 Darslar", "a:dk:l")
          .text("📝 Imtihonlar", "a:dk:e").row()
          .text("🏖 Dam olish kunlari", "a:dk:h").row()
          .text("❌ Bekor qilish", "a:cancel")
      );
    }

    case "lg":
      if (!canManageGroup(uid, Number(a))) {
        return ask("⛔ Bu guruh jadvalini boshqarishga ruxsat yo'q.");
      }

      start("lesson", "day", {
        group: Number(a)
      });

      return ask("Qaysi kun?", dayButtons());

    case "ld": {
      const f = flow.get(uid);
      if (!f) return;

      f.data.day = Number(a);

      if (!canManageGroup(uid, f.data.group)) {
        return ask("⛔ Bu guruh jadvalini tahrirlashga ruxsatingiz yo'q.");
      }

      const kb = new InlineKeyboard();

      db.semesters.forEach((sem) =>
        kb.text(sem.name, `a:lsem:${sem.id}`).row()
      );

      kb.text("Semestr belgilanmagan", "a:lsem:0").row()
        .text("❌ Bekor qilish", "a:cancel");

      return ask(
        `${DAYS[f.data.day]}. Qaysi semestr?`,
        kb
      );
    }

    case "lsem": {
      const f = flow.get(uid);
      if (!f) return;

      f.data.semesterId = Number(a) || null;

      const kb = new InlineKeyboard()
        .text("📘 Nazariy", "a:ltype:theory").row()
        .text("🧮 Amaliy", "a:ltype:practice").row()
        .text("💬 Seminar", "a:ltype:seminar").row();

      return ask("Dars turini tanlang:", kb);
    }

    case "ltype": {
      const f = flow.get(uid);
      if (!f) return;

      f.data.type = a;

      return ask(
        "Hafta turini tanlang:",
        new InlineKeyboard()
          .text("Har hafta", "a:lweek:all").row()
          .text("Toq hafta", "a:lweek:odd")
          .text("Juft hafta", "a:lweek:even").row()
      );
    }

    case "lweek": {
      const f = flow.get(uid);
      if (!f) return;

      f.data.weekType = a;
      f.step = "time";

      return ask(
        `${DAYS[f.data.day]}. Dars vaqtini yozing.\n` +
        "Masalan: <code>09:00-10:20</code>"
      );
    }

    case "lmore": {
      if (!canManageGroup(uid, Number(a))) {
        return ask("⛔ Ruxsat yo'q.");
      }

      start("lesson", "day", {
        group: Number(a),
        day: Number(b)
      });

      const kb = new InlineKeyboard();

      db.semesters.forEach((sem) =>
        kb.text(sem.name, `a:lsem:${sem.id}`).row()
      );

      kb.text("Semestr belgilanmagan", "a:lsem:0").row()
        .text("❌ Bekor qilish", "a:cancel");

      return ask(
        `${DAYS[Number(b)]}. Qaysi semestr?`,
        kb
      );
    }

    case "semnew":
      start("semester", "name");
      return ask(
        "Semestr nomini yozing. Masalan: <code>1-semestr</code>"
      );

    case "semlist": {
      const lines = db.semesters
        .map((x) =>
          `• <b>${esc(x.name)}</b>: ${showDate(x.from)} — ${showDate(x.to)}`
        )
        .join("\n") || "Semestrlar hali yo'q.";

      return ask(
        "🎓 <b>Semestrlar</b>\n\n" + lines,
        new InlineKeyboard()
          .text("➕ Yangi semestr", "a:semnew").row()
          .text("⬅️ Orqaga", "a:semesters")
      );
    }

    case "capg":
      start("captain", "id", {
        group: Number(a)
      });

      return ask(
        `🧑‍🎓 ${esc(groupName(Number(a)))} guruhi sardorining Telegram ID sini yuboring:`
      );

    case "ag":
      start("assignment", "subject", {
        group: Number(a)
      });

      return ask("Fan nomini yozing:");

    case "elg":
      if (!canManageGroup(uid, Number(a))) {
        return ask("⛔ Ruxsat yo'q.");
      }
      return showEditList(ctx, Number(a));

    case "eli": {
      const l = db.lessons.find(
        (x) => x.id === Number(a)
      );

      if (!l || !canManageGroup(uid, l.group)) {
        return ask("Dars topilmadi yoki ruxsat yo'q.");
      }

      start("lessonEdit", "time", {
        lessonId: l.id
      });

      return ask(
        `Yangi vaqtni yozing (hozirgi: ${esc(l.label)}):\n` +
        "<code>09:00-10:20</code>"
      );
    }

    case "eg":
      start("exam", "date", {
        group: Number(a)
      });
      return ask(
        "Imtihon sanasini yozing.\nMasalan: <code>15.01.2027</code>"
      );

    case "sg":
      start("session", "from", {
        group: Number(a)
      });
      return ask(
        "Sessiya boshlanish sanasini yozing.\nMasalan: <code>12.01.2027</code>"
      );

    case "bg":
      start("bc", "text", {
        group: a
      });
      return ask("E'lon matnini yozing:");

    case "dk":
      if (a === "h") return showHolDel(ctx);

      return ask(
        "Qaysi guruh?",
        groupButtons(a === "l" ? "dl" : "de")
      );

    case "dl":
      if (!canManageGroup(uid, Number(a))) {
        return ask("⛔ Ruxsat yo'q.");
      }
      return showDelList(ctx, "l", Number(a));

    case "de":
      return showDelList(ctx, "e", Number(a));

    case "dli": {
      const l = db.lessons.find(
        (x) => x.id === Number(a)
      );

      if (l) {
        if (!canManageGroup(uid, l.group)) {
          return ask("⛔ Ruxsat yo'q.");
        }

        db.lessons = db.lessons.filter(
          (x) => x.id !== l.id
        );

        save();

        await notifyGroup(
          l.group,
          `❌ <b>Dars bekor qilindi</b>\n` +
          `${DAYS[l.day]} ${esc(l.label)} — ${esc(l.subject)}`
        );

        audit(
          "lesson_cancelled",
          uid,
          `${groupName(l.group)} / ${l.subject}`
        );

        return showDelList(ctx, "l", l.group);
      }

      return;
    }

    case "dei": {
      const e = db.exams.find(
        (x) => x.id === Number(a)
      );

      if (e) {
        db.exams = db.exams.filter(
          (x) => x.id !== e.id
        );

        save();

        return showDelList(ctx, "e", e.group);
      }

      return;
    }

    case "dhi":
      db.holidays = db.holidays.filter(
        (x) => x.id !== Number(a)
      );

      save();
      return showHolDel(ctx);

    case "holiday":
      start("holiday", "name");
      return ask(
        "Dam olish kuni nomini yozing.\nMasalan: <code>Navro'z</code>"
      );

    case "chats": {
      const kb = new InlineKeyboard();

      db.chats.forEach((c) =>
        kb
          .text(
            `🗑 ${c.title || c.id} → ${groupName(c.group)}`.slice(0, 40),
            `a:cdel:${c.id}`
          )
          .text(
            c.tagAll ? "📣 ON" : "📣 OFF",
            `a:ctag:${c.id}`
          )
          .row()
      );

      kb.text("🔧 Menyu", "a:menu");

      return ask(
        "💬 <b>Ulangan guruh chatlari</b>\n" +
        (db.chats.length ? "Uzish uchun bosing:" : "Hozircha yo'q.") +
        "\n\nUlash: botni Telegram guruhiga qo'shing (admin qiling) va guruhda <code>/ulash</code> yozing.",
        kb
      );
    }

    case "ctag": {
      const c = db.chats.find(
        (x) => x.id === Number(a)
      );

      if (c) {
        c.tagAll = !c.tagAll;
        save();
      }

      return ask(
        c
          ? `📣 ${esc(c.title || c.id)}: ${c.tagAll ? "YOQILDI" : "O'CHIRILDI"}`
          : "Chat topilmadi.",
        adminMenuKb()
      );
    }

    case "cdel":
      db.chats = db.chats.filter(
        (c) => c.id !== Number(a)
      );

      save();
      return ask("🗑 Chat uzildi.", adminMenuKb());

    case "roster":
      start("roster", "file");

      return ask(
        `📥 Talabalar ro'yxatini <b>CSV fayl</b> qilib shu chatga yuboring.\n` +
        `Format: har qatorda <code>Ism Familya;HEMIS ID</code>\n\n` +
        `Hozir ro'yxatda: ${db.roster.length} ta`
      );

    case "group":
      start("group", "name");
      return ask(
        "Yangi guruh nomini yozing.\nMasalan: <code>Marketing 26-03</code>"
      );

    case "admin":
      start("admin", "id");
      return ask(
        "Yangi adminning Telegram ID raqamini yozing.\n" +
        "(ID ni u @userinfobot dan bilib oladi)"
      );

    case "stats":
      return ask(
        statsText(),
        new InlineKeyboard()
          .text("👥 Foydalanuvchilar ro'yxati", "a:ulist").row()
          .text("🔧 Menyu", "a:menu")
      );

    case "ulist": {
      const users = Object.values(db.users)
        .sort((x, y) => y.createdAt - x.createdAt);

      const lines = users
        .slice(0, 40)
        .map((u, i) =>
          `${i + 1}. ${esc(u.name || "—")}` +
          `${u.username ? " @" + esc(u.username) : ""}` +
          ` — ${esc(groupName(u.group))}` +
          `${u.blocked ? " 🚫" : ""}`
        );

      const more =
        users.length > 40
          ? `\n\n… va yana ${users.length - 40} ta`
          : "";

      return ask(
        "👥 <b>Foydalanuvchilar</b> (yangilari birinchi)\n\n" +
        (lines.join("\n") || "Hozircha yo'q") +
        more,
        new InlineKeyboard()
          .text("⬅️ Orqaga", "a:stats")
          .text("🔧 Menyu", "a:menu")
      );
    }
  }
});
// ───────────────────────── HEMIS so'rovlarini boshqarish ─────────────────────────
bot.callbackQuery(
  /^h:(ok|fo|no):(\d+)(?::(\d+))?$/,
  async (ctx) => {
    if (!isAdmin(ctx.from.id)) {
      return ctx.answerCallbackQuery({
        text: "⛔ Ruxsat yo'q"
      });
    }

    const [, act, rid, hemis] = ctx.match;

    const req = db.requests.find(
      (r) => r.id === Number(rid)
    );

    if (!req || req.status !== "pending") {
      return ctx.answerCallbackQuery({
        text: "Bu so'rov allaqachon ko'rib chiqilgan",
        show_alert: true
      });
    }

    await ctx.answerCallbackQuery();

    const edit = (t, kb) =>
      ctx.editMessageText(t, {
        ...html,
        reply_markup: kb
      }).catch(() => {});

    if (act === "no") {
      req.status = "rejected";
      save();

      await safeSend(
        req.userId,
        "❌ So'rovingiz rad etildi. Ism-familiyangizni to'liq va to'g'ri yozib, qayta urinib ko'ring."
      );

      return edit(
        `❌ Rad etildi: ${esc(req.userName)} (${esc(req.query)})`
      );
    }

    const r = db.roster.find(
      (x) => x.hemis === hemis
    );

    if (!r) return edit("Talaba ro'yxatda topilmadi.");

    if (act === "ok" && r.sentTo && r.sentTo !== req.userId) {
      return edit(
        `⚠️ <b>${esc(r.name)}</b> uchun HEMIS ID avval boshqa Telegram akkauntga yuborilgan.\nBaribir yuboramizmi?`,
        new InlineKeyboard()
          .text("✅ Baribir yuborish", `h:fo:${rid}:${hemis}`)
          .row()
          .text("❌ Rad etish", `h:no:${rid}`)
      );
    }

    req.status = "approved";
    r.sentTo = req.userId;

    if (db.users[req.userId]) {
      db.users[req.userId].hemis = r.hemis;
    }

    save();

    await safeSend(
      req.userId,
      `✅ So'rovingiz tasdiqlandi.\n\n<b>${esc(r.name)}</b>\nHEMIS ID: <code>${r.hemis}</code>`
    );

    return edit(
      `✅ Tasdiqlandi: <b>${esc(r.name)}</b> → ${esc(req.userName)}`
    );
  }
);

// ───────────────────────── CSV / Excel fayllar ─────────────────────────
bot.on("message:document", async (ctx) => {
  const f = flow.get(ctx.from.id);

  if (
    !f ||
    !["roster", "timetable"].includes(f.type) ||
    !isAdmin(ctx.from.id)
  ) return;

  if ((ctx.message.document.file_size || 0) > 5_000_000) {
    return ctx.reply("❌ Fayl juda katta.", withCancel);
  }

  try {
    const file = await ctx.getFile();

    const res = await fetch(
      `https://api.telegram.org/file/bot${TOKEN}/${file.file_path}`
    );

    let raw;

    if (
      f.type === "timetable" &&
      /\.xlsx?$/i.test(ctx.message.document.file_name || "")
    ) {
      try {
        const XLSX = await import("xlsx");

        const wb = XLSX.read(
          Buffer.from(await res.arrayBuffer()),
          { type: "buffer" }
        );

        raw = XLSX.utils.sheet_to_csv(
          wb.Sheets[wb.SheetNames[0]],
          { FS: ";" }
        );
      } catch (err) {
        return ctx.reply(
          "❌ Excel (.xlsx) o'qish uchun serverga <code>npm install xlsx</code> o'rnatish kerak. Hozircha CSV yuborishingiz mumkin.",
          withCancel
        );
      }
    } else {
      raw = await res.text();
    }

    // Jadval importi
    if (f.type === "timetable") {
      const rows = raw
        .replace(/^\uFEFF/, "")
        .split(/\r?\n/)
        .map((line) =>
          line.split(/[;,\t]/).map(
            (x) => x.trim().replace(/^"|"$/g, "")
          )
        )
        .filter((c) => c.length >= 9);

      let added = 0;
      let skipped = 0;

      for (const c of rows) {
        const g = findGroup(c[0]);
        const day = parseDay(c[1]);
        const t = parseTime(c[2]);

        const sem = db.semesters.find(
          (x) =>
            x.name.toLowerCase() === c[6].toLowerCase() ||
            String(x.id) === c[6]
        );

        const typeMap = {
          nazariy: "theory",
          theory: "theory",
          amaliy: "practice",
          practice: "practice",
          seminar: "seminar"
        };

        const weekMap = {
          toq: "odd",
          odd: "odd",
          juft: "even",
          even: "even",
          "har hafta": "all",
          all: "all"
        };

        const type = typeMap[c[7].toLowerCase()];
        const weekType = weekMap[c[8].toLowerCase()];

        if (
          !g ||
          !day ||
          !t ||
          !type ||
          !weekType ||
          (c[6] && c[6] !== "-" && !sem)
        ) {
          skipped++;
          continue;
        }

        db.lessons.push({
          id: nextId(),
          group: g.id,
          day,
          label: t.label,
          start: t.start,
          min: t.min,
          subject: c[3],
          room: c[4] === "-" ? "" : c[4],
          teacher: c[5] === "-" ? "" : c[5],
          semesterId: sem?.id || null,
          type,
          weekType
        });

        added++;
      }

      save();

      audit(
        "timetable_csv_import",
        ctx.from.id,
        `added=${added}; skipped=${skipped}`
      );

      flow.delete(ctx.from.id);

      return ctx.reply(
        `✅ Jadval import qilindi.\nQo'shildi: ${added}\nO'tkazib yuborildi: ${skipped}`,
        {
          ...html,
          reply_markup: adminMenuKb()
        }
      );
    }

    // Talabalar ro'yxatini import qilish
    const rows = parseRoster(raw);

    if (!rows.length) {
      return ctx.reply(
        "❌ Fayldan ma'lumot o'qilmadi. Format: <code>Ism Familya;HEMIS ID</code>",
        withCancel
      );
    }

    const old = new Map(
      db.roster.map((r) => [r.hemis, r.sentTo])
    );

    db.roster = rows.map((r) => ({
      ...r,
      sentTo: old.get(r.hemis)
    }));

    save();
    flow.delete(ctx.from.id);

    return ctx.reply(
      `✅ Ro'yxat yuklandi: ${rows.length} ta talaba.`,
      {
        ...html,
        reply_markup: adminMenuKb()
      }
    );
  } catch (e) {
    console.error("Ro'yxatni o'qib bo'lmadi:", e.message);

    return ctx.reply(
      "❌ Faylni o'qib bo'lmadi. Qayta yuboring.",
      withCancel
    );
  }
});

// ───────────────────────── Matnli admin jarayonlari ─────────────────────────
bot.on("message:text", async (ctx) => {
  const uid = ctx.from.id;

  // HEMIS so'rovi
  if (sflow.has(uid)) {
    sflow.delete(uid);

    const q = ctx.message.text.trim();
    const found = findStudents(q);

    if (!found) {
      return ctx.reply(
        "Ism va familiyani to'liq yozing (kamida 2 ta so'z). Qayta urinish: 🆔 HEMIS ID"
      );
    }

    const u = db.users[uid] ?? upsertUser(ctx);

    const req = {
      id: nextId(),
      userId: uid,
      query: q,
      status: "pending",
      at: Date.now(),
      userName: `${u.name}${u.username ? " @" + u.username : ""}`
    };

    db.requests.push(req);
    audit("hemis_request", uid, q);
    save();

    await ctx.reply(
      "✅ So'rov adminga yuborildi. Tasdiqlansa, HEMIS ID shu yerga keladi."
    );

    const kb = new InlineKeyboard();

    found.forEach((r) =>
      kb.text(
        `${r.sentTo && r.sentTo !== uid ? "⚠️ " : ""}${r.name}`.slice(0, 60),
        `h:ok:${req.id}:${r.hemis}`
      ).row()
    );

    kb.text("❌ Rad etish", `h:no:${req.id}`);

    const msg =
      `🆔 <b>HEMIS ID so'rovi</b>\n\n` +
      `👤 ${esc(req.userName)}\n` +
      `✍️ Yozgani: <b>${esc(q)}</b>\n\n` +
      (
        found.length
          ? "Kim ekanini tanlang (⚠️ — ID avval boshqa akkauntga yuborilgan):"
          : "Ro'yxatdan topilmadi."
      );

    for (const id of allAdminIds()) {
      await bot.api.sendMessage(
        id,
        msg,
        { ...html, reply_markup: kb }
      ).catch(() => {});
    }

    return;
  }

  const f = flow.get(uid);
  if (!f) return;

  const scopedLessonFlow =
    ["lesson", "lessonEdit"].includes(f.type) &&
    canManageGroup(
      uid,
      f.data.group ||
      db.lessons.find((x) => x.id === f.data.lessonId)?.group
    );

  if (!isAdmin(uid) && !scopedLessonFlow) return;

  const text = ctx.message.text.trim();
  const optional = (v) => (v === "-" ? "" : v);
  const d = f.data;

  const next = (step, prompt) => {
    f.step = step;
    return ctx.reply(prompt, withCancel);
  };

  const done = (msg, kb = adminMenuKb()) => {
    flow.delete(uid);

    return ctx.reply(msg, {
      ...html,
      reply_markup: kb
    });
  };

  const bad = (msg) =>
    ctx.reply("❌ " + msg, withCancel);

  switch (`${f.type}:${f.step}`) {
    case "semester:name":
      if (
        db.semesters.some(
          (x) => x.name.toLowerCase() === text.toLowerCase()
        )
      ) {
        return bad("Bu semestr mavjud.");
      }

      d.name = text;

      return next(
        "from",
        "Semestr boshlanish sanasi (masalan 01.09.2026):"
      );

    case "semester:from": {
      const date = parseDate(text);

      if (!date) return bad("Sana noto'g'ri.");

      d.from = date;

      return next("to", "Semestr tugash sanasi:");
    }

    case "semester:to": {
      const date = parseDate(text);

      if (!date || date < d.from) {
        return bad("Sana noto'g'ri yoki boshlanishdan oldin.");
      }

      const sem = {
        id: nextId(),
        name: d.name,
        from: d.from,
        to: date
      };

      db.semesters.push(sem);
      save();

      audit("semester_created", uid, sem.name);

      return done(
        `✅ Semestr yaratildi: <b>${esc(sem.name)}</b>\n` +
        `${showDate(sem.from)} — ${showDate(sem.to)}`
      );
    }

    case "captain:id": {
      const id = Number(text);

      if (!Number.isSafeInteger(id) || id <= 0) {
        return bad("Telegram ID noto'g'ri.");
      }

      db.groupAdmins[d.group] ??= [];

      if (!db.groupAdmins[d.group].includes(id)) {
        db.groupAdmins[d.group].push(id);
      }

      save();

      audit(
        "group_captain_added",
        uid,
        `${groupName(d.group)} / ${id}`
      );

      return done(
        `✅ Sardor tayinlandi: ${esc(groupName(d.group))} (ID: ${id})`
      );
    }

    case "assignment:subject":
      d.subject = text;
      return next("title", "Topshiriq nomi yoki qisqa tavsifini yozing:");

    case "assignment:title":
      d.title = text;
      return next(
        "deadline",
        "Topshiriq muddati (sana va vaqt), masalan: <code>20.12.2026 23:59</code>"
      );

    case "assignment:deadline": {
      const m = text.match(/^(.+?)\s+(\d{1,2}:\d{2})$/);

      const date = parseDate(m ? m[1] : text);
      const time = m ? parseTime(m[2])?.start : "23:59";

      if (!date || !time) {
        return bad("Sana/vaqt noto'g'ri. Masalan: 20.12.2026 23:59");
      }

      const item = {
        id: nextId(),
        group: d.group,
        subject: d.subject,
        title: d.title,
        deadline: date,
        time,
        createdAt: Date.now()
      };

      db.assignments.push(item);
      save();

      audit(
        "assignment_added",
        uid,
        `${groupName(d.group)} / ${d.title}`
      );

      return done(
        `✅ Topshiriq qo'shildi\n` +
        `<b>${esc(item.subject)}</b>: ${esc(item.title)}\n` +
        `Muddat: ${showDate(date)} ${time}`
      );
    }

    case "lessonEdit:time": {
      const t = parseTime(text);

      if (!t) return bad("Vaqt noto'g'ri.");

      d.newTime = t;

      return next(
        "room",
        "Yangi xona raqami? O'zgarmasa <code>-</code> yozing."
      );
    }

    case "lessonEdit:room": {
      const l = db.lessons.find(
        (x) => x.id === d.lessonId
      );

      if (!l) return done("Dars topilmadi.");

      const old =
        `${l.label}, ${l.room || "xona ko'rsatilmagan"}`;

      l.label = d.newTime.label;
      l.start = d.newTime.start;
      l.min = d.newTime.min;

      if (text !== "-") {
        l.room = optional(text);
      }

      save();

      audit(
        "lesson_changed",
        uid,
        `${groupName(l.group)} / ${l.subject}`
      );

      await notifyGroup(
        l.group,
        `🔔 <b>Dars jadvali o'zgardi</b>\n` +
        `${esc(l.subject)}\n` +
        `Avval: ${esc(old)}\n` +
        `Yangi: ${esc(l.label)}, ${esc(l.room || "xona ko'rsatilmagan")}`
      );

      return done(
        "✅ Dars yangilandi va guruhga xabar yuborildi."
      );
    }

    case "lesson:time": {
      const t = parseTime(text);

      if (!t) {
        return bad("Vaqt noto'g'ri. Masalan: <code>09:00-10:20</code>");
      }

      Object.assign(d, {
        label: t.label,
        start: t.start,
        min: t.min
      });

      return next("subject", "Fan nomini yozing:");
    }

    case "lesson:subject":
      d.subject = text;

      return next(
        "room",
        "Xona raqami? (yo'q bo'lsa <code>-</code> yozing)"
      );

    case "lesson:room":
      d.room = optional(text);

      return next(
        "teacher",
        "O'qituvchi ismi? (yo'q bo'lsa <code>-</code> yozing)"
      );

    case "lesson:teacher": {
      d.teacher = optional(text);

      const l = {
        id: nextId(),
        group: d.group,
        day: d.day,
        label: d.label,
        start: d.start,
        min: d.min,
        subject: d.subject,
        room: d.room,
        teacher: d.teacher,
        semesterId: d.semesterId || null,
        type: d.type || "theory",
        weekType: d.weekType || "all"
      };

      db.lessons.push(l);
      save();

      audit(
        "lesson_added",
        uid,
        `${groupName(l.group)} / ${l.subject}`
      );

      return done(
        `✅ Dars qo'shildi:\n` +
        `${DAYS[l.day]} <b>${esc(l.label)}</b> — ${esc(l.subject)}\n` +
        `${lessonTypeLabel(l.type)} · ` +
        `${
          l.weekType === "odd"
            ? "Toq"
            : l.weekType === "even"
              ? "Juft"
              : "Har hafta"
        }`,
        new InlineKeyboard()
          .text(
            `➕ ${DAYS[l.day]}ga yana dars`,
            `a:lmore:${l.group}:${l.day}`
          )
          .row()
          .text("🔧 Menyu", "a:menu")
      );
    }

    case "exam:date": {
      const date = parseDate(text);

      if (!date) {
        return bad("Sana noto'g'ri. Masalan: <code>15.01.2027</code>");
      }

      d.date = date;

      return next(
        "time",
        "Imtihon vaqti? Masalan: <code>10:00</code>"
      );
    }

    case "exam:time": {
      const t = parseTime(text);

      if (!t) {
        return bad("Vaqt noto'g'ri. Masalan: <code>10:00</code>");
      }

      d.time = t.start;

      return next("subject", "Fan nomini yozing:");
    }

    case "exam:subject":
      d.subject = text;

      return next(
        "room",
        "Xona raqami? (yo'q bo'lsa <code>-</code> yozing)"
      );

    case "exam:room": {
      const e = {
        id: nextId(),
        group: d.group,
        date: d.date,
        time: d.time,
        subject: d.subject,
        room: optional(text),
        kind: ""
      };

      db.exams.push(e);
      save();

      return done(
        `✅ Imtihon qo'shildi:\n` +
        `${showDate(e.date)} ${e.time} — ${esc(e.subject)}`
      );
    }

    case "session:from": {
      const date = parseDate(text);

      if (!date) {
        return bad("Sana noto'g'ri. Masalan: <code>12.01.2027</code>");
      }

      d.from = date;

      return next(
        "to",
        "Sessiya tugash sanasini yozing.\nMasalan: <code>31.01.2027</code>"
      );
    }

    case "session:to": {
      const date = parseDate(text);

      if (!date || date < d.from) {
        return bad("Sana noto'g'ri yoki boshlanishdan oldin.");
      }

      db.sessions[d.group] = {
        from: d.from,
        to: date
      };

      save();

      return done(
        `✅ Sessiya: ${showDate(d.from)} — ${showDate(date)} (${esc(groupName(d.group))})`
      );
    }

    case "bc:text": {
      const users =
        d.group === "all"
          ? Object.values(db.users).filter((u) => !u.blocked)
          : groupUsers(Number(d.group));

      let sent = 0;

      for (const u of users) {
        if (
          await safeSend(
            u.id,
            `📢 <b>E'lon</b>\n\n${esc(text)}`
          )
        ) {
          sent++;
        }
      }

      const chats =
        d.group === "all"
          ? db.chats
          : chatsOf(Number(d.group));

      for (const c of chats) {
        await safeSend(
          c.id,
          `📢 <b>E'lon</b>\n\n${esc(text)}`
        );
      }

      return done(
        `✅ Yuborildi: ${sent}/${users.length}` +
        (chats.length ? ` (+ ${chats.length} ta guruh chati)` : "")
      );
    }

    case "holiday:name":
      d.name = text;

      return next(
        "from",
        "Boshlanish sanasi? Masalan: <code>21.03.2027</code>"
      );

    case "holiday:from": {
      const date = parseDate(text);

      if (!date) {
        return bad("Sana noto'g'ri. Masalan: <code>21.03.2027</code>");
      }

      d.from = date;

      return next(
        "to",
        "Tugash sanasi? Bir kunlik bo'lsa <code>-</code> yozing."
      );
    }

    case "holiday:to": {
      const to = text === "-" ? d.from : parseDate(text);

      if (!to || to < d.from) {
        return bad("Sana noto'g'ri yoki boshlanishdan oldin.");
      }

      db.holidays.push({
        id: nextId(),
        from: d.from,
        to,
        name: d.name
      });

      save();

      return done(
        `✅ Dam olish kuni qo'shildi:\n` +
        `${showDate(d.from)}` +
        `${to !== d.from ? " — " + showDate(to) : ""} ` +
        `${esc(d.name)}`
      );
    }

    case "group:name":
      if (findGroup(text)) {
        return bad("Bu guruh allaqachon bor. Boshqa nom yozing.");
      }

      db.groups.push({
        id: nextId(),
        name: text
      });

      save();

      return done(
        `✅ Guruh qo'shildi: <b>${esc(text)}</b>`
      );

    case "admin:id": {
      const id = Number(text);

      if (!id) {
        return bad("ID faqat raqamlardan iborat bo'lishi kerak.");
      }

      if (!db.admins.includes(id)) {
        db.admins.push(id);
      }

      save();

      return done("✅ Admin qo'shildi.");
    }
  }
});
// ───────────────────────── Guruhga xabar yuborish ─────────────────────────
async function notifyGroup(gid, message) {
  for (const u of groupUsers(gid)) {
    await safeSend(u.id, message);
  }

  for (const c of chatsOf(gid)) {
    await safeSend(c.id, message);
  }
}

// Darslarni tahrirlash ro'yxati
async function showEditList(ctx, gid) {
  const kb = new InlineKeyboard();

  const list = db.lessons
    .filter((l) => l.group === gid)
    .sort((a, b) => a.day - b.day || a.min - b.min);

  list.forEach((l) => {
    kb.text(
      `${DAYS[l.day].slice(0, 3)} ${l.start} ${l.subject}`.slice(0, 55),
      `a:eli:${l.id}`
    ).row();
  });

  kb.text("⬅️ Orqaga", "a:menu");

  return ctx.editMessageText(
    list.length
      ? "O'zgartiriladigan darsni tanlang:"
      : "Darslar topilmadi.",
    { reply_markup: kb }
  ).catch(() => {});
}

// ───────────────────────── Kunlik hisobot ─────────────────────────
function dailyReportText() {
  const day = ymd(tNow());
  const users = Object.values(db.users);

  const offIds = [
    ...new Set(
      db.audit
        .filter(
          (x) =>
            x.action === "reminders_off" &&
            ymd(new Date(x.at + TZ_OFFSET_H * 3600e3)) === day
        )
        .map((x) => x.actor)
    )
  ];

  const offUsers = offIds.map(
    (id) => db.users[id] || { id }
  );

  const blockedIds = [
    ...new Set(
      db.audit
        .filter(
          (x) =>
            x.action === "bot_blocked" &&
            ymd(new Date(x.at + TZ_OFFSET_H * 3600e3)) === day
        )
        .map((x) => x.actor)
    )
  ];

  const blockedUsers = blockedIds.map(
    (id) => db.users[id] || { id }
  );

  const requests = db.requests.filter(
    (r) =>
      ymd(new Date(r.at + TZ_OFFSET_H * 3600e3)) === day
  ).length;

  const names = (arr) =>
    arr.slice(0, 25)
      .map(
        (u) =>
          `• ${esc(u.name || u.id)}` +
          `${u.username ? " @" + esc(u.username) : ""}`
      )
      .join("\n") || "— yo'q";

  return (
    `📊 <b>Kunlik admin hisoboti — ${showDate(day)}</b>\n\n` +
    `👥 Foydalanuvchilar: ${users.length}\n\n` +
    `🔕 <b>Bugun eslatmalarni o'chirganlar (${offUsers.length}):</b>\n` +
    `${names(offUsers)}\n\n` +
    `🚫 <b>Botni bloklaganlar (${blockedUsers.length}):</b>\n` +
    `${names(blockedUsers)}\n\n` +
    `🆕 Bugungi yangi HEMIS so'rovlari: ${requests}\n` +
    `📚 Darslar: ${db.lessons.length}\n` +
    `📝 Topshiriqlar: ${db.assignments.length}`
  );
}

// ───────────────────────── Xabar yuborish ─────────────────────────
async function safeSend(chatId, text) {
  try {
    await bot.api.sendMessage(chatId, text, html);
    return true;
  } catch (e) {
    if (e.error_code === 403 && db.users[chatId]) {
      if (!db.users[chatId].blocked) {
        audit(
          "bot_blocked",
          chatId,
          db.users[chatId].name || ""
        );
      }

      db.users[chatId].blocked = true;
      save();
    } else if (
      db.chats.some((c) => c.id === chatId) &&
      (
        e.error_code === 403 ||
        /chat not found/i.test(e.description || "")
      )
    ) {
      db.chats = db.chats.filter(
        (c) => c.id !== chatId
      );

      save();
    } else {
      console.error(
        "Yuborib bo'lmadi:",
        chatId,
        e.description || e.message
      );
    }

    return false;
  }
}

// Bir martalik xabar yuborish
function once(key) {
  if (db.sent[key]) return false;

  db.sent[key] = Date.now();
  save();

  return true;
}

function cleanupSent() {
  const limit = Date.now() - 45 * 86400e3;

  for (const k of Object.keys(db.sent)) {
    if (db.sent[k] < limit) {
      delete db.sent[k];
    }
  }

  save();
}

// ───────────────────────── Eslatmalar tizimi ─────────────────────────
async function tick() {
  const now = tNow();
  const today = ymd(now);
  const nowMin = minutesOf(now);
  const d = dow(now);

  const onHoliday = !!holidayOn(today);

  // 1. Ertalabki jadval
  if (nowMin >= 420 && nowMin < 600 && !onHoliday) {
    for (const g of db.groups) {
      const list = lessonsOf(g.id, d);

      if (!list.length) continue;

      for (const u of groupUsers(g.id).filter((x) => x.remind)) {
        if (once(`D:${u.id}:${today}`)) {
          await safeSend(
            u.id,
            "☀️ <b>Xayrli tong!</b>\n\n" +
            dayText(g.id, now)
          );
        }
      }

      for (const c of chatsOf(g.id)) {
        if (once(`SY:${c.id}:${today}`)) {
          await syncChatMembers(c);
        }

        if (once(`DC:${c.id}:${today}`)) {
          await safeSend(
            c.id,
            "☀️ <b>Bugun darslar bor!</b>\n\n" +
            dayText(g.id, now)
          );
        }
      }
    }
  }

  // 2. Dars boshlanishidan oldin eslatma
  for (const l of db.lessons) {
    const activeSem = semesterForDate(now);

    if (
      l.day !== d ||
      onHoliday ||
      (
        l.semesterId &&
        (
          !activeSem ||
          Number(l.semesterId) !== activeSem.id
        )
      ) ||
      !weekTypeMatches(l, now)
    ) {
      continue;
    }

    const diff = l.min - nowMin;

    if (diff > 0 && diff <= LESSON_REMIND_MIN) {
      for (const u of groupUsers(l.group).filter((x) => x.remind)) {
        if (once(`L:${l.id}:${u.id}:${today}`)) {
          await safeSend(
            u.id,
            `⏰ <b>${diff} daqiqadan so'ng dars</b>\n\n` +
            lessonLine(l)
          );
        }
      }

      for (const c of chatsOf(l.group)) {
        if (once(`LC:${l.id}:${c.id}:${today}`)) {
          await safeSend(
            c.id,
            `⏰ <b>${diff} daqiqadan so'ng dars</b>\n\n` +
            lessonLine(l)
          );

          if (c.tagAll) {
            await tagMembers(c);
          }
        }
      }
    }
  }

  // 2b. Topshiriqlar: bir kun oldin va muddat kuni
  for (const a of db.assignments) {
    const left = daysBetween(today, a.deadline);

    if (![1, 0].includes(left)) continue;

    if (
      left === 0 &&
      nowMin > (parseTime(a.time)?.min ?? 1439)
    ) {
      continue;
    }

    const when = left === 1 ? "ERTAGA" : "BUGUN";

    for (const u of groupUsers(a.group).filter((x) => x.remind)) {
      if (once(`A:${a.id}:${u.id}:${left}`)) {
        await safeSend(
          u.id,
          `📌 <b>Topshiriq muddati — ${when}</b>\n` +
          `${esc(a.subject)}: ${esc(a.title)}\n` +
          `Muddat: ${showDate(a.deadline)} ${esc(a.time)}`
        );
      }
    }

    for (const c of chatsOf(a.group)) {
      if (once(`AC:${a.id}:${c.id}:${left}`)) {
        await safeSend(
          c.id,
          `📌 <b>Topshiriq muddati — ${when}</b>\n` +
          `${esc(a.subject)}: ${esc(a.title)}\n` +
          `Muddat: ${showDate(a.deadline)} ${esc(a.time)}`
        );
      }
    }
  }

  // 3. Imtihonlar: 3 kun, 1 kun oldin va imtihon kuni
  if (nowMin >= 540) {
    for (const e of db.exams) {
      const left = daysBetween(today, e.date);

      if (![3, 1, 0].includes(left)) continue;

      if (
        left === 0 &&
        parseTime(e.time).min < nowMin
      ) {
        continue;
      }

      const when =
        left === 0
          ? "BUGUN"
          : left === 1
            ? "ERTAGA"
            : "3 kundan so'ng";

      for (const u of groupUsers(e.group).filter((x) => x.remind)) {
        if (once(`E:${e.id}:${u.id}:${left}`)) {
          await safeSend(
            u.id,
            `📝 <b>Imtihon eslatmasi — ${when}</b>\n\n` +
            examLine(e)
          );
        }
      }

      for (const c of chatsOf(e.group)) {
        if (once(`EC:${e.id}:${c.id}:${left}`)) {
          await safeSend(
            c.id,
            `📝 <b>Imtihon eslatmasi — ${when}</b>\n\n` +
            examLine(e)
          );
        }
      }
    }

    // 3b. Dam olish kunlari
    for (const h of db.holidays) {
      const left = daysBetween(today, h.from);

      if (![1, 0].includes(left)) continue;

      const msg = left === 0 ? "BUGUN" : "ERTAGA";

      for (
        const u of Object.values(db.users).filter(
          (x) => x.remind && !x.blocked
        )
      ) {
        if (once(`H:${h.id}:${u.id}:${left}`)) {
          await safeSend(
            u.id,
            `🏖 <b>Dam olish kuni — ${msg}</b>\n\n` +
            holLine(h)
          );
        }
      }

      for (const c of db.chats) {
        if (once(`HC:${h.id}:${c.id}:${left}`)) {
          await safeSend(
            c.id,
            `🏖 <b>Dam olish kuni — ${msg}</b>\n\n` +
            holLine(h)
          );
        }
      }
    }

    // 4. Sessiya boshlanishi
    for (const [gid, s] of Object.entries(db.sessions)) {
      const left = daysBetween(today, s.from);

      if (![7, 1, 0].includes(left)) continue;

      for (
        const u of groupUsers(Number(gid)).filter((x) => x.remind)
      ) {
        if (once(`S:${gid}:${u.id}:${left}`)) {
          await safeSend(
            u.id,
            "🎓 <b>Sessiya yaqinlashmoqda!</b>\n\n" +
            sessionText(Number(gid))
          );
        }
      }

      for (const c of chatsOf(Number(gid))) {
        if (once(`SC:${gid}:${c.id}:${left}`)) {
          await safeSend(
            c.id,
            "🎓 <b>Sessiya yaqinlashmoqda!</b>\n\n" +
            sessionText(Number(gid))
          );
        }
      }
    }
  }

  // 5. Kunlik admin hisoboti — 20:00
  if (
    nowMin >= 1200 &&
    nowMin < 1260 &&
    once(`R:${today}`)
  ) {
    const report = dailyReportText();

    for (const id of allAdminIds()) {
      await safeSend(id, report);
    }
  }
}

// ───────────────────────── Botni ishga tushirish ─────────────────────────
let running = false;

setInterval(async () => {
  if (running) return;

  running = true;

  try {
    await tick();
  } catch (e) {
    console.error("tick xatosi:", e);
  } finally {
    running = false;
  }
}, 30_000);

setInterval(cleanupSent, 24 * 3600e3);

bot.catch((err) =>
  console.error(
    "Bot xatosi:",
    err.error?.description || err.message
  )
);

process.once("SIGINT", () => {
  save();
  bot.stop();
});

process.once("SIGTERM", () => {
  save();
  bot.stop();
});

await bot.api.setMyCommands([
  { command: "start", description: "Boshlash / guruhni tanlash" },
  { command: "bugun", description: "Bugungi darslar" },
  { command: "ertaga", description: "Ertangi darslar" },
  { command: "hafta", description: "Haftalik jadval" },
  { command: "imtihon", description: "Imtihonlar jadvali" },
  { command: "topshiriq", description: "Topshiriqlar va muddatlar" },
  {
    command: "jadvaladmin",
    description: "Guruh jadvalini boshqarish (sardorlar)"
  },
  { command: "sessiya", description: "Sessiya sanalari" }
]);

console.log("Bot ishga tushdi ✅");

bot.start({
  allowed_updates: [
    "message",
    "callback_query",
    "chat_member",
    "my_chat_member"
  ]
});
