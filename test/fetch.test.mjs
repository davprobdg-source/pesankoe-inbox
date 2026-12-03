// Uji end-to-end handler email() + fetch() dengan KV tiruan (in-memory).
// Jalankan: node test/fetch.test.mjs
import { readFileSync } from "node:fs";
import worker from "../worker.js";

let failures = 0;
function check(name, cond, extra = "") {
  if (cond) console.log("  OK  " + name);
  else { failures++; console.log("  FAIL " + name + (extra ? "  -> " + extra : "")); }
}

// KV tiruan (Map) dengan API put/get/delete/list seperti Workers KV.
class FakeKV {
  constructor() { this.m = new Map(); }
  async put(k, v) { this.m.set(k, v); }
  async get(k) { return this.m.has(k) ? this.m.get(k) : null; }
  async delete(k) { this.m.delete(k); }
  async list({ prefix }) {
    const keys = [...this.m.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name }));
    return { keys, list_complete: true, cursor: undefined };
  }
}

const env = { INBOX_KV: new FakeKV(), INBOX_TOKEN: "rahasia-test-123" };
const eml = readFileSync(new URL("./fixtures/sample1.eml", import.meta.url), "utf-8");

// 1. Simulasi email masuk lewat Email Routing.
const fakeMessage = {
  from: "no-reply@anthropic.com",
  to: "muse01@pesankoe.web.id",
  raw: new Blob([eml]).stream(),
  rawSize: new Blob([eml]).size,
  headers: new Headers({ subject: "Kode verifikasi Muse Anda adalah 482913" }),
};
await worker.email(fakeMessage, env, {});
check("email() menyimpan 1 record ke KV", env.INBOX_KV.m.size === 1, "size=" + env.INBOX_KV.m.size);

// 2. Daftar pesan tanpa token -> 401.
let r = await worker.fetch(new Request("https://inbox.example/api/messages"), env, {});
check("tanpa token -> 401", r.status === 401, "status=" + r.status);

// 3. Daftar pesan dengan token salah -> 401.
r = await worker.fetch(new Request("https://inbox.example/api/messages?token=salah"), env, {});
check("token salah -> 401", r.status === 401, "status=" + r.status);

// 4. Daftar pesan dengan token benar -> 200, 1 pesan, kode terdeteksi.
r = await worker.fetch(new Request("https://inbox.example/api/messages?token=rahasia-test-123"), env, {});
const list = await r.json();
check("token benar -> 200", r.status === 200, "status=" + r.status);
check("list berisi 1 pesan", (list.messages || []).length === 1, JSON.stringify(list).slice(0, 200));
const msg = list.messages[0];
check("subjek benar", msg.subject === "Kode verifikasi Muse Anda adalah 482913", msg.subject);
check("kode 482913 ada di list", (msg.codes || []).some((c) => c.code === "482913"), JSON.stringify(msg.codes));
check("list TIDAK membawa isi penuh (hemat)", msg.text === undefined);

// 5. Ambil detail pesan.
r = await worker.fetch(new Request(`https://inbox.example/api/messages/${msg.id}?token=rahasia-test-123`), env, {});
const detail = await r.json();
check("detail -> 200 + isi teks", r.status === 200 && detail.text.includes("482913"), "status=" + r.status);

// 6. Hapus pesan.
r = await worker.fetch(new Request(`https://inbox.example/api/messages/${msg.id}/delete?token=rahasia-test-123`, { method: "POST" }), env, {});
check("delete -> ok", r.status === 200, "status=" + r.status);
r = await worker.fetch(new Request("https://inbox.example/api/messages?token=rahasia-test-123"), env, {});
const list2 = await r.json();
check("list kosong setelah hapus", (list2.messages || []).length === 0);

// 7. Halaman utama tanpa token -> halaman login (401).
r = await worker.fetch(new Request("https://inbox.example/"), env, {});
check("halaman utama tanpa token -> 401 login", r.status === 401, "status=" + r.status);

// 8. Halaman utama dengan token -> 200 HTML + cookie diset.
r = await worker.fetch(new Request("https://inbox.example/?token=rahasia-test-123"), env, {});
const html = await r.text();
check("halaman utama dengan token -> 200 HTML", r.status === 200 && html.includes("Inbox pesankoe.web.id"), "status=" + r.status);
check("cookie inbox_token diset", (r.headers.get("set-cookie") || "").includes("inbox_token="), r.headers.get("set-cookie") || "");

// 9. Health check tanpa auth.
r = await worker.fetch(new Request("https://inbox.example/api/health"), env, {});
const health = await r.json();
check("health -> ok", r.status === 200 && health.ok === true, "status=" + r.status);

// 10. Tanpa INBOX_TOKEN terpasang -> 503 not_configured.
r = await worker.fetch(new Request("https://inbox.example/api/messages?token=x"), { INBOX_KV: new FakeKV() }, {});
check("tanpa secret -> 503", r.status === 503, "status=" + r.status);

console.log(failures === 0 ? "\nSEMUA UJI FETCH/EMAIL LULUS" : `\n${failures} UJI GAGAL`);
process.exit(failures === 0 ? 0 : 1);
