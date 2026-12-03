// Uji parser MIME + ekstraksi kode terhadap 3 fixture .eml.
// Jalankan: node test/parse.test.mjs
import { readFileSync } from "node:fs";
import { parseEmail, extractCodes, extractLinks } from "../worker.js";

let failures = 0;
function check(name, cond, extra = "") {
  if (cond) {
    console.log("  OK  " + name);
  } else {
    failures++;
    console.log("  FAIL " + name + (extra ? "  -> " + extra : ""));
  }
}

function codesOf(parsed) {
  return extractCodes(parsed.text, parsed.subject).map((c) => c.code);
}

// --- Sample 1: multipart, subjek encoded-word, teks QP + HTML base64 ---
console.log("sample1.eml (multipart, QP + base64, subjek tersandi):");
const s1 = parseEmail(readFileSync(new URL("./fixtures/sample1.eml", import.meta.url), "utf-8"));
check("subjek ter-decode", s1.subject === "Kode verifikasi Muse Anda adalah 482913", s1.subject);
check("from terbaca", s1.from.includes("no-reply@anthropic.com"), s1.from);
check("to terbaca", s1.to === "muse01@pesankoe.web.id", s1.to);
check("teks berisi kode", s1.text.includes("482913"), s1.text.slice(0, 80));
check("kode 482913 terdeteksi", codesOf(s1).includes("482913"), JSON.stringify(codesOf(s1)));
check("magic link terdeteksi", extractLinks(s1.text).includes("https://claude.ai/login?token=abc-def"), JSON.stringify(extractLinks(s1.text)));
check("html ter-parse", s1.html.includes("482913"));

// --- Sample 2: single-part base64 ---
console.log("sample2.eml (single-part base64):");
const s2 = parseEmail(readFileSync(new URL("./fixtures/sample2.eml", import.meta.url), "utf-8"));
check("teks base64 ter-decode", s2.text.includes("Kode verifikasi Anda: 7391"), s2.text.slice(0, 80));
check("kode 7391 terdeteksi", codesOf(s2).includes("7391"), JSON.stringify(codesOf(s2)));
check("magic link terdeteksi", extractLinks(s2.text).includes("https://claude.ai/login?token=xyz-789"));

// --- Sample 3: multipart + lampiran + kode undangan ---
console.log("sample3.eml (multipart + lampiran PDF):");
const s3 = parseEmail(readFileSync(new URL("./fixtures/sample3.eml", import.meta.url), "utf-8"));
check("lampiran tercatat, isi tidak bocor ke teks", s3.attachments.includes("undangan.pdf") && !s3.text.includes("JVBERi"), JSON.stringify(s3.attachments));
check("kode 123456 terdeteksi", codesOf(s3).includes("123456"), JSON.stringify(codesOf(s3)));
check("kode undangan MUSE-AB12-CD34 terdeteksi", codesOf(s3).includes("MUSE-AB12-CD34"), JSON.stringify(codesOf(s3)));

console.log(failures === 0 ? "\nSEMUA UJI PARSER LULUS" : `\n${failures} UJI GAGAL`);
process.exit(failures === 0 ? 0 : 1);
