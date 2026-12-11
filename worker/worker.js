// Cloudflare Worker: принимает заказы и заявки из мини-аппа и пересылает их менеджеру в Telegram.
// Секреты (Settings -> Variables and Secrets): BOT_TOKEN (Secret), CHAT_ID (Text).
const ALLOWED = ["https://grinyya27-gif.github.io"];
const hits = new Map();

export default {
  async fetch(req, env) {
    const origin = req.headers.get("Origin") || "";
    const cors = {
      "Access-Control-Allow-Origin": ALLOWED.includes(origin) ? origin : ALLOWED[0],
      "Access-Control-Allow-Methods": "POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type",
      "Vary": "Origin",
    };
    if (req.method === "OPTIONS") return new Response(null, { headers: cors });
    if (req.method !== "POST") return reply({ ok: false }, 405, cors);
    if (!ALLOWED.includes(origin)) return reply({ ok: false, error: "origin" }, 403, cors);

    const ip = req.headers.get("CF-Connecting-IP") || "x";
    const now = Date.now();
    const recent = (hits.get(ip) || []).filter((t) => now - t < 60000);
    if (recent.length >= 5) return reply({ ok: false, error: "rate" }, 429, cors);
    recent.push(now);
    hits.set(ip, recent);

    let body;
    try { body = await req.json(); } catch { return reply({ ok: false, error: "json" }, 400, cors); }
    const kind = body.kind === "request" ? "request" : "order";
    const text = String(body.text || "").trim();
    if (!text || text.length > 3500) return reply({ ok: false, error: "text" }, 400, cors);
    if (!env.BOT_TOKEN || !env.CHAT_ID) return reply({ ok: false, error: "config" }, 500, cors);

    const head = kind === "order" ? "🛒 Новый заказ рекламы" : "➕ Заявка на добавление канала";
    const r = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: env.CHAT_ID, text: head + "\n\n" + text, disable_web_page_preview: true }),
    });
    if (r.ok) return reply({ ok: true }, 200, cors);
    const j = await r.json().catch(() => ({}));
    return reply({ ok: false, error: "telegram", detail: j.description || ("HTTP " + r.status) }, 502, cors);
  },
};

function reply(obj, status, headers) {
  return new Response(JSON.stringify(obj), { status, headers: { ...headers, "Content-Type": "application/json" } });
}
