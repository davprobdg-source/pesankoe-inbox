// ============================================================================
//  Inbox pesankoe.web.id — Cloudflare Email Worker + inbox web
//
//  ALUR:
//    Email ke alamat apa pun @pesankoe.web.id
//      -> Cloudflare Email Routing (catch-all, MX route*.mx.cloudflare.net)
//      -> Worker ini, handler email() di bawah
//      -> parse MIME (tanpa dependensi npm) -> simpan JSON ke KV (TTL 30 hari)
//      -> dibaca lewat inbox web di Worker yang sama (fetch handler)
//
//  KEAMANAN:
//    - Inbox HANYA bisa dibuka dengan token rahasia (secret INBOX_TOKEN di
//      dashboard Worker; JANGAN tulis token di repo ini).
//    - Token bisa dikirim lewat ?token=..., header Authorization: Bearer ...,
//      atau cookie inbox_token (diset otomatis setelah login pertama).
//    - Perbandingan token memakai SHA-256 (timing-safe).
//    - Isi email TIDAK pernah ditulis ke log; log hanya metadata minimal.
//    - Email tersimpan otomatis kedaluwarsa setelah 30 hari (KV expirationTtl).
//
//  BINDING YANG DIBUTUHKAN (wrangler.toml):
//    - KV namespace "pesankoe-inbox" -> binding INBOX_KV
//    - Secret INBOX_TOKEN (dibuat di dashboard, bukan di file)
// ============================================================================

const KV_PREFIX = "mail:";
const KV_TTL_SECONDS = 60 * 60 * 24 * 30; // 30 hari
const MAX_STORE_BYTES = 512 * 1024; // email > 512 KB: simpan metadata saja
const MAX_TEXT_CHARS = 8000;
const MAX_LIST = 200;

// ---------------------------------------------------------------------------
// Util
// ---------------------------------------------------------------------------

function esc(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  }[c]));
}

async function sha256hex(text) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function json(obj, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { "content-type": "application/json", ...extraHeaders },
  });
}

// ---------------------------------------------------------------------------
// Parsing MIME (dependency-free; tidak perlu postal-mime / npm install)
// ---------------------------------------------------------------------------

export function base64ToBytes(b64) {
  const clean = String(b64 || "").replace(/[^A-Za-z0-9+/=]/g, "");
  const bin = atob(clean);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

export function qpToBytes(str) {
  const bytes = [];
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (ch === "=") {
      const hex = str.slice(i + 1, i + 3);
      if (/^[0-9A-Fa-f]{2}$/.test(hex)) { bytes.push(parseInt(hex, 16)); i += 2; continue; }
      if (str[i + 1] === "\r" && str[i + 2] === "\n") { i += 2; continue; } // soft break
      if (str[i + 1] === "\n") { i += 1; continue; } // soft break
      bytes.push(61); // "=" literal
    } else {
      bytes.push(ch.charCodeAt(0));
    }
  }
  return new Uint8Array(bytes);
}

function decodeBytes(bytes, charset) {
  const cs = (charset || "utf-8").toLowerCase().replace(/_/g, "-");
  try {
    return new TextDecoder(cs).decode(bytes);
  } catch {
    return new TextDecoder("utf-8").decode(bytes);
  }
}

// Decode kata tersandi RFC 2047: =?UTF-8?B?...?= atau =?UTF-8?Q?...?=
export function decodeEncodedWords(str) {
  return String(str || "").replace(/=\?([^?]+)\?([BbQq])\?([^?]*)\?=/g, (m, charset, enc, text) => {
    try {
      if (enc.toUpperCase() === "B") return decodeBytes(base64ToBytes(text), charset);
      return decodeBytes(qpToBytes(text.replace(/_/g, " ")), charset);
    } catch {
      return text;
    }
  });
}

function parseHeaders(block) {
  const headers = {};
  let current = null;
  for (const line of block.split(/\r\n|\n/)) {
    if (/^[ \t]/.test(line) && current) {
      headers[current] += " " + line.trim();
      continue;
    }
    const m = line.match(/^([^:]+):\s*(.*)$/);
    if (m) {
      current = m[1].toLowerCase();
      headers[current] = m[2].trim();
    }
  }
  return headers;
}

function splitHeaderBody(raw) {
  let idx = raw.indexOf("\r\n\r\n");
  let sep = 4;
  if (idx === -1) {
    idx = raw.indexOf("\n\n");
    sep = 2;
  }
  if (idx === -1) return { headers: parseHeaders(raw), body: "" };
  return { headers: parseHeaders(raw.slice(0, idx)), body: raw.slice(idx + sep) };
}

function getParam(headerValue, name) {
  if (!headerValue) return null;
  const m =
    headerValue.match(new RegExp(name + '\\s*=\\s*"([^"]+)"', "i")) ||
    headerValue.match(new RegExp(name + "\\s*=\\s*([^;\\s]+)", "i"));
  return m ? m[1] : null;
}

function decodePartBody(body, headers) {
  const enc = (headers["content-transfer-encoding"] || "7bit").toLowerCase().trim();
  const charset = getParam(headers["content-type"], "charset") || "utf-8";
  let bytes;
  if (enc === "base64") bytes = base64ToBytes(body);
  else if (enc === "quoted-printable") bytes = qpToBytes(body);
  else bytes = new TextEncoder().encode(body);
  return decodeBytes(bytes, charset);
}

function stripHtml(html) {
  return String(html || "")
    .replace(/<(script|style)[^>]*>[\s\S]*?<\/\1>/gi, " ")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|li|tr|h[1-6])>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#(\d+);/g, (m, n) => String.fromCharCode(Number(n)))
    .replace(/[ \t]+/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function walkPart(raw, out) {
  const { headers, body } = splitHeaderBody(raw);
  const ct = (headers["content-type"] || "text/plain").toLowerCase();
  const disp = (headers["content-disposition"] || "").toLowerCase();
  const filename =
    getParam(headers["content-disposition"], "filename") ||
    getParam(headers["content-type"], "name");

  if (ct.startsWith("multipart/")) {
    const boundary = getParam(headers["content-type"], "boundary");
    if (!boundary) return;
    for (let seg of body.split("--" + boundary)) {
      seg = seg.replace(/^\r?\n/, "");
      if (!seg.trim() || seg.trim().startsWith("--")) continue;
      walkPart(seg.replace(/\r?\n$/, ""), out);
    }
    return;
  }

  if (disp.includes("attachment") || filename) {
    out.attachments.push(filename || "lampiran");
    return;
  }

  const decoded = decodePartBody(body, headers);
  if (ct.startsWith("text/plain") && !out.text) out.text = decoded;
  else if (ct.startsWith("text/html") && !out.html) out.html = decoded;
}

// Parse satu email mentah (.eml) menjadi field terstruktur.
export function parseEmail(rawText) {
  const { headers } = splitHeaderBody(rawText);
  const out = { text: "", html: "", attachments: [] };
  walkPart(rawText, out);
  let text = (out.text || "").trim();
  if (!text && out.html) text = stripHtml(out.html);
  return {
    from: decodeEncodedWords(headers["from"] || ""),
    to: decodeEncodedWords(headers["to"] || ""),
    subject: decodeEncodedWords(headers["subject"] || "(tanpa subjek)"),
    date: headers["date"] || "",
    messageId: headers["message-id"] || "",
    text,
    html: out.html || "",
    attachments: out.attachments,
  };
}

// ---------------------------------------------------------------------------
// Ekstraksi kode verifikasi + tautan masuk (magic link)
// ---------------------------------------------------------------------------

export function extractCodes(text, subject = "") {
  const hay = ((subject ? subject + "\n" : "") + (text || "")).replace(/\s+/g, " ");
  const found = [];
  const push = (code, idx) => {
    const c = String(code);
    if (found.some((f) => f.code === c)) return;
    const start = Math.max(0, idx - 45);
    const end = Math.min(hay.length, idx + c.length + 45);
    found.push({ code: c, context: hay.slice(start, end).trim() });
  };
  let m;
  // 1. Kode angka yang didahului kata kunci (code/kode/OTP/verifikasi/...)
  const kw = /(?:code|kode|otp|pin|verification|verifikasi|confirmation|konfirmasi|security|keamanan)[^0-9A-Za-z]{0,50}?(\d{4,8})/gi;
  while ((m = kw.exec(hay)) && found.length < 5) push(m[1], m.index);
  // 2. Kode undangan gaya MUSE-XXXX-XXXX
  const inv = /\bMUSE-[A-Z0-9]{4}-[A-Z0-9]{4}\b/gi;
  while ((m = inv.exec(hay)) && found.length < 5) push(m[0].toUpperCase(), m.index);
  // 3. Kode 6 digit berdiri sendiri
  const six = /\b\d{6}\b/g;
  while ((m = six.exec(hay)) && found.length < 5) push(m[0], m.index);
  // 4. Fallback: angka 4-8 digit apa pun (hanya bila belum ada yang ketemu)
  if (found.length === 0) {
    const any = /\b\d{4,8}\b/g;
    while ((m = any.exec(hay)) && found.length < 5) push(m[0], m.index);
  }
  return found;
}

export function extractLinks(text) {
  const links = [];
  const re = /https?:\/\/[^\s<>"')\]]+/g;
  let m;
  while ((m = re.exec(text || "")) && links.length < 10) {
    const url = m[0].replace(/[.,;]+$/, "");
    if (!links.includes(url)) links.push(url);
  }
  return links;
}

// ---------------------------------------------------------------------------
// Handler email: dipanggil Cloudflare Email Routing untuk tiap email masuk
// ---------------------------------------------------------------------------

async function handleEmail(message, env) {
  const receivedAt = new Date().toISOString();
  const ts = Date.now();
  const id = ts.toString(36) + "-" + Math.random().toString(36).slice(2, 8);
  try {
    // message.raw hanya bisa dibaca sekali -> buffer dulu.
    const buf = await new Response(message.raw).arrayBuffer();
    const rawText = new TextDecoder("utf-8", { fatal: false }).decode(buf);
    const parsed = parseEmail(rawText);
    const tooBig = (message.rawSize || 0) > MAX_STORE_BYTES;
    const rec = {
      id,
      from: parsed.from,
      to: parsed.to,
      subject: parsed.subject,
      date: parsed.date,
      received_at: receivedAt,
      text: tooBig ? "" : parsed.text.slice(0, MAX_TEXT_CHARS),
      html: tooBig ? "" : parsed.html.slice(0, MAX_TEXT_CHARS),
      codes: extractCodes(parsed.text, parsed.subject),
      links: extractLinks(parsed.text),
      attachments: parsed.attachments,
      rawSize: message.rawSize || 0,
      truncated: tooBig || parsed.text.length > MAX_TEXT_CHARS,
    };
    if (env.INBOX_KV) {
      await env.INBOX_KV.put(KV_PREFIX + ts + "-" + id, JSON.stringify(rec), {
        expirationTtl: KV_TTL_SECONDS,
      });
    }
  } catch (e) {
    // Jangan pernah memantulkan email verifikasi gara-gara bug kita.
    // Log hanya jejak minimal, TANPA isi email.
    console.log("inbox store failed: " + String(e && e.message ? e.message : e).slice(0, 200));
  }
}

// ---------------------------------------------------------------------------
// Auth inbox web (token rahasia)
// ---------------------------------------------------------------------------

function getCookie(cookieHeader, name) {
  const m = ("; " + (cookieHeader || "")).split("; " + name + "=");
  if (m.length < 2) return "";
  return decodeURIComponent(m[1].split(";")[0] || "");
}

async function checkAuth(request, env) {
  if (!env.INBOX_TOKEN) return { ok: false, reason: "not_configured" };
  const url = new URL(request.url);
  const viaQuery = url.searchParams.get("token") || "";
  const viaHeader = (request.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
  const viaCookie = getCookie(request.headers.get("cookie") || "", "inbox_token");
  const candidate = viaQuery || viaHeader || viaCookie;
  if (!candidate) return { ok: false, reason: "unauthorized" };
  const a = await sha256hex(candidate);
  const b = await sha256hex(env.INBOX_TOKEN);
  return { ok: a === b, reason: a === b ? "" : "unauthorized", viaQuery: !!viaQuery };
}

// ---------------------------------------------------------------------------
// API inbox (KV)
// ---------------------------------------------------------------------------

async function findKey(env, id) {
  let cursor;
  do {
    const page = await env.INBOX_KV.list({ prefix: KV_PREFIX, cursor, limit: 100 });
    for (const k of page.keys) {
      if (k.name.endsWith("-" + id)) return k.name;
    }
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);
  return null;
}

async function listMessages(env) {
  const out = [];
  let cursor;
  do {
    const page = await env.INBOX_KV.list({ prefix: KV_PREFIX, cursor, limit: 100 });
    for (const k of page.keys) {
      const v = await env.INBOX_KV.get(k.name);
      if (!v) continue;
      try {
        const r = JSON.parse(v);
        out.push({
          id: r.id,
          from: r.from,
          to: r.to,
          subject: r.subject,
          date: r.date,
          received_at: r.received_at,
          codes: r.codes || [],
          links: r.links || [],
          snippet: (r.text || "").slice(0, 160),
          rawSize: r.rawSize || 0,
          attachments: r.attachments || [],
        });
      } catch {}
    }
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);
  out.sort((a, b) => String(b.received_at || "").localeCompare(String(a.received_at || "")));
  return out.slice(0, MAX_LIST);
}

// ---------------------------------------------------------------------------
// Halaman inbox web (satu file, tanpa aset eksternal)
// ---------------------------------------------------------------------------

function loginPage() {
  return new Response(
    "<!DOCTYPE html><html lang=\"id\"><head><meta charset=\"utf-8\">" +
      "<meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">" +
      "<title>Inbox pesankoe.web.id</title><style>" +
      "body{font-family:system-ui,sans-serif;background:#faf7f8;color:#2e2226;max-width:420px;margin:12vh auto;padding:0 20px}" +
      "h1{font-size:22px}input,button{width:100%;padding:12px;margin:8px 0;border-radius:10px;border:1px solid #ddd;font-size:16px;box-sizing:border-box}" +
      "button{background:#ff5c8a;color:#fff;border:none;font-weight:700;cursor:pointer}" +
      "p{color:#666;font-size:14px;line-height:1.5}</style></head><body>" +
      "<h1>Inbox pesankoe.web.id</h1>" +
      "<p>Masukkan token inbox (token rahasia yang dipasang sebagai secret INBOX_TOKEN di Worker).</p>" +
      "<form onsubmit=\"location.href='/?token='+encodeURIComponent(document.getElementById('t').value);return false\">" +
      "<input id=\"t\" type=\"password\" placeholder=\"Token inbox\" autocomplete=\"off\" autofocus>" +
      "<button type=\"submit\">Buka inbox</button></form>" +
      "<p>Token tersimpan sebagai cookie di browser ini selama 7 hari setelah login pertama.</p>" +
      "</body></html>",
    { status: 401, headers: { "content-type": "text/html; charset=utf-8" } }
  );
}

function inboxPage() {
  const html = [
    "<!DOCTYPE html>",
    "<html lang=\"id\">",
    "<head><meta charset=\"utf-8\">",
    "<meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">",
    "<title>Inbox pesankoe.web.id</title>",
    "<style>",
    "body{font-family:system-ui,sans-serif;background:#faf7f8;color:#2e2226;margin:0;padding:0 14px 40px}",
    "header{max-width:760px;margin:0 auto;padding:18px 0 8px;display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap}",
    "h1{font-size:20px;margin:0}",
    "h1 small{display:block;font-size:12px;color:#888;font-weight:400;margin-top:2px}",
    "button{padding:9px 14px;border-radius:9px;border:1px solid #ddd;background:#fff;font-size:14px;cursor:pointer}",
    "button.primary{background:#ff5c8a;color:#fff;border:none;font-weight:700}",
    "button.danger{color:#c00}",
    "main{max-width:760px;margin:0 auto}",
    "#filter{width:100%;padding:11px 12px;border-radius:10px;border:1px solid #ddd;font-size:15px;box-sizing:border-box;margin:6px 0 12px}",
    ".card{background:#fff;border:1px solid #eee;border-radius:12px;padding:14px 16px;margin:0 0 10px;cursor:pointer}",
    ".card:hover{border-color:#ffb3c8}",
    ".card .subj{font-weight:700;font-size:15px}",
    ".card .meta{font-size:13px;color:#777;margin-top:3px}",
    ".code{display:inline-block;background:#fff0f6;color:#d6336c;border:1px solid #ffc2d1;border-radius:7px;padding:3px 9px;margin:4px 6px 0 0;font-weight:700;font-size:15px;letter-spacing:1px}",
    ".snippet{font-size:13px;color:#555;margin-top:6px;white-space:pre-wrap;word-break:break-word}",
    "#detail{background:#fff;border:1px solid #ffc2d1;border-radius:12px;padding:16px;margin:0 0 14px;display:none}",
    "#detail pre{white-space:pre-wrap;word-break:break-word;font-family:inherit;font-size:14px;line-height:1.55;background:#faf7f8;border-radius:8px;padding:12px;max-height:55vh;overflow:auto}",
    "#detail a{color:#d6336c;word-break:break-all}",
    ".row{display:flex;gap:8px;flex-wrap:wrap;margin-top:10px}",
    ".empty{color:#888;text-align:center;padding:40px 0}",
    "footer{max-width:760px;margin:24px auto 0;font-size:12px;color:#999;line-height:1.6}",
    "</style></head>",
    "<body>",
    "<header><h1>Inbox pesankoe.web.id<small>Semua alamat @pesankoe.web.id &middot; email terhapus otomatis setelah 30 hari</small></h1>",
    "<button class=\"primary\" onclick=\"load()\">Muat ulang</button></header>",
    "<main>",
    "<input id=\"filter\" placeholder=\"Cari berdasarkan alamat tujuan / pengirim / subjek&hellip;\" oninput=\"render()\">",
    "<div id=\"detail\"></div>",
    "<div id=\"list\"><p class=\"empty\">Memuat&hellip;</p></div>",
    "</main>",
    "<footer>Token inbox tersimpan sebagai cookie di browser ini. Jangan bagikan URL yang berisi token. Kode verifikasi yang terdeteksi otomatis ditampilkan di tiap email &mdash; salin dengan tombol di sebelahnya.</footer>",
    "<script>",
    "var token = new URLSearchParams(location.search).get('token') || '';",
    "var data = [];",
    "function api(p){ return fetch(p + (p.indexOf('?') === -1 ? '?' : '&') + (token ? 'token=' + encodeURIComponent(token) : ''), {credentials:'same-origin'}); }",
    "function esc(s){ return String(s==null?'':s).replace(/[&<>\"']/g, function(c){ return {'&':'&amp;','<':'&lt;','>':'&gt;','\"':'&quot;',\"'\":'&#39;'}[c]; }); }",
    "function copyCode(c){ if(navigator.clipboard){ navigator.clipboard.writeText(c); } }",
    "function load(){",
    "  api('/api/messages').then(function(r){ if(r.status===401){ location.href='/login'; return null; } return r.json(); }).then(function(j){",
    "    if(!j) return; data = j.messages || []; render();",
    "  }).catch(function(){ document.getElementById('list').innerHTML = '<p class=\"empty\">Gagal memuat. Coba muat ulang.</p>'; });",
    "}",
    "function render(){",
    "  var q = (document.getElementById('filter').value || '').toLowerCase();",
    "  var list = document.getElementById('list');",
    "  var rows = data.filter(function(m){ return !q || ((m.to||'')+' '+(m.from||'')+' '+(m.subject||'')).toLowerCase().indexOf(q) !== -1; });",
    "  if(!rows.length){ list.innerHTML = '<p class=\"empty\">Belum ada email' + (q ? ' yang cocok.' : ' masuk.') + '</p>'; return; }",
    "  list.innerHTML = rows.map(function(m){",
    "    var codes = (m.codes||[]).map(function(c){ return '<span class=\"code\">' + esc(c.code) + ' <button onclick=\"event.stopPropagation();copyCode(\\'' + esc(c.code) + '\\')\">Salin</button></span>'; }).join('');",
    "    return '<div class=\"card\" onclick=\"show(\\'' + esc(m.id) + '\\')\">' +",
    "      '<div class=\"subj\">' + esc(m.subject) + '</div>' +",
    "      '<div class=\"meta\">' + esc(m.to) + ' &middot; dari ' + esc(m.from) + ' &middot; ' + esc(m.received_at ? new Date(m.received_at).toLocaleString('id-ID') : '') + '</div>' +",
    "      (codes ? '<div>' + codes + '</div>' : '') +",
    "      '<div class=\"snippet\">' + esc(m.snippet || '') + '</div></div>';",
    "  }).join('');",
    "}",
    "function show(id){",
    "  api('/api/messages/' + encodeURIComponent(id)).then(function(r){ return r.json(); }).then(function(m){",
    "    var d = document.getElementById('detail');",
    "    var codes = (m.codes||[]).map(function(c){ return '<span class=\"code\">' + esc(c.code) + ' <button onclick=\"copyCode(\\'' + esc(c.code) + '\\')\">Salin</button></span><br><small>' + esc(c.context||'') + '</small><br>'; }).join('');",
    "    var links = (m.links||[]).map(function(l){ return '<div><a href=\"' + esc(l) + '\" target=\"_blank\" rel=\"noopener\">' + esc(l) + '</a></div>'; }).join('');",
    "    d.style.display = 'block';",
    "    d.innerHTML = '<div class=\"subj\" style=\"font-weight:700;font-size:16px\">' + esc(m.subject) + '</div>' +",
    "      '<div class=\"meta\" style=\"font-size:13px;color:#777;margin:4px 0 10px\">' + esc(m.to) + ' &middot; dari ' + esc(m.from) + ' &middot; ' + esc(m.date||'') + '</div>' +",
    "      (codes ? '<div>' + codes + '</div>' : '') +",
    "      (links ? '<div style=\"margin:8px 0\">' + links + '</div>' : '') +",
    "      '<pre>' + esc(m.text || '(tidak ada isi teks)') + '</pre>' +",
    "      '<div class=\"row\"><button onclick=\"del(\\'' + esc(m.id) + '\\')\" class=\"danger\">Hapus email ini</button>' +",
    "      '<button onclick=\"document.getElementById(\\'detail\\').style.display=\\'none\\'\">Tutup</button></div>';",
    "    window.scrollTo({top: d.offsetTop - 10, behavior: 'smooth'});",
    "  });",
    "}",
    "function del(id){ if(!confirm('Hapus email ini dari inbox?')) return;",
    "  fetch('/api/messages/' + encodeURIComponent(id) + '/delete' + (token ? '?token=' + encodeURIComponent(token) : ''), {method:'POST', credentials:'same-origin'}).then(function(){ document.getElementById('detail').style.display='none'; load(); });",
    "}",
    "setInterval(function(){ if(!document.hidden) load(); }, 30000);",
    "load();",
    "</script>",
    "</body></html>",
  ].join("\n");
  return new Response(html, { headers: { "content-type": "text/html; charset=utf-8" } });
}

// ---------------------------------------------------------------------------
// Handler fetch (inbox web + API)
// ---------------------------------------------------------------------------

async function handleFetch(request, env) {
  const url = new URL(request.url);

  if (url.pathname === "/api/health") {
    return json({
      ok: true,
      service: "pesankoe-inbox",
      kv: !!env.INBOX_KV,
      configured: !!env.INBOX_TOKEN,
    });
  }

  if (!env.INBOX_TOKEN) {
    return json({ error: "not_configured", hint: "pasang secret INBOX_TOKEN di Worker" }, 503);
  }

  const auth = await checkAuth(request, env);
  const cookieHeaders = {};
  if (auth.ok && auth.viaQuery) {
    // Simpan token sebagai cookie HttpOnly 7 hari supaya URL bersih sesudahnya.
    cookieHeaders["set-cookie"] =
      "inbox_token=" + encodeURIComponent(new URL(request.url).searchParams.get("token")) +
      "; Path=/; Max-Age=604800; HttpOnly; Secure; SameSite=Lax";
  }

  if (url.pathname === "/login") return loginPage();

  if (!auth.ok) {
    if (url.pathname.startsWith("/api/")) {
      return json({ error: auth.reason || "unauthorized" }, 401);
    }
    return loginPage();
  }

  if (url.pathname === "/" || url.pathname === "") {
    const res = inboxPage();
    if (cookieHeaders["set-cookie"]) res.headers.set("set-cookie", cookieHeaders["set-cookie"]);
    return res;
  }

  if (url.pathname === "/api/messages" && request.method === "GET") {
    return json({ messages: await listMessages(env) }, 200, cookieHeaders);
  }

  const m = url.pathname.match(/^\/api\/messages\/([^/]+)(\/delete)?$/);
  if (m) {
    const id = decodeURIComponent(m[1]);
    if (m[2] && request.method === "POST") {
      const key = await findKey(env, id);
      if (!key) return json({ error: "not_found" }, 404, cookieHeaders);
      await env.INBOX_KV.delete(key);
      return json({ ok: true, deleted: id }, 200, cookieHeaders);
    }
    if (request.method === "GET" && !m[2]) {
      const key = await findKey(env, id);
      if (!key) return json({ error: "not_found" }, 404, cookieHeaders);
      const v = await env.INBOX_KV.get(key);
      if (!v) return json({ error: "not_found" }, 404, cookieHeaders);
      return json(JSON.parse(v), 200, cookieHeaders);
    }
  }

  return json({ error: "not_found" }, 404);
}

export default {
  async email(message, env, ctx) {
    await handleEmail(message, env);
  },
  async fetch(request, env, ctx) {
    return handleFetch(request, env);
  },
};
