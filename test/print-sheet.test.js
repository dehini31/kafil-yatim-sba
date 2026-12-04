"use strict";
const {test, before, after} = require("node:test");
const assert = require("node:assert/strict");
const {PDFDocument} = require("pdf-lib");
const sheet = require("../server/print-sheet");
const {startApp, client, photoDataUrl, waitFor} = require("./helpers");

const PT = 72 / 25.4;
const mm = pt => Math.round(pt / PT * 100) / 100;
async function fakeCard(wMm = 100, hMm = 135) {
  const doc = await PDFDocument.create();
  const page = doc.addPage([wMm * PT, hMm * PT]);
  page.drawRectangle({x: 0, y: 0, width: wMm * PT, height: hMm * PT});
  return Buffer.from(await doc.save());
}
const pageSizes = async bytes => (await PDFDocument.load(new Uint8Array(bytes))).getPages().map(p => ({w: mm(p.getWidth()), h: mm(p.getHeight())}));

/* ---------- geometry ---------- */
test("A4 portrait 4-up: 2x2 block of 100x135 mm centred, cards inside the page", () => {
  const [page, ...rest] = sheet.planSheet("a4-4up", 4);
  assert.equal(rest.length, 0);
  assert.deepEqual([page.w, page.h], [210, 297]);
  assert.deepEqual(page.slots.map(s => [s.x, s.y, s.w, s.h]), [[5, 13.5, 100, 135], [105, 13.5, 100, 135], [5, 148.5, 100, 135], [105, 148.5, 100, 135]]);
  assert.deepEqual(page.cuts.xs, [5, 105, 205]);
  assert.deepEqual(page.cuts.ys, [13.5, 148.5, 283.5]);
});

test("A5 landscape 2-up and pagination of the remainder", () => {
  const pages = sheet.planSheet("a5-2up", 3);
  assert.equal(pages.length, 2);
  assert.deepEqual([pages[0].w, pages[0].h], [210, 148]);
  assert.deepEqual(pages[0].slots.map(s => [s.x, s.y]), [[5, 6.5], [105, 6.5]]);
  assert.deepEqual(pages[1].slots.map(s => [s.index, s.x, s.y]), [[2, 5, 6.5]]);
  const a4 = sheet.planSheet("a4-4up", 9);
  assert.deepEqual(a4.map(p => p.slots.length), [4, 4, 1]);
});

test("single layout: one card per A4 page at the top-left margin", () => {
  const pages = sheet.planSheet("a4-single", 2);
  assert.equal(pages.length, 2);
  for (const p of pages) assert.deepEqual(p.slots.map(s => [s.x, s.y, s.w, s.h]), [[12, 12, 100, 135]]);
});

test("every slot and crop mark stays on the paper", () => {
  for (const id of Object.keys(sheet.LAYOUTS)) {
    for (const p of sheet.planSheet(id, 4)) {
      const reach = sheet.MARK.offset + sheet.MARK.len;
      assert.ok(p.cuts.left - reach >= 0 && p.cuts.right + reach <= p.w, id + " horizontal marks");
      assert.ok(p.cuts.top - reach >= 0 && p.cuts.bottom + reach <= p.h, id + " vertical marks");
    }
  }
});

test("request validation: layout, ids, duplicates and maximum", () => {
  const id = n => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
  assert.deepEqual(sheet.parseRequest({layout: "a4-4up", memberIds: [id(1)]}), {layout: "a4-4up", memberIds: [id(1)], side: "front"});
  for (const bad of [null, {}, {layout: "letter", memberIds: [id(1)]}, {layout: "__proto__", memberIds: [id(1)]},
    {layout: "a4-4up", memberIds: []}, {layout: "a4-4up", memberIds: "x"}, {layout: "a4-4up", memberIds: ["../../etc"]},
    {layout: "a4-4up", memberIds: [id(1), id(1)]},
    {layout: "a4-4up", memberIds: Array.from({length: sheet.MAX_MEMBERS + 1}, (_, i) => id(i))}]) {
    assert.throws(() => sheet.parseRequest(bad), e => e.status === 422, JSON.stringify(bad)?.slice(0, 80));
  }
});

/* ---------- PDF output ---------- */
test("built sheets have the right paper size and page count", async () => {
  const cards = await Promise.all([1, 2, 3, 4, 5].map(async i => ({label: "c" + i, bytes: await fakeCard()})));
  assert.deepEqual(await pageSizes(await sheet.buildPrintSheet("a4-4up", cards)), [{w: 210, h: 297}, {w: 210, h: 297}]);
  assert.deepEqual(await pageSizes(await sheet.buildPrintSheet("a5-2up", cards)), Array(3).fill({w: 210, h: 148}));
  assert.deepEqual(await pageSizes(await sheet.buildPrintSheet("a4-single", cards.slice(0, 1))), [{w: 210, h: 297}]);
});

test("cards that are not 100x135 mm portrait, or not PDFs, are refused", async () => {
  await assert.rejects(sheet.buildPrintSheet("a4-4up", [{label: "large", bytes: await fakeCard(120, 160)}]), e => e.status === 422 && /large/.test(e.message));
  await assert.rejects(sheet.buildPrintSheet("a4-4up", [{label: "landscape", bytes: await fakeCard(135, 100)}]), e => e.status === 422);
  await assert.rejects(sheet.buildPrintSheet("a4-4up", [{label: "junk", bytes: Buffer.from("not a pdf")}]), e => e.status === 422);
});

/* ---------- API ---------- */
let app, api, memberId;
before(async () => {
  app = await startApp();
  api = client(app.origin);
  await api.login();
  const r = await api.call("POST", "/api/members", {fullName: "عضو للطباعة", role: "عضو", expiresAt: "2100-01-01", photo: await photoDataUrl(), requestId: crypto.randomUUID()});
  assert.equal(r.status, 202);
  memberId = r.json.member.id;
  await waitFor(async () => (await api.call("GET", "/api/members/" + memberId)).json.member.pdf.state === "ready", {timeout: 60000});
});
after(async () => { await app.close(); });

test("print-sheet API requires a session and the CSRF header", async () => {
  const anon = client(app.origin);
  assert.equal((await anon.call("POST", "/api/print-sheet", {layout: "a4-4up", memberIds: [memberId]})).status, 401);
  assert.equal((await anon.call("GET", "/api/print-sheet")).status, 401);
  assert.equal((await api.call("POST", "/api/print-sheet", {layout: "a4-4up", memberIds: [memberId]}, {csrf: false})).status, 403);
  const crossOrigin = await fetch(app.origin + "/api/print-sheet", {method: "POST", body: "{}",
    headers: {"x-requested-with": "kafil-admin", origin: "https://evil.example", "content-type": "application/json"}});
  assert.equal(crossOrigin.status, 401); // no cookie from another site: refused before anything else
});

test("print-sheet API returns a PDF of ready cards and refuses bad selections", async () => {
  const ok = await api.call("POST", "/api/print-sheet", {layout: "a4-4up", memberIds: [memberId]}, {raw: true});
  assert.equal(ok.status, 200);
  assert.equal(ok.headers.get("content-type"), "application/pdf");
  assert.equal(ok.headers.get("cache-control"), "no-store");
  assert.deepEqual(await pageSizes(Buffer.from(await ok.arrayBuffer())), [{w: 210, h: 297}]);

  const meta = await api.call("GET", "/api/print-sheet");
  assert.equal(meta.status, 200);
  assert.deepEqual(meta.json.layouts.map(l => l.id), ["a4-4up", "a5-2up", "a4-single"]);

  assert.equal((await api.call("POST", "/api/print-sheet", {layout: "a3", memberIds: [memberId]})).status, 422);
  assert.equal((await api.call("POST", "/api/print-sheet", {layout: "a4-4up", memberIds: Array(41).fill(memberId)})).status, 422);
  const unknown = await api.call("POST", "/api/print-sheet", {layout: "a4-4up", memberIds: ["00000000-0000-4000-8000-000000000000"]});
  assert.equal(unknown.status, 404);

  // A card whose PDF is not ready is refused, without leaking file paths or stored data.
  const member = app.store.db.members.find(m => m.id === memberId);
  const saved = member.pdf;
  member.pdf = {state: "failed", error: "test"};
  try {
    const notReady = await api.call("POST", "/api/print-sheet", {layout: "a5-2up", memberIds: [memberId]});
    assert.equal(notReady.status, 409);
    assert.deepEqual(notReady.json.notReady, [memberId]);
    assert.doesNotMatch(notReady.text, /[\\/]pdf[\\/]|dataDir|passwordHash/);
  } finally { member.pdf = saved; }

  // The individual card PDF download is unaffected.
  assert.equal((await api.call("GET", `/api/members/${memberId}/card.pdf`, undefined, {raw: true})).status, 200);
});
