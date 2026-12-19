// Profil kartochkasini PNG rasm qilib chizish (@napi-rs/canvas).
// Kutubxona yoki shrift topilmasa null qaytaradi — bot oddiy matn yuboradi.
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";

let lib = null;
let tried = false;
let family = "sans-serif";

async function load() {
  if (tried) return lib;
  tried = true;
  try {
    lib = await import("@napi-rs/canvas");
    const req = createRequire(import.meta.url);
    const cands = [];
    try {
      const dir = path.dirname(req.resolve("dejavu-fonts-ttf/package.json"));
      cands.push(path.join(dir, "ttf"), dir);
    } catch {}
    cands.push("/usr/share/fonts/truetype/dejavu", "/usr/share/fonts/dejavu", "/usr/share/fonts/TTF");
    for (const d of cands) {
      for (const [file, name] of [["DejaVuSans.ttf", "CardSans"], ["DejaVuSans-Bold.ttf", "CardSansBold"]]) {
        const p = path.join(d, file);
        if (fs.existsSync(p) && lib.GlobalFonts.registerFromPath(p, name)) family = "CardSans";
      }
      if (family === "CardSans") break;
    }
  } catch (e) {
    console.error("Kartochka kutubxonasi yuklanmadi:", e.message);
    lib = null;
  }
  return lib;
}

function rr(ctx, x, y, w, h, r) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}
function fit(ctx, text, maxW) {
  let t = String(text);
  if (ctx.measureText(t).width <= maxW) return t;
  while (t.length > 1 && ctx.measureText(t + "…").width > maxW) t = t.slice(0, -1);
  return t + "…";
}

/**
 * c: { name, role, roleColor, group, hemis, stats: [[son, yorliq], ...], lines: [matn,...], photo: Buffer|null, footer }
 */
export async function renderCard(c) {
  const L = await load();
  if (!L) return null;
  try {
    const W = 900, H = 520;
    const cv = L.createCanvas(W, H);
    const g = cv.getContext("2d");
    const F = (w, s) => `${w === "b" ? "bold " : ""}${s}px ${family === "CardSans" && w === "b" ? "CardSansBold" : family}`;

    // fon
    const bg = g.createLinearGradient(0, 0, W, H);
    bg.addColorStop(0, "#0f1b2d");
    bg.addColorStop(1, "#1d3b63");
    rr(g, 0, 0, W, H, 36);
    g.fillStyle = bg;
    g.fill();
    g.save();
    g.globalAlpha = 0.08;
    g.fillStyle = "#fff";
    g.beginPath();
    g.arc(W - 80, 60, 230, 0, Math.PI * 2);
    g.fill();
    g.beginPath();
    g.arc(120, H + 20, 180, 0, Math.PI * 2);
    g.fill();
    g.restore();

    // sarlavha
    g.fillStyle = "#8fb4e8";
    g.font = F("b", 22);
    g.fillText("TKTI  •  TALABA KARTASI", 48, 56);

    // rasm
    const cx = 130, cy = 190, R = 76;
    g.save();
    g.beginPath();
    g.arc(cx, cy, R, 0, Math.PI * 2);
    g.closePath();
    g.clip();
    let drawn = false;
    if (c.photo) {
      try {
        const img = await L.loadImage(c.photo);
        const s = Math.max((R * 2) / img.width, (R * 2) / img.height);
        g.drawImage(img, cx - (img.width * s) / 2, cy - (img.height * s) / 2, img.width * s, img.height * s);
        drawn = true;
      } catch {}
    }
    if (!drawn) {
      g.fillStyle = c.roleColor || "#3b82f6";
      g.fillRect(cx - R, cy - R, R * 2, R * 2);
      g.fillStyle = "#fff";
      g.font = F("b", 70);
      g.textAlign = "center";
      g.textBaseline = "middle";
      const ini = String(c.name || "?").trim().split(/\s+/).slice(0, 2).map((s) => s[0]?.toUpperCase() ?? "").join("");
      g.fillText(ini || "?", cx, cy + 4);
    }
    g.restore();
    g.textAlign = "left";
    g.textBaseline = "alphabetic";
    g.lineWidth = 5;
    g.strokeStyle = c.roleColor || "#3b82f6";
    g.beginPath();
    g.arc(cx, cy, R + 4, 0, Math.PI * 2);
    g.stroke();

    // ism va rol
    const tx = 250;
    g.fillStyle = "#ffffff";
    g.font = F("b", 40);
    g.fillText(fit(g, c.name || "—", W - tx - 48), tx, 150);

    g.font = F("b", 22);
    const rw = g.measureText(c.role).width + 36;
    rr(g, tx, 170, rw, 40, 20);
    g.fillStyle = c.roleColor || "#3b82f6";
    g.fill();
    g.fillStyle = "#fff";
    g.fillText(c.role, tx + 18, 198);

    g.fillStyle = "#cfe0f7";
    g.font = F("n", 26);
    let y = 252;
    for (const line of (c.lines || []).slice(0, 3)) {
      g.fillText(fit(g, line, W - tx - 48), tx, y);
      y += 38;
    }

    // statistika
    const stats = (c.stats || []).slice(0, 4);
    if (stats.length) {
      const gap = 16, x0 = 48, bw = (W - 96 - gap * (stats.length - 1)) / stats.length, by = 340, bh = 128;
      stats.forEach(([n, lab], i) => {
        const x = x0 + i * (bw + gap);
        rr(g, x, by, bw, bh, 22);
        g.fillStyle = "rgba(255,255,255,0.10)";
        g.fill();
        g.fillStyle = "#fff";
        g.font = F("b", 46);
        g.fillText(fit(g, String(n), bw - 28), x + 20, by + 64);
        g.fillStyle = "#9db9de";
        g.font = F("n", 21);
        g.fillText(fit(g, lab, bw - 28), x + 20, by + 100);
      });
    }

    g.fillStyle = "#6f8db8";
    g.font = F("n", 18);
    g.fillText(c.footer || "", 48, H - 20);
    return cv.toBuffer("image/png");
  } catch (e) {
    console.error("Kartochka chizilmadi:", e.message);
    return null;
  }
}
