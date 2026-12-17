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
const TZ_OFFSET_H = 5; // Asia/Tashkent (UTC+5)
const DAYS = ["", "Dushanba", "Seshanba", "Chorshanba", "Payshanba", "Juma", "Shanba", "Yakshanba"];

// ───────────────────────── Ma'lumotlar bazasi (JSON) ─────────────────────────
const DB_DIR = path.resolve("data");
const DB_FILE = path.join(DB_DIR, "db.json");
fs.mkdirSync(DB_DIR, { recursive: true });

const emptyDb = () => ({ seq: 0, users: {}, admins: [], groups: [], lessons: [], exams: [], sessions: {}, sent: {} });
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
const groupUsers = (gid) => Object.values(db.users).filter((u) => u.group === gid && !u.blocked);

// ───────────────────────── Matn tuzuvchilar ─────────────────────────
const lessonLine = (l, i) =>
  `${i != null ? i + ". " : ""}<b>${esc(l.label)}</b> — ${esc(l.subject)}` +
  (l.room ? `, ${esc(l.room)}` : "") +
  (l.teacher ? `\n    👤 ${esc(l.teacher)}` : "");

const lessonsOf = (gid, d) =>
  db.lessons.filter((l) => l.group === gid && l.day === d).sort((a, b) => a.min - b.min);

function dayText(gid, date) {
  const d = dow(date);
  const list = lessonsOf(gid, d);
  const head = `📅 <b>${DAYS[d]}, ${showDate(ymd(date))}</b>\n\n`;
  if (!list.length) return head + "Dars yo'q 🎉";
  return head + list.map((l, i) => lessonLine(l, i + 1)).join("\n");
}
function weekText(gid) {
  let out = `🗓 <b>Haftalik dars jadvali</b> (${esc(groupName(gid))})\n`;
  for (let d = 1; d <= 6; d++) {
    const list = lessonsOf(gid, d);
    out += `\n<b>${DAYS[d]}</b>\n`;
    out += list.length ? list.map((l) => lessonLine(l)).join("\n") + "\n" : "— dars yo'q\n";
  }
  return out;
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

// ───────────────────────── Bot ─────────────────────────
const bot = new Bot(TOKEN);

const studentMenu = new Keyboard()
  .text("📅 Bugun").text("📆 Ertaga").text("🗓 Hafta").row()
  .text("📝 Imtihonlar").text("🎓 Sessiya").text("⚙️ Sozlamalar")
  .resized();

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
function groupPicker(prefix = "g") {
  const kb = new InlineKeyboard();
  db.groups.forEach((g) => kb.text(g.name, `${prefix}:${g.id}`).row());
  return kb;
}
async function askGroup(ctx) {
  if (!db.groups.length) {
    return ctx.reply("Hozircha guruhlar yo'q. Admin guruh qo'shgandan so'ng qayta /start bosing.");
  }
  return ctx.reply("Guruhingizni tanlang:", { reply_markup: groupPicker() });
}

bot.command("start", async (ctx) => {
  const u = upsertUser(ctx);
  await ctx.reply(
    `Assalomu alaykum, <b>${esc(ctx.from.first_name)}</b>!\nMen dars jadvali, imtihon va sessiya eslatmalari botiman.` +
      (isAdmin(ctx.from.id) ? "\n\n🔧 Siz adminsiz: /admin" : ""),
    { parse_mode: "HTML", reply_markup: studentMenu }
  );
  if (!u.group) await askGroup(ctx);
});

bot.callbackQuery(/^g:(\d+)$/, async (ctx) => {
  const u = upsertUser(ctx);
  const g = db.groups.find((x) => x.id === Number(ctx.match[1]));
  if (!g) return ctx.answerCallbackQuery({ text: "Guruh topilmadi" });
  u.group = g.id;
  save();
  await ctx.answerCallbackQuery({ text: "Saqlandi ✅" });
  await ctx.editMessageText(`✅ Guruh: <b>${esc(g.name)}</b>`, { parse_mode: "HTML" });
});

// Foydalanuvchi guruhini talab qiluvchi middleware
async function withGroup(ctx, fn) {
  const u = db.users[ctx.from.id] ?? upsertUser(ctx);
  if (!u.group) return askGroup(ctx);
  return fn(u);
}
const html = { parse_mode: "HTML" };

bot.hears("📅 Bugun", (ctx) => withGroup(ctx, (u) => ctx.reply(dayText(u.group, tNow()), html)));
bot.hears("📆 Ertaga", (ctx) => withGroup(ctx, (u) => ctx.reply(dayText(u.group, addDays(tNow(), 1)), html)));
bot.hears("🗓 Hafta", (ctx) => withGroup(ctx, (u) => ctx.reply(weekText(u.group), html)));
bot.hears("📝 Imtihonlar", (ctx) => withGroup(ctx, (u) => ctx.reply(examsText(u.group), html)));
bot.hears("🎓 Sessiya", (ctx) => withGroup(ctx, (u) => ctx.reply(sessionText(u.group), html)));
bot.command("bugun", (ctx) => withGroup(ctx, (u) => ctx.reply(dayText(u.group, tNow()), html)));
bot.command("ertaga", (ctx) => withGroup(ctx, (u) => ctx.reply(dayText(u.group, addDays(tNow(), 1)), html)));
bot.command("hafta", (ctx) => withGroup(ctx, (u) => ctx.reply(weekText(u.group), html)));
bot.command("imtihon", (ctx) => withGroup(ctx, (u) => ctx.reply(examsText(u.group), html)));
bot.command("sessiya", (ctx) => withGroup(ctx, (u) => ctx.reply(sessionText(u.group), html)));

function settingsView(u) {
  const kb = new InlineKeyboard()
    .text(u.remind ? "🔔 Eslatmalar: YOQILGAN" : "🔕 Eslatmalar: O'CHIRILGAN", "s:toggle")
    .row()
    .text("🔁 Guruhni o'zgartirish", "s:group");
  return {
    text: `⚙️ <b>Sozlamalar</b>\nGuruh: <b>${esc(groupName(u.group))}</b>`,
    kb,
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

// ───────────────────────── Admin ─────────────────────────
const adminOnly = async (ctx, next) => {
  if (!isAdmin(ctx.from?.id)) return ctx.reply("⛔ Bu buyruq faqat adminlar uchun.");
  return next();
};
const adminCmd = (name, handler) => bot.command(name, adminOnly, handler);
const args = (ctx) => String(ctx.match || "").split("|").map((s) => s.trim());
const ok = (ctx, text) => ctx.reply(text, html);

adminCmd("admin", (ctx) =>
  ok(
    ctx,
    `🔧 <b>Admin buyruqlari</b>

/addgroup Nomi
/groups — guruhlar ro'yxati

/addlesson Guruh | Kun | 09:00-10:20 | Fan | Xona | O'qituvchi
  <i>Kun: 1-7 yoki dush, sesh, chor, pay, jum, shan</i>
/lessons Guruh — darslar (ID bilan)
/dellesson ID

/addexam Guruh | 15.01.2027 | 10:00 | Fan | Xona | Turi
  <i>Xona va Turi (imtihon/yakuniy...) ixtiyoriy</i>
/exams Guruh
/delexam ID

/session Guruh | 12.01.2027 | 31.01.2027
/broadcast Guruh | Matn   (Guruh o'rniga * — hammaga)
/stats
/addadmin Telegram_ID
/deladmin Telegram_ID`
  )
);

adminCmd("addgroup", (ctx) => {
  const name = String(ctx.match || "").trim();
  if (!name) return ok(ctx, "Foydalanish: /addgroup Marketing 26-03");
  if (findGroup(name)) return ok(ctx, "Bu guruh allaqachon bor.");
  db.groups.push({ id: nextId(), name });
  save();
  return ok(ctx, `✅ Guruh qo'shildi: <b>${esc(name)}</b>`);
});
adminCmd("groups", (ctx) =>
  ok(ctx, db.groups.length
    ? "<b>Guruhlar:</b>\n" + db.groups.map((g) => `• ${esc(g.name)} (${groupUsers(g.id).length} ta talaba)`).join("\n")
    : "Guruhlar yo'q.")
);

adminCmd("addlesson", (ctx) => {
  const [gn, dayS, timeS, subject, room, teacher] = args(ctx);
  const usage = "Foydalanish: /addlesson Guruh | Kun | 09:00-10:20 | Fan | Xona | O'qituvchi";
  const g = findGroup(gn || "");
  const day = parseDay(dayS || "");
  const t = parseTime(timeS || "");
  if (!g) return ok(ctx, "❌ Guruh topilmadi (/groups).\n" + usage);
  if (!day) return ok(ctx, "❌ Kun noto'g'ri.\n" + usage);
  if (!t) return ok(ctx, "❌ Vaqt noto'g'ri (masalan 09:00-10:20).\n" + usage);
  if (!subject) return ok(ctx, "❌ Fan nomi yo'q.\n" + usage);
  const l = { id: nextId(), group: g.id, day, label: t.label, start: t.start, min: t.min, subject, room: room || "", teacher: teacher || "" };
  db.lessons.push(l);
  save();
  return ok(ctx, `✅ Dars qo'shildi (ID ${l.id}): ${DAYS[day]} ${esc(l.label)} — ${esc(subject)}`);
});
adminCmd("lessons", (ctx) => {
  const g = findGroup(String(ctx.match || ""));
  if (!g) return ok(ctx, "Foydalanish: /lessons Guruh");
  const list = db.lessons.filter((l) => l.group === g.id).sort((a, b) => a.day - b.day || a.min - b.min);
  return ok(ctx, list.length
    ? `<b>${esc(g.name)}</b>\n` + list.map((l) => `#${l.id} ${DAYS[l.day]} ${esc(l.label)} — ${esc(l.subject)}`).join("\n")
    : "Darslar yo'q.");
});
adminCmd("dellesson", (ctx) => {
  const id = Number(ctx.match);
  const n = db.lessons.length;
  db.lessons = db.lessons.filter((l) => l.id !== id);
  save();
  return ok(ctx, n !== db.lessons.length ? "🗑 O'chirildi." : "ID topilmadi.");
});

adminCmd("addexam", (ctx) => {
  const [gn, dateS, timeS, subject, room, kind] = args(ctx);
  const usage = "Foydalanish: /addexam Guruh | 15.01.2027 | 10:00 | Fan | Xona | Turi";
  const g = findGroup(gn || "");
  const date = parseDate(dateS || "");
  const t = parseTime(timeS || "");
  if (!g) return ok(ctx, "❌ Guruh topilmadi (/groups).\n" + usage);
  if (!date) return ok(ctx, "❌ Sana noto'g'ri.\n" + usage);
  if (!t) return ok(ctx, "❌ Vaqt noto'g'ri.\n" + usage);
  if (!subject) return ok(ctx, "❌ Fan nomi yo'q.\n" + usage);
  const e = { id: nextId(), group: g.id, date, time: t.start, subject, room: room || "", kind: kind || "" };
  db.exams.push(e);
  save();
  return ok(ctx, `✅ Imtihon qo'shildi (ID ${e.id}): ${showDate(date)} ${t.start} — ${esc(subject)}`);
});
adminCmd("exams", (ctx) => {
  const g = findGroup(String(ctx.match || ""));
  if (!g) return ok(ctx, "Foydalanish: /exams Guruh");
  const list = db.exams.filter((e) => e.group === g.id).sort((a, b) => a.date.localeCompare(b.date));
  return ok(ctx, list.length
    ? `<b>${esc(g.name)}</b>\n` + list.map((e) => `#${e.id} ${showDate(e.date)} ${e.time} — ${esc(e.subject)}`).join("\n")
    : "Imtihonlar yo'q.");
});
adminCmd("delexam", (ctx) => {
  const id = Number(ctx.match);
  const n = db.exams.length;
  db.exams = db.exams.filter((e) => e.id !== id);
  save();
  return ok(ctx, n !== db.exams.length ? "🗑 O'chirildi." : "ID topilmadi.");
});

adminCmd("session", (ctx) => {
  const [gn, a, b] = args(ctx);
  const g = findGroup(gn || "");
  const from = parseDate(a || "");
  const to = parseDate(b || "");
  if (!g || !from || !to || to < from) return ok(ctx, "Foydalanish: /session Guruh | 12.01.2027 | 31.01.2027");
  db.sessions[g.id] = { from, to };
  save();
  return ok(ctx, `✅ Sessiya: ${showDate(from)} — ${showDate(to)} (${esc(g.name)})`);
});

adminCmd("broadcast", async (ctx) => {
  const raw = String(ctx.match || "");
  const i = raw.indexOf("|");
  if (i < 0) return ok(ctx, "Foydalanish: /broadcast Guruh | Matn  (hammaga: * | Matn)");
  const gn = raw.slice(0, i).trim();
  const text = raw.slice(i + 1).trim();
  if (!text) return ok(ctx, "Matn bo'sh.");
  let users;
  if (gn === "*") users = Object.values(db.users).filter((u) => !u.blocked);
  else {
    const g = findGroup(gn);
    if (!g) return ok(ctx, "❌ Guruh topilmadi.");
    users = groupUsers(g.id);
  }
  let sent = 0;
  for (const u of users) if (await safeSend(u.id, `📢 <b>E'lon</b>\n\n${esc(text)}`)) sent++;
  return ok(ctx, `✅ Yuborildi: ${sent}/${users.length}`);
});
adminCmd("stats", (ctx) => {
  const users = Object.values(db.users);
  return ok(ctx, `📊 Foydalanuvchilar: ${users.length}\nGuruhlar: ${db.groups.length}\nDarslar: ${db.lessons.length}\nImtihonlar: ${db.exams.length}`);
});
adminCmd("addadmin", (ctx) => {
  const id = Number(ctx.match);
  if (!id) return ok(ctx, "Foydalanish: /addadmin Telegram_ID");
  if (!db.admins.includes(id)) db.admins.push(id);
  save();
  return ok(ctx, "✅ Admin qo'shildi.");
});
adminCmd("deladmin", (ctx) => {
  const id = Number(ctx.match);
  db.admins = db.admins.filter((x) => x !== id);
  save();
  return ok(ctx, "🗑 Admin ro'yxatdan olib tashlandi.");
});

// ───────────────────────── Eslatmalar ─────────────────────────
async function safeSend(chatId, text) {
  try {
    await bot.api.sendMessage(chatId, text, html);
    return true;
  } catch (e) {
    if (e.error_code === 403 && db.users[chatId]) {
      db.users[chatId].blocked = true; // bot bloklangan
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

  // 1) Ertalabki jadval (07:00 dan keyin, 10:00 gacha)
  if (nowMin >= 420 && nowMin < 600) {
    for (const g of db.groups) {
      const list = lessonsOf(g.id, d);
      if (!list.length) continue;
      for (const u of groupUsers(g.id).filter((x) => x.remind)) {
        if (once(`D:${u.id}:${today}`)) await safeSend(u.id, "☀️ <b>Xayrli tong!</b>\n\n" + dayText(g.id, now));
      }
    }
  }

  // 2) Dars boshlanishidan oldin
  for (const l of db.lessons) {
    if (l.day !== d) continue;
    const diff = l.min - nowMin;
    if (diff > 0 && diff <= LESSON_REMIND_MIN) {
      for (const u of groupUsers(l.group).filter((x) => x.remind)) {
        if (once(`L:${l.id}:${u.id}:${today}`))
          await safeSend(u.id, `⏰ <b>${diff} daqiqadan so'ng dars</b>\n\n${lessonLine(l)}`);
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
    }

    // 4) Sessiya boshlanishi: 7 kun, 1 kun oldin va birinchi kuni
    for (const [gid, s] of Object.entries(db.sessions)) {
      const left = daysBetween(today, s.from);
      if (![7, 1, 0].includes(left)) continue;
      for (const u of groupUsers(Number(gid)).filter((x) => x.remind)) {
        if (once(`S:${gid}:${u.id}:${left}`))
          await safeSend(u.id, "🎓 <b>Sessiya yaqinlashmoqda!</b>\n\n" + sessionText(Number(gid)));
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
]);
console.log("Bot ishga tushdi ✅");
bot.start();
