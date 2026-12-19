"use strict";
const {test, before, after} = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const {execFileSync} = require("node:child_process");
const sharp = require("sharp");
const {PNG} = require("pngjs");
const jsQR = require("jsqr");
const {startApp, client, photoDataUrl, waitFor} = require("./helpers");
const sheets = require("../server/sheet");
const print = require("../server/print");

let app, api, A, B;
const DPI = 200, PXMM = DPI / 25.4;

async function raster(pdfBuffer, name, page = 1) {
  const file = path.join(app.dir, name + ".pdf");
  fs.writeFileSync(file, pdfBuffer);
  const out = path.join(app.dir, name + "-" + page);
  execFileSync("pdftoppm", ["-r", String(DPI), "-f", String(page), "-l", String(page), "-png", "-singlefile", file, out]);
  return PNG.sync.read(fs.readFileSync(out + ".png"));
}
function pageInfo(pdfBuffer, name) {
  const file = path.join(app.dir, name + "-info.pdf");
  fs.writeFileSync(file, pdfBuffer);
  const text = execFileSync("pdfinfo", ["-f", "1", "-l", "9", "-box", file]).toString();
  const mm = pt => Math.round(pt * 25.4 / 72 * 10) / 10;
  const sizes = [...text.matchAll(/Page\s+\d+ size:\s+([\d.]+) x ([\d.]+) pts/g)].map(x => [mm(+x[1]), mm(+x[2])]);
  return {pages: +/Pages:\s+(\d+)/.exec(text)[1], sizes};
}
const px = (png, x, y) => { const i = (png.width * y + x) * 4; return [png.data[i], png.data[i + 1], png.data[i + 2]]; };
// Decode the QR inside a rectangle (mm) of the rasterised page.
function decodeAt(png, rect) {
  const x = Math.round(rect.x * PXMM), y = Math.round(rect.y * PXMM), w = Math.round(rect.w * PXMM), h = Math.round(rect.h * PXMM);
  const data = new Uint8ClampedArray(w * h * 4);
  for (let r = 0; r < h; r++) for (let c = 0; c < w; c++) {
    const s = ((y + r) * png.width + x + c) * 4, d = (r * w + c) * 4;
    data[d] = png.data[s]; data[d + 1] = png.data[s + 1]; data[d + 2] = png.data[s + 2]; data[d + 3] = 255;
  }
  const result = jsQR(data, w, h);
  return result && result.data;
}
// Bounding box (mm) of the card's green background inside a region.
function greenBox(png, region) {
  let x0 = Infinity, y0 = Infinity, x1 = -1, y1 = -1;
  const ys = Math.floor(region.y * PXMM), ye = Math.ceil((region.y + region.h) * PXMM), xs = Math.floor(region.x * PXMM), xe = Math.ceil((region.x + region.w) * PXMM);
  for (let y = Math.max(0, ys); y < Math.min(png.height, ye); y++) for (let x = Math.max(0, xs); x < Math.min(png.width, xe); x++) {
    const [r, g, b] = px(png, x, y);
    if (Math.abs(r - 0x16) < 14 && Math.abs(g - 0x3f) < 14 && Math.abs(b - 0x38) < 14) { x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x); y1 = Math.max(y1, y); }
  }
  return {x: x0 / PXMM, y: y0 / PXMM, w: (x1 - x0 + 1) / PXMM, h: (y1 - y0 + 1) / PXMM};
}
const dark = (png, xmm, ymm) => {
  const cx = Math.round(xmm * PXMM), cy = Math.round(ymm * PXMM);
  for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) {
    const [r, g, b] = px(png, cx + dx, cy + dy);
    if (r < 90 && g < 90 && b < 90) return true;
  }
  return false;
};
const near = (a, b, tol, label) => assert.ok(Math.abs(a - b) <= tol, `${label}: ${a.toFixed(2)} vs ${b} (±${tol})`);
const get = async (url, opts) => api.call("GET", url, undefined, {raw: true, ...opts});

async function createPublished(name, role, photo) {
  const r = await api.call("POST", "/api/members", {fullName: name, role, expiresAt: "2099-12-31", photo});
  return waitFor(async () => {
    const m = (await api.call("GET", "/api/members/" + r.json.member.id)).json.member;
    return m.publication.state === "published" && m.pdf.state === "ready" ? m : null;
  });
}

before(async () => {
  app = await startApp();
  api = client(app.origin);
  await api.login();
  const photo = await photoDataUrl();
  A = await createPublished("عضو ألف (TEST)", "مسؤول الإعلام", photo);
  B = await createPublished("عضو باء (TEST)", "أمين المال", photo);
});
after(async () => { await app.close(); });

test("constants: standard card is 100 x 145 mm and the stored PDF uses it", async () => {
  assert.deepEqual([sheets.CARD.widthMm, sheets.CARD.heightMm], [100, 145]);
  assert.deepEqual([A.pdf.config.widthMm, A.pdf.config.heightMm], [100, 145]);
  const pdf = Buffer.from(await (await get(`/api/members/${A.id}/card.pdf`)).arrayBuffer());
  assert.deepEqual(pageInfo(pdf, "stored"), {pages: 1, sizes: [[100, 145]]});
});

test("planSheet geometry: slots, gutters, margins and crop marks", () => {
  const single = sheets.planSheet("single");
  assert.deepEqual(single.page, {w: 210, h: 297});
  assert.deepEqual(single.slots, [{col: 0, row: 0, x: 10, y: 10}]);
  assert.equal(single.marks.length, 8);
  assert.equal(single.markLength, sheets.MARKS.lengthMm);

  const four = sheets.planSheet("a4-4up");
  assert.deepEqual(four.page, {w: 210, h: 297});
  assert.deepEqual(four.slots.map(s => [s.x, s.y]), [[3.5, 2], [106.5, 2], [3.5, 150], [106.5, 150]]);
  assert.equal(four.marks.length, 32);
  assert.ok(four.markLength > 0 && four.markLength <= 1.5 + 1e-9, "tick fits the 2 mm page margin");
  // ticks in a gutter: each neighbour gets half, so they never meet or overlap
  const inGutter = four.marks.filter(m => m.y1 === m.y2 && m.y1 === 2 && m.x1 > 103.5 && m.x2 < 106.5 || m.y1 === m.y2 && m.y1 === 2 && m.x2 > 103.5 && m.x1 < 106.5);
  assert.equal(inGutter.length, 2);
  const [first, second] = inGutter.map(m => [Math.min(m.x1, m.x2), Math.max(m.x1, m.x2)]).sort((a, b) => a[0] - b[0]);
  assert.ok(second[0] - first[1] >= sheets.MARKS.gapMm - 1e-9, `gutter ticks keep a clear gap: ${first} | ${second}`);

  const two = sheets.planSheet("a5-2up");
  assert.deepEqual(two.page, {w: 210, h: 148});
  assert.deepEqual(two.slots.map(s => [s.x, s.y]), [[3.5, 1.5], [106.5, 1.5]]);
  assert.equal(two.marks.length, 16);
  // marks never enter a card
  for (const plan of [single, four, two]) for (const m of plan.marks) {
    for (const s of plan.slots) {
      const inside = (x, y) => x > s.x + 1e-6 && x < s.x + plan.card.w - 1e-6 && y > s.y + 1e-6 && y < s.y + plan.card.h - 1e-6;
      assert.ok(!inside(m.x1, m.y1) && !inside(m.x2, m.y2));
    }
  }
  assert.throws(() => sheets.planSheet("a5-2up", {w: 120, h: 145}), /لا يتسع/);
  assert.throws(() => sheets.planSheet("nope"), /غير معروف/);
  // back side mirrors columns for duplex printing
  assert.deepEqual(two.backSlots.map(b => b.x), [106.5, 3.5], "a5-2up: the two backs swap sides");
  // single card top-left: after the flip its back is top-right (mirrored across the page width, not within the grid)
  assert.equal(single.backSlots[0].x, 100);
  assert.equal(single.backSlots[0].y, single.slots[0].y);
  // back crop marks surround the BACK card, and still never enter a card
  const bm = single.backMarks, back = single.backSlots[0];
  assert.ok(bm.length === 8 && bm.every(m => Math.min(m.x1, m.x2) >= back.x - sheets.MARKS.offsetMm - single.markLength - 1e-6 && Math.max(m.x1, m.x2) <= back.x + single.card.w + sheets.MARKS.offsetMm + single.markLength + 1e-6));
});

test("back side model: only the wide logo and the role title (plus ornament), no QR", () => {
  const config = print.normalizeConfig(null, {widthMm: 100, heightMm: 145, orientation: "portrait", fields: {logo: true, role: true}});
  const model = print.makeModel({member: {fullName: "اسم", role: "مسؤول الإعلام", expiresAt: "2099-01-01", memberNumber: "7"}, config, publicUrl: "https://dehini.com/kafil/members/abc12345/", side: "back"});
  const kinds = new Set(model.boxes.map(b => b.kind));
  assert.deepEqual([...kinds].filter(k => !["banner", "text", "dot", "rule"].includes(k)), [], "nothing but logo, role and ornament");
  assert.ok(kinds.has("banner") && kinds.has("text") && !kinds.has("qr") && !kinds.has("photo"));
  assert.ok(model.layout.fits);
  const texts = model.boxes.filter(b => b.kind === "text");
  assert.equal(texts.length, 1);
  assert.equal(texts[0].lines.join(" "), "مسؤول الإعلام");
  assert.ok(texts[0].size > 8, "role title is large");
  // a very long title wraps and still fits
  const long = print.makeModel({member: {role: "أمين المال المكلف بالشؤون الاجتماعية والتنسيق مع المكاتب البلدية"}, config, publicUrl: "https://x.test/", side: "back"});
  assert.ok(long.layout.fits && long.boxes.find(b => b.kind === "text").lines.length >= 2);
});

test("the banner constant matches assets/logo-wide.jpg, and the logo replaces the name lines on the front", async () => {
  const meta = await sharp(path.join(__dirname, "../assets/logo-wide.jpg")).metadata();
  const {BANNER} = require("../server/card");
  assert.ok(Math.abs(meta.width / meta.height - BANNER.aspect) < 0.002, `aspect ${meta.width}/${meta.height} vs ${BANNER.aspect}`);
  const base = {widthMm: 100, heightMm: 145, orientation: "portrait", fields: {}};
  const member = {fullName: "عضو", role: "عضو", expiresAt: "2099-01-01"};
  const lines = model => model.boxes.filter(b => b.kind === "text").flatMap(b => b.lines).join(" | ");
  const withLogo = print.makeModel({member, config: print.normalizeConfig({fields: {logo: true, association: true, office: true, qr: true, role: true}}, base), publicUrl: "https://x.test/"});
  assert.ok(withLogo.boxes.some(b => b.kind === "banner"));
  assert.ok(!lines(withLogo).includes("الجمعية الخيرية") && !lines(withLogo).includes("المكتب الولائي"), "names come from the logo, not repeated as text");
  const noLogo = print.makeModel({member, config: print.normalizeConfig({fields: {logo: false, association: true, office: true, qr: true, role: true}}, base), publicUrl: "https://x.test/"});
  assert.ok(!noLogo.boxes.some(b => b.kind === "banner"));
  assert.ok(lines(noLogo).includes("الجمعية الخيرية كافل اليتيم الوطنية") && lines(noLogo).includes("المكتب الولائي"), "without the logo the name lines come back");
  // the plate always fits inside the card, at any size, on both sides
  for (const [w, h, o] of [[100, 145, "portrait"], [60, 60, "portrait"], [145, 100, "landscape"], [300, 300, "portrait"], [50, 70, "portrait"]]) {
    for (const side of ["front", "back"]) {
      const m = print.makeModel({member, config: print.normalizeConfig({widthMm: w, heightMm: h, orientation: o, fields: {logo: true, role: true, qr: true}}, base), publicUrl: "https://x.test/", side});
      const f = m.frame;
      for (const b of m.boxes.filter(x => x.kind === "banner")) assert.ok(b.x >= f.x && b.x + b.w <= f.x + f.w && b.y >= f.y && b.y + b.h <= f.y + f.h, `banner inside frame ${w}x${h} ${o} ${side}`);
    }
  }
});

test("the logo plate sits just under the frame, at the same height on the front and on the back", () => {
  const base = {widthMm: 100, heightMm: 145, orientation: "portrait", fields: {}};
  const config = print.normalizeConfig({fields: {logo: true, role: true, expiry: true, qr: true, photo: true, name: true}}, base);
  const member = {fullName: "عبد الرحمن محمد الأمين", role: "مسؤول الإعلام", expiresAt: "2099-01-01"};
  for (const [w, h] of [[100, 145], [120, 160], [90, 130]]) {
    const cfg = print.normalizeConfig({widthMm: w, heightMm: h, fields: config.fields}, base);
    const front = print.makeModel({member, config: cfg, publicUrl: "https://x.test/"});
    const back = print.makeModel({member, config: cfg, publicUrl: "https://x.test/", side: "back"});
    const f = front.boxes.find(b => b.kind === "banner"), b = back.boxes.find(x => x.kind === "banner");
    assert.ok(Math.abs(f.y - b.y) < 1e-6, `same plate height on both sides at ${w}x${h}`);
    const frameInner = front.frame.y + front.frame.bw;
    assert.ok(f.y - frameInner < 5 * front.u, `plate hugs the top frame (${(f.y - frameInner).toFixed(1)} mm) at ${w}x${h}`);
    // nothing overlaps the plate and the rest of the front stays below it
    for (const box of front.boxes.filter(x => x !== f)) assert.ok((box.y ?? box.cy - box.r) >= f.y + f.h - 1e-6, `${box.kind} below the plate`);
  }
});

test("back side: opt-in fields like the front", () => {
  const bare = {widthMm: 100, heightMm: 145, orientation: "portrait", fields: {}};
  const empty = print.makeModel({member: {role: "مسؤول"}, config: bare, publicUrl: "https://x.test/", side: "back"});
  assert.equal(empty.boxes.some(b => b.kind === "banner" || b.kind === "text"), false, "missing fields are off, as on the front");
});

test("back side honours the role field", () => {
  const config = print.normalizeConfig({fields: {role: false}}, {widthMm: 100, heightMm: 145, orientation: "portrait", fields: {logo: true, role: true}});
  const model = print.makeModel({member: {role: "مسؤول الإعلام"}, config, publicUrl: "https://x.test/", side: "back"});
  assert.equal(model.boxes.filter(b => b.kind === "text").length, 0, "role hidden when its field is off");
  assert.ok(model.boxes.some(b => b.kind === "banner") && model.layout.fits);
});

test("single: one card top-left with crop marks, QR scans", async () => {
  const r = await get(`/api/members/${A.id}/sheet.pdf?layout=single&side=front`);
  assert.equal(r.status, 200);
  const pdf = Buffer.from(await r.arrayBuffer());
  assert.deepEqual(pageInfo(pdf, "single"), {pages: 1, sizes: [[210, 297]]});
  const png = await raster(pdf, "single");
  const box = greenBox(png, {x: 0, y: 0, w: 210, h: 297});
  near(box.x, 10, 0.4, "left"); near(box.y, 10, 0.4, "top"); near(box.w, 100, 0.5, "width"); near(box.h, 145, 0.5, "height");
  assert.equal(decodeAt(png, {x: 10, y: 10, w: 100, h: 145}), A.url);
  // crop marks outside the four corners, on the extended card edges
  const L = sheets.MARKS.offsetMm + 1;
  for (const [x, y] of [[10, 10], [110, 10], [10, 155], [110, 155]]) {
    const dx = x === 10 ? -1 : 1, dy = y === 10 ? -1 : 1;
    assert.ok(dark(png, x + dx * L, y), `horizontal tick at ${x},${y}`);
    assert.ok(dark(png, x, y + dy * L), `vertical tick at ${x},${y}`);
  }
  assert.ok(!dark(png, 150, 150), "nothing else on the sheet");
});

test("single, both sides: the back is drawn top-right (behind the front after a flip), with its own crop marks", async () => {
  const r = await api.call("POST", "/api/print-sheet", {layout: "single", side: "both", memberIds: [A.id], copies: 1}, {raw: true});
  const pdf = Buffer.from(await r.arrayBuffer());
  assert.equal(pageInfo(pdf, "singleboth").pages, 2);
  const front = await raster(pdf, "singleboth", 1), back = await raster(pdf, "singleboth", 2);
  const f = greenBox(front, {x: 0, y: 0, w: 210, h: 297}), b = greenBox(back, {x: 0, y: 0, w: 210, h: 297});
  near(f.x, 10, 0.4, "front x"); near(b.x, 100, 0.4, "back x"); near(b.y, 10, 0.4, "back y"); near(b.w, 100, 0.5, "back w");
  assert.ok(dark(back, 100 - 0.5 - 1, 10), "tick left of the back's top-left corner");
  assert.ok(dark(back, 200 + 0.5 + 1, 10), "tick right of the back's top-right corner");
  assert.ok(!dark(back, 10 - 0.5 - 1, 10), "no mark where the front card was");
});

test("a4-4up: 2 x 2 cards on A4 with gutters and crop marks", async () => {
  const r = await get(`/api/members/${A.id}/sheet.pdf?layout=a4-4up&side=front`);
  const pdf = Buffer.from(await r.arrayBuffer());
  assert.deepEqual(pageInfo(pdf, "four"), {pages: 1, sizes: [[210, 297]]});
  const png = await raster(pdf, "four");
  for (const s of sheets.planSheet("a4-4up").slots) {
    const box = greenBox(png, {x: s.x - 1, y: s.y - 1, w: 102, h: 147});
    near(box.x, s.x, 0.4, "x"); near(box.y, s.y, 0.4, "y"); near(box.w, 100, 0.5, "w"); near(box.h, 145, 0.5, "h");
    assert.equal(decodeAt(png, {x: s.x, y: s.y, w: 100, h: 145}), A.url, `QR at ${s.x},${s.y}`);
  }
  // a mark sits in the 3 mm gutter between the columns, level with the card edge
  assert.ok(dark(png, 3.5 + 100 + 0.5 + 0.3, 2), "gutter tick");
  // two members -> one card each, remaining slots empty
  const two = await api.call("POST", "/api/print-sheet", {layout: "a4-4up", side: "front", memberIds: [A.id, B.id]}, {raw: true});
  const png2 = await raster(Buffer.from(await two.arrayBuffer()), "four2");
  const slots = sheets.planSheet("a4-4up").slots;
  assert.equal(decodeAt(png2, {x: slots[0].x, y: slots[0].y, w: 100, h: 145}), A.url);
  assert.equal(decodeAt(png2, {x: slots[1].x, y: slots[1].y, w: 100, h: 145}), B.url);
  assert.equal(decodeAt(png2, {x: slots[2].x, y: slots[2].y, w: 100, h: 145}), null, "empty slot");
});

test("a5-2up both sides: A5 landscape, fronts then mirrored backs", async () => {
  const captured = {};
  const original = app.service.pdf.renderSheets;
  app.service.pdf.renderSheets = async (pages, ...rest) => { captured.pages = pages; return original(pages, ...rest); };
  let r;
  try {
    r = await api.call("POST", "/api/print-sheet", {layout: "a5-2up", side: "both", memberIds: [A.id, B.id]}, {raw: true});
  } finally {
    app.service.pdf.renderSheets = original; // never leave the wrapper installed for later tests
  }
  assert.equal(r.status, 200);
  const pdf = Buffer.from(await r.arrayBuffer());
  assert.deepEqual(pageInfo(pdf, "a5"), {pages: 2, sizes: [[210, 148], [210, 148]]});
  const [s0, s1] = sheets.planSheet("a5-2up").slots;
  const front = await raster(pdf, "a5", 1), back = await raster(pdf, "a5", 2);
  for (const s of [s0, s1]) { const box = greenBox(front, {x: s.x - 1, y: s.y - 1, w: 102, h: 147}); near(box.x, s.x, 0.4, "x"); near(box.h, 145, 0.5, "h"); }
  assert.equal(decodeAt(front, {x: s0.x, y: s0.y, w: 100, h: 145}), A.url);
  assert.equal(decodeAt(front, {x: s1.x, y: s1.y, w: 100, h: 145}), B.url);
  // duplex: the back of A (left on the front) is on the right, the back of B on the left
  for (const s of [s0, s1]) { const box = greenBox(back, {x: s.x - 1, y: s.y - 1, w: 102, h: 147}); near(box.x, s.x, 0.4, "back x"); near(box.h, 145, 0.5, "back h"); }
  const backs = captured.pages[1].cards;
  assert.equal(backs[0].model.boxes.find(b => b.kind === "text").lines.join(" "), "مسؤول الإعلام");
  assert.equal(backs[0].x, s1.x, "A's back on the right");
  assert.equal(backs[1].model.boxes.find(b => b.kind === "text").lines.join(" "), "أمين المال");
  assert.equal(backs[1].x, s0.x, "B's back on the left");
  assert.equal(decodeAt(back, {x: s0.x, y: s0.y, w: 100, h: 145}), null, "no QR on the back");
  // the white plate is drawn behind the logo: white just inside its top edge, card green just above it
  const white = ([r, g, b]) => r > 235 && g > 235 && b > 235;
  for (const c of backs) {
    const plate = c.model.boxes.find(b => b.kind === "banner");
    const at = (dx, dy) => px(back, Math.round((c.x + plate.x + dx) * PXMM), Math.round((c.y + plate.y + dy) * PXMM));
    assert.ok(white(at(plate.w / 2, 0.6)), "inside the plate, near its top edge, is white");
    assert.ok(!white(at(plate.w / 2, -1.5)), "just above the plate is the card colour");
  }
  // back-only and the stored default stay available
  const only = Buffer.from(await (await get(`/api/members/${A.id}/sheet.pdf?layout=a5-2up&side=back&copies=2`)).arrayBuffer());
  assert.equal(pageInfo(only, "a5back").pages, 1);
  const card = Buffer.from(await (await get(`/api/members/${A.id}/sheet.pdf?layout=card&side=both`)).arrayBuffer());
  assert.deepEqual(pageInfo(card, "cardboth"), {pages: 2, sizes: [[100, 145], [100, 145]]});
});

test("renderSheets: different photos stay different, photos are embedded only when drawn", async () => {
  const pdfModule = require("../server/pdf");
  const jpg = color => sharp({create: {width: 300, height: 300, channels: 3, background: color}}).jpeg().toBuffer();
  const [red, blue] = [await jpg("#cc2222"), await jpg("#2222cc")];
  const base = {widthMm: 100, heightMm: 145, orientation: "portrait", fields: {logo: true, role: true, expiry: true, qr: true}};
  const withPhoto = print.normalizeConfig({fields: {photo: true}}, base), noPhoto = print.normalizeConfig(null, base);
  const model = (buffer, config) => print.makeModel({member: {fullName: "ع", role: "ع", expiresAt: "2099-01-01"}, config, publicUrl: "https://x.test/m/", photoBuffer: buffer});
  const images = async (cards, name) => {
    const file = path.join(app.dir, name + ".pdf");
    fs.writeFileSync(file, await pdfModule.renderSheets([{pageMm: {w: 210, h: 297}, marks: [], cards}], sheets.MARKS));
    // pdfimages lists every placement; count distinct embedded image objects (the "object ID" column)
    const rows = execFileSync("pdfimages", ["-list", file]).toString().trim().split("\n").slice(2).map(line => line.trim().split(/\s+/));
    return new Set(rows.map(c => c[10] + " " + c[11])).size;
  };
  // two cards, two different photos, no key anywhere: logo + 2 photos
  assert.equal(await images([{model: model(red, withPhoto), x: 5, y: 5}, {model: model(blue, withPhoto), x: 105, y: 5}], "photos2"), 3);
  // the same photo twice is embedded once: logo + 1 photo
  assert.equal(await images([{model: model(red, withPhoto), x: 5, y: 5}, {model: model(red, withPhoto), x: 105, y: 5}], "photos1"), 2);
  // a photo that the layout does not draw is not embedded: logo only
  assert.equal(await images([{model: model(red, noPhoto), x: 5, y: 5}], "nophoto"), 1);
  await assert.rejects(pdfModule.renderSheets([{pageMm: {w: 210, h: 297}, marks: [], cards: []}], sheets.MARKS), /No cards/);
});

test("back-only sheets do not touch photos or build front models", async () => {
  const reads = [];
  const original = app.service.photoBuffer;
  app.service.photoBuffer = function (m) { reads.push(m.id); return original.call(this, m); };
  try {
    const back = await api.call("POST", "/api/print-sheet", {layout: "a4-4up", side: "back", memberIds: [A.id, B.id]}, {raw: true});
    assert.equal(back.status, 200);
    assert.deepEqual(reads, [], "no photo read for a back-only request");
    // front without the photo field enabled: still no photo read
    const front = await api.call("POST", "/api/print-sheet", {layout: "single", side: "front", memberIds: [A.id]}, {raw: true});
    assert.equal(front.status, 200);
    assert.deepEqual(reads, [], "photo field off: nothing read");
    const withPhoto = await api.call("POST", "/api/print-sheet", {layout: "single", side: "front", memberIds: [A.id], config: {fields: {photo: true}}}, {raw: true});
    assert.equal(withPhoto.status, 200);
    assert.deepEqual(reads, [A.id], "photo read only when the front prints it");
  } finally {
    app.service.photoBuffer = original;
  }
});

test("layout names are matched as own keys: prototype names are refused, not looped on", async () => {
  for (const bad of ["constructor", "__proto__", "toString", "hasOwnProperty", "valueOf"]) {
    assert.throws(() => sheets.planSheet(bad), /غير معروف/, bad);
    const started = Date.now();
    const r = await get(`/api/members/${A.id}/sheet.pdf?layout=${bad}&side=front`);
    assert.equal(r.status, 422, bad);
    const post = await api.call("POST", "/api/print-sheet", {layout: bad, memberIds: [A.id]});
    assert.equal(post.status, 422, bad);
    assert.ok(Date.now() - started < 2000, "answered immediately");
  }
  assert.equal(sheets.planSheet("a4-4up").perSheet, 4, "real layouts still work");
});

test("sheet API validation and authorisation", async () => {
  assert.equal((await get(`/api/members/${A.id}/sheet.pdf?layout=bogus`)).status, 422);
  assert.equal((await get(`/api/members/${A.id}/sheet.pdf?layout=single&side=sideways`)).status, 422);
  assert.equal((await get(`/api/members/${A.id}/sheet.pdf?layout=single&copies=0`)).status, 422);
  assert.equal((await api.call("POST", "/api/print-sheet", {layout: "single", memberIds: []})).status, 422);
  // the cap is on the total number of cards in a request, not only per member
  const tooMany = await api.call("POST", "/api/print-sheet", {layout: "a4-4up", memberIds: [A.id, B.id], copies: sheets.MAX_CARDS_PER_REQUEST / 2 + 1});
  assert.equal(tooMany.status, 422);
  assert.match(tooMany.json.error, /400/);
  assert.equal((await api.call("POST", "/api/print-sheet", {layout: "single", memberIds: ["00000000-0000-4000-8000-000000000000"]})).status, 404);
  const anon = client(app.origin);
  assert.equal((await anon.call("GET", `/api/members/${A.id}/sheet.pdf?layout=single`)).status, 401);
  assert.equal((await anon.call("POST", "/api/print-sheet", {layout: "single", memberIds: [A.id]})).status, 401);
  // a card too wide for the sheet is refused, not clipped
  await api.call("PUT", `/api/members/${B.id}/print`, {config: {widthMm: 120, heightMm: 145}});
  try {
    assert.equal((await api.call("POST", "/api/print-sheet", {layout: "a5-2up", memberIds: [B.id]})).status, 422);
  } finally {
    await api.call("PUT", `/api/members/${B.id}/print`, {config: null}); // always restore B's settings
  }
});

test("sheet download uses the print settings sent with the request (unsaved form values)", async () => {
  assert.equal(A.print, null, "nothing saved for this card");
  const r = await api.call("POST", "/api/print-sheet", {layout: "card", side: "front", memberIds: [A.id], config: {widthMm: 90, heightMm: 130}}, {raw: true});
  assert.equal(r.status, 200);
  assert.deepEqual(pageInfo(Buffer.from(await r.arrayBuffer()), "override"), {pages: 1, sizes: [[90, 130]]});
  const saved = (await api.call("GET", "/api/members/" + A.id)).json.member;
  assert.equal(saved.print, null, "the request did not save anything");
  // without `config` the saved/default settings apply
  const plain = await api.call("POST", "/api/print-sheet", {layout: "card", side: "front", memberIds: [A.id]}, {raw: true});
  assert.deepEqual(pageInfo(Buffer.from(await plain.arrayBuffer()), "plain").sizes, [[100, 145]]);
  assert.equal((await api.call("POST", "/api/print-sheet", {layout: "card", memberIds: [A.id], config: {widthMm: 5, heightMm: 5}})).status, 422);
  assert.equal((await api.call("POST", "/api/print-sheet", {layout: "card", memberIds: [A.id, B.id], config: {widthMm: 90, heightMm: 130}})).status, 422);
});

test("batch with mixed per-card sizes prints at the default size instead of failing", async () => {
  await api.call("PUT", `/api/members/${B.id}/print`, {config: {widthMm: 100, heightMm: 135}}); // B keeps an old per-card size
  try {
    const r = await api.call("POST", "/api/print-sheet", {layout: "a4-4up", side: "both", memberIds: [A.id, B.id]}, {raw: true});
    assert.equal(r.status, 200);
    assert.equal(r.headers.get("x-sheet-unified"), "1", "the caller is told sizes were unified");
    const pdf = Buffer.from(await r.arrayBuffer());
    assert.deepEqual(pageInfo(pdf, "mixed"), {pages: 2, sizes: [[210, 297], [210, 297]]});
    const png = await raster(pdf, "mixed");
    const [s0, s1] = sheets.planSheet("a4-4up").slots;
    for (const s of [s0, s1]) { const box = greenBox(png, {x: s.x - 1, y: s.y - 1, w: 102, h: 147}); near(box.h, 145, 0.5, "default card height"); }
    assert.equal(decodeAt(png, {x: s1.x, y: s1.y, w: 100, h: 145}), B.url, "B is printed too");
    // uniform selections are not flagged
    const same = await api.call("POST", "/api/print-sheet", {layout: "a4-4up", side: "front", memberIds: [A.id]}, {raw: true});
    assert.equal(same.headers.get("x-sheet-unified"), "0");
  } finally {
    await api.call("PUT", `/api/members/${B.id}/print`, {config: null});
  }
});

test("preview can show the back side", async () => {
  const pv = await api.call("POST", "/api/print-preview", {memberId: A.id, side: "back"});
  assert.equal(pv.status, 200);
  const html = (await api.call("GET", "/api/print-preview/" + pv.json.token)).text;
  assert.ok(!html.includes('id="qr"') && !html.includes("صالحة إلى") && html.includes("<img"), "back has the logo and no QR or validity line");
  assert.equal((await api.call("POST", "/api/print-preview", {memberId: A.id, side: "x"})).status, 422);
  // samples for review (written when SAMPLES_DIR is set)
  if (process.env.SAMPLES_DIR) {
    fs.mkdirSync(process.env.SAMPLES_DIR, {recursive: true});
    for (const [layout, side] of [["single", "both"], ["a4-4up", "both"], ["a5-2up", "both"]]) {
      const pdf = await api.call("POST", "/api/print-sheet", {layout, side, memberIds: [A.id, B.id], copies: layout === "single" ? 1 : undefined}, {raw: true});
      fs.writeFileSync(path.join(process.env.SAMPLES_DIR, `sample-${layout}.pdf`), Buffer.from(await pdf.arrayBuffer()));
    }
  }
});
