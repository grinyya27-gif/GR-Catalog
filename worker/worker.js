// Cloudflare Worker: заказы и заявки из мини-аппа.
// Секреты: BOT_TOKEN, CHAT_ID. Хранилище заявок: KV-привязка REQS (создаётся при деплое, см. wrangler.toml).
const ALLOWED = ["https://grinyya27-gif.github.io"];
const REPO = "grinyya27-gif/GR-Catalog";
const LINK = /^https:\/\/(?:t\.me\/[A-Za-z0-9_+][A-Za-z0-9_+\/-]{2,253}|max\.ru\/[A-Za-z0-9_+][A-Za-z0-9_+\/.-]{1,253})$/;
const APP_URL = "https://grinyya27-gif.github.io/GR-Catalog/";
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
    if (url.pathname === "/tg" && req.method === "POST") return await webhook(req, env);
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
      if (url.pathname.startsWith("/bc/")) {
        if (!(await isOwner(req))) return reply({ ok: false, error: "auth" }, 401, cors);
        if (!env.REQS || !env.BOT_TOKEN) return reply({ ok: false, error: "kv" }, 500, cors);
        if (url.pathname === "/bc/status" && req.method === "GET") return await bcStatus(env, url, cors);
        if (url.pathname === "/bc/setup" && req.method === "POST") return await bcSetup(env, url, cors);
        if (url.pathname === "/bc/send" && req.method === "POST") return await bcSend(req, env, cors);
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

  if (body.kind === "hello") {
    const u = await verifyInit(String(body.initData || ""), env.BOT_TOKEN);
    if (u && env.REQS) await saveUser(env, u.id, u);
    return reply({ ok: true }, 200, cors);
  }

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

function tg(env, text) { return tgSend(env, env.CHAT_ID, text); }

function tgSend(env, chat, text, markup) {
  const b = { chat_id: chat, text, disable_web_page_preview: true };
  if (markup) b.reply_markup = markup;
  return fetch("https://api.telegram.org/bot" + env.BOT_TOKEN + "/sendMessage", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(b),
  });
}

const openBtn = () => ({ inline_keyboard: [[{ text: "Открыть каталог", web_app: { url: APP_URL } }]] });

async function saveUser(env, id, u) {
  const k = "user:" + id;
  if (!(await env.REQS.get(k))) await env.REQS.put(k, JSON.stringify({ at: Date.now(), u: (u && u.username) || "" }));
}

async function webhook(req, env) {
  if (!env.REQS || !env.BOT_TOKEN) return new Response("no", { status: 500 });
  const secret = await env.REQS.get("cfg:secret");
  if (!secret || req.headers.get("X-Telegram-Bot-Api-Secret-Token") !== secret) return new Response("forbidden", { status: 403 });
  const upd = await req.json().catch(() => ({}));
  const m = upd.message;
  if (m && m.chat && m.chat.type === "private" && m.from && !m.from.is_bot) {
    await saveUser(env, m.from.id, m.from);
    if (String(m.text || "").startsWith("/start")) {
      await tgSend(env, m.chat.id, "Привет! Это бот каталога gr agency. Здесь вы будете получать новости и обновления каталога.", openBtn());
    }
  }
  const c = upd.my_chat_member;
  if (c && c.chat && c.chat.type === "private" && c.new_chat_member) {
    if (["kicked", "left"].includes(c.new_chat_member.status)) await env.REQS.delete("user:" + c.chat.id);
    else await saveUser(env, c.chat.id, c.from);
  }
  return new Response("ok");
}

async function countUsers(env) {
  let n = 0, cursor;
  for (let i = 0; i < 5; i++) {
    const l = await env.REQS.list({ prefix: "user:", limit: 1000, cursor });
    n += l.keys.length;
    if (l.list_complete) return n;
    cursor = l.cursor;
  }
  return n;
}

async function bcStatus(env, url, cors) {
  const users = await countUsers(env);
  let webhookOk = false;
  try {
    const r = await fetch("https://api.telegram.org/bot" + env.BOT_TOKEN + "/getWebhookInfo");
    const j = await r.json();
    webhookOk = !!(j.result && j.result.url === url.origin + "/tg");
  } catch {}
  return reply({ ok: true, users, webhook: webhookOk }, 200, cors);
}

async function bcSetup(env, url, cors) {
  const secret = crypto.randomUUID().replace(/-/g, "");
  await env.REQS.put("cfg:secret", secret);
  const r = await fetch("https://api.telegram.org/bot" + env.BOT_TOKEN + "/setWebhook", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ url: url.origin + "/tg", secret_token: secret, allowed_updates: ["message", "my_chat_member"] }),
  });
  const j = await r.json().catch(() => ({}));
  return reply({ ok: !!j.ok, detail: j.description || "" }, j.ok ? 200 : 502, cors);
}

async function bcSend(req, env, cors) {
  const b = await req.json().catch(() => ({}));
  const text = String(b.text || "").trim();
  if (!text || text.length > 3500) return reply({ ok: false, error: "text" }, 400, cors);
  const markup = b.button ? openBtn() : undefined;
  if (b.test) {
    const r = await tgSend(env, env.CHAT_ID, text, markup);
    const j = r.ok ? {} : await r.json().catch(() => ({}));
    return reply({ ok: r.ok, sent: r.ok ? 1 : 0, failed: r.ok ? 0 : 1, removed: 0, cursor: "", detail: j.description || "" }, 200, cors);
  }
  const l = await env.REQS.list({ prefix: "user:", limit: 25, cursor: b.cursor || undefined });
  let sent = 0, failed = 0, removed = 0;
  for (const k of l.keys) {
    const r = await tgSend(env, k.name.slice(5), text, markup);
    if (r.ok) { sent++; continue; }
    const j = await r.json().catch(() => ({}));
    if (r.status === 403 || /chat not found/i.test(j.description || "")) { await env.REQS.delete(k.name); removed++; }
    else failed++;
  }
  return reply({ ok: true, sent, failed, removed, cursor: l.list_complete ? "" : l.cursor }, 200, cors);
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
