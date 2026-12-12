// Cloudflare Worker: заказы и заявки из мини-аппа.
// Секреты: BOT_TOKEN, CHAT_ID. Хранилище заявок: KV-привязка REQS (создаётся при деплое, см. wrangler.toml).
const ALLOWED = ["https://grinyya27-gif.github.io"];
const REPO = "grinyya27-gif/GR-Catalog";
const LINK = /^https:\/\/(?:t\.me\/[A-Za-z0-9_+][A-Za-z0-9_+\/-]{2,253}|max\.ru\/[A-Za-z0-9_+][A-Za-z0-9_+\/.-]{1,253})$/;
const hits = new Map();
const authCache = new Map();

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    const origin = req.headers.get("Origin") || "";
    const cors = {
      "Access-Control-Allow-Origin": ALLOWED.includes(origin) ? origin : ALLOWED[0],
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type, Authorization",
      "Vary": "Origin",
    };
    if (req.method === "OPTIONS") return new Response(null, { headers: cors });
    if (!ALLOWED.includes(origin)) return reply({ ok: false, error: "origin" }, 403, cors);
    try {
      if (url.pathname === "/requests" && req.method === "GET") {
        if (!(await isOwner(req))) return reply({ ok: false, error: "auth" }, 401, cors);
        if (!env.REQS) return reply({ ok: false, error: "kv" }, 500, cors);
        const list = await env.REQS.list({ prefix: "req:", limit: 200 });
        const items = (await Promise.all(list.keys.map((k) => env.REQS.get(k.name, "json")))).filter(Boolean);
        items.sort((a, b) => (b.at || 0) - (a.at || 0));
        return reply({ ok: true, items }, 200, cors);
      }
      if (url.pathname === "/requests/delete" && req.method === "POST") {
        if (!(await isOwner(req))) return reply({ ok: false, error: "auth" }, 401, cors);
        if (!env.REQS) return reply({ ok: false, error: "kv" }, 500, cors);
        const b = await req.json().catch(() => ({}));
        if (!/^r[0-9a-z]{4,40}$/.test(String(b.id || ""))) return reply({ ok: false, error: "id" }, 400, cors);
        await env.REQS.delete("req:" + b.id);
        return reply({ ok: true }, 200, cors);
      }
      if (url.pathname === "/" && req.method === "POST") return await submit(req, env, cors);
      return reply({ ok: false, error: "not_found" }, 404, cors);
    } catch (e) {
      return reply({ ok: false, error: "server", detail: String((e && e.message) || e).slice(0, 120) }, 500, cors);
    }
  },
};

async function submit(req, env, cors) {
  const ip = req.headers.get("CF-Connecting-IP") || "x";
  const now = Date.now();
  const recent = (hits.get(ip) || []).filter((t) => now - t < 60000);
  if (recent.length >= 5) return reply({ ok: false, error: "rate" }, 429, cors);
  recent.push(now);
  hits.set(ip, recent);

  let body;
  try { body = await req.json(); } catch { return reply({ ok: false, error: "json" }, 400, cors); }
  if (!env.BOT_TOKEN || !env.CHAT_ID) return reply({ ok: false, error: "config" }, 500, cors);

  if (body.kind === "request") {
    const link = String(body.link || "").trim();
    const contact = String(body.contact || "").trim();
    const p = Array.isArray(body.p) ? body.p.map(Number) : [];
    if (!LINK.test(link)) return reply({ ok: false, error: "bad_link" }, 400, cors);
    if (!/^@[A-Za-z0-9_]{5,32}$/.test(contact)) return reply({ ok: false, error: "bad_contact" }, 400, cors);
    if (p.length !== 3 || !p.every((x) => Number.isSafeInteger(x) && x > 0 && x <= 1e9)) return reply({ ok: false, error: "bad_price" }, 400, cors);
    if (!env.REQS) return reply({ ok: false, error: "kv" }, 500, cors);

    const user = await verifyInit(String(body.initData || ""), env.BOT_TOKEN);
    const sender = user
      ? { verified: true, id: user.id, username: user.username || "", name: [user.first_name, user.last_name].filter(Boolean).join(" ") }
      : { verified: false };
    const id = "r" + now.toString(36) + Math.random().toString(36).slice(2, 6);
    await env.REQS.put("req:" + id, JSON.stringify({ id, link, contact, p, sender, at: now }));

    const who = sender.verified ? (sender.username ? "@" + sender.username : sender.name || "id " + sender.id) : "не определён";
    const text = "➕ Новая заявка на добавление канала\n\nКанал: " + link + "\nОтправитель: " + who + "\n\nПроверьте её в админ-панели приложения.";
    const r = await tg(env, text);
    return reply({ ok: true, notified: r.ok }, 200, cors);
  }

  const text = String(body.text || "").trim();
  if (!text || text.length > 3500) return reply({ ok: false, error: "text" }, 400, cors);
  const r = await tg(env, "🛒 Новый заказ рекламы\n\n" + text);
  if (r.ok) return reply({ ok: true }, 200, cors);
  const j = await r.json().catch(() => ({}));
  return reply({ ok: false, error: "telegram", detail: j.description || "HTTP " + r.status }, 502, cors);
}

function tg(env, text) {
  return fetch("https://api.telegram.org/bot" + env.BOT_TOKEN + "/sendMessage", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ chat_id: env.CHAT_ID, text, disable_web_page_preview: true }),
  });
}

async function verifyInit(initData, token) {
  if (!initData) return null;
  try {
    const p = new URLSearchParams(initData);
    const hash = p.get("hash");
    if (!hash) return null;
    p.delete("hash");
    const data = [...p.entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => k + "=" + v).join("\n");
    const enc = new TextEncoder();
    const k1 = await crypto.subtle.importKey("raw", enc.encode("WebAppData"), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    const secret = await crypto.subtle.sign("HMAC", k1, enc.encode(token));
    const k2 = await crypto.subtle.importKey("raw", secret, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    const sig = await crypto.subtle.sign("HMAC", k2, enc.encode(data));
    const hex = [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
    if (hex !== hash) return null;
    if (Date.now() / 1000 - Number(p.get("auth_date") || 0) > 172800) return null;
    return JSON.parse(p.get("user") || "null");
  } catch { return null; }
}

async function isOwner(req) {
  const m = /^Bearer (.+)$/.exec(req.headers.get("Authorization") || "");
  if (!m) return false;
  const t = m[1];
  const c = authCache.get(t);
  if (c && Date.now() - c.at < 60000) return c.ok;
  const r = await fetch("https://api.github.com/repos/" + REPO, {
    headers: { Authorization: "Bearer " + t, "User-Agent": "gr-orders-worker", Accept: "application/vnd.github+json" },
  });
  let ok = false;
  if (r.ok) { const j = await r.json(); ok = !!(j.permissions && j.permissions.push); }
  authCache.set(t, { ok, at: Date.now() });
  return ok;
}

function reply(obj, status, headers) {
  return new Response(JSON.stringify(obj), { status, headers: { ...headers, "Content-Type": "application/json" } });
}
