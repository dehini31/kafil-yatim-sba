"use strict";
// Print sheets: places already-generated member card PDFs (100 x 135 mm) on standard paper, with crop marks.
// The card PDFs are embedded as vector pages (pdf-lib), never re-rendered: the sheet is exactly what the single card shows.
//
// Sides: "front" (default, unchanged output), "back", or "both".
// Back pages mirror the slot positions left <-> right (x' = W - x - w): after a flip about the page's vertical axis
// each back lands behind its own front. The card CONTENT is never mirrored, only its position on the sheet.
// "both" interleaves front page 1, back page 1, front page 2, back page 2… so a duplex printer always pairs them.
const {PDFDocument, StandardFonts, rgb} = require("pdf-lib");

const CARD = {w: 100, h: 135};          // mm, the only card size accepted on a sheet
const SIZE_TOLERANCE_MM = 0.5;
const MAX_MEMBERS = 40;
// Crop mark length / gap from the card edge / stroke, in mm. offset + len stays within the narrowest margin (5 mm).
const MARK = {len: 3, offset: 1, width: 0.25};
const SIDES = ["front", "back", "both"];

// Cards butt together (shared cut lines) and the block is centred, except "single" which sits at the top-left margin.
// duplex: the printer setting that turns the sheet about its vertical axis for that paper orientation.
const LAYOUTS = {
  "a4-4up": {label: "A4 عمودي · 4 بطاقات (2×2)", page: {w: 210, h: 297}, cols: 2, rows: 2, duplex: "long-edge"},
  "a5-2up": {label: "A5 أفقي · بطاقتان (2×1)", page: {w: 210, h: 148}, cols: 2, rows: 1, duplex: "short-edge"},
  "a4-single": {label: "A4 عمودي · بطاقة واحدة أعلى اليسار", page: {w: 210, h: 297}, cols: 1, rows: 1, origin: {x: 12, y: 12}, duplex: "long-edge"}
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const fail = (status, message) => Object.assign(new Error(message), {status});
const PT = 72 / 25.4;

// Validates the request body: {layout, memberIds: [uuid…], side?} (unique, 1..MAX_MEMBERS, side defaults to "front").
function parseRequest(input) {
  const src = input && typeof input === "object" ? input : {};
  if (!Object.hasOwn(LAYOUTS, src.layout)) throw fail(422, "تخطيط الطباعة غير صالح.");
  const side = src.side ?? "front";
  if (!SIDES.includes(side)) throw fail(422, "وجه الطباعة غير صالح.");
  const ids = src.memberIds;
  if (!Array.isArray(ids) || !ids.length) throw fail(422, "اختر بطاقة واحدة على الأقل.");
  if (ids.length > MAX_MEMBERS) throw fail(422, `الحد الأقصى ${MAX_MEMBERS} بطاقة في كل ورقة طباعة.`);
  if (!ids.every(id => typeof id === "string" && UUID.test(id))) throw fail(422, "معرّف بطاقة غير صالح.");
  if (new Set(ids).size !== ids.length) throw fail(422, "بطاقة مكررة في التحديد.");
  return {layout: src.layout, memberIds: ids, side};
}

// Pure geometry (mm, origin top-left): one entry per page, each with its card slots and cut lines.
// mirror: back-side placement (x' = W - x - w), same order of cards.
function planSheet(layoutId, count, {mirror = false} = {}) {
  const layout = LAYOUTS[layoutId];
  if (!layout) throw fail(422, "تخطيط الطباعة غير صالح.");
  const perPage = layout.cols * layout.rows;
  const blockW = layout.cols * CARD.w, blockH = layout.rows * CARD.h;
  const x0 = layout.origin ? layout.origin.x : (layout.page.w - blockW) / 2;
  const y0 = layout.origin ? layout.origin.y : (layout.page.h - blockH) / 2;
  const pages = [];
  for (let start = 0; start < count; start += perPage) {
    const slots = [];
    for (let i = 0; i < Math.min(perPage, count - start); i++) {
      const col = i % layout.cols, row = Math.floor(i / layout.cols);
      const x = x0 + col * CARD.w;
      slots.push({index: start + i, x: mirror ? layout.page.w - x - CARD.w : x, y: y0 + row * CARD.h, w: CARD.w, h: CARD.h});
    }
    pages.push({w: layout.page.w, h: layout.page.h, slots, cuts: cutLines(slots)});
  }
  return pages;
}
function cutLines(slots) {
  const uniq = values => [...new Set(values.map(v => Math.round(v * 1000) / 1000))].sort((a, b) => a - b);
  const xs = uniq(slots.flatMap(s => [s.x, s.x + s.w])), ys = uniq(slots.flatMap(s => [s.y, s.y + s.h]));
  return {xs, ys, left: Math.min(...xs), right: Math.max(...xs), top: Math.min(...ys), bottom: Math.max(...ys)};
}

// Page sequence for a side: [{side, plan, number, total}] in output order.
function sequence(layoutId, count, side) {
  const fronts = planSheet(layoutId, count), backs = planSheet(layoutId, count, {mirror: true});
  const total = fronts.length;
  const out = [];
  fronts.forEach((plan, i) => {
    if (side !== "back") out.push({side: "front", plan, number: i + 1, total});
    if (side !== "front") out.push({side: "back", plan: backs[i], number: i + 1, total});
  });
  return out;
}

async function embedCard(doc, bytes, label, wrongSize) {
  let page;
  // Private copy: pdf-lib ignores byteOffset, and small Node Buffers are views on a shared pool.
  try { [page] = await doc.embedPdf(new Uint8Array(bytes), [0]); } catch { throw fail(422, `ملف PDF تالف : ${label}`); }
  const w = page.width / PT, h = page.height / PT;
  if (Math.abs(w - CARD.w) > SIZE_TOLERANCE_MM || Math.abs(h - CARD.h) > SIZE_TOLERANCE_MM) wrongSize.push(label);
  return page;
}

// cards: [{label, bytes, back?}] in print order. Each must be a one-page 100 x 135 mm PDF (back too, when used).
async function buildPrintSheet(layoutId, cards, {side = "front"} = {}) {
  if (!cards.length || cards.length > MAX_MEMBERS) throw fail(422, "عدد البطاقات غير صالح.");
  if (!SIDES.includes(side)) throw fail(422, "وجه الطباعة غير صالح.");
  if (!LAYOUTS[layoutId]) throw fail(422, "تخطيط الطباعة غير صالح.");
  const doc = await PDFDocument.create();
  doc.setTitle(side === "front" ? "ورقة طباعة البطاقات" : side === "back" ? "ورقة طباعة البطاقات · الوجه الخلفي" : "ورقة طباعة البطاقات · الوجهان");
  doc.setCreator("kafil-yatim-sba");
  const embedded = {front: [], back: []}, wrongSize = [];
  for (const card of cards) {
    if (side !== "back") embedded.front.push(await embedCard(doc, card.bytes, card.label, wrongSize));
    if (side !== "front") {
      if (!card.back) throw fail(422, `الوجه الخلفي غير متاح : ${card.label}`);
      embedded.back.push(await embedCard(doc, card.back, card.label + " (الوجه الخلفي)", wrongSize));
    }
  }
  if (wrongSize.length) throw fail(422, `ورقة الطباعة تقبل فقط بطاقات ${CARD.w}×${CARD.h} ملم عمودية : ${wrongSize.join("، ")}`);

  const black = rgb(0, 0, 0);
  // Margin labels only on back / both sheets (front-only sheets stay exactly as before). Latin text: standard font, no embedding.
  const font = side === "front" ? null : await doc.embedFont(StandardFonts.Helvetica);
  const duplex = LAYOUTS[layoutId].duplex;
  for (const {side: face, plan, number, total} of sequence(layoutId, cards.length, side)) {
    const page = doc.addPage([plan.w * PT, plan.h * PT]);
    const X = mm => mm * PT, Y = mm => (plan.h - mm) * PT; // top-left mm -> PDF points
    for (const slot of plan.slots) {
      page.drawPage(embedded[face][slot.index], {x: X(slot.x), y: Y(slot.y + slot.h), width: X(slot.w), height: X(slot.h)});
    }
    const line = (x1, y1, x2, y2) => page.drawLine({start: {x: X(x1), y: Y(y1)}, end: {x: X(x2), y: Y(y2)}, thickness: MARK.width * PT, color: black});
    const {xs, ys, left, right, top, bottom} = plan.cuts;
    for (const x of xs) { // vertical cut lines: marks above and below the block
      line(x, top - MARK.offset, x, top - MARK.offset - MARK.len);
      line(x, bottom + MARK.offset, x, bottom + MARK.offset + MARK.len);
    }
    for (const y of ys) { // horizontal cut lines: marks left and right of the block
      line(left - MARK.offset, y, left - MARK.offset - MARK.len, y);
      line(right + MARK.offset, y, right + MARK.offset + MARK.len, y);
    }
    if (font) {
      // In the top margin, between the first two vertical cut marks (never over a mark or a card).
      const text = `${face.toUpperCase()} ${number}/${total} - duplex: flip on ${duplex} - print at 100%`;
      const size = 6, width = font.widthOfTextAtSize(text, size) / PT;
      const cx = (xs[0] + xs[1]) / 2;
      page.drawText(text, {x: X(cx - width / 2), y: Y(top - MARK.offset - MARK.len / 2) - size * 0.35, size, font, color: rgb(0.35, 0.35, 0.35)});
    }
  }
  return Buffer.from(await doc.save());
}

module.exports = {LAYOUTS, CARD, MAX_MEMBERS, MARK, SIDES, parseRequest, planSheet, sequence, buildPrintSheet};
