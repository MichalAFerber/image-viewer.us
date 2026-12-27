// Headless-Chromium harness — serves this viewer with the *real* security
// headers (incl. CSP) from `_headers` and drives index.html, per the dev
// standards (§15). Exit 1 on any failure.
import { chromium } from "playwright";
import http from "node:http";
import { readFileSync, existsSync, statSync, mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import { checkPageView } from "./page-view.mjs";

const ROOT = process.cwd();
const PORT = Number(process.env.PORT) || 8099;

const H = {};
for (const line of readFileSync(join(ROOT, "_headers"), "utf8").split("\n")) {
  const m = line.match(/^[ \t]+([A-Za-z0-9-]+):[ \t]*(.+?)\s*$/);
  if (m && !line.trim().startsWith("#")) H[m[1]] = m[2];
}
if (!H["Content-Security-Policy"]) {
  console.error("FAIL: no Content-Security-Policy found in _headers");
  process.exit(1);
}

const MIME = {
  ".html": "text/html; charset=utf-8", ".css": "text/css", ".js": "text/javascript",
  ".json": "application/json", ".webmanifest": "application/manifest+json",
  ".svg": "image/svg+xml", ".png": "image/png", ".ico": "image/x-icon",
  ".woff2": "font/woff2", ".xml": "application/xml", ".txt": "text/plain",
};
const mime = (p) => MIME[p.slice(p.lastIndexOf("."))] || "application/octet-stream";

const server = http.createServer((req, res) => {
  let p = decodeURIComponent((req.url || "/").split("?")[0]);
  if (p.endsWith("/")) p += "index.html";
  let fp = join(ROOT, p);
  if (!fp.startsWith(ROOT) || !existsSync(fp)) fp = join(ROOT, "index.html");
  try {
    res.writeHead(200, { ...H, "Content-Type": mime(fp) });
    res.end(readFileSync(fp));
  } catch (e) { res.writeHead(500); res.end(String(e)); }
});
await new Promise((r) => server.listen(PORT, r));

const browser = await chromium.launch(
  process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {}
);
const results = [];
const check = (name, ok, detail) => results.push([name, !!ok, detail]);
const errs = [];
const hook = (page) => {
  // the live analytics server is never part of a test; page-view.mjs covers it with a copy
  page.route("https://plausible.tgwab.us/**", (route) => route.abort());
  page.on("console", (m) => { if (m.type() === "error") errs.push(m.text()); });
  page.on("pageerror", (e) => errs.push(String(e)));
};

// A real, minimal 1x1 PNG -- readFile() must reach afterLoad() (which
// reveals #btnClear) for the Clear round-trip below, so this needs to
// actually decode, unlike a garbage-bytes fixture.
const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64");
const FIX = mkdtempSync(join(tmpdir(), "image-harness-"));
const FIXTURE_PNG = join(FIX, "sample.png");
writeFileSync(FIXTURE_PNG, TINY_PNG);

// -- main context: light system scheme, full toggle round-trip
const ctx = await browser.newContext({ colorScheme: "light", viewport: { width: 1240, height: 800 } });
const page = await ctx.newPage();
hook(page);
await page.goto(`http://localhost:${PORT}/`, { waitUntil: "load", timeout: 30000 });
await page.evaluate(() => document.fonts.ready);
check("font loads under CSP", await page.evaluate(() => [...document.fonts].some((f) => f.family.includes("JetBrains"))));
check("heading uses JetBrains Mono", await page.evaluate(() => {
  const el = document.querySelector(".doc-title") || document.querySelector(".empty-title");
  return el && getComputedStyle(el).fontFamily.includes("JetBrains Mono");
}));
check("light default with light system scheme", await page.evaluate(() => document.getElementById("bgPicker").value) === "#ffffff");
check("toggle present in toolbar", await page.evaluate(() => {
  const t = document.getElementById("themeToggle");
  return !!t && t.hasAttribute("aria-pressed") && !!t.closest("nav.actions");
}));
check("icons in light mode (sun shown, moon hidden)", await page.evaluate(() => {
  const s = document.getElementById("themeIconSun"), m = document.getElementById("themeIconMoon");
  return !s.hasAttribute("hidden") && m.hasAttribute("hidden");
}));
await page.click("#themeToggle");
check("toggle to dark sets picker #0d1117", await page.evaluate(() => document.getElementById("bgPicker").value) === "#0d1117");
check("aria-pressed true in dark", await page.getAttribute("#themeToggle", "aria-pressed") === "true");
check("icons in dark mode (moon shown, sun hidden)", await page.evaluate(() => {
  const s = document.getElementById("themeIconSun"), m = document.getElementById("themeIconMoon");
  const moonVisible = !m.hasAttribute("hidden") && getComputedStyle(m).display !== "none";
  const sunHidden = s.hasAttribute("hidden") || getComputedStyle(s).display === "none";
  return moonVisible && sunHidden;
}));
check("choice persists (mykk-bg)", await page.evaluate(() => { try { return localStorage.getItem("mykk-bg") === "#0d1117"; } catch (e) { return false; } }));
await page.click("#themeToggle");
check("toggle back to light", await page.evaluate(() => document.getElementById("bgPicker").value) === "#ffffff");

// -- ?name=: loading a file reflects its name into the URL, Clear removes it
await page.setInputFiles("#fileInput", FIXTURE_PNG);
await page.waitForFunction(() => !document.getElementById("btnClear").hidden, null, { timeout: 10000 });
check("load: URL reflects ?name=sample.png", await page.evaluate(() =>
  new URLSearchParams(location.search).get("name")) === "sample.png");
await page.click("#btnClear");
check("clear: ?name= removed from the URL", await page.evaluate(() =>
  new URLSearchParams(location.search).get("name")) === null);
await ctx.close();

// -- direct visit with ?name=: empty-state names the last-viewed file
const p3 = await browser.newContext().then((c) => c.newPage());
hook(p3);
await p3.goto(`http://localhost:${PORT}/?name=${encodeURIComponent("sample.png")}`, { waitUntil: "load", timeout: 30000 });
check("?name=: 'shared for' sub-line names the file", await p3.evaluate(() =>
  /shared for/.test(document.querySelector(".empty-sub").textContent) &&
  /sample\.png/.test(document.querySelector(".empty-sub").textContent)));
await p3.context().close();

// -- ?name= carrying markup renders as TEXT, never parsed as HTML (the read path)
const p4 = await browser.newContext().then((c) => c.newPage());
hook(p4);
const HOSTILE_NAME = "<img src=x onerror=alert(1)>.png";
await p4.goto(`http://localhost:${PORT}/?name=${encodeURIComponent(HOSTILE_NAME)}`, { waitUntil: "load", timeout: 30000 });
check("?name=: hostile markup shows as literal text, never parsed", await p4.evaluate((name) => {
  const sub = document.querySelector(".empty-sub");
  return sub.textContent.includes(name) && sub.querySelector("img") === null;
}, HOSTILE_NAME));
await p4.context().close();

// -- a hostile FILENAME on the error branch: showMsg() builds its card via
// .innerHTML (stageMsg.innerHTML = '<div>...' + esc(sub) + ...), which is a
// real sink that DOES receive the raw filename (reader.onerror calls
// showMsg("Couldn't read the file", file.name)). This is the failure path a
// hostile file is most likely to take, and it existed before this PR --
// proving it stays safe here rather than assuming esc() is applied
// everywhere it needs to be.
const ctx5 = await browser.newContext();
const p5 = await ctx5.newPage();
hook(p5);
const dialogs5 = [];
p5.on("dialog", async (d) => { dialogs5.push(d.message()); await d.dismiss(); });
// Force FileReader.readAsArrayBuffer to always error, so the real
// reader.onerror -> showMsg(title, file.name) branch fires deterministically,
// without needing a File that's genuinely unreadable.
await p5.addInitScript(() => {
  const OrigFR = window.FileReader;
  window.FileReader = function () {
    const r = new OrigFR();
    r.readAsArrayBuffer = function () {
      setTimeout(() => { if (typeof r.onerror === "function") r.onerror(new ProgressEvent("error")); }, 0);
    };
    return r;
  };
  window.FileReader.prototype = OrigFR.prototype;
});
await p5.goto(`http://localhost:${PORT}/`, { waitUntil: "load", timeout: 30000 });
const HOSTILE_FILENAME = "<img src=x onerror=alert(1)>.png";
const errFixture = join(FIX, HOSTILE_FILENAME);
writeFileSync(errFixture, TINY_PNG);
await p5.setInputFiles("#fileInput", errFixture);
await p5.waitForFunction(() => !document.getElementById("stageMsg").hidden, null, { timeout: 10000 });
check("error branch: hostile filename in showMsg() renders as literal text, never parsed, no alert", await p5.evaluate((name) => {
  const stageMsg = document.getElementById("stageMsg");
  return stageMsg.textContent.includes(name) && stageMsg.querySelector("img") === null;
}, HOSTILE_FILENAME) && dialogs5.length === 0);
await ctx5.close();

// -- fresh context with dark system scheme: must default dark
const ctx2 = await browser.newContext({ colorScheme: "dark" });
const p2 = await ctx2.newPage();
hook(p2);
await p2.goto(`http://localhost:${PORT}/`, { waitUntil: "load", timeout: 30000 });
check("system-dark default (#0d1117)", await p2.evaluate(() => document.getElementById("bgPicker").value) === "#0d1117");
await ctx2.close();

// -- Partial TIFF decode must be REPORTED, not silent.
//
// A multi-page TIFF whose pages this build cannot decode used to render the
// pages it could and say nothing, so the document came out short with no
// signal -- a failure that looks like success. Total loss was always honest
// (it throws "Unsupported TIFF (compression or layout)"); partial loss was
// the gap.
//
// The TIFFs are built here rather than committed as binaries because the
// thing under test IS the tag values -- which Compression code sits on which
// page -- and that must be readable in review, not hidden in 284 bytes of
// hex. Little-endian, uncompressed RGB strips, one IFD per page.
const tiffOf = (pages) => {
  const IFD = 2 + 10 * 12 + 4;                       // count + 10 entries + next-offset
  const datas = pages.map((p) => Buffer.alloc(Math.max(0, p.w * p.h * 3), 0x80));
  let cur = 8;
  const at = pages.map((p, i) => { const o = { ifd: cur, data: cur + IFD }; cur += IFD + datas[i].length; return o; });
  const out = Buffer.alloc(cur);
  out.write("II", 0); out.writeUInt16LE(42, 2); out.writeUInt32LE(8, 4);
  pages.forEach((p, i) => {
    let o = at[i].ifd;
    out.writeUInt16LE(10, o); o += 2;
    const e = (tag, type, count, val) => {
      out.writeUInt16LE(tag, o); out.writeUInt16LE(type, o + 2);
      out.writeUInt32LE(count, o + 4); out.writeUInt32LE(val, o + 8); o += 12;
    };
    e(256, 3, 1, p.w);            // ImageWidth  — 0 here means "decodes, but no pixels"
    e(257, 3, 1, p.h);            // ImageLength
    e(258, 3, 3, 8);              // BitsPerSample
    e(259, 3, 1, p.c);            // Compression — 1 = none, 8 = Deflate (needs pako)
    e(262, 3, 1, 2);              // Photometric = RGB
    e(273, 4, 1, at[i].data);     // StripOffsets
    e(277, 3, 1, 3);              // SamplesPerPixel
    e(278, 3, 1, p.h);            // RowsPerStrip
    e(279, 4, 1, datas[i].length);// StripByteCounts
    e(284, 3, 1, 1);              // PlanarConfiguration = chunky
    out.writeUInt32LE(i + 1 < pages.length ? at[i + 1].ifd : 0, o);
    datas[i].copy(out, at[i].data);
  });
  return out;
};

const tiffToast = async (name, pages) => {
  const f = join(FIX, name);
  writeFileSync(f, tiffOf(pages));
  const pg = await browser.newContext().then((c) => c.newPage());
  hook(pg);
  await pg.goto(`http://localhost:${PORT}/`, { waitUntil: "load", timeout: 30000 });
  await pg.setInputFiles("#fileInput", f);
  await pg.waitForFunction(() => document.body.classList.contains("viewing"), null, { timeout: 15000 }).catch(() => {});
  await pg.waitForTimeout(600);
  const t = await pg.evaluate(() => document.getElementById("toast").textContent);
  await pg.context().close();
  return t;
};

const OK2 = [{ w: 2, h: 2, c: 1 }, { w: 2, h: 2, c: 1 }];
check("TIFF: a Deflate page is reported, and names the codec",
  await tiffToast("mixed.tif", [{ w: 2, h: 2, c: 1 }, { w: 2, h: 2, c: 8 }])
    === "1 of 2 pages could not be decoded — unsupported compression: Deflate");

// A page that decodes but yields no pixels is a LAYOUT fault. It must not be
// reported as a compression problem — the two `continue`s are different bugs.
check("TIFF: a zero-dimension page is not blamed on compression",
  await tiffToast("zerodim.tif", [{ w: 2, h: 2, c: 1 }, { w: 0, h: 2, c: 1 }])
    === "1 of 2 pages could not be decoded — 1 with no image data");

check("TIFF: both failure kinds are counted and reported separately",
  await tiffToast("both.tif", [{ w: 2, h: 2, c: 1 }, { w: 2, h: 2, c: 8 }, { w: 0, h: 2, c: 1 }])
    === "2 of 3 pages could not be decoded — unsupported compression: Deflate; 1 with no image data");

// THE CONTROL. Without this, a counter one off-by-one away from firing on
// every file would still pass everything above — and a spurious warning reads
// as a feature, so it would rot quietly.
check("TIFF: a fully-decodable file produces NO message",
  await tiffToast("ok.tif", OK2) === "");

// -- opened from disk, as the README says: every script must load from index.html's
// own folder, not from the site's root
const FIXTURE_TIFF = join(FIX, "disk.tif");   // a TIFF, because it needs UTIF from vendor/
writeFileSync(FIXTURE_TIFF, tiffOf(OK2));
const pDisk = await browser.newContext().then((c) => c.newPage());
hook(pDisk);
await pDisk.goto(pathToFileURL(join(ROOT, "index.html")).href, { waitUntil: "load", timeout: 30000 });
await pDisk.setInputFiles("#fileInput", FIXTURE_TIFF);
check("opened from disk: a chosen TIFF is shown", await pDisk.waitForFunction(() => {
  const c = document.querySelector("#imgwrap canvas");
  return document.body.classList.contains("viewing") && c && c.width === 2 && c.height === 2;
}, null, { timeout: 10000 }).then(() => true, () => false));
await pDisk.context().close();

// -- footer year: comes from the visitor's clock, so set that clock to a later year
const pYear = await browser.newContext().then((c) => c.newPage());
hook(pYear);
await pYear.clock.setFixedTime(new Date("2031-06-15T12:00:00Z"));
await pYear.goto(`http://localhost:${PORT}/`, { waitUntil: "load", timeout: 30000 });
const footerYear = await pYear.evaluate(() => document.getElementById("footer-year").textContent);
check("footer shows the current year", footerYear === "2031", footerYear);
await pYear.context().close();

// -- static assertions
const sz = (p) => (existsSync(join(ROOT, p)) ? statSync(join(ROOT, p)).size : 0);
check("fonts present", sz("fonts/JetBrainsMono-Bold.subset.woff2") > 10000 && sz("fonts/JetBrainsMono-ExtraBold.subset.woff2") > 10000 && sz("fonts/OFL.txt") > 0);
check("favicon.ico present", sz("favicon.ico") > 2000);
check("site.webmanifest valid", (() => { try { return !!JSON.parse(readFileSync(join(ROOT, "site.webmanifest"), "utf8")).name; } catch (e) { return false; } })());
check("llms/ads/security.txt present", sz("llms.txt") > 0 && sz("ads.txt") > 0 && sz(".well-known/security.txt") > 0);
const csp = H["Content-Security-Policy"];
check("CSP allows self fonts + manifest", /font-src[^;]*'self'/.test(csp) && /manifest-src 'self'/.test(csp));
const idx = readFileSync(join(ROOT, "index.html"), "utf8");
check("head links (manifest + favicon.ico)", idx.includes('rel="manifest"') && idx.includes("/favicon.ico"));

// External-resource network noise (analytics offline) is allowed; CSP
// violations always fail. They are matched first, because Chromium prints the
// whole policy in the message, and the policy names the Plausible host.
const CSP = /Content Security Policy/i;
const ALLOW = [/plausible/i, /net::ERR/i, /Failed to load resource/i];
const real = errs.filter((e) => CSP.test(e) || !ALLOW.some((re) => re.test(e)));
check("no unexpected console/CSP errors", real.length === 0, real[0]);

// -- what the analytics server gets: never a file name, a link in a file, or a private referrer
await checkPageView({ browser, check, root: ROOT, port: PORT, sample: "page-view-sample.png", linked: false });

await browser.close();
server.close();

let failed = 0;
for (const [name, ok, detail] of results) {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${!ok && detail ? "  — " + String(detail).slice(0, 160) : ""}`);
  if (!ok) failed++;
}
console.log(`\n${results.length - failed}/${results.length} checks passed`);
process.exit(failed ? 1 : 0);
