import { Bot, InlineKeyboard, InputFile, Keyboard } from "grammy";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
const startWeb = () => null; // veb-panel hozircha o'chirilgan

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
const AI_KEY = process.env.ANTHROPIC_API_KEY || "";
const AI_MODEL = process.env.AI_MODEL || "claude-haiku-5-5";
const AI_DAILY_LIMIT = Number(process.env.AI_DAILY_LIMIT || 10); // bir talaba uchun kuniga savollar soni (adminlar cheksiz)
const MENTION_BATCH = Number(process.env.MENTION_BATCH || 5); // bir xabarda nechta a'zo belgilanadi
const TZ_OFFSET_H = 5; // Asia/Tashkent (UTC+5)
const DAYS = ["", "Dushanba", "Seshanba", "Chorshanba", "Payshanba", "Juma", "Shanba", "Yakshanba"];

// ───────────────────────── Ma'lumotlar bazasi (JSON) ─────────────────────────
const DB_DIR = path.resolve("data");
const DB_FILE = path.join(DB_DIR, "db.json");
fs.mkdirSync(DB_DIR, { recursive: true });

const emptyDb = () => ({ seq: 0, users: {}, admins: [], groups: [], lessons: [], exams: [], sessions: {}, holidays: [], roster: [], requests: [], members: {}, msgs: [], att: [], polls: [], materials: [], chats: [], changes: [], tasks: [], leaders: {}, weekRef: null, settings: { dailyReport: true }, emoji: {}, ai: { usage: {} }, sent: {} });
let db = emptyDb();
if (fs.existsSync(DB_FILE)) {
  try {
    db = { ...emptyDb(), ...JSON.parse(fs.readFileSync(DB_FILE, "utf8")) };
  } catch (e) {
    console.error("db.json o'qib bo'lmadi:", e.message);
    process.exit(1);
  }
}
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
const esc = (s) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const pad = (n) => String(n).padStart(2, "0");

/** Toshkent vaqti (UTC getterlari orqali o'qiladi) */
const tNow = () => new Date(Date.now() + TZ_OFFSET_H * 3600e3);
const ymd = (d) => `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
const dow = (d) => (d.getUTCDay() === 0 ? 7 : d.getUTCDay()); // 1..7
const minutesOf = (d) => d.getUTCHours() * 60 + d.getUTCMinutes();
const addDays = (d, n) => new Date(d.getTime() + n * 86400e3);
const showDate = (s) => s.split("-").reverse().join(".");
const daysBetween = (a, b) => Math.round((Date.parse(b) - Date.parse(a)) / 86400e3); // YYYY-MM-DD lar

function parseDate(s) {
  s = s.trim();
  let m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
  let y, mo, d;
  if (m) [, y, mo, d] = m;
  else if ((m = s.match(/^(\d{1,2})[./](\d{1,2})[./](\d{4})$/))) [, d, mo, y] = m;
  else return null;
  const iso = `${y}-${pad(mo)}-${pad(d)}`;
  const t = new Date(iso + "T00:00:00Z");
  if (isNaN(t) || ymd(t) !== iso) return null;
  return iso;
}
function parseTime(s) {
  const m = s.trim().match(/^(\d{1,2}):(\d{2})(?:\s*-\s*(\d{1,2}):(\d{2}))?$/);
  if (!m) return null;
  const [h, mi] = [Number(m[1]), Number(m[2])];
  if (h > 23 || mi > 59) return null;
  const start = `${pad(h)}:${pad(mi)}`;
  let label = start;
  if (m[3]) {
    const [h2, mi2] = [Number(m[3]), Number(m[4])];
    if (h2 > 23 || mi2 > 59) return null;
    label = `${start}-${pad(h2)}:${pad(mi2)}`;
  }
  return { start, label, min: h * 60 + mi };
}
function parseDay(s) {
  s = s.trim().toLowerCase();
  if (/^[1-7]$/.test(s)) return Number(s);
  const keys = ["dush", "sesh", "chor", "pay", "jum", "shan", "yak"];
  const i = keys.findIndex((k) => s.startsWith(k));
  return i >= 0 ? i + 1 : null;
}
const findGroup = (name) => db.groups.find((g) => g.name.toLowerCase() === String(name).trim().toLowerCase());
const groupName = (id) => db.groups.find((g) => g.id === id)?.name ?? "—";
const isAdmin = (id) => ENV_ADMINS.includes(id) || db.admins.includes(id);
const isLeader = (id) => db.leaders[id] != null; // guruh sardori
const isStaff = (id) => isAdmin(id) || isLeader(id);
const mayGroup = (id, gid) => isAdmin(id) || db.leaders[id] === gid;
const groupUsers = (gid) => Object.values(db.users).filter((u) => u.group === gid && !u.blocked);

// Dam olish (tatil) kunlari — barcha guruhlar uchun umumiy
const holidayOn = (date) => db.holidays.find((h) => h.from <= date && date <= h.to);
const holLine = (h) => `• <b>${showDate(h.from)}${h.to !== h.from ? " — " + showDate(h.to) : ""}</b> ${esc(h.name)}`;
function holidaysText() {
  const today = ymd(tNow());
  const list = db.holidays.filter((h) => h.to >= today).sort((a, b) => a.from.localeCompare(b.from));
  return list.length ? "🏖 <b>Dam olish kunlari</b>\n\n" + list.map(holLine).join("\n") : "🏖 Rejalashtirilgan dam olish kunlari yo'q.";
}

// ───────────────────────── Talabalar ro'yxati (HEMIS ID) ─────────────────────────
/** Ismni solishtirish uchun: kichik harf, tutuq belgilari olib tashlanadi, ö→o, ş→sh, ç→ch, ğ→g */
const normName = (s) =>
  String(s || "")
    .toLowerCase()
    .replace(/[\u02BB\u02BC\u2018\u2019\u0060\u00B4']/g, "")
    .replace(/\u00F6/g, "o").replace(/\u015F/g, "sh").replace(/\u00E7/g, "ch").replace(/\u011F/g, "g")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();

/** "Ism Familya;HEMIS ID" ko'rinishidagi CSV matnini o'qiydi */
function parseRoster(text) {
  const out = [];
  const seen = new Set();
  for (const line of text.replace(/^\uFEFF/, "").split(/\r?\n/)) {
    const sep = line.includes(";") ? ";" : line.includes("\t") ? "\t" : ",";
    const cols = line.split(sep).map((c) => c.trim().replace(/^"|"$/g, ""));
    if (cols.length < 2) continue;
    const name = cols[0];
    const hemis = cols[cols.length - 1];
    if (!/^\d{6,}$/.test(hemis) || name.length < 4 || seen.has(hemis)) continue;
    seen.add(hemis);
    out.push({ name, hemis });
  }
  return out;
}
/** Ism-familya bo'yicha qidirish. Kamida 2 ta so'z kerak; aks holda null */
function findStudents(query) {
  const qt = normName(query).split(" ").filter((t) => t.length >= 2);
  if (qt.length < 2) return null;
  const res = [];
  for (const r of db.roster) {
    const nt = normName(r.name).split(" ");
    if (qt.every((q) => nt.some((t) => t === q || (q.length >= 4 && t.startsWith(q))))) res.push({ r, extra: nt.length });
    if (res.length >= 40) break;
  }
  return res.sort((a, b) => a.extra - b.extra).slice(0, 6).map((x) => x.r);
}
const chatsOf = (gid) => db.chats.filter((c) => c.group === gid);
const fullName = (u) => [u.first_name, u.last_name].filter(Boolean).join(" ");
/** Chatda ko'rilgan a'zoni eslab qoladi (Telegram botlarga a'zolar ro'yxatini bermaydi) */
function rememberMember(chat, u) {
  if (!u || u.is_bot) return;
  chat.members ??= {};
  const cur = chat.members[u.id];
  const next = { name: fullName(u), username: u.username ?? null };
  if (!cur || cur.name !== next.name || cur.username !== next.username) {
    chat.members[u.id] = next;
    save();
  }
}
const isMemberStatus = (m) =>
  ["creator", "administrator", "member"].includes(m.status) || (m.status === "restricted" && m.is_member);

/** Adminlar + botda ro'yxatdan o'tgan va shu chatda bo'lgan talabalarni a'zolar ro'yxatiga qo'shadi */
async function syncChatMembers(c) {
  c.members ??= {};
  try {
    for (const a of await bot.api.getChatAdministrators(c.id)) rememberMember(c, a.user);
  } catch (e) { /* ruxsat yo'q bo'lishi mumkin */ }
  for (const u of groupUsers(c.group)) {
    if (c.members[u.id]) continue;
    try {
      const m = await bot.api.getChatMember(c.id, u.id);
      if (isMemberStatus(m)) c.members[u.id] = { name: u.name, username: u.username };
    } catch (e) { /* guruhda emas */ }
  }
  save();
}
/** Chatdagi ma'lum a'zolarni (tg://user?id=...) orqali belgilaydi — bildirishnoma boradi */
async function tagMembers(c) {
  const list = Object.entries(c.members || {});
  for (let i = 0; i < list.length; i += MENTION_BATCH) {
    const part = list.slice(i, i + MENTION_BATCH).map(([id, m]) => `<a href="tg://user?id=${id}">${esc(m.name || "talaba")}</a>`);
    await safeSend(c.id, "👥 " + part.join(", "));
  }
}
const allAdminIds = () => [...new Set([...ENV_ADMINS, ...db.admins])];

// ───────────────────────── Hafta turi (toq/juft) ─────────────────────────
const mondayOf = (iso) => {
  const t = new Date(iso + "T00:00:00Z");
  return ymd(addDays(t, -(dow(t) - 1)));
};
function weekNo(date) {
  const iso = ymd(date);
  if (db.weekRef) return Math.floor(daysBetween(mondayOf(db.weekRef), mondayOf(iso)) / 7) + 1;
  // 1-hafta sanasi kiritilmagan bo'lsa — ISO hafta raqami
  const t = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
  t.setUTCDate(t.getUTCDate() + 4 - dow(t));
  const y0 = new Date(Date.UTC(t.getUTCFullYear(), 0, 1));
  return Math.ceil(((t - y0) / 86400e3 + 1) / 7);
}
const weekKind = (date) => (((weekNo(date) % 2) + 2) % 2 === 1 ? 1 : 2); // 1 = toq, 2 = juft
const weekOk = (l, date) => !l.week || l.week === weekKind(date);
const weekName = (k) => (k === 1 ? "toq" : "juft");
const cancelledOn = (l, iso) => db.changes.find((c) => c.lessonId === l.id && c.date === iso);

/** Guruh talabalari va guruh chatiga xabar (eslatma sozlamasidan qat'i nazar) */
async function notifyGroup(gid, text) {
  for (const u of groupUsers(gid)) await safeSend(u.id, text);
  for (const c of chatsOf(gid)) await safeSend(c.id, text);
}

// ───────────────────────── Matn tuzuvchilar ─────────────────────────
const lessonLine = (l, i, showWeek) =>
  `${i != null ? i + ". " : ""}<b>${esc(l.label)}</b> — ${esc(l.subject)}` +
  (l.room ? `, ${esc(l.room)}` : "") +
  (showWeek && l.week ? ` <i>[${weekName(l.week)} hafta]</i>` : "") +
  (l.teacher ? `\n    👤 ${esc(l.teacher)}` : "");

const lessonsOf = (gid, d, date) =>
  db.lessons
    .filter((l) => l.group === gid && l.day === d && (!date || weekOk(l, date)))
    .sort((a, b) => a.min - b.min);

function dayText(gid, date) {
  const d = dow(date);
  const iso = ymd(date);
  const list = lessonsOf(gid, d, date);
  const head = `📅 <b>${DAYS[d]}, ${showDate(iso)}</b>\n\n`;
  const hol = holidayOn(iso);
  if (hol) return head + `🏖 Dam olish kuni: <b>${esc(hol.name)}</b>`;
  if (!list.length) return head + "Dars yo'q 🎉";
  return (
    head +
    list
      .map((l, i) =>
        cancelledOn(l, iso)
          ? `${i + 1}. <s>${esc(l.label)} — ${esc(l.subject)}</s> ❌ <b>bekor qilindi</b>`
          : lessonLine(l, i + 1)
      )
      .join("\n")
  );
}
function weekText(gid) {
  let out = `🗓 <b>Haftalik dars jadvali</b> (${esc(groupName(gid))})\n<i>Bu hafta: ${weekName(weekKind(tNow()))}</i>\n`;
  for (let d = 1; d <= 6; d++) {
    const list = lessonsOf(gid, d);
    out += `\n<b>${DAYS[d]}</b>\n`;
    out += list.length ? list.map((l) => lessonLine(l, null, true)).join("\n") + "\n" : "— dars yo'q\n";
  }
  return out;
}
const taskLine = (t) => {
  const left = daysBetween(ymd(tNow()), t.due);
  const when = left === 0 ? "bugun" : left === 1 ? "ertaga" : `${left} kun qoldi`;
  return `• <b>${esc(t.subject)}</b> — ${esc(t.text)}\n   ⏳ ${showDate(t.due)} <i>[${when}]</i>`;
};
function tasksText(gid) {
  const today = ymd(tNow());
  const list = db.tasks.filter((t) => t.group === gid && t.due >= today).sort((a, b) => a.due.localeCompare(b.due));
  return list.length ? "📌 <b>Topshiriqlar</b>\n\n" + list.map(taskLine).join("\n\n") : "📌 Hozircha topshiriqlar yo'q.";
}
const upcomingExams = (gid) =>
  db.exams
    .filter((e) => e.group === gid && e.date >= ymd(tNow()))
    .sort((a, b) => (a.date + a.time).localeCompare(b.date + b.time));

function examLine(e) {
  const left = daysBetween(ymd(tNow()), e.date);
  const when = left === 0 ? "bugun" : left === 1 ? "ertaga" : `${left} kun qoldi`;
  return (
    `• <b>${showDate(e.date)}</b> ${esc(e.time)} — ${esc(e.subject)}` +
    (e.kind ? ` (${esc(e.kind)})` : "") +
    (e.room ? `, ${esc(e.room)}` : "") +
    ` <i>[${when}]</i>`
  );
}
function examsText(gid) {
  const list = upcomingExams(gid);
  if (!list.length) return "📝 Hozircha rejalashtirilgan imtihonlar yo'q.";
  return "📝 <b>Imtihonlar jadvali</b>\n\n" + list.map(examLine).join("\n");
}
function sessionText(gid) {
  const s = db.sessions[gid];
  if (!s) return "🎓 Sessiya sanalari hali kiritilmagan.";
  const today = ymd(tNow());
  let status;
  if (today < s.from) status = `Boshlanishiga ${daysBetween(today, s.from)} kun qoldi`;
  else if (today <= s.to) status = `Sessiya davom etmoqda (tugashiga ${daysBetween(today, s.to)} kun)`;
  else status = "Sessiya tugagan";
  const subjects = [...new Set(db.exams.filter((e) => e.group === gid && e.date >= s.from && e.date <= s.to).map((e) => e.subject))];
  return (
    `🎓 <b>Sessiya</b>\n${showDate(s.from)} — ${showDate(s.to)}\n<i>${status}</i>` +
    (subjects.length ? `\n\n<b>Fanlar:</b>\n` + subjects.map((x) => "• " + esc(x)).join("\n") : "")
  );
}

// ───────────────────────── AI yordamchi (Claude API) ─────────────────────────
const aiMode = new Map(); // id -> { history: [] }
const plain = (h) => h.replace(/<[^>]+>/g, "").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
const aiEnabled = () => db.settings.ai !== false && !!AI_KEY;

function aiUsed(uid) {
  const r = db.ai.usage[uid];
  return r && r.date === ymd(tNow()) ? r.n : 0;
}
function aiAllowed(uid) {
  return isAdmin(uid) || aiUsed(uid) < AI_DAILY_LIMIT;
}
function aiCount(uid) {
  const today = ymd(tNow());
  const r = db.ai.usage[uid];
  db.ai.usage[uid] = r && r.date === today ? { date: today, n: r.n + 1 } : { date: today, n: 1 };
  save();
}
/** Talabaning guruhi jadvali — AI shu asosida javob beradi (shaxsiy ma'lumotlarsiz) */
function aiContext(gid) {
  const now = tNow();
  if (!gid) return "Talaba hali guruhini tanlamagan.";
  return [
    `Bugun: ${DAYS[dow(now)]}, ${showDate(ymd(now))}. Hozirgi hafta: ${weekName(weekKind(now))}.`,
    `Guruh: ${groupName(gid)}`,
    plain(dayText(gid, now)),
    plain(weekText(gid)),
    plain(examsText(gid)),
    plain(sessionText(gid)),
    plain(tasksText(gid)),
    plain(holidaysText()),
  ].join("\n\n");
}
async function askAI(uid, question) {
  const st = aiMode.get(uid) ?? { history: [] };
  const u = db.users[uid];
  const system =
    "Sen Toshkent kimyo-texnologiya instituti (TKTI) talabalariga yordam beruvchi do'stona yordamchisan. " +
    "O'zbek tilida (lotin yozuvida) qisqa, aniq va tushunarli javob ber; foydalanuvchi boshqa tilda yozsa, shu tilda javob ber. " +
    "Dars jadvali, imtihon, topshiriq va sessiya haqidagi savollarga faqat quyidagi ma'lumotlarga tayanib javob ber; " +
    "ma'lumotda bo'lmasa, bilmasligingni ayt va uydirma. Boshqa mavzularda (o'qish, fanlar, yozish, tarjima) erkin yordam ber. " +
    "Javobni oddiy matnda yoz (markdown belgilarsiz).\n\n=== Talabaning jadvali ===\n" + aiContext(u?.group);
  const messages = [...st.history, { role: "user", content: question }];
  const res = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: { "content-type": "application/json", "x-api-key": AI_KEY, "anthropic-version": "2023-06-01" },
    body: JSON.stringify({ model: AI_MODEL, max_tokens: 700, system, messages }),
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) throw new Error(`AI ${res.status}: ${(await res.text()).slice(0, 200)}`);
  const data = await res.json();
  const text = (data.content || []).filter((b) => b.type === "text").map((b) => b.text).join("\n").trim();
  if (!text) throw new Error("AI bo'sh javob berdi");
  st.history = [...messages, { role: "assistant", content: text }].slice(-8); // oxirgi 4 ta savol-javob
  aiMode.set(uid, st);
  return text;
}

// ───────────────────────── Bot ─────────────────────────
const bot = new Bot(TOKEN);

// ───────────────────────── Premium emoji ─────────────────────────
// db.emoji: { "📅": "<custom_emoji_id>" } — xabarlardagi oddiy emoji premium emojiga almashtiriladi.
// Bot egasida (BotFather'da botni yaratgan akkaunt) Telegram Premium bo'lishi kerak.
function applyEmoji(text) {
  const keys = Object.keys(db.emoji || {}).sort((a, b) => b.length - a.length);
  if (!keys.length) return text;
  const re = new RegExp(keys.map((k) => k.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|"), "g");
  return text.replace(re, (m) => `<tg-emoji emoji-id="${db.emoji[m]}">${m}</tg-emoji>`);
}
const EMOJI_METHODS = new Set(["sendMessage", "editMessageText"]);
bot.api.config?.use(async (prev, method, payload, signal) => {
  if (EMOJI_METHODS.has(method) && payload?.text && payload.parse_mode === "HTML" && Object.keys(db.emoji || {}).length) {
    const res = await prev(method, { ...payload, text: applyEmoji(payload.text) }, signal);
    if (res.ok) return res;
    // premium emoji qabul qilinmasa (masalan, egasida Premium yo'q) — oddiy emoji bilan qayta yuboramiz
  }
  return prev(method, payload, signal);
});
const html = { parse_mode: "HTML" };
const flow = new Map(); // adminning joriy bosqichi: id -> { type, step, data }
let web = null; // veb-panel (PORT bo'lsa ishga tushadi)

const MENU_LABELS = ["📅 Bugun", "📆 Ertaga", "🗓 Hafta", "📝 Imtihon va sessiya", "📌 Topshiriqlar", "🆔 HEMIS ID", "🌐 Saytlar", "🤖 AI yordamchi", "⚙️ Sozlamalar", "👤 Profil", "✉️ Adminga yozish", "📚 Materiallar", "🏆 Reyting", "🔧 Admin"];
const sflow = new Map(); // talabaning joriy bosqichi (ism yozish)
const mflow = new Map(); // talaba adminga xabar yozmoqda
const rflow = new Map(); // admin xabarga javob yozmoqda: id -> msgId
function menuFor(id) {
  const kb = new Keyboard()
    .text("📅 Bugun").text("📆 Ertaga").text("🗓 Hafta").row()
    .text("📝 Imtihon va sessiya").text("📌 Topshiriqlar").row()
    .text("🆔 HEMIS ID").text("🌐 Saytlar").row()
    .text("🤖 AI yordamchi").text("⚙️ Sozlamalar").row()
    .text("👤 Profil").text("✉️ Adminga yozish").row()
    .text("📚 Materiallar").text("🏆 Reyting");
  if (isStaff(id)) kb.row().text("🔧 Admin");
  return kb.resized();
}
// Menyu tugmasi yoki buyruq bosilsa, davom etayotgan admin jarayoni bekor bo'ladi
bot.use((ctx, next) => {
  const t = ctx.message?.text;
  if (t && ctx.from && (t.startsWith("/") || MENU_LABELS.includes(t))) {
    flow.delete(ctx.from.id);
    sflow.delete(ctx.from.id);
    mflow.delete(ctx.from.id);
    rflow.delete(ctx.from.id);
    xflow.delete(ctx.from.id);
    aiMode.delete(ctx.from.id);
  }
  return next();
});

// Ulangan chatlarda a'zolarni kuzatish
bot.use((ctx, next) => {
  const chat = db.chats.find((c) => c.id === ctx.chat?.id);
  if (chat) {
    rememberMember(chat, ctx.from);
    ctx.message?.new_chat_members?.forEach((u) => rememberMember(chat, u));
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
  if (isMemberStatus(nm)) rememberMember(chat, nm.user);
  else if (chat.members?.[nm.user.id]) {
    delete chat.members[nm.user.id];
    save();
  }
});

// ───────────────────────── Talaba ─────────────────────────
function upsertUser(ctx) {
  const f = ctx.from;
  const u = db.users[f.id] ?? { id: f.id, group: null, remind: true, createdAt: Date.now() };
  u.name = [f.first_name, f.last_name].filter(Boolean).join(" ");
  u.username = f.username ?? null;
  u.blocked = false;
  db.users[f.id] = u;
  save();
  return u;
}
function groupPicker() {
  const kb = new InlineKeyboard();
  db.groups.forEach((g) => kb.text(g.name, `g:${g.id}`).row());
  return kb;
}
async function askGroup(ctx) {
  if (!db.groups.length) return ctx.reply("Hozircha guruhlar yo'q. Admin guruh qo'shgach, /start ni qayta bosing.");
  return ctx.reply("Guruhingizni tanlang:", { reply_markup: groupPicker() });
}
async function withGroup(ctx, fn) {
  const linked = db.chats.find((c) => c.id === ctx.chat?.id);
  if (linked) return fn({ id: ctx.from.id, group: linked.group, remind: false });
  const u = db.users[ctx.from.id] ?? upsertUser(ctx);
  if (!u.group) return askGroup(ctx);
  return fn(u);
}

bot.command("start", async (ctx) => {
  if (ctx.chat.type !== "private") return ctx.reply("Jadvalni ko'rish uchun botga shaxsiy chatda /start yozing.");
  const u = upsertUser(ctx);
  await ctx.reply(`Assalomu alaykum, <b>${esc(ctx.from.first_name)}</b>! 👋\nJadvalni pastdagi tugmalar orqali ko'ring.`, {
    ...html,
    reply_markup: menuFor(ctx.from.id),
  });
  if (!u.group) await askGroup(ctx);
});
bot.callbackQuery(/^g:(\d+)$/, async (ctx) => {
  const u = upsertUser(ctx);
  const g = db.groups.find((x) => x.id === Number(ctx.match[1]));
  if (!g) return ctx.answerCallbackQuery({ text: "Guruh topilmadi" });
  u.group = g.id;
  save();
  await ctx.answerCallbackQuery({ text: "Saqlandi ✅" });
  await ctx.editMessageText(`✅ Guruh: <b>${esc(g.name)}</b>`, html);
});

// Kunlik ko'rinish: ⬅️ ➡️ tugmalari bilan kunlarni almashtirish
function dayView(gid, offset) {
  return {
    text: dayText(gid, addDays(tNow(), offset)),
    kb: new InlineKeyboard().text("⬅️ Oldingi kun", `d:${offset - 1}`).text("Keyingi kun ➡️", `d:${offset + 1}`),
  };
}
const sendDay = (offset) => (ctx) =>
  withGroup(ctx, (u) => {
    const v = dayView(u.group, offset);
    return ctx.reply(v.text, { ...html, reply_markup: v.kb });
  });
bot.hears("📅 Bugun", sendDay(0));
bot.hears("📆 Ertaga", sendDay(1));
bot.command("bugun", sendDay(0));
bot.command("ertaga", sendDay(1));
bot.callbackQuery(/^d:(-?\d+)$/, async (ctx) => {
  const u = db.users[ctx.from.id];
  await ctx.answerCallbackQuery();
  if (!u?.group) return;
  const v = dayView(u.group, Math.max(-60, Math.min(60, Number(ctx.match[1]))));
  await ctx.editMessageText(v.text, { ...html, reply_markup: v.kb }).catch(() => {});
});

const sendWeek = (ctx) => withGroup(ctx, (u) => ctx.reply(weekText(u.group), html));
bot.hears("🗓 Hafta", sendWeek);
bot.command("hafta", sendWeek);

const sendExams = (ctx) => withGroup(ctx, (u) => ctx.reply(sessionText(u.group) + "\n\n" + examsText(u.group) + "\n\n" + holidaysText(), html));
bot.hears("📝 Imtihon va sessiya", sendExams);
const sendTasks = (ctx) =>
  withGroup(ctx, (u) =>
    ctx.reply(tasksText(u.group), {
      ...html,
      reply_markup: ctx.chat.type === "private" && db.users[u.id] ? taskDoneKb(u.id, u.group) : undefined,
    })
  );
bot.hears("📌 Topshiriqlar", sendTasks);

// Ruxsat etilgan saytlar — botda faqat shu ikkita sayt tugmasi bor
const SITES = [
  { name: "mt.tkti.uz", url: "https://mt.tkti.uz" },
  { name: "my.hemis.uz", url: "https://my.hemis.uz" },
];
const sendSites = (ctx) => {
  const priv = ctx.chat?.type === "private";
  const kb = new InlineKeyboard();
  for (const site of SITES) {
    if (priv) kb.webApp(`🌐 ${site.name} (Telegram ichida)`, site.url).row(); // bot ichida ochiladi
    kb.url(`↗️ ${site.name} (brauzerda)`, site.url).row();
  }
  return ctx.reply("🌐 Kerakli saytni tanlang:", { reply_markup: kb });
};
bot.hears("🌐 Saytlar", sendSites);

const aiStopKb = () => new InlineKeyboard().text("❌ AI'dan chiqish", "ai:stop");
bot.hears("🤖 AI yordamchi", async (ctx) => {
  if (ctx.chat.type !== "private") return;
  if (!aiEnabled()) return ctx.reply("🤖 AI yordamchi hozircha o'chiq.");
  const left = isAdmin(ctx.from.id) ? "cheksiz" : Math.max(0, AI_DAILY_LIMIT - aiUsed(ctx.from.id));
  aiMode.set(ctx.from.id, { history: [] });
  return ctx.reply(
    `🤖 <b>AI yordamchi</b>\nSavolingizni yozing — dars jadvali, imtihon, topshiriq yoki o'qish bo'yicha.\nBugun qolgan savollar: <b>${left}</b>\n\n<i>AI xato qilishi mumkin, muhim ma'lumotni tekshirib oling. Chiqish uchun pastdagi tugmani yoki istalgan menyu tugmasini bosing.</i>`,
    { ...html, reply_markup: aiStopKb() }
  );
});
bot.callbackQuery("ai:stop", async (ctx) => {
  aiMode.delete(ctx.from.id);
  await ctx.answerCallbackQuery({ text: "Chiqildi" });
  await ctx.editMessageText("🤖 AI yordamchidan chiqdingiz.").catch(() => {});
});
bot.command("sayt", sendSites);
bot.command("topshiriq", sendTasks);
bot.command("imtihon", sendExams);
bot.command("sessiya", sendExams);

bot.hears("🆔 HEMIS ID", async (ctx) => {
  const u = db.users[ctx.from.id] ?? upsertUser(ctx);
  if (u.hemis) return ctx.reply(`🆔 Sizning HEMIS ID: <code>${u.hemis}</code>`, html);
  if (!db.roster.length) return ctx.reply("Talabalar ro'yxati hali yuklanmagan. Keyinroq urinib ko'ring.");
  if (db.requests.some((r) => r.userId === u.id && r.status === "pending"))
    return ctx.reply("⏳ So'rovingiz admin tomonidan ko'rib chiqilmoqda.");
  if (db.requests.filter((r) => r.userId === u.id && Date.now() - r.at < 86400e3).length >= 3)
    return ctx.reply("Bugun juda ko'p so'rov yuborildi. Ertaga urinib ko'ring.");
  sflow.set(u.id, "name");
  return ctx.reply("Ism va familiyangizni yozing.\nMasalan: <code>Abdumalikov Sorustam</code>", html);
});

function settingsView(u) {
  return {
    text: `⚙️ <b>Sozlamalar</b>\nGuruh: <b>${esc(groupName(u.group))}</b>`,
    kb: new InlineKeyboard()
      .text(u.remind ? "🔔 Eslatmalar: YOQILGAN" : "🔕 Eslatmalar: O'CHIRILGAN", "s:toggle")
      .row()
      .text("🔁 Guruhni o'zgartirish", "s:group"),
  };
}
bot.hears("⚙️ Sozlamalar", (ctx) =>
  withGroup(ctx, (u) => {
    const v = settingsView(u);
    return ctx.reply(v.text, { ...html, reply_markup: v.kb });
  })
);
bot.callbackQuery("s:toggle", async (ctx) => {
  const u = upsertUser(ctx);
  u.remind = !u.remind;
  save();
  const v = settingsView(u);
  await ctx.answerCallbackQuery({ text: u.remind ? "Yoqildi" : "O'chirildi" });
  await ctx.editMessageText(v.text, { ...html, reply_markup: v.kb });
});
bot.callbackQuery("s:group", async (ctx) => {
  await ctx.answerCallbackQuery();
  await askGroup(ctx);
});

// ───────────────────────── Telegram guruh chatlarini ulash ─────────────────────────
bot.command("ulash", async (ctx) => {
  if (ctx.chat.type === "private") return ctx.reply("Bu buyruqni guruh chatida yozing: botni guruhga qo'shing va shu yerda /ulash yuboring.");
  if (!isAdmin(ctx.from?.id)) return ctx.reply("⛔ Chatni faqat bot adminlari ulay oladi.");
  if (!db.groups.length) return ctx.reply("Avval botda guruh yarating (🔧 Admin → ➕ Guruh qo'shish).");
  const kb = new InlineKeyboard();
  db.groups.forEach((g) => kb.text(g.name, `c:${g.id}`).row());
  return ctx.reply("Bu chat qaysi guruh jadvaliga ulansin?", { reply_markup: kb });
});
bot.callbackQuery(/^c:(\d+)$/, async (ctx) => {
  if (!isAdmin(ctx.from.id)) return ctx.answerCallbackQuery({ text: "⛔ Ruxsat yo'q", show_alert: true });
  const g = db.groups.find((x) => x.id === Number(ctx.match[1]));
  const chat = ctx.callbackQuery.message?.chat;
  if (!g || !chat) return ctx.answerCallbackQuery();
  db.chats = db.chats.filter((c) => c.id !== chat.id);
  const entry = { id: chat.id, group: g.id, title: chat.title || "", tagAll: false, members: {} };
  db.chats.push(entry);
  save();
  await ctx.answerCallbackQuery({ text: "Ulandi ✅" });
  await syncChatMembers(entry);
  await ctx.editMessageText(`✅ Bu chat <b>${esc(g.name)}</b> guruhiga ulandi.\nEndi dars, imtihon va sessiya eslatmalari shu yerga keladi.\n\nBuyruqlar: /bugun /ertaga /hafta /imtihon`, html);
});
bot.command("belgila", async (ctx) => {
  if (ctx.chat.type === "private" || !isAdmin(ctx.from?.id)) return;
  const c = db.chats.find((x) => x.id === ctx.chat.id);
  if (!c) return ctx.reply("Avval /ulash orqali chatni guruhga ulang.");
  c.tagAll = !c.tagAll;
  save();
  await syncChatMembers(c);
  return ctx.reply(
    c.tagAll
      ? `📣 Yoqildi. Dars boshlanishidan oldin ma'lum a'zolar (${Object.keys(c.members).length} ta) belgilanadi.`
      : "📣 O'chirildi. A'zolar belgilanmaydi."
  );
});
bot.command("yangila", async (ctx) => {
  if (ctx.chat.type === "private" || !isAdmin(ctx.from?.id)) return;
  const c = db.chats.find((x) => x.id === ctx.chat.id);
  if (!c) return;
  await syncChatMembers(c);
  return ctx.reply(`👥 Ma'lum a'zolar: ${Object.keys(c.members || {}).length} ta`);
});
bot.command("uzish", async (ctx) => {
  if (ctx.chat.type === "private" || !isAdmin(ctx.from?.id)) return;
  db.chats = db.chats.filter((c) => c.id !== ctx.chat.id);
  save();
  return ctx.reply("Bu chat eslatmalardan uzildi.");
});

// ───────────────────────── Fayl o'qish (CSV / XLSX) ─────────────────────────
/** Minimal ZIP o'quvchi (xlsx — zip fayl). Tashqi kutubxona kerak emas. */
function unzip(buf) {
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error("zip emas");
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  const files = {};
  for (let n = 0; n < count; n++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) break;
    const nlen = buf.readUInt16LE(p + 28), elen = buf.readUInt16LE(p + 30), clen = buf.readUInt16LE(p + 32);
    files[buf.toString("utf8", p + 46, p + 46 + nlen)] = {
      method: buf.readUInt16LE(p + 10), csize: buf.readUInt32LE(p + 20), lho: buf.readUInt32LE(p + 42),
    };
    p += 46 + nlen + elen + clen;
  }
  return {
    names: Object.keys(files),
    get(name) {
      const f = files[name];
      if (!f) return null;
      const start = f.lho + 30 + buf.readUInt16LE(f.lho + 26) + buf.readUInt16LE(f.lho + 28);
      const raw = buf.subarray(start, start + f.csize);
      return f.method === 0 ? raw : zlib.inflateRawSync(raw);
    },
  };
}
const xmlText = (s) =>
  s.replace(/<[^>]+>/g, "").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n))).replace(/&amp;/g, "&");
const colNum = (L) => [...L].reduce((n, ch) => n * 26 + ch.charCodeAt(0) - 64, 0) - 1;

/** .xlsx ni o'qib, har bir varaq uchun qatorlar massivini qaytaradi */
function readXlsx(buf) {
  const z = unzip(buf);
  const shared = [];
  const ss = z.get("xl/sharedStrings.xml");
  if (ss) {
    for (const m of ss.toString("utf8").matchAll(/<si>([\s\S]*?)<\/si>/g)) {
      shared.push([...m[1].matchAll(/<t[^>]*>([\s\S]*?)<\/t>/g)].map((x) => xmlText(x[1])).join(""));
    }
  }
  const names = z.names
    .filter((n) => /^xl\/worksheets\/sheet\d+\.xml$/.test(n))
    .sort((a, b) => parseInt(a.match(/\d+/)[0]) - parseInt(b.match(/\d+/)[0]));
  return names.map((name) => {
    const xml = z.get(name).toString("utf8");
    const rows = [];
    for (const m of xml.matchAll(/<c r="([A-Z]+)(\d+)"([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
      const [, L, R, attrs, inner = ""] = m;
      const t = /t="(\w+)"/.exec(attrs)?.[1];
      let v;
      if (t === "s") v = shared[Number(/<v>([\s\S]*?)<\/v>/.exec(inner)?.[1])] ?? "";
      else if (t === "inlineStr") v = xmlText(inner);
      else v = xmlText(/<v>([\s\S]*?)<\/v>/.exec(inner)?.[1] ?? "");
      (rows[Number(R) - 1] ??= [])[colNum(L)] = v.trim();
    }
    return Array.from(rows, (r) => Array.from(r ?? [], (c) => c ?? ""));
  });
}
function csvRows(text) {
  return text
    .replace(/^\uFEFF/, "")
    .split(/\r?\n/)
    .filter((l) => l.trim())
    .map((line) => {
      const sep = line.includes(";") ? ";" : line.includes("\t") ? "\t" : ",";
      return line.split(sep).map((c) => c.trim().replace(/^"|"$/g, ""));
    });
}
/** Excel vaqt/sana kataklari raqam bo'lib kelishi mumkin */
function cellTime(v) {
  const n = Number(v);
  if (v !== "" && !isNaN(n) && n >= 0 && n < 1) {
    const m = Math.round(n * 1440);
    return `${pad(Math.floor(m / 60))}:${pad(m % 60)}`;
  }
  return String(v ?? "");
}
function cellDate(v) {
  const n = Number(v);
  if (v !== "" && !isNaN(n) && n > 20000) return ymd(new Date((n - 25569) * 86400e3));
  return parseDate(String(v ?? ""));
}
/** Guruh | Kun | Vaqt | Fan | Xona | O'qituvchi | Hafta */
function importLessons(rows, uid) {
  let added = 0, dup = 0;
  const errs = [];
  rows.forEach((r, i) => {
    const gn = (r[0] || "").trim();
    if (!gn || /^(guruh|group)$/i.test(gn)) return;
    const g = findGroup(gn);
    if (!g) return errs.push(`${i + 1}-qator: guruh topilmadi (${gn})`);
    if (!mayGroup(uid, g.id)) return errs.push(`${i + 1}-qator: ${gn} guruhiga ruxsat yo'q`);
    const day = parseDay(r[1] || "");
    const t = parseTime(cellTime(r[2] ?? ""));
    const subject = (r[3] || "").trim();
    if (!day || !t || !subject) return errs.push(`${i + 1}-qator: kun, vaqt yoki fan noto'g'ri`);
    if (db.lessons.some((l) => l.group === g.id && l.day === day && l.start === t.start && l.subject === subject)) return dup++;
    const week = /toq/i.test(r[6] || "") ? 1 : /juft/i.test(r[6] || "") ? 2 : 0;
    db.lessons.push({ id: nextId(), group: g.id, day, label: t.label, start: t.start, min: t.min, subject, room: (r[4] || "").trim(), teacher: (r[5] || "").trim(), week });
    added++;
  });
  if (added) save();
  return { added, dup, errs };
}
/** Guruh | Sana | Vaqt | Fan | Xona | Turi */
function importExams(rows, uid) {
  let added = 0, dup = 0;
  const errs = [];
  rows.forEach((r, i) => {
    const gn = (r[0] || "").trim();
    if (!gn || /^(guruh|group)$/i.test(gn)) return;
    const g = findGroup(gn);
    if (!g) return errs.push(`${i + 1}-qator: guruh topilmadi (${gn})`);
    if (!mayGroup(uid, g.id)) return errs.push(`${i + 1}-qator: ${gn} guruhiga ruxsat yo'q`);
    const date = cellDate(r[1] ?? "");
    const t = parseTime(cellTime(r[2] ?? ""));
    const subject = (r[3] || "").trim();
    if (!date || !t || !subject) return errs.push(`${i + 1}-qator: sana, vaqt yoki fan noto'g'ri`);
    if (db.exams.some((e) => e.group === g.id && e.date === date && e.time === t.start && e.subject === subject)) return dup++;
    db.exams.push({ id: nextId(), group: g.id, date, time: t.start, subject, room: (r[4] || "").trim(), kind: (r[5] || "").trim() });
    added++;
  });
  if (added) save();
  return { added, dup, errs };
}
/** Universitet Excel faylidan faqat "F.I.Sh" va "HEMIS ID" ustunlarini oladi */
function rosterFromSheets(sheets) {
  for (const rows of sheets) {
    const hi = rows.findIndex((r) => r.some((c) => /hemis/i.test(c)));
    if (hi < 0) continue;
    const head = rows[hi];
    const hc = head.findIndex((c) => /hemis/i.test(c));
    let nc = head.findIndex((c) => /f\.?\s*i\.?\s*sh/i.test(c));
    if (nc < 0) nc = head.findIndex((c) => /ism|familiya|talaba/i.test(c));
    if (nc < 0) continue;
    const out = [];
    const seen = new Set();
    for (const r of rows.slice(hi + 1)) {
      const name = (r[nc] || "").trim();
      const hemis = String(r[hc] || "").trim().split(".")[0];
      if (name.length >= 4 && /^\d{6,}$/.test(hemis) && !seen.has(hemis)) {
        seen.add(hemis);
        out.push({ name, hemis });
      }
    }
    if (out.length) return out;
  }
  return [];
}

// ───────────────────────── Admin / sardor paneli ─────────────────────────
const staffOnly = async (ctx, next) => {
  if (!isStaff(ctx.from?.id)) return ctx.reply("⛔ Bu bo'lim faqat adminlar va sardorlar uchun.");
  return next();
};
function adminMenuKb(uid) {
  if (!isAdmin(uid)) {
    // sardor — faqat o'z guruhi
    return new InlineKeyboard()
      .text("📚 Dars qo'shish", "a:lesson").text("✏️ Darsni o'zgartirish", "a:chg").row()
      .text("📝 Imtihon qo'shish", "a:exam").text("📌 Topshiriq qo'shish", "a:task").row()
      .text("🎓 Sessiya sanasi", "a:session").text("📢 E'lon yuborish", "a:bc").row()
      .text("📥 Fayldan yuklash", "a:imp").text("🗑 O'chirish", "a:del").row()
      .text("✅ Davomat", "x:att").text("📊 So'rovnoma", "x:poll").row()
      .text("📚 Material", "x:mat");
  }
  return new InlineKeyboard()
    .text("📚 Dars qo'shish", "a:lesson").text("✏️ Darsni o'zgartirish", "a:chg").row()
    .text("📝 Imtihon qo'shish", "a:exam").text("📌 Topshiriq qo'shish", "a:task").row()
    .text("🎓 Sessiya sanasi", "a:session").text("🏖 Dam olish kuni", "a:holiday").row()
    .text("✏️ Tatilni tahrirlash", "a:hedit").row()
    .text("📥 Fayldan yuklash", "a:imp").text("📢 E'lon yuborish", "a:bc").row()
    .text("🗑 O'chirish", "a:del").text("➕ Guruh qo'shish", "a:group").row()
    .text("👤 Admin qo'shish", "a:admin").text("👑 Sardorlar", "a:leaders").row()
    .text("💬 Guruh chatlari", "a:chats").text("📊 Statistika", "a:stats").row()
    .text("📆 1-hafta sanasi", "a:weekref").text(`📋 Hisobot: ${db.settings.dailyReport ? "ON" : "OFF"}`, "a:rep").row()
    .text(`📨 Xabarlar (${db.msgs.filter((m) => m.status === "open").length})`, "m:list").row()
    .text("✅ Davomat", "x:att").text("📊 So'rovnoma", "x:poll").row()
    .text("📚 Material", "x:mat").text("💾 Zaxira", "x:bk").text("♻️ Tiklash", "x:rs").row()
    .text("✨ Premium emoji", "a:emoji").text(`🤖 AI: ${aiEnabled() ? "ON" : AI_KEY ? "OFF" : "kalit yo'q"}`, "a:ai");
}
const panelTitle = (uid) =>
  isAdmin(uid) ? "🔧 <b>Admin paneli</b>\nNimani qilamiz?" : `👑 <b>Sardor paneli</b> — ${esc(groupName(db.leaders[uid]))}\nNimani qilamiz?`;
const openAdmin = (ctx) => ctx.reply(panelTitle(ctx.from.id), { ...html, reply_markup: adminMenuKb(ctx.from.id) });
bot.command("admin", staffOnly, openAdmin);
bot.hears("🔧 Admin", staffOnly, openAdmin);

/** Veb-panelga kirish: bir martalik kod va havola */
function webLogin(uid) {
  if (!web) return { text: "🖥 Veb-panel hozircha ishga tushirilmagan.", kb: undefined };
  const code = web.issueCode(uid);
  return {
    text:
      `🖥 <b>Veb-panel</b>\nKirish kodi: <code>${code}</code>\n5 daqiqa amal qiladi va bir marta ishlaydi.` +
      (web.baseUrl ? "" : "\nSayt manzilini brauzerda oching va kodni kiriting."),
    kb: web.baseUrl ? new InlineKeyboard().url("🖥 Panelni ochish", `${web.baseUrl}/?code=${code}`).row().text("🔧 Menyu", "a:menu") : undefined,
  };
}
bot.command("kirish", async (ctx) => {
  if (ctx.chat.type !== "private" || !isStaff(ctx.from?.id)) return;
  const w = webLogin(ctx.from.id);
  return ctx.reply(w.text, { ...html, reply_markup: w.kb });
});

const cancelKb = () => new InlineKeyboard().text("❌ Bekor qilish", "a:cancel");
const withCancel = { ...html, reply_markup: cancelKb() };
function groupButtons(prefix, uid, withAll = false) {
  const kb = new InlineKeyboard();
  if (withAll && isAdmin(uid)) kb.text("👥 Hammaga", `a:${prefix}:all`).row();
  db.groups.filter((g) => mayGroup(uid, g.id)).forEach((g) => kb.text(g.name, `a:${prefix}:${g.id}`).row());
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
const weekButtons = () =>
  new InlineKeyboard().text("Har hafta", "a:lw:0").text("Toq hafta", "a:lw:1").text("Juft hafta", "a:lw:2").row().text("❌ Bekor qilish", "a:cancel");
const lessonBtn = (l) => `${DAYS[l.day].slice(0, 3)} ${l.start} ${l.subject}${l.week ? " (" + weekName(l.week) + ")" : ""}`.slice(0, 55);

async function showDelList(ctx, kind, gid) {
  const kb = new InlineKeyboard();
  let n = 0;
  if (kind === "l") {
    const list = db.lessons.filter((l) => l.group === gid).sort((a, b) => a.day - b.day || a.min - b.min);
    n = list.length;
    list.forEach((l) => kb.text("🗑 " + lessonBtn(l), `a:dli:${l.id}`).row());
  } else if (kind === "e") {
    const list = db.exams.filter((e) => e.group === gid).sort((a, b) => a.date.localeCompare(b.date));
    n = list.length;
    list.forEach((e) => kb.text(`🗑 ${showDate(e.date)} ${e.subject}`.slice(0, 55), `a:dei:${e.id}`).row());
  } else {
    const list = db.tasks.filter((t) => t.group === gid).sort((a, b) => a.due.localeCompare(b.due));
    n = list.length;
    list.forEach((t) => kb.text(`🗑 ${showDate(t.due)} ${t.subject}`.slice(0, 55), `a:dti:${t.id}`).row());
  }
  kb.text("⬅️ Orqaga", "a:del").text("🔧 Menyu", "a:menu");
  await ctx.editMessageText(n ? "O'chirish uchun bosing:" : "Bu guruhda hech narsa yo'q.", { reply_markup: kb }).catch(() => {});
}
async function showHolDel(ctx) {
  const kb = new InlineKeyboard();
  const list = [...db.holidays].sort((a, b) => a.from.localeCompare(b.from));
  list.forEach((h) => kb.text(`🗑 ${showDate(h.from)} ${h.name}`.slice(0, 55), `a:dhi:${h.id}`).row());
  kb.text("⬅️ Orqaga", "a:del").text("🔧 Menyu", "a:menu");
  await ctx.editMessageText(list.length ? "O'chirish uchun bosing:" : "Dam olish kunlari yo'q.", { reply_markup: kb }).catch(() => {});
}
function statsText() {
  const users = Object.values(db.users);
  const active = users.filter((u) => !u.blocked);
  const week = users.filter((u) => Date.now() - u.createdAt < 7 * 86400e3).length;
  const byGroup = db.groups.map((g) => `• ${esc(g.name)}: ${groupUsers(g.id).length}`).join("\n") || "—";
  return (
    `📊 <b>Statistika</b>\n\n` +
    `👥 Jami foydalanuvchi: ${users.length}\n✅ Faol: ${active.length}\n🚫 Botni bloklagan: ${users.length - active.length}\n` +
    `🔔 Eslatma yoqilgan: ${active.filter((u) => u.remind).length}\n🆕 Oxirgi 7 kunda qo'shilgan: ${week}\n` +
    `❓ Guruhsiz: ${active.filter((u) => !u.group).length}\n\n<b>Guruhlar bo'yicha:</b>\n${byGroup}\n\n` +
    `🆔 Talabalar ro'yxatida: ${db.roster.length}\n📚 Darslar: ${db.lessons.length}\n📝 Imtihonlar: ${db.exams.length}\n` +
    `📌 Topshiriqlar: ${db.tasks.length}\n🏖 Dam olish kunlari: ${db.holidays.length}\n👑 Sardorlar: ${Object.keys(db.leaders).length}`
  );
}
/** Darsning keyingi o'tish sanalari (bekor qilish uchun tanlanadi) */
function nextOccurrences(l, n = 4) {
  const out = [];
  for (let i = 0; i < 70 && out.length < n; i++) {
    const dt = addDays(tNow(), i);
    const iso = ymd(dt);
    if (dow(dt) === l.day && weekOk(l, dt) && !cancelledOn(l, iso)) out.push(iso);
  }
  return out;
}

const ADMIN_ONLY = new Set(["ai", "emoji", "emojiclr", "group", "admin", "leaders", "ldadd", "ldg", "ldel", "roster", "stats", "ulist", "chats", "cdel", "ctag", "holiday", "hedit", "he", "hen", "hef", "het", "dhi", "weekref", "rep"]);
const GROUP_ACTS = new Set(["lg", "eg", "sg", "bg", "dl", "de", "dt", "cg", "tg"]);

bot.callbackQuery(/^a:(.+)$/, async (ctx) => {
  const uid = ctx.from.id;
  if (!isStaff(uid)) return ctx.answerCallbackQuery({ text: "⛔ Ruxsat yo'q" });
  const [act, a, b] = ctx.match[1].split(":");
  const deny = (t = "⛔ Ruxsat yo'q") => ctx.answerCallbackQuery({ text: t, show_alert: true });
  if (!isAdmin(uid) && (ADMIN_ONLY.has(act) || (act === "dk" && a === "h"))) return deny("⛔ Faqat adminlar uchun");
  if (GROUP_ACTS.has(act) && !(a === "all" ? isAdmin(uid) : mayGroup(uid, Number(a)))) return deny("⛔ Bu guruhga ruxsat yo'q");
  await ctx.answerCallbackQuery();
  const menu = () => adminMenuKb(uid);
  const ask = (text, kb = cancelKb()) => ctx.editMessageText(text, { ...html, reply_markup: kb }).catch(() => {});
  const start = (type, step, data = {}) => flow.set(uid, { type, step, data });
  const lessonOf = (id) => {
    const l = db.lessons.find((x) => x.id === Number(id));
    return l && mayGroup(uid, l.group) ? l : null;
  };

  switch (act) {
    case "web": {
      const w = webLogin(uid);
      return ask(w.text, w.kb);
    }
    case "menu":
      flow.delete(uid);
      return ask(panelTitle(uid), menu());
    case "cancel":
      flow.delete(uid);
      return ask("Bekor qilindi.", menu());

    case "lesson": case "exam": case "session": case "bc": case "del": case "task": case "chg": {
      if (!db.groups.length) return ask("Avval guruh qo'shing: ➕ Guruh qo'shish", menu());
      if (act === "lesson") return ask("Qaysi guruh uchun dars?", groupButtons("lg", uid));
      if (act === "exam") return ask("Qaysi guruh uchun imtihon?", groupButtons("eg", uid));
      if (act === "session") return ask("Qaysi guruh uchun sessiya?", groupButtons("sg", uid));
      if (act === "task") return ask("Qaysi guruh uchun topshiriq?", groupButtons("tg", uid));
      if (act === "chg") return ask("Qaysi guruh darsi o'zgaradi?", groupButtons("cg", uid));
      if (act === "bc") return ask("E'lon kimga yuboriladi?", groupButtons("bg", uid, true));
      const kb = new InlineKeyboard().text("📚 Darslar", "a:dk:l").text("📝 Imtihonlar", "a:dk:e").row().text("📌 Topshiriqlar", "a:dk:t");
      if (isAdmin(uid)) kb.row().text("🏖 Dam olish kunlari", "a:dk:h");
      return ask("Nimani o'chiramiz?", kb.row().text("❌ Bekor qilish", "a:cancel"));
    }

    // Dars qo'shish
    case "lg":
      start("lesson", "day", { group: Number(a) });
      return ask("Qaysi kun?", dayButtons());
    case "ld": {
      const f = flow.get(uid);
      if (!f) return;
      f.data.day = Number(a);
      f.step = "time";
      return ask(`${DAYS[f.data.day]}. Dars vaqtini yozing.\nMasalan: <code>09:00-10:20</code>`);
    }
    case "lmore":
      if (!mayGroup(uid, Number(a))) return deny("⛔ Bu guruhga ruxsat yo'q");
      start("lesson", "time", { group: Number(a), day: Number(b) });
      return ask(`${DAYS[Number(b)]}. Yana bir dars vaqtini yozing.\nMasalan: <code>10:30-11:50</code>`);
    case "lw": {
      const f = flow.get(uid);
      if (!f || f.type !== "lesson" || f.step !== "week") return;
      const d = f.data;
      const l = { id: nextId(), group: d.group, day: d.day, label: d.label, start: d.start, min: d.min, subject: d.subject, room: d.room, teacher: d.teacher, week: Number(a) };
      db.lessons.push(l);
      save();
      flow.delete(uid);
      return ask(
        `✅ Dars qo'shildi:\n${DAYS[l.day]} <b>${esc(l.label)}</b> — ${esc(l.subject)}${l.week ? ` [${weekName(l.week)} hafta]` : ""}`,
        new InlineKeyboard().text(`➕ ${DAYS[l.day]}ga yana dars`, `a:lmore:${l.group}:${l.day}`).row().text("🔧 Menyu", "a:menu")
      );
    }

    // Imtihon, sessiya, topshiriq, e'lon
    case "eg":
      start("exam", "date", { group: Number(a) });
      return ask("Imtihon sanasini yozing.\nMasalan: <code>15.01.2027</code>");
    case "sg":
      start("session", "from", { group: Number(a) });
      return ask("Sessiya boshlanish sanasini yozing.\nMasalan: <code>12.01.2027</code>");
    case "tg":
      start("task", "subject", { group: Number(a) });
      return ask("Qaysi fan bo'yicha topshiriq? Fan nomini yozing:");
    case "bg":
      start("bc", "text", { group: a });
      return ask("E'lon matnini yozing:");

    // Darsni o'zgartirish / bekor qilish
    case "cg": {
      const kb = new InlineKeyboard();
      const list = db.lessons.filter((l) => l.group === Number(a)).sort((x, y) => x.day - y.day || x.min - y.min);
      list.forEach((l) => kb.text(lessonBtn(l), `a:cl:${l.id}`).row());
      kb.text("⬅️ Orqaga", "a:chg").text("🔧 Menyu", "a:menu");
      return ask(list.length ? "Qaysi dars?" : "Bu guruhda dars yo'q.", kb);
    }
    case "cl": {
      const l = lessonOf(a);
      if (!l) return;
      const kb = new InlineKeyboard()
        .text("❌ Bekor qilish", `a:cx:${l.id}`).row()
        .text("🕒 Vaqtini o'zgartirish", `a:ct:${l.id}`).text("🚪 Xonasini o'zgartirish", `a:cr:${l.id}`).row();
      db.changes.filter((c) => c.lessonId === l.id && c.date >= ymd(tNow()))
        .forEach((c) => kb.text(`↩️ ${showDate(c.date)} bekorni qaytarish`, `a:cun:${c.id}`).row());
      kb.text("⬅️ Orqaga", `a:cg:${l.group}`);
      return ask(`✏️ <b>${DAYS[l.day]} ${esc(l.label)}</b> — ${esc(l.subject)}${l.room ? ", " + esc(l.room) : ""}\nNima qilamiz?`, kb);
    }
    case "cx": {
      const l = lessonOf(a);
      if (!l) return;
      const kb = new InlineKeyboard();
      const dates = nextOccurrences(l);
      dates.forEach((iso) => kb.text(`${showDate(iso)} (${DAYS[l.day].slice(0, 3)})`, `a:cxd:${l.id}:${iso}`).row());
      kb.text("⬅️ Orqaga", `a:cl:${l.id}`);
      return ask(dates.length ? "Qaysi sanadagi dars bekor qilinadi?" : "Yaqin sanalar topilmadi.", kb);
    }
    case "cxd": {
      const l = lessonOf(a);
      if (!l || !/^\d{4}-\d{2}-\d{2}$/.test(b || "")) return;
      if (!cancelledOn(l, b)) {
        db.changes.push({ id: nextId(), lessonId: l.id, date: b, type: "cancel" });
        save();
      }
      await notifyGroup(l.group, `❌ <b>Dars bekor qilindi</b>\n\n${showDate(b)}, ${DAYS[l.day]}\n${esc(l.label)} — ${esc(l.subject)}`);
      return ask(`✅ Bekor qilindi va guruhga xabar yuborildi: ${showDate(b)} ${esc(l.subject)}`, menu());
    }
    case "cun": {
      const c = db.changes.find((x) => x.id === Number(a));
      const l = c && lessonOf(c.lessonId);
      if (!c || !l) return;
      db.changes = db.changes.filter((x) => x.id !== c.id);
      save();
      await notifyGroup(l.group, `✅ <b>Dars tiklandi</b>\n\n${showDate(c.date)}, ${DAYS[l.day]}\n${esc(l.label)} — ${esc(l.subject)}`);
      return ask("↩️ Bekor qilish qaytarildi va guruhga xabar yuborildi.", menu());
    }
    case "ct": {
      const l = lessonOf(a);
      if (!l) return;
      start("chgtime", "time", { lid: l.id });
      return ask(`Hozirgi vaqt: <b>${esc(l.label)}</b>\nYangi vaqtni yozing. Masalan: <code>10:30-11:50</code>`);
    }
    case "cr": {
      const l = lessonOf(a);
      if (!l) return;
      start("chgroom", "room", { lid: l.id });
      return ask(`Hozirgi xona: <b>${esc(l.room || "—")}</b>\nYangi xonani yozing (olib tashlash uchun <code>-</code>):`);
    }

    // O'chirish
    case "dk":
      if (a === "h") return showHolDel(ctx);
      return ask("Qaysi guruh?", groupButtons(a === "l" ? "dl" : a === "e" ? "de" : "dt", uid));
    case "dl": return showDelList(ctx, "l", Number(a));
    case "de": return showDelList(ctx, "e", Number(a));
    case "dt": return showDelList(ctx, "t", Number(a));
    case "dli": {
      const l = lessonOf(a);
      if (!l) return;
      db.lessons = db.lessons.filter((x) => x.id !== l.id);
      db.changes = db.changes.filter((c) => c.lessonId !== l.id);
      save();
      return showDelList(ctx, "l", l.group);
    }
    case "dei": {
      const e = db.exams.find((x) => x.id === Number(a));
      if (!e || !mayGroup(uid, e.group)) return;
      db.exams = db.exams.filter((x) => x.id !== e.id);
      save();
      return showDelList(ctx, "e", e.group);
    }
    case "dti": {
      const t = db.tasks.find((x) => x.id === Number(a));
      if (!t || !mayGroup(uid, t.group)) return;
      db.tasks = db.tasks.filter((x) => x.id !== t.id);
      save();
      return showDelList(ctx, "t", t.group);
    }
    case "dhi":
      db.holidays = db.holidays.filter((x) => x.id !== Number(a));
      save();
      return showHolDel(ctx);

    // Fayldan yuklash
    case "imp": {
      const kb = new InlineKeyboard().text("📚 Darslar", "a:impl").text("📝 Imtihonlar", "a:impe").row();
      if (isAdmin(uid)) kb.text("🆔 Talabalar ro'yxati", "a:roster").row();
      return ask("Qaysi ma'lumotni fayldan yuklaymiz?\nFayl: <b>Excel (.xlsx)</b> yoki <b>CSV</b>.", kb.text("❌ Bekor qilish", "a:cancel"));
    }
    case "impl":
      start("impl", "file");
      return ask(
        "📚 Dars jadvali faylini shu chatga yuboring.\n\nUstunlar (1-qator sarlavha bo'lishi mumkin):\n<code>Guruh | Kun | Vaqt | Fan | Xona | O'qituvchi | Hafta</code>\nMasalan:\n<code>Marketing 26-03 | Dush | 09:00-10:20 | Marketing | 201 | Karimov | toq</code>\n<i>Hafta: toq, juft yoki bo'sh (har hafta)</i>"
      );
    case "impe":
      start("impe", "file");
      return ask(
        "📝 Imtihon jadvali faylini shu chatga yuboring.\n\nUstunlar:\n<code>Guruh | Sana | Vaqt | Fan | Xona | Turi</code>\nMasalan:\n<code>Marketing 26-03 | 15.01.2027 | 10:00 | Marketing | 305 | Yakuniy</code>"
      );
    case "roster":
      start("roster", "file");
      return ask(
        `🆔 Talabalar ro'yxatini yuboring: <b>.xlsx</b> (universitet fayli ham bo'ladi) yoki <b>CSV</b>.\nBotga faqat <code>F.I.Sh</code> va <code>HEMIS ID</code> ustunlari olinadi, qolgan ma'lumotlar saqlanmaydi.\n\nHozir ro'yxatda: ${db.roster.length} ta`
      );

    // Admin boshqaruvi
    case "group":
      start("group", "name");
      return ask("Yangi guruh nomini yozing.\nMasalan: <code>Marketing 26-03</code>");
    case "admin":
      start("admin", "id");
      return ask("Yangi adminning Telegram ID raqamini yozing.\n(ID ni u @userinfobot dan bilib oladi)");
    case "leaders": {
      const kb = new InlineKeyboard();
      Object.entries(db.leaders).forEach(([id, gid]) => {
        const u = db.users[id];
        kb.text(`🗑 ${u?.name || id} → ${groupName(gid)}`.slice(0, 55), `a:ldel:${id}`).row();
      });
      kb.text("➕ Sardor qo'shish", "a:ldadd").row().text("🔧 Menyu", "a:menu");
      return ask("👑 <b>Guruh sardorlari</b>\nSardor faqat o'z guruhi jadvalini boshqaradi.\n" + (Object.keys(db.leaders).length ? "Olib tashlash uchun bosing:" : "Hozircha yo'q."), kb);
    }
    case "ldadd":
      if (!db.groups.length) return ask("Avval guruh qo'shing.", menu());
      return ask("Qaysi guruh sardori?", groupButtons("ldg", uid));
    case "ldg":
      start("leader", "id", { group: Number(a) });
      return ask("Sardorning Telegram ID raqamini yozing.\n(ID ni u @userinfobot dan bilib oladi. Sardor botga /start bosgan bo'lishi kerak.)");
    case "ldel":
      delete db.leaders[a];
      save();
      return ask("🗑 Sardor olib tashlandi.", menu());
    case "weekref":
      start("weekref", "date");
      return ask(
        `1-hafta qaysi sanada boshlanadi? (semestrning birinchi haftasi, toq/juft hisoblash uchun)\nMasalan: <code>08.02.2027</code>\n\nHozir: ${db.weekRef ? showDate(db.weekRef) : "kiritilmagan (ISO hafta ishlatiladi)"}; bu hafta — ${weekName(weekKind(tNow()))}`
      );
    case "emoji": {
      start("emoji", "msg");
      const list = Object.entries(db.emoji).map(([k, v]) => `${esc(k)} → <code>${esc(v)}</code>`).join("\n");
      return ask(
        "✨ <b>Premium emoji</b>\n\nOddiy emoji va yoniga almashtiriladigan premium emojini bitta xabarda yozing.\nMasalan: <code>📅 </code>(keyin premium emoji) <code>📝 </code>(premium emoji)\n\nBot shu emojilarni barcha xabarlarda avtomatik almashtiradi.\n\n" +
          (list ? "<b>Hozirgi:</b>\n" + list : "Hozircha yo'q."),
        new InlineKeyboard().text("🗑 Hammasini tozalash", "a:emojiclr").row().text("🔧 Menyu", "a:menu")
      );
    }
    case "ai":
      if (!AI_KEY) return ask("🤖 AI kaliti kiritilmagan. Railway Variables'ga <code>ANTHROPIC_API_KEY</code> qo'shing.", menu());
      db.settings.ai = db.settings.ai === false;
      save();
      return ask(`🤖 AI yordamchi: ${db.settings.ai === false ? "O'CHIRILDI" : "YOQILDI"}`, menu());
    case "emojiclr":
      db.emoji = {};
      save();
      return ask("🗑 Premium emojilar tozalandi.", menu());
    case "rep":
      db.settings.dailyReport = !db.settings.dailyReport;
      save();
      return ask(`📋 Kunlik hisobot: ${db.settings.dailyReport ? "YOQILDI (har kuni 21:00)" : "O'CHIRILDI"}`, menu());
    case "stats":
      return ask(statsText(), new InlineKeyboard().text("👥 Foydalanuvchilar ro'yxati", "a:ulist").row().text("🔧 Menyu", "a:menu"));
    case "ulist": {
      const users = Object.values(db.users).sort((x, y) => y.createdAt - x.createdAt);
      const lines = users
        .slice(0, 40)
        .map((u, i) => `${i + 1}. ${esc(u.name || "—")}${u.username ? " @" + esc(u.username) : ""} — ${esc(groupName(u.group))}${u.blocked ? " 🚫" : ""}`);
      const more = users.length > 40 ? `\n\n… va yana ${users.length - 40} ta` : "";
      return ask(
        "👥 <b>Foydalanuvchilar</b> (yangilari birinchi)\n\n" + (lines.join("\n") || "Hozircha yo'q") + more,
        new InlineKeyboard().text("⬅️ Orqaga", "a:stats").text("🔧 Menyu", "a:menu")
      );
    }
    case "chats": {
      const kb = new InlineKeyboard();
      db.chats.forEach((c) =>
        kb.text(`🗑 ${c.title || c.id} → ${groupName(c.group)}`.slice(0, 40), `a:cdel:${c.id}`).text(c.tagAll ? "📣 ON" : "📣 OFF", `a:ctag:${c.id}`).row()
      );
      kb.text("🔧 Menyu", "a:menu");
      return ask(
        "💬 <b>Ulangan guruh chatlari</b>\n" + (db.chats.length ? "Uzish uchun bosing:" : "Hozircha yo'q.") +
          "\n\nUlash: botni Telegram guruhiga qo'shing (admin qiling) va guruhda <code>/ulash</code> yozing.",
        kb
      );
    }
    case "ctag": {
      const c = db.chats.find((x) => x.id === Number(a));
      if (c) {
        c.tagAll = !c.tagAll;
        save();
      }
      return ask(c ? `📣 ${esc(c.title || c.id)}: ${c.tagAll ? "YOQILDI" : "O'CHIRILDI"}` : "Chat topilmadi.", menu());
    }
    case "cdel":
      db.chats = db.chats.filter((c) => c.id !== Number(a));
      save();
      return ask("🗑 Chat uzildi.", menu());
    case "hedit": {
      const kb = new InlineKeyboard();
      [...db.holidays].sort((x, y) => x.from.localeCompare(y.from)).forEach((h) => kb.text(`✏️ ${showDate(h.from)} ${h.name}`.slice(0, 55), `a:he:${h.id}`).row());
      kb.text("🔧 Menyu", "a:menu");
      return ask(db.holidays.length ? "Qaysi dam olish kunini tahrirlaymiz?" : "Dam olish kunlari yo'q.", kb);
    }
    case "he": {
      const h = db.holidays.find((x) => x.id === Number(a));
      if (!h) return ask("Topilmadi.", menu());
      const kb = new InlineKeyboard()
        .text("✏️ Nomi", `a:hen:${h.id}`).row()
        .text("📅 Boshlanish sanasi", `a:hef:${h.id}`).text("📅 Tugash sanasi", `a:het:${h.id}`).row()
        .text("🗑 O'chirish", `a:dhi:${h.id}`).row()
        .text("⬅️ Orqaga", "a:hedit").text("🔧 Menyu", "a:menu");
      return ask(`🏖 <b>${esc(h.name)}</b>\n${showDate(h.from)}${h.to !== h.from ? " — " + showDate(h.to) : ""}`, kb);
    }
    case "hen":
      start("hedit", "name", { id: Number(a) });
      return ask("Yangi nomini yozing:");
    case "hef":
      start("hedit", "from", { id: Number(a) });
      return ask("Yangi boshlanish sanasi? Masalan: <code>21.03.2027</code>");
    case "het":
      start("hedit", "to", { id: Number(a) });
      return ask("Yangi tugash sanasi? Bir kunlik bo'lsa <code>-</code> yozing.");
    case "holiday":
      start("holiday", "name");
      return ask("Dam olish kuni nomini yozing.\nMasalan: <code>Navro'z</code>");
  }
});

// HEMIS so'rovini tasdiqlash / rad etish
bot.callbackQuery(/^h:(ok|fo|no):(\d+)(?::(\d+))?$/, async (ctx) => {
  if (!isAdmin(ctx.from.id)) return ctx.answerCallbackQuery({ text: "⛔ Ruxsat yo'q" });
  const [, act, rid, hemis] = ctx.match;
  const req = db.requests.find((r) => r.id === Number(rid));
  if (!req || req.status !== "pending")
    return ctx.answerCallbackQuery({ text: "Bu so'rov allaqachon ko'rib chiqilgan", show_alert: true });
  await ctx.answerCallbackQuery();
  const edit = (t, kb) => ctx.editMessageText(t, { ...html, reply_markup: kb }).catch(() => {});
  if (act === "no") {
    req.status = "rejected";
    save();
    await safeSend(req.userId, "❌ So'rovingiz rad etildi. Ism-familiyangizni to'liq va to'g'ri yozib, qayta urinib ko'ring.");
    return edit(`❌ Rad etildi: ${esc(req.userName)} (${esc(req.query)})`);
  }
  const r = db.roster.find((x) => x.hemis === hemis);
  if (!r) return edit("Talaba ro'yxatda topilmadi.");
  if (act === "ok" && r.sentTo && r.sentTo !== req.userId) {
    return edit(
      `⚠️ <b>${esc(r.name)}</b> uchun HEMIS ID avval boshqa Telegram akkauntga yuborilgan.\nBaribir yuboramizmi?`,
      new InlineKeyboard().text("✅ Baribir yuborish", `h:fo:${rid}:${hemis}`).row().text("❌ Rad etish", `h:no:${rid}`)
    );
  }
  req.status = "approved";
  r.sentTo = req.userId;
  if (db.users[req.userId]) db.users[req.userId].hemis = r.hemis;
  save();
  await safeSend(req.userId, `✅ So'rovingiz tasdiqlandi.\n\n<b>${esc(r.name)}</b>\nHEMIS ID: <code>${r.hemis}</code>`);
  return edit(`✅ Tasdiqlandi: <b>${esc(r.name)}</b> → ${esc(req.userName)}`);
});

// Fayl qabul qilish: talabalar ro'yxati, dars va imtihon jadvali (CSV yoki XLSX)
bot.on("message:document", async (ctx) => {
  if ((await handleXDoc(ctx)) !== false) return;
  const uid = ctx.from.id;
  const f = flow.get(uid);
  if (!f || !["roster", "impl", "impe"].includes(f.type) || !isStaff(uid)) return;
  if (f.type === "roster" && !isAdmin(uid)) return;
  const doc = ctx.message.document;
  if ((doc.file_size || 0) > 10_000_000) return ctx.reply("❌ Fayl juda katta.", withCancel);
  try {
    const file = await ctx.getFile();
    const res = await fetch(`https://api.telegram.org/file/bot${TOKEN}/${file.file_path}`);
    const buf = Buffer.from(await res.arrayBuffer());
    const isX = /\.xlsx$/i.test(doc.file_name || "") || buf.subarray(0, 2).toString() === "PK";
    const sheets = isX ? readXlsx(buf) : [csvRows(buf.toString("utf8"))];
    const rows = sheets.find((s) => s.length) ?? [];
    const kb = adminMenuKb(uid);

    if (f.type === "roster") {
      const list = isX ? rosterFromSheets(sheets) : parseRoster(buf.toString("utf8"));
      if (!list.length) return ctx.reply("❌ Fayldan ma'lumot o'qilmadi. Kerak: <code>F.I.Sh</code> va <code>HEMIS ID</code> ustunlari.", withCancel);
      const old = new Map(db.roster.map((r) => [r.hemis, r.sentTo]));
      db.roster = list.map((r) => ({ ...r, sentTo: old.get(r.hemis) }));
      save();
      flow.delete(uid);
      return ctx.reply(`✅ Ro'yxat yuklandi: ${list.length} ta talaba.`, { ...html, reply_markup: kb });
    }
    const r = f.type === "impl" ? importLessons(rows, uid) : importExams(rows, uid);
    if (!r.added && !r.dup && !r.errs.length) return ctx.reply("❌ Fayldan ma'lumot o'qilmadi. Ustunlar tartibini tekshiring.", withCancel);
    flow.delete(uid);
    let msg = `✅ Qo'shildi: <b>${r.added}</b>`;
    if (r.dup) msg += `\n⏭ Takrorlanganlari o'tkazib yuborildi: ${r.dup}`;
    if (r.errs.length) msg += `\n\n⚠️ Xatolar (${r.errs.length}):\n` + r.errs.slice(0, 8).map(esc).join("\n") + (r.errs.length > 8 ? "\n…" : "");
    return ctx.reply(msg, { ...html, reply_markup: kb });
  } catch (e) {
    console.error("Faylni o'qib bo'lmadi:", e.message);
    return ctx.reply("❌ Faylni o'qib bo'lmadi. .xlsx yoki .csv ekanini tekshirib, qayta yuboring.", withCancel);
  }
});


// ───────────────────────── Profil kartochkasi ─────────────────────────
async function profilePhoto(uid) {
  try {
    const r = await bot.api.getUserProfilePhotos(uid, { limit: 1 });
    const sizes = r.photos?.[0];
    if (!sizes?.length) return null;
    const f = await bot.api.getFile(sizes[Math.min(1, sizes.length - 1)].file_id);
    const res = await fetch(`https://api.telegram.org/file/bot${TOKEN}/${f.file_path}`);
    if (!res.ok) return null;
    return Buffer.from(await res.arrayBuffer());
  } catch {
    return null;
  }
}
function profileData(uid, from) {
  const u = db.users[uid] ?? {};
  const admin = isAdmin(uid);
  const leader = isLeader(uid);
  const role = admin ? "Admin" : leader ? "Sardor" : "Talaba";
  const gid = u.group ?? (leader ? db.leaders[uid] : null);
  const name = u.name || [from?.first_name, from?.last_name].filter(Boolean).join(" ") || "Foydalanuvchi";
  const lines = [];
  if (gid) lines.push(`Guruh: ${groupName(gid)}`);
  if (u.hemis) lines.push(`HEMIS ID: ${u.hemis}`);
  if (u.bday) lines.push(`Tug'ilgan kun: ${u.bday.slice(3)}.${u.bday.slice(0, 2)}`);
  const un = u.username ?? from?.username;
  if (un) lines.push(`@${un}`);
  let stats;
  if (admin) {
    stats = [
      [Object.keys(db.users).length, "Foydalanuvchi"],
      [db.groups.length, "Guruh"],
      [db.msgs.filter((m) => m.status === "open").length, "Ochiq xabar"],
      [db.requests.filter((r) => r.status === "pending").length, "Kutayotgan so'rov"],
    ];
  } else {
    const now = tNow();
    const today = gid
      ? lessonsOf(gid, dow(now), now).filter((l) => !cancelledOn(l, ymd(now))).length
      : 0;
    const tasks = gid ? db.tasks.filter((t) => t.group === gid && t.due >= ymd(now)).length : 0;
    const days = Math.max(1, Math.ceil((Date.now() - (u.createdAt || Date.now())) / 86400e3));
    stats = [
      [today, "Bugungi dars"],
      [tasks, "Topshiriq"],
      [db.msgs.filter((m) => m.userId === uid).length, "Adminga xabar"],
      [days, "Botda (kun)"],
    ];
  }
  const caption =
    `👤 <b>${esc(name)}</b> — ${role}` +
    (gid ? `\n👥 ${esc(groupName(gid))}` : "") +
    (u.hemis ? `\n🆔 <code>${u.hemis}</code>` : "");
  return { role, name, lines, stats, caption, color: admin ? "#ef4444" : leader ? "#f59e0b" : "#3b82f6" };
}
function profileKb(uid) {
  const kb = new InlineKeyboard();
  if (isAdmin(uid)) kb.text(`📨 Xabarlar (${db.msgs.filter((m) => m.status === "open").length})`, "m:list");
  else kb.text("✉️ Adminga yozish", "m:new");
  kb.text("🔄 Yangilash", "p:re").row();
  return kb.text(db.users[uid]?.bday ? "🎂 Tug'ilgan kunni o'zgartirish" : "🎂 Tug'ilgan kunni qo'shish", "b:set");
}
async function sendProfile(ctx) {
  const uid = ctx.from.id;
  if (!db.users[uid]) upsertUser(ctx);
  const d = profileData(uid, ctx.from);
  const un = db.users[uid]?.username ?? ctx.from.username;
  const text =
    `👤 <b>Profil</b>\n\n` +
    `Ism: <b>${esc(d.name)}</b>\n` +
    `Rol: <b>${d.role}</b>\n` +
    (un ? `Username: @${esc(un)}\n` : "") +
    d.lines.filter((l) => l.startsWith("Guruh") || l.startsWith("HEMIS") || l.startsWith("Tug")).map((l) => esc(l) + "\n").join("") +
    `\n📊 <b>Statistika</b>\n` +
    d.stats.map(([n, l]) => `• ${l}: <b>${n}</b>`).join("\n");
  return ctx.reply(text, { ...html, reply_markup: profileKb(uid) });
}
bot.command("profil", (ctx) => (ctx.chat.type === "private" ? sendProfile(ctx) : ctx.reply("Profilni botga shaxsiy chatda oching.")));
bot.hears("👤 Profil", (ctx) => (ctx.chat.type === "private" ? sendProfile(ctx) : null));
bot.callbackQuery("p:re", async (ctx) => {
  await ctx.answerCallbackQuery();
  return sendProfile(ctx);
});

// ───────────────────────── Adminga yozish (savol-javob) ─────────────────────────
const msgCancelKb = () => new InlineKeyboard().text("✖️ Bekor qilish", "m:cancel");
function startMsg(ctx) {
  const uid = ctx.from.id;
  if (isAdmin(uid)) return ctx.reply("Siz adminsiz. Xabarlarni 🔧 Admin → 📨 Xabarlar bo'limida ko'rasiz.");
  if (!allAdminIds().length) return ctx.reply("Hozircha admin belgilanmagan.");
  if (db.msgs.filter((m) => m.userId === uid && Date.now() - m.at < 86400e3).length >= 10)
    return ctx.reply("Bugun juda ko'p xabar yuborildi. Ertaga yozing.");
  if (!db.users[uid]) upsertUser(ctx);
  mflow.set(uid, true);
  return ctx.reply("✉️ Adminga savolingizni yozing (1000 belgigacha).", { reply_markup: msgCancelKb() });
}
bot.command("yozish", (ctx) => (ctx.chat.type === "private" ? startMsg(ctx) : null));
bot.hears("✉️ Adminga yozish", (ctx) => (ctx.chat.type === "private" ? startMsg(ctx) : null));
bot.callbackQuery("m:new", async (ctx) => {
  await ctx.answerCallbackQuery();
  return startMsg(ctx);
});
bot.callbackQuery("m:cancel", async (ctx) => {
  mflow.delete(ctx.from.id);
  rflow.delete(ctx.from.id);
  await ctx.answerCallbackQuery({ text: "Bekor qilindi" });
  return ctx.editMessageText("Bekor qilindi.").catch(() => {});
});
function msgCardText(m) {
  const u = db.users[m.userId] ?? {};
  return (
    `📨 <b>Xabar #${m.id}</b>${m.status === "done" ? " ✅" : ""}\n` +
    `👤 ${esc(u.name || m.userId)}${u.username ? " @" + esc(u.username) : ""}` +
    (u.group ? ` · ${esc(groupName(u.group))}` : "") +
    (u.hemis ? ` · ${u.hemis}` : "") +
    `\n\n${esc(m.text)}` +
    (m.reply ? `\n\n💬 <i>Javob:</i> ${esc(m.reply)}` : "")
  );
}
const msgKb = (m) =>
  new InlineKeyboard().text("↩️ Javob berish", `m:r:${m.id}`).text(m.status === "open" ? "✅ Yopish" : "✅ Yopilgan", `m:x:${m.id}`);
bot.callbackQuery("m:list", async (ctx) => {
  if (!isAdmin(ctx.from.id)) return ctx.answerCallbackQuery({ text: "⛔ Faqat adminlar uchun", show_alert: true });
  await ctx.answerCallbackQuery();
  const open = db.msgs.filter((m) => m.status === "open");
  if (!open.length) return ctx.reply("📭 Ochiq xabarlar yo'q.");
  for (const m of open.slice(-10)) await ctx.reply(msgCardText(m), { ...html, reply_markup: msgKb(m) });
  if (open.length > 10) await ctx.reply(`…yana ${open.length - 10} ta eski xabar bor.`);
});
bot.callbackQuery(/^m:(r|x):(\d+)$/, async (ctx) => {
  const uid = ctx.from.id;
  if (!isAdmin(uid)) return ctx.answerCallbackQuery({ text: "⛔ Faqat adminlar uchun", show_alert: true });
  const m = db.msgs.find((x) => x.id === Number(ctx.match[2]));
  if (!m) return ctx.answerCallbackQuery({ text: "Xabar topilmadi", show_alert: true });
  if (ctx.match[1] === "x") {
    m.status = "done";
    m.by ??= uid;
    save();
    await ctx.answerCallbackQuery({ text: "Yopildi" });
    return ctx.editMessageText(msgCardText(m), { ...html, reply_markup: msgKb(m) }).catch(() => {});
  }
  rflow.set(uid, m.id);
  await ctx.answerCallbackQuery();
  return ctx.reply(`↩️ <b>#${m.id}</b> uchun javobingizni yozing:`, { ...html, reply_markup: msgCancelKb() });
});
async function handleMsgText(ctx) {
  const uid = ctx.from.id;
  if ((await handleXText(ctx)) !== false) return true;
  if (mflow.has(uid) && ctx.chat.type === "private") {
    mflow.delete(uid);
    const text = ctx.message.text.trim().slice(0, 1000);
    if (!text) return;
    const m = { id: nextId(), userId: uid, text, at: Date.now(), status: "open" };
    db.msgs.push(m);
    save();
    let sent = 0;
    for (const a of allAdminIds()) {
      const ok = await bot.api.sendMessage(a, msgCardText(m), { ...html, reply_markup: msgKb(m) }).then(() => true, () => false);
      if (ok) sent++;
    }
    return ctx.reply(
      sent ? "✅ Xabaringiz adminlarga yuborildi. Javob shu yerga keladi." : "😕 Xabar adminlarga yetib bormadi. Keyinroq urinib ko'ring."
    );
  }
  if (rflow.has(uid) && isAdmin(uid)) {
    const m = db.msgs.find((x) => x.id === rflow.get(uid));
    rflow.delete(uid);
    if (!m) return ctx.reply("Xabar topilmadi.");
    const text = ctx.message.text.trim().slice(0, 3000);
    const ok = await bot.api
      .sendMessage(m.userId, `💬 <b>Admin javobi</b>\n\n${esc(text)}`, { ...html, reply_markup: new InlineKeyboard().text("✉️ Yana yozish", "m:new") })
      .then(() => true, () => false);
    if (!ok) return ctx.reply("😕 Javob yetib bormadi (foydalanuvchi botni bloklagan bo'lishi mumkin).");
    m.status = "done";
    m.by = uid;
    m.reply = text;
    m.repliedAt = Date.now();
    save();
    return ctx.reply(`✅ #${m.id} ga javob yuborildi.`);
  }
  return false;
}


// ───────────────────────── Davomat, so'rovnoma, material, tabrik, reyting, zaxira ─────────────────────────
const xflow = new Map(); // id -> { type, step, data }
const attSt = new Map(); // davomat belgilash holati: id -> { gid, lid, date, absent:Set }
const xCancelKb = () => new InlineKeyboard().text("✖️ Bekor qilish", "x:cancel");
const uName = (u) => u.name || `ID ${u.id}`;

/** Guruhni aniqlash: sardor — o'ziniki, admin — tanlaydi */
function resolveGroup(uid, gidStr) {
  if (gidStr) return mayGroup(uid, Number(gidStr)) ? { gid: Number(gidStr) } : { err: true };
  if (!isAdmin(uid)) return db.leaders[uid] != null ? { gid: db.leaders[uid] } : { err: true };
  if (!db.groups.length) return { none: true };
  if (db.groups.length === 1) return { gid: db.groups[0].id };
  return { pick: true };
}
function pickKb(act) {
  const kb = new InlineKeyboard();
  db.groups.forEach((g) => kb.text(g.name, `x:${act}:${g.id}`).row());
  return kb;
}

// ── Guruh talabalari ro'yxati (botga kirmaganlar ham): qo'lda kiritilgan + botdagilar
function groupRoll(gid) {
  const ms = db.members[gid] ?? [];
  const users = groupUsers(gid);
  const used = new Set();
  const roll = ms.map((m) => {
    const u = users.find((x) => !used.has(x.id) && ((m.hemis && String(x.hemis) === String(m.hemis)) || (x.name && normName(x.name) === normName(m.name))));
    if (u) used.add(u.id);
    return { key: u ? u.id : `m${m.id}`, name: m.name, uid: u ? u.id : null };
  });
  for (const u of users) if (!used.has(u.id)) roll.push({ key: u.id, name: uName(u), uid: u.id });
  return roll.sort((x, y) => x.name.localeCompare(y.name));
}
const shortName = (n) => n.split(/\s+/).slice(0, 2).join(" ");

// ── Reyting
function ratingOf(gid) {
  const tasks = db.tasks.filter((t) => t.group === gid);
  return groupRoll(gid)
    .map((r) => {
      const att = db.att.filter((a) => a.group === gid && (a.present?.includes(r.key) || (r.uid != null && a.present?.includes(r.uid)))).length;
      let tk = 0;
      if (r.uid != null)
        for (const t of tasks) {
          const d = t.done?.[r.uid];
          if (d) tk += d <= t.due ? 3 : 1;
        }
      return { u: { id: r.uid ?? r.key, name: r.name }, att, tk, total: att + tk };
    })
    .sort((x, y) => y.total - x.total || uName(x.u).localeCompare(uName(y.u)));
}
bot.hears("🏆 Reyting", (ctx) =>
  withGroup(ctx, (u) => {
    const r = ratingOf(u.group);
    if (!r.length) return ctx.reply("🏆 Reyting hali bo'sh.");
    const medal = ["🥇", "🥈", "🥉"];
    let t = `🏆 <b>Guruh reytingi</b> — ${esc(groupName(u.group))}\n<i>Davomat: kelgan dars +1 · Topshiriq: muddatida +3, kechikib +1</i>\n\n`;
    t += r.slice(0, 10).map((x, i) => `${medal[i] ?? i + 1 + "."} ${esc(uName(x.u))} — <b>${x.total}</b>`).join("\n");
    const me = r.findIndex((x) => x.u.id === u.id);
    if (me >= 10) t += `\n…\n${me + 1}. Siz — <b>${r[me].total}</b>`;
    else if (me < 0) t += "\n\nBallingiz hisoblanishi uchun guruhni tanlang (/start).";
    return ctx.reply(t, html);
  })
);

// ── Topshiriqni "topshirdim" deb belgilash
const upcomingTasks = (gid) => db.tasks.filter((t) => t.group === gid && t.due >= ymd(tNow())).sort((a, b) => a.due.localeCompare(b.due));
function taskDoneKb(uid, gid) {
  const kb = new InlineKeyboard();
  upcomingTasks(gid).slice(0, 10).forEach((t) =>
    kb.text(`${t.done?.[uid] ? "✔️ Topshirildi" : "☑️ Topshirdim"}: ${t.subject}`.slice(0, 45), `t:${t.id}`).row()
  );
  return kb;
}
bot.callbackQuery(/^t:(\d+)$/, async (ctx) => {
  const u = db.users[ctx.from.id];
  const t = db.tasks.find((x) => x.id === Number(ctx.match[1]));
  if (!u || !t || t.group !== u.group) return ctx.answerCallbackQuery({ text: "Topshiriq topilmadi", show_alert: true });
  t.done ??= {};
  if (t.done[u.id]) delete t.done[u.id];
  else t.done[u.id] = ymd(tNow());
  save();
  await ctx.answerCallbackQuery({ text: t.done[u.id] ? "✅ Belgilandi (+ball)" : "Belgi olib tashlandi" });
  return ctx.editMessageReplyMarkup({ reply_markup: taskDoneKb(u.id, u.group) }).catch(() => {});
});

// ── Materiallar (talaba)
bot.hears("📚 Materiallar", (ctx) =>
  withGroup(ctx, (u) => {
    const list = db.materials.filter((m) => m.group === u.group).slice(-30).reverse();
    if (!list.length) return ctx.reply("📚 Hozircha materiallar yo'q.");
    const kb = new InlineKeyboard();
    list.forEach((m) => kb.text(m.title.slice(0, 55), `mt:${m.id}`).row());
    return ctx.reply("📚 <b>Materiallar</b>\nOlish uchun bosing:", { ...html, reply_markup: kb });
  })
);
bot.callbackQuery(/^mt:(\d+)$/, async (ctx) => {
  const m = db.materials.find((x) => x.id === Number(ctx.match[1]));
  const u = db.users[ctx.from.id];
  if (!m || (!isAdmin(ctx.from.id) && u?.group !== m.group)) return ctx.answerCallbackQuery({ text: "Topilmadi", show_alert: true });
  await ctx.answerCallbackQuery();
  return ctx.replyWithDocument(m.fileId, { caption: m.title }).catch(() => ctx.reply("😕 Faylni yuborib bo'lmadi."));
});

// ── Tug'ilgan kun
bot.callbackQuery("b:set", async (ctx) => {
  await ctx.answerCallbackQuery();
  xflow.set(ctx.from.id, { type: "bday" });
  return ctx.reply("🎂 Tug'ilgan kun va oyingizni yozing.\nMasalan: <code>15.03</code>\n<i>Shu kuni bot sizni tabriklaydi, guruh chatiga ham yozadi.</i>", {
    ...html,
    reply_markup: new InlineKeyboard().text("🗑 O'chirish", "b:del").text("✖️ Bekor", "x:cancel"),
  });
});
bot.callbackQuery("b:del", async (ctx) => {
  xflow.delete(ctx.from.id);
  if (db.users[ctx.from.id]) {
    delete db.users[ctx.from.id].bday;
    save();
  }
  await ctx.answerCallbackQuery({ text: "O'chirildi" });
  return ctx.editMessageText("🎂 Tug'ilgan kun o'chirildi.").catch(() => {});
});

// ── Staff: davomat, so'rovnoma, material, zaxira
const needStaff = (ctx) => {
  if (isStaff(ctx.from.id)) return true;
  ctx.answerCallbackQuery({ text: "⛔ Ruxsat yo'q", show_alert: true });
  return false;
};
bot.callbackQuery("x:cancel", async (ctx) => {
  xflow.delete(ctx.from.id);
  attSt.delete(ctx.from.id);
  await ctx.answerCallbackQuery({ text: "Bekor qilindi" });
  return ctx.editMessageText("Bekor qilindi.").catch(() => {});
});

async function entry(ctx, act, onGroup) {
  if (!needStaff(ctx)) return;
  const uid = ctx.from.id;
  const r = resolveGroup(uid, ctx.match[1]);
  await ctx.answerCallbackQuery();
  if (r.err) return ctx.reply("⛔ Bu guruhga ruxsat yo'q.");
  if (r.none) return ctx.reply("Avval guruh qo'shing.");
  if (r.pick) return ctx.reply("Qaysi guruh?", { reply_markup: pickKb(act) });
  return onGroup(r.gid);
}

// Davomat
bot.callbackQuery(/^x:att(?::(\d+))?$/, (ctx) =>
  entry(ctx, "att", (gid) =>
    ctx.reply(`✅ <b>Davomat</b> — ${esc(groupName(gid))}`, {
      ...html,
      reply_markup: new InlineKeyboard()
        .text("📝 Belgilash", `x:al:${gid}`).text("📊 Hisobot (14 kun)", `x:ar:${gid}`).row()
        .text(`👥 Guruh talabalari (${groupRoll(gid).length})`, `x:gm:${gid}`),
    })
  )
);
bot.callbackQuery(/^x:al:(\d+)$/, async (ctx) => {
  if (!needStaff(ctx)) return;
  const gid = Number(ctx.match[1]);
  if (!mayGroup(ctx.from.id, gid)) return ctx.answerCallbackQuery({ text: "⛔ Ruxsat yo'q", show_alert: true });
  await ctx.answerCallbackQuery();
  const now = tNow();
  const list = lessonsOf(gid, dow(now), now).filter((l) => !cancelledOn(l, ymd(now)));
  if (!list.length) return ctx.reply("Bugun bu guruhda dars yo'q.");
  const kb = new InlineKeyboard();
  list.forEach((l) => kb.text(`${l.label} ${l.subject}`.slice(0, 50), `x:ls:${l.id}`).row());
  return ctx.reply("Qaysi dars uchun davomat?", { reply_markup: kb });
});
function attView(st) {
  const roll = groupRoll(st.gid);
  const kb = new InlineKeyboard();
  roll.slice(0, 90).forEach((r, i) => {
    kb.text(`${st.absent.has(r.key) ? "❌" : "✅"} ${shortName(r.name)}`.slice(0, 32), `x:at:${r.key}`);
    if (i % 2) kb.row();
  });
  kb.row().text("💾 Saqlash", "x:as");
  const text =
    `✅ <b>Davomat</b> — ${esc(groupName(st.gid))}\n${esc(st.title)}\n\n` +
    (roll.length ? `Kelmaganlarni bosib ❌ qiling.\nKelmadi: <b>${[...st.absent].filter((k) => roll.some((r) => r.key === k)).length}</b> / ${roll.length}` : "Guruhda talabalar yo'q.");
  return { text, kb };
}
bot.callbackQuery(/^x:ls:(\d+)$/, async (ctx) => {
  if (!needStaff(ctx)) return;
  const l = db.lessons.find((x) => x.id === Number(ctx.match[1]));
  if (!l || !mayGroup(ctx.from.id, l.group)) return ctx.answerCallbackQuery({ text: "⛔ Ruxsat yo'q", show_alert: true });
  await ctx.answerCallbackQuery();
  const date = ymd(tNow());
  const prev = db.att.find((r) => r.lessonId === l.id && r.date === date);
  const st = { gid: l.group, lid: l.id, date, title: `${l.label} — ${l.subject}`, absent: new Set(prev?.absent ?? []) };
  attSt.set(ctx.from.id, st);
  const v = attView(st);
  return ctx.reply(v.text, { ...html, reply_markup: v.kb });
});
bot.callbackQuery(/^x:at:(m?\d+)$/, async (ctx) => {
  const st = attSt.get(ctx.from.id);
  if (!st) return ctx.answerCallbackQuery({ text: "Sessiya tugagan, qaytadan boshlang", show_alert: true });
  const id = ctx.match[1].startsWith("m") ? ctx.match[1] : Number(ctx.match[1]);
  st.absent.has(id) ? st.absent.delete(id) : st.absent.add(id);
  await ctx.answerCallbackQuery();
  const v = attView(st);
  return ctx.editMessageText(v.text, { ...html, reply_markup: v.kb }).catch(() => {});
});
bot.callbackQuery("x:as", async (ctx) => {
  const st = attSt.get(ctx.from.id);
  if (!st || !mayGroup(ctx.from.id, st.gid)) return ctx.answerCallbackQuery({ text: "Sessiya tugagan, qaytadan boshlang", show_alert: true });
  const students = groupRoll(st.gid).map((r) => r.key);
  db.att = db.att.filter((r) => !(r.lessonId === st.lid && r.date === st.date));
  db.att.push({
    id: nextId(), group: st.gid, lessonId: st.lid, date: st.date, by: ctx.from.id, at: Date.now(),
    absent: students.filter((id) => st.absent.has(id)),
    present: students.filter((id) => !st.absent.has(id)),
  });
  save();
  attSt.delete(ctx.from.id);
  await ctx.answerCallbackQuery({ text: "Saqlandi" });
  return ctx.editMessageText(`💾 Davomat saqlandi.\n${esc(st.title)}\nKelmadi: <b>${st.absent.size}</b> ta`, html).catch(() => {});
});
bot.callbackQuery(/^x:ar:(\d+)$/, async (ctx) => {
  if (!needStaff(ctx)) return;
  const gid = Number(ctx.match[1]);
  if (!mayGroup(ctx.from.id, gid)) return ctx.answerCallbackQuery({ text: "⛔ Ruxsat yo'q", show_alert: true });
  await ctx.answerCallbackQuery();
  const from = ymd(addDays(tNow(), -13));
  const recs = db.att.filter((r) => r.group === gid && r.date >= from);
  if (!recs.length) return ctx.reply("Oxirgi 14 kunda davomat belgilanmagan.");
  const cnt = {};
  recs.forEach((r) => r.absent.forEach((id) => (cnt[id] = (cnt[id] || 0) + 1)));
  const names = new Map(groupRoll(gid).map((r) => [String(r.key), r.name]));
  const lines = Object.entries(cnt).sort((a, b) => b[1] - a[1]).slice(0, 25)
    .map(([id, n]) => `• ${esc(names.get(id) || db.users[id]?.name || id)} — ${n} marta`);
  const total = recs.reduce((s, r) => s + r.absent.length + r.present.length, 0);
  const abs = recs.reduce((s, r) => s + r.absent.length, 0);
  return ctx.reply(
    `📊 <b>Davomat hisoboti</b> — ${esc(groupName(gid))}\nOxirgi 14 kun, ${recs.length} ta dars belgilangan\nKelish: <b>${total ? Math.round(((total - abs) / total) * 100) : 0}%</b>\n\n` +
      (lines.length ? "Kelmaganlar:\n" + lines.join("\n") : "Hamma kelgan 🎉"),
    html
  );
});


// Guruh talabalari ro'yxatini yuritish
bot.callbackQuery(/^x:gm(?::(\d+))?$/, (ctx) =>
  entry(ctx, "gm", (gid) =>
    ctx.reply(
      `👥 <b>Guruh talabalari</b> — ${esc(groupName(gid))}\nJami: <b>${groupRoll(gid).length}</b> (shundan qo'lda kiritilgan: ${(db.members[gid] ?? []).length})\n\nDavomat shu ro'yxat bo'yicha olinadi, talaba botga kirmagan bo'lsa ham.`,
      {
        ...html,
        reply_markup: new InlineKeyboard()
          .text("➕ Ismlarni qo'shish", `x:gma:${gid}`).row()
          .text("👁 Ro'yxat / o'chirish", `x:gml:${gid}`).text("🗑 Tozalash", `x:gmc:${gid}`),
      }
    )
  )
);
const gmGuard = async (ctx) => {
  if (!needStaff(ctx)) return null;
  const gid = Number(ctx.match[1]);
  if (!mayGroup(ctx.from.id, gid)) {
    await ctx.answerCallbackQuery({ text: "⛔ Ruxsat yo'q", show_alert: true });
    return null;
  }
  await ctx.answerCallbackQuery();
  return gid;
};
bot.callbackQuery(/^x:gma:(\d+)$/, async (ctx) => {
  const gid = await gmGuard(ctx);
  if (gid == null) return;
  xflow.set(ctx.from.id, { type: "members", step: "list", data: { gid } });
  return ctx.reply(
    "Talabalar ism-familiyasini <b>har birini yangi qatorda</b> yozing (raqam qo'ysangiz ham bo'ladi). Katta ro'yxatni bir xabarda yuborishingiz mumkin.\n\nMasalan:\n<code>1. Abdiyev Jahonmirzo\n2. Xasanova Umida</code>\n\nHEMIS ro'yxatida topilsa, ID avtomatik bog'lanadi.",
    { ...html, reply_markup: xCancelKb() }
  );
});
bot.callbackQuery(/^x:gml:(\d+)$/, async (ctx) => {
  const gid = await gmGuard(ctx);
  if (gid == null) return;
  const ms = db.members[gid] ?? [];
  if (!ms.length) return ctx.reply("Qo'lda kiritilgan talabalar yo'q.");
  const kb = new InlineKeyboard();
  ms.slice(0, 60).forEach((m) => kb.text(`🗑 ${shortName(m.name)}`.slice(0, 40), `x:gmd:${m.id}`).row());
  return ctx.reply(`Ro'yxat (${ms.length}). O'chirish uchun bosing:`, { reply_markup: kb });
});
bot.callbackQuery(/^x:gmd:(\d+)$/, async (ctx) => {
  const id = Number(ctx.match[1]);
  const gid = Object.keys(db.members).map(Number).find((g) => db.members[g].some((m) => m.id === id));
  if (gid == null || !isStaff(ctx.from.id) || !mayGroup(ctx.from.id, gid)) return ctx.answerCallbackQuery({ text: "⛔ Ruxsat yo'q", show_alert: true });
  db.members[gid] = db.members[gid].filter((m) => m.id !== id);
  save();
  return ctx.answerCallbackQuery({ text: "O'chirildi" });
});
bot.callbackQuery(/^x:gmc:(\d+)$/, async (ctx) => {
  const gid = await gmGuard(ctx);
  if (gid == null) return;
  const n = (db.members[gid] ?? []).length;
  db.members[gid] = [];
  save();
  return ctx.reply(`🗑 ${n} ta talaba ro'yxatdan o'chirildi.`);
});
function addMembers(gid, text) {
  const list = (db.members[gid] ??= []);
  let added = 0, linked = 0;
  const unmatched = [];
  for (const raw of text.split(/\r?\n/).slice(0, 150)) {
    const line = raw.replace(/^\s*\d+\s*[.)\-:]*\s*/, "").trim();
    if (line.length < 4) continue;
    const found = findStudents(line);
    let hit = null;
    if (found?.length === 1) hit = found[0];
    else if (found?.length > 1) hit = found.find((f) => normName(f.name) === normName(line)) ?? null;
    const name = hit ? hit.name : line.slice(0, 80);
    if (list.some((m) => (hit && m.hemis === hit.hemis) || normName(m.name) === normName(name))) continue;
    list.push({ id: nextId(), name, hemis: hit?.hemis ?? null });
    added++;
    if (hit) linked++;
    else unmatched.push(line);
  }
  save();
  return { added, linked, unmatched };
}

// So'rovnoma
bot.callbackQuery(/^x:poll(?::(\d+))?$/, (ctx) =>
  entry(ctx, "poll", (gid) => {
    xflow.set(ctx.from.id, { type: "poll", step: "q", data: { gid } });
    return ctx.reply(`📊 <b>So'rovnoma</b> — ${esc(groupName(gid))}\nSavolni yozing:`, { ...html, reply_markup: xCancelKb() });
  })
);
const pollKb = (p) => {
  const kb = new InlineKeyboard();
  p.opts.forEach((o, i) => kb.text(o.slice(0, 40), `v:${p.id}:${i}`).row());
  return kb;
};
function pollResult(p) {
  const counts = p.opts.map((_, i) => Object.values(p.votes).filter((v) => v === i).length);
  const total = counts.reduce((a, b) => a + b, 0);
  const lines = p.opts.map((o, i) => {
    const pc = total ? Math.round((counts[i] / total) * 100) : 0;
    return `${esc(o)}\n${"█".repeat(Math.round(pc / 10))}${"░".repeat(10 - Math.round(pc / 10))} ${counts[i]} (${pc}%)`;
  });
  const waiting = groupUsers(p.group).filter((u) => p.votes[u.id] == null).length;
  return `📊 <b>${esc(p.q)}</b>${p.open ? "" : " 🔒"}\n\n${lines.join("\n\n")}\n\nOvoz berganlar: <b>${total}</b> · Ovoz bermagan talabalar: ${waiting}`;
}
async function launchPoll(ctx, f, opts) {
  const p = { id: nextId(), group: f.data.gid, q: f.data.q, opts, votes: {}, by: ctx.from.id, at: Date.now(), open: true };
  db.polls.push(p);
  save();
  const text = `📊 <b>${esc(p.q)}</b>\nOvoz bering:`;
  let n = 0;
  for (const u of groupUsers(p.group)) {
    if (await bot.api.sendMessage(u.id, text, { ...html, reply_markup: pollKb(p) }).then(() => true, () => false)) n++;
  }
  for (const c of chatsOf(p.group)) await bot.api.sendMessage(c.id, text, { ...html, reply_markup: pollKb(p) }).catch(() => {});
  return ctx.reply(`✅ So'rovnoma ${n} ta talabaga yuborildi.`, {
    reply_markup: new InlineKeyboard().text("📊 Natija", `v:r:${p.id}`).text("🔒 Yopish", `v:e:${p.id}`),
  });
}
bot.callbackQuery(/^v:(\d+):(\d+)$/, async (ctx) => {
  const p = db.polls.find((x) => x.id === Number(ctx.match[1]));
  if (!p) return ctx.answerCallbackQuery({ text: "So'rovnoma topilmadi", show_alert: true });
  if (!p.open) return ctx.answerCallbackQuery({ text: "🔒 So'rovnoma yopilgan", show_alert: true });
  const i = Number(ctx.match[2]);
  p.votes[ctx.from.id] = i;
  save();
  return ctx.answerCallbackQuery({ text: `✅ Qabul qilindi: ${p.opts[i]}` });
});
bot.callbackQuery(/^v:(r|e):(\d+)$/, async (ctx) => {
  const p = db.polls.find((x) => x.id === Number(ctx.match[2]));
  if (!p || !isStaff(ctx.from.id) || !mayGroup(ctx.from.id, p.group)) return ctx.answerCallbackQuery({ text: "⛔ Ruxsat yo'q", show_alert: true });
  if (ctx.match[1] === "e") {
    p.open = false;
    save();
  }
  await ctx.answerCallbackQuery({ text: ctx.match[1] === "e" ? "Yopildi" : undefined });
  return ctx.reply(pollResult(p), {
    ...html,
    reply_markup: p.open ? new InlineKeyboard().text("🔄 Yangilash", `v:r:${p.id}`).text("🔒 Yopish", `v:e:${p.id}`) : undefined,
  });
});

// Material
bot.callbackQuery(/^x:mat(?::(\d+))?$/, (ctx) =>
  entry(ctx, "mat", (gid) =>
    ctx.reply(`📚 <b>Materiallar</b> — ${esc(groupName(gid))}`, {
      ...html,
      reply_markup: new InlineKeyboard().text("➕ Material qo'shish", `x:mn:${gid}`).text("🗑 O'chirish", `x:md:${gid}`),
    })
  )
);
bot.callbackQuery(/^x:mn:(\d+)$/, async (ctx) => {
  if (!needStaff(ctx)) return;
  const gid = Number(ctx.match[1]);
  if (!mayGroup(ctx.from.id, gid)) return ctx.answerCallbackQuery({ text: "⛔ Ruxsat yo'q", show_alert: true });
  await ctx.answerCallbackQuery();
  xflow.set(ctx.from.id, { type: "mat", step: "title", data: { gid } });
  return ctx.reply("Material nomini yozing.\nMasalan: <code>Marketing — 1-ma'ruza</code>", { ...html, reply_markup: xCancelKb() });
});
bot.callbackQuery(/^x:md:(\d+)$/, async (ctx) => {
  if (!needStaff(ctx)) return;
  const gid = Number(ctx.match[1]);
  if (!mayGroup(ctx.from.id, gid)) return ctx.answerCallbackQuery({ text: "⛔ Ruxsat yo'q", show_alert: true });
  await ctx.answerCallbackQuery();
  const list = db.materials.filter((m) => m.group === gid).slice(-20);
  if (!list.length) return ctx.reply("Materiallar yo'q.");
  const kb = new InlineKeyboard();
  list.forEach((m) => kb.text(`🗑 ${m.title}`.slice(0, 55), `x:mdd:${m.id}`).row());
  return ctx.reply("O'chirish uchun bosing:", { reply_markup: kb });
});
bot.callbackQuery(/^x:mdd:(\d+)$/, async (ctx) => {
  const m = db.materials.find((x) => x.id === Number(ctx.match[1]));
  if (!m || !isStaff(ctx.from.id) || !mayGroup(ctx.from.id, m.group)) return ctx.answerCallbackQuery({ text: "⛔ Ruxsat yo'q", show_alert: true });
  db.materials = db.materials.filter((x) => x.id !== m.id);
  save();
  await ctx.answerCallbackQuery({ text: "O'chirildi" });
  return ctx.editMessageText(`🗑 O'chirildi: ${esc(m.title)}`, html).catch(() => {});
});

// Zaxira
async function sendBackup(ids, note) {
  save();
  const buf = Buffer.from(JSON.stringify(db));
  for (const id of ids)
    await bot.api
      .sendDocument(id, new InputFile(buf, `zaxira-${ymd(tNow())}.json`), {
        caption: `💾 ${note}\n⚠️ Faylda talabalar ma'lumoti bor, boshqaga bermang.`,
      })
      .catch((e) => console.error("Zaxira yuborilmadi:", e.message));
}
bot.callbackQuery("x:bk", async (ctx) => {
  if (!isAdmin(ctx.from.id)) return ctx.answerCallbackQuery({ text: "⛔ Faqat adminlar uchun", show_alert: true });
  await ctx.answerCallbackQuery();
  return sendBackup([ctx.from.id], "Zaxira nusxa");
});
bot.callbackQuery("x:rs", async (ctx) => {
  if (!isAdmin(ctx.from.id)) return ctx.answerCallbackQuery({ text: "⛔ Faqat adminlar uchun", show_alert: true });
  await ctx.answerCallbackQuery();
  xflow.set(ctx.from.id, { type: "restore", step: "file" });
  return ctx.reply("♻️ <b>Tiklash</b>\nZaxira <code>.json</code> faylini shu yerga yuboring.\n⚠️ Hozirgi barcha ma'lumot almashtiriladi.", { ...html, reply_markup: xCancelKb() });
});
bot.callbackQuery("x:rsok", async (ctx) => {
  const f = xflow.get(ctx.from.id);
  if (!isAdmin(ctx.from.id) || f?.type !== "restore" || !f.data) return ctx.answerCallbackQuery({ text: "Fayl yo'q, qaytadan boshlang", show_alert: true });
  await sendBackup([ctx.from.id], "Tiklashdan oldingi holat");
  db = { ...emptyDb(), ...f.data };
  save();
  xflow.delete(ctx.from.id);
  await ctx.answerCallbackQuery({ text: "Tiklandi" });
  return ctx.editMessageText("✅ Ma'lumotlar tiklandi. Oldingi holat ham fayl qilib yuborildi.").catch(() => {});
});

// Matn va fayl qabul qilish
function parseBday(t) {
  const m = t.match(/^(\d{1,2})[.\-/](\d{1,2})(?:[.\-/]\d{2,4})?$/);
  if (!m) return null;
  const d = Number(m[1]), mo = Number(m[2]);
  if (mo < 1 || mo > 12 || d < 1 || d > new Date(2024, mo, 0).getDate()) return null;
  return `${pad(mo)}-${pad(d)}`;
}
async function handleXText(ctx) {
  const uid = ctx.from.id;
  const f = xflow.get(uid);
  if (!f || ctx.chat.type !== "private") return false;
  const text = ctx.message.text.trim();
  if (f.type === "bday") {
    const b = parseBday(text);
    if (!b) return ctx.reply("Format: <code>15.03</code> (kun.oy). Qayta yozing:", html);
    xflow.delete(uid);
    const u = db.users[uid] ?? upsertUser(ctx);
    u.bday = b;
    save();
    return ctx.reply(`🎂 Saqlandi: ${b.slice(3)}.${b.slice(0, 2)}`);
  }
  if (!isStaff(uid)) return false;
  if (f.type === "poll" && f.step === "q") {
    f.data.q = text.slice(0, 200);
    f.step = "opts";
    return ctx.reply("Variantlarni har birini yangi qatorga yozing (2 tadan 6 tagacha).\nMasalan:\n<code>Kelaman\nKelmayman</code>", { ...html, reply_markup: xCancelKb() });
  }
  if (f.type === "poll" && f.step === "opts") {
    const opts = text.split("\n").map((s) => s.trim()).filter(Boolean).slice(0, 6);
    if (opts.length < 2) return ctx.reply("Kamida 2 ta variant kerak, har biri yangi qatorda.");
    xflow.delete(uid);
    return launchPoll(ctx, f, opts);
  }
  if (f.type === "members") {
    xflow.delete(uid);
    const r = addMembers(f.data.gid, ctx.message.text);
    if (!r.added) return ctx.reply("Hech narsa qo'shilmadi. Ismlarni har birini yangi qatorda yozing.");
    return ctx.reply(
      `✅ Qo'shildi: <b>${r.added}</b> ta (HEMIS bilan bog'langan: ${r.linked})\nJami guruhda: <b>${groupRoll(f.data.gid).length}</b>` +
        (r.unmatched.length ? `\n\nHEMIS ro'yxatida topilmaganlar (ism shu holicha saqlandi):\n` + r.unmatched.slice(0, 10).map(esc).join("\n") : ""),
      html
    );
  }
  if (f.type === "mat" && f.step === "title") {
    f.data.title = text.slice(0, 120);
    f.step = "file";
    return ctx.reply("Endi faylni yuboring (PDF, Word, taqdimot...).", { reply_markup: xCancelKb() });
  }
  return false;
}
async function handleXDoc(ctx) {
  const uid = ctx.from.id;
  const f = xflow.get(uid);
  if (!f || f.step !== "file" || !isStaff(uid)) return false;
  const doc = ctx.message.document;
  if (f.type === "mat") {
    xflow.delete(uid);
    const m = { id: nextId(), group: f.data.gid, title: f.data.title, fileId: doc.file_id, fileName: doc.file_name || "", at: Date.now(), by: uid };
    db.materials.push(m);
    save();
    await ctx.reply(`✅ Saqlandi: ${m.title}`);
    await notifyGroup(m.group, `📚 <b>Yangi material:</b> ${esc(m.title)}\nOlish: 📚 Materiallar`);
    return true;
  }
  if (f.type === "restore" && isAdmin(uid)) {
    if ((doc.file_size || 0) > 20_000_000) return ctx.reply("❌ Fayl juda katta.").then(() => true);
    try {
      const file = await ctx.getFile();
      const res = await fetch(`https://api.telegram.org/file/bot${TOKEN}/${file.file_path}`);
      const p = JSON.parse(Buffer.from(await res.arrayBuffer()).toString("utf8"));
      if (!p || typeof p !== "object" || !p.users || !Array.isArray(p.groups)) throw new Error("format");
      f.data = p;
      await ctx.reply(
        `Fayl o'qildi: foydalanuvchi ${Object.keys(p.users).length}, guruh ${p.groups.length}, dars ${(p.lessons || []).length}.\nHozirgi ma'lumot shu bilan almashtirilsinmi?`,
        { reply_markup: new InlineKeyboard().text("✅ Ha, tiklash", "x:rsok").text("✖️ Yo'q", "x:cancel") }
      );
    } catch {
      await ctx.reply("❌ Bu zaxira fayli emas. To'g'ri .json faylini yuboring.");
    }
    return true;
  }
  return false;
}
async function sendBirthdays(now) {
  const today = ymd(now);
  const md = today.slice(5);
  for (const u of Object.values(db.users)) {
    if (u.bday !== md || u.blocked || !once(`B:${u.id}:${today}`)) continue;
    await safeSend(u.id, `🎉 <b>Tug'ilgan kuningiz muborak, ${esc(u.name || "")}!</b>\nSizga baxt, omad va ilm yo'lida muvaffaqiyat tilaymiz 🎂`);
    if (u.group) for (const c of chatsOf(u.group)) await safeSend(c.id, `🎂 Bugun <b>${esc(u.name)}</b>ning tug'ilgan kuni! Tabriklaymiz 🎉`);
  }
}

// Admin yozgan matnlar — joriy bosqichga qarab
bot.on("message:text", async (ctx) => {
  const uid = ctx.from.id;
  if ((await handleMsgText(ctx)) !== false) return;
  if (aiMode.has(uid) && ctx.chat.type === "private") {
    if (!aiEnabled()) {
      aiMode.delete(uid);
      return ctx.reply("🤖 AI yordamchi hozircha o'chiq.");
    }
    if (!aiAllowed(uid)) return ctx.reply(`Bugungi limit (${AI_DAILY_LIMIT} ta savol) tugadi. Ertaga yana urinib ko'ring.`);
    const q = ctx.message.text.trim().slice(0, 1500);
    await ctx.replyWithChatAction("typing").catch(() => {});
    try {
      const answer = await askAI(uid, q);
      aiCount(uid);
      for (let i = 0; i < answer.length; i += 4000) await ctx.reply(answer.slice(i, i + 4000), { reply_markup: aiStopKb() });
    } catch (e) {
      console.error("AI xatosi:", e.message);
      await ctx.reply("😕 AI hozir javob bera olmadi. Birozdan keyin qayta urinib ko'ring.");
    }
    return;
  }
  if (sflow.has(uid)) {
    sflow.delete(uid);
    const q = ctx.message.text.trim();
    const found = findStudents(q);
    if (!found) return ctx.reply("Ism va familiyani to'liq yozing (kamida 2 ta so'z). Qayta urinish: 🆔 HEMIS ID");
    const u = db.users[uid] ?? upsertUser(ctx);
    const req = {
      id: nextId(), userId: uid, query: q, status: "pending", at: Date.now(),
      userName: `${u.name}${u.username ? " @" + u.username : ""}`,
    };
    db.requests.push(req);
    save();
    await ctx.reply("✅ So'rov adminga yuborildi. Tasdiqlansa, HEMIS ID shu yerga keladi.");
    const kb = new InlineKeyboard();
    found.forEach((r) => kb.text(`${r.sentTo && r.sentTo !== uid ? "⚠️ " : ""}${r.name}`.slice(0, 60), `h:ok:${req.id}:${r.hemis}`).row());
    kb.text("❌ Rad etish", `h:no:${req.id}`);
    const msg =
      `🆔 <b>HEMIS ID so'rovi</b>\n\n👤 ${esc(req.userName)}\n✍️ Yozgani: <b>${esc(q)}</b>\n\n` +
      (found.length ? "Kim ekanini tanlang (⚠️ — ID avval boshqa akkauntga yuborilgan):" : "Ro'yxatdan topilmadi.");
    for (const id of allAdminIds()) await bot.api.sendMessage(id, msg, { ...html, reply_markup: kb }).catch(() => {});
    return;
  }
  const f = flow.get(uid);
  if (!f || !isStaff(uid)) return;
  const text = ctx.message.text.trim();
  const optional = (v) => (v === "-" ? "" : v);
  const d = f.data;
  const next = (step, prompt) => {
    f.step = step;
    return ctx.reply(prompt, withCancel);
  };
  const done = (msg, kb = adminMenuKb(uid)) => {
    flow.delete(uid);
    return ctx.reply(msg, { ...html, reply_markup: kb });
  };
  const bad = (msg) => ctx.reply("❌ " + msg, withCancel);

  switch (`${f.type}:${f.step}`) {
    case "lesson:time": {
      const t = parseTime(text);
      if (!t) return bad("Vaqt noto'g'ri. Masalan: <code>09:00-10:20</code>");
      Object.assign(d, { label: t.label, start: t.start, min: t.min });
      return next("subject", "Fan nomini yozing:");
    }
    case "lesson:subject":
      d.subject = text;
      return next("room", "Xona raqami? (yo'q bo'lsa <code>-</code> yozing)");
    case "lesson:room":
      d.room = optional(text);
      return next("teacher", "O'qituvchi ismi? (yo'q bo'lsa <code>-</code> yozing)");
    case "lesson:teacher":
      d.teacher = optional(text);
      f.step = "week";
      return ctx.reply("Qaysi haftalarda o'tadi?", { reply_markup: weekButtons() });

    case "exam:date": {
      const date = parseDate(text);
      if (!date) return bad("Sana noto'g'ri. Masalan: <code>15.01.2027</code>");
      d.date = date;
      return next("time", "Imtihon vaqti? Masalan: <code>10:00</code>");
    }
    case "exam:time": {
      const t = parseTime(text);
      if (!t) return bad("Vaqt noto'g'ri. Masalan: <code>10:00</code>");
      d.time = t.start;
      return next("subject", "Fan nomini yozing:");
    }
    case "exam:subject":
      d.subject = text;
      return next("room", "Xona raqami? (yo'q bo'lsa <code>-</code> yozing)");
    case "exam:room": {
      const e = { id: nextId(), group: d.group, date: d.date, time: d.time, subject: d.subject, room: optional(text), kind: "" };
      db.exams.push(e);
      save();
            return done(`✅ Imtihon qo'shildi:\n${showDate(e.date)} ${e.time} — ${esc(e.subject)}`);
    }

    case "session:from": {
      const date = parseDate(text);
      if (!date) return bad("Sana noto'g'ri. Masalan: <code>12.01.2027</code>");
      d.from = date;
      return next("to", "Sessiya tugash sanasini yozing.\nMasalan: <code>31.01.2027</code>");
    }
    case "session:to": {
      const date = parseDate(text);
      if (!date || date < d.from) return bad("Sana noto'g'ri yoki boshlanishdan oldin.");
      db.sessions[d.group] = { from: d.from, to: date };
      save();
      return done(`✅ Sessiya: ${showDate(d.from)} — ${showDate(date)} (${esc(groupName(d.group))})`);
    }

    case "bc:text": {
      const users = d.group === "all" ? Object.values(db.users).filter((u) => !u.blocked) : groupUsers(Number(d.group));
      let sent = 0;
      for (const u of users) if (await safeSend(u.id, `📢 <b>E'lon</b>\n\n${esc(text)}`)) sent++;
      const chats = d.group === "all" ? db.chats : chatsOf(Number(d.group));
      for (const c of chats) await safeSend(c.id, `📢 <b>E'lon</b>\n\n${esc(text)}`);
      return done(`✅ Yuborildi: ${sent}/${users.length}` + (chats.length ? ` (+ ${chats.length} ta guruh chati)` : ""));
    }

    case "hedit:name":
    case "hedit:from":
    case "hedit:to": {
      const h = db.holidays.find((x) => x.id === d.id);
      if (!h) return done("Dam olish kuni topilmadi.");
      if (f.step === "name") h.name = text;
      else {
        const date = text === "-" && f.step === "to" ? h.from : parseDate(text);
        if (!date) return bad("Sana noto'g'ri. Masalan: <code>21.03.2027</code>");
        if (f.step === "from") {
          if (date > h.to) h.to = date;
          h.from = date;
        } else {
          if (date < h.from) return bad("Tugash sanasi boshlanishdan oldin bo'lmasin.");
          h.to = date;
        }
      }
      for (const k of Object.keys(db.sent)) if (k.startsWith(`H:${h.id}:`) || k.startsWith(`HC:${h.id}:`)) delete db.sent[k]; // eslatma qayta yuborilsin
      save();
      return done(`✅ Yangilandi:\n${showDate(h.from)}${h.to !== h.from ? " — " + showDate(h.to) : ""} ${esc(h.name)}`);
    }
    case "holiday:name":
      d.name = text;
      return next("from", "Boshlanish sanasi? Masalan: <code>21.03.2027</code>");
    case "holiday:from": {
      const date = parseDate(text);
      if (!date) return bad("Sana noto'g'ri. Masalan: <code>21.03.2027</code>");
      d.from = date;
      return next("to", "Tugash sanasi? Bir kunlik bo'lsa <code>-</code> yozing.");
    }
    case "holiday:to": {
      const to = text === "-" ? d.from : parseDate(text);
      if (!to || to < d.from) return bad("Sana noto'g'ri yoki boshlanishdan oldin.");
      db.holidays.push({ id: nextId(), from: d.from, to, name: d.name });
      save();
      return done(`✅ Dam olish kuni qo'shildi:\n${showDate(d.from)}${to !== d.from ? " — " + showDate(to) : ""} ${esc(d.name)}`);
    }

    case "task:subject":
      d.subject = text;
      return next("text", "Topshiriq matnini yozing:");
    case "task:text":
      d.text = text;
      return next("due", "Topshirish muddati? Masalan: <code>25.12.2026</code>");
    case "task:due": {
      const due = parseDate(text);
      if (!due) return bad("Sana noto'g'ri. Masalan: <code>25.12.2026</code>");
      const t = { id: nextId(), group: d.group, subject: d.subject, text: d.text, due };
      db.tasks.push(t);
      save();
      await notifyGroup(t.group, `📌 <b>Yangi topshiriq</b>\n\n${taskLine(t)}`);
      return done(`✅ Topshiriq qo'shildi va guruhga xabar yuborildi:\n${esc(t.subject)} — ${showDate(due)}`);
    }

    case "chgtime:time": {
      const l = db.lessons.find((x) => x.id === d.lid);
      if (!l || !mayGroup(uid, l.group)) return done("Dars topilmadi.");
      const t = parseTime(text);
      if (!t) return bad("Vaqt noto'g'ri. Masalan: <code>10:30-11:50</code>");
      const old = l.label;
      Object.assign(l, { label: t.label, start: t.start, min: t.min });
      save();
      await notifyGroup(l.group, `🕒 <b>Dars vaqti o'zgardi</b>\n\n${DAYS[l.day]}: ${esc(l.subject)}\n<s>${esc(old)}</s> → <b>${esc(l.label)}</b>`);
      return done(`✅ Vaqt o'zgardi va guruhga xabar yuborildi: ${esc(l.subject)} ${esc(l.label)}`);
    }
    case "chgroom:room": {
      const l = db.lessons.find((x) => x.id === d.lid);
      if (!l || !mayGroup(uid, l.group)) return done("Dars topilmadi.");
      const old = l.room || "—";
      l.room = optional(text);
      save();
      await notifyGroup(l.group, `🚪 <b>Dars xonasi o'zgardi</b>\n\n${DAYS[l.day]} ${esc(l.label)} — ${esc(l.subject)}\n<s>${esc(old)}</s> → <b>${esc(l.room || "—")}</b>`);
      return done(`✅ Xona o'zgardi va guruhga xabar yuborildi: ${esc(l.subject)} → ${esc(l.room || "—")}`);
    }

    case "leader:id": {
      const id = Number(text);
      if (!id) return bad("ID faqat raqamlardan iborat bo'lishi kerak.");
      db.leaders[id] = d.group;
      save();
      await safeSend(id, `👑 Siz <b>${esc(groupName(d.group))}</b> guruhi sardori etib tayinlandingiz.\nJadvalni boshqarish uchun /admin ni bosing.`);
      return done(`✅ Sardor tayinlandi: ${id} → ${esc(groupName(d.group))}`);
    }

    case "weekref:date": {
      const date = parseDate(text);
      if (!date) return bad("Sana noto'g'ri. Masalan: <code>08.02.2027</code>");
      db.weekRef = date;
      save();
      return done(`✅ 1-hafta: ${showDate(date)}. Hozir ${weekNo(tNow())}-hafta (${weekName(weekKind(tNow()))}).`);
    }

    case "emoji:msg": {
      const orig = ctx.message.text;
      const ents = (ctx.message.entities || []).filter((e) => e.type === "custom_emoji").sort((x, y) => x.offset - y.offset);
      if (!ents.length) return bad("Xabarda premium emoji topilmadi. Oddiy emoji va yoniga premium emojini yozing.");
      let prev = 0;
      const lines = [];
      for (const e of ents) {
        const target = orig.slice(prev, e.offset).replace(/\s+/g, "");
        prev = e.offset + e.length;
        if (!target) {
          lines.push(`ID: <code>${esc(e.custom_emoji_id)}</code> (almashtiriladigan emoji yozilmagan)`);
          continue;
        }
        db.emoji[target] = e.custom_emoji_id;
        lines.push(`${esc(target)} → <code>${esc(e.custom_emoji_id)}</code>`);
      }
      save();
      return done("✅ Saqlandi:\n" + lines.join("\n") + "\n\nEndi xabarlarda shu emojilar premium bo'lib chiqadi.");
    }

    case "group:name":
      if (findGroup(text)) return bad("Bu guruh allaqachon bor. Boshqa nom yozing.");
      db.groups.push({ id: nextId(), name: text });
      save();
      return done(`✅ Guruh qo'shildi: <b>${esc(text)}</b>`);

    case "admin:id": {
      const id = Number(text);
      if (!id) return bad("ID faqat raqamlardan iborat bo'lishi kerak.");
      if (!db.admins.includes(id)) db.admins.push(id);
      save();
      return done("✅ Admin qo'shildi.");
    }
  }
});

// ───────────────────────── Eslatmalar ─────────────────────────
async function sendReport(now) {
  const today = ymd(now);
  const users = Object.values(db.users);
  const active = users.filter((u) => !u.blocked);
  const tomorrow = addDays(now, 1);
  const tIso = ymd(tomorrow);
  const tom = holidayOn(tIso)
    ? "dam olish kuni"
    : db.groups
        .map((g) => `${esc(g.name)} — ${lessonsOf(g.id, dow(tomorrow), tomorrow).filter((l) => !cancelledOn(l, tIso)).length}`)
        .join(", ") || "—";
  const near = (date, n) => {
    const x = daysBetween(today, date);
    return x >= 0 && x <= n;
  };
  const text =
    `📋 <b>Kunlik hisobot — ${showDate(today)}</b>\n\n` +
    `👥 Foydalanuvchilar: ${users.length} (bugun +${users.filter((u) => Date.now() - u.createdAt < 86400e3).length})\n` +
    `🚫 Botni bloklagan: ${users.length - active.length}\n🔕 Eslatmani o'chirgan: ${active.filter((u) => !u.remind).length}\n` +
    `🆔 Kutayotgan HEMIS so'rovlari: ${db.requests.filter((r) => r.status === "pending").length}\n\n` +
    `📚 Ertangi darslar: ${tom}\n📝 3 kun ichidagi imtihonlar: ${db.exams.filter((e) => near(e.date, 3)).length}\n` +
    `📌 2 kun ichidagi topshiriq muddatlari: ${db.tasks.filter((t) => near(t.due, 2)).length}`;
  for (const id of allAdminIds()) await safeSend(id, text);
}
async function safeSend(chatId, text) {
  try {
    await bot.api.sendMessage(chatId, text, html);
    return true;
  } catch (e) {
    if (e.error_code === 403 && db.users[chatId]) {
      db.users[chatId].blocked = true; // bot bloklangan
      save();
    } else if (db.chats.some((c) => c.id === chatId) && (e.error_code === 403 || /chat not found/i.test(e.description || ""))) {
      db.chats = db.chats.filter((c) => c.id !== chatId); // bot guruhdan chiqarilgan
      save();
    } else console.error("Yuborib bo'lmadi:", chatId, e.description || e.message);
    return false;
  }
}
/** Bir marta yuborish uchun kalit */
function once(key) {
  if (db.sent[key]) return false;
  db.sent[key] = Date.now();
  save();
  return true;
}
function cleanupSent() {
  const limit = Date.now() - 45 * 86400e3;
  for (const k of Object.keys(db.sent)) if (db.sent[k] < limit) delete db.sent[k];
  save();
}

async function tick() {
  const now = tNow();
  const today = ymd(now);
  const nowMin = minutesOf(now);
  const d = dow(now);

  // 0) Kunlik hisobot (21:00 dan keyin, bir marta)
  if (db.settings?.dailyReport !== false && nowMin >= 1260 && nowMin < 1380 && once(`R:${today}`)) await sendReport(now);

  // 0b) Tug'ilgan kun tabrigi (08:00 dan keyin) va kunlik zaxira (03:00 dan keyin)
  if (nowMin >= 480 && nowMin < 720) await sendBirthdays(now);
  if (nowMin >= 180 && nowMin < 300 && once(`BK:${today}`)) await sendBackup(allAdminIds(), "Kunlik zaxira nusxa");

  // 1) Ertalabki jadval (07:00 dan keyin, 10:00 gacha)
  const onHoliday = !!holidayOn(today);
  if (nowMin >= 420 && nowMin < 600 && !onHoliday) {
    for (const g of db.groups) {
      const list = lessonsOf(g.id, d, now);
      if (!list.length) continue;
      for (const u of groupUsers(g.id).filter((x) => x.remind)) {
        if (once(`D:${u.id}:${today}`)) await safeSend(u.id, "☀️ <b>Xayrli tong!</b>\n\n" + dayText(g.id, now));
      }
      for (const c of chatsOf(g.id)) {
        if (once(`SY:${c.id}:${today}`)) await syncChatMembers(c);
        if (once(`DC:${c.id}:${today}`)) await safeSend(c.id, "☀️ <b>Bugun darslar bor!</b>\n\n" + dayText(g.id, now));
      }
    }
  }

  // 2) Dars boshlanishidan oldin
  for (const l of db.lessons) {
    if (l.day !== d || onHoliday || !weekOk(l, now) || cancelledOn(l, today)) continue;
    const diff = l.min - nowMin;
    if (diff > 0 && diff <= LESSON_REMIND_MIN) {
      for (const u of groupUsers(l.group).filter((x) => x.remind)) {
        if (once(`L:${l.id}:${u.id}:${today}`))
          await safeSend(u.id, `⏰ <b>${diff} daqiqadan so'ng dars</b>\n\n${lessonLine(l)}`);
      }
      for (const c of chatsOf(l.group)) {
        if (once(`LC:${l.id}:${c.id}:${today}`)) {
          await safeSend(c.id, `⏰ <b>${diff} daqiqadan so'ng dars</b>\n\n${lessonLine(l)}`);
          if (c.tagAll) await tagMembers(c);
        }
      }
    }
  }

  // 3) Imtihonlar: 3 kun, 1 kun oldin va imtihon kuni (09:00 da)
  if (nowMin >= 540) {
    for (const e of db.exams) {
      const left = daysBetween(today, e.date);
      if (![3, 1, 0].includes(left)) continue;
      if (left === 0 && parseTime(e.time).min < nowMin) continue; // vaqti o'tib ketgan
      const when = left === 0 ? "BUGUN" : left === 1 ? "ERTAGA" : "3 kundan so'ng";
      for (const u of groupUsers(e.group).filter((x) => x.remind)) {
        if (once(`E:${e.id}:${u.id}:${left}`))
          await safeSend(u.id, `📝 <b>Imtihon eslatmasi — ${when}</b>\n\n${examLine(e)}`);
      }
      for (const c of chatsOf(e.group)) {
        if (once(`EC:${e.id}:${c.id}:${left}`)) await safeSend(c.id, `📝 <b>Imtihon eslatmasi — ${when}</b>\n\n${examLine(e)}`);
      }
    }

    // 3b) Dam olish kuni: 1 kun oldin va birinchi kuni
    for (const h of db.holidays) {
      const left = daysBetween(today, h.from);
      if (![1, 0].includes(left)) continue;
      const msg = left === 0 ? "BUGUN" : "ERTAGA";
      for (const u of Object.values(db.users).filter((x) => x.remind && !x.blocked)) {
        if (once(`H:${h.id}:${u.id}:${left}`)) await safeSend(u.id, `🏖 <b>Dam olish kuni — ${msg}</b>\n\n${holLine(h)}`);
      }
      for (const c of db.chats) {
        if (once(`HC:${h.id}:${c.id}:${left}`)) await safeSend(c.id, `🏖 <b>Dam olish kuni — ${msg}</b>\n\n${holLine(h)}`);
      }
    }

    // 3c) Topshiriq muddati: 1 kun oldin va muddat kuni
    for (const t of db.tasks) {
      const left = daysBetween(today, t.due);
      if (![1, 0].includes(left)) continue;
      const msg = `📌 <b>Topshiriq muddati — ${left === 0 ? "BUGUN" : "ERTAGA"}</b>\n\n${taskLine(t)}`;
      for (const u of groupUsers(t.group).filter((x) => x.remind)) {
        if (once(`T:${t.id}:${u.id}:${left}`)) await safeSend(u.id, msg);
      }
      for (const c of chatsOf(t.group)) {
        if (once(`TC:${t.id}:${c.id}:${left}`)) await safeSend(c.id, msg);
      }
    }

    // 4) Sessiya boshlanishi: 7 kun, 1 kun oldin va birinchi kuni
    for (const [gid, s] of Object.entries(db.sessions)) {
      const left = daysBetween(today, s.from);
      if (![7, 1, 0].includes(left)) continue;
      for (const u of groupUsers(Number(gid)).filter((x) => x.remind)) {
        if (once(`S:${gid}:${u.id}:${left}`))
          await safeSend(u.id, "🎓 <b>Sessiya yaqinlashmoqda!</b>\n\n" + sessionText(Number(gid)));
      }
      for (const c of chatsOf(Number(gid))) {
        if (once(`SC:${gid}:${c.id}:${left}`)) await safeSend(c.id, "🎓 <b>Sessiya yaqinlashmoqda!</b>\n\n" + sessionText(Number(gid)));
      }
    }
  }
}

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

web = startWeb({ db, save, nextId, isAdmin, mayGroup, parseTime, parseDate, parseDay, notifyGroup, esc, DAYS, showDate, tNow, weekKind, weekName, groupName });
bot.catch((err) => console.error("Bot xatosi:", err.error?.description || err.message));
process.once("SIGINT", () => { save(); bot.stop(); });
process.once("SIGTERM", () => { save(); bot.stop(); });

await bot.api.setMyCommands([
  { command: "start", description: "Boshlash / guruhni tanlash" },
  { command: "bugun", description: "Bugungi darslar" },
  { command: "ertaga", description: "Ertangi darslar" },
  { command: "hafta", description: "Haftalik jadval" },
  { command: "imtihon", description: "Imtihonlar jadvali" },
  { command: "sessiya", description: "Sessiya sanalari" },
  { command: "profil", description: "Mening profilim" },
  { command: "yozish", description: "Adminga xabar yozish" },
]);
console.log("Bot ishga tushdi ✅");
bot.start({ allowed_updates: ["message", "callback_query", "chat_member", "my_chat_member"] });
