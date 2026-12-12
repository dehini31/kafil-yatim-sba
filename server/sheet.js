"use strict";
// Single source of truth for card size and print-sheet geometry (all values in millimetres).
// Nothing else in the code base hard-codes these numbers.

// A6 is 105 x 148; this is slightly smaller so cards are easy to print and cut.
const CARD = {widthMm: 100, heightMm: 145};

const PAGES = {
  A4: {widthMm: 210, heightMm: 297},
  A5: {widthMm: 148, heightMm: 210}
};

// Crop marks: short ticks outside every card corner, never touching the card.
// gapMm: minimum clear space between the ticks of two neighbouring cards in a gutter.
const MARKS = {offsetMm: 0.5, lengthMm: 4, gapMm: 0.5, weightPt: 0.35, color: "#000000"};
// Upper bound for one print request (cards, not sheets): keeps a single render bounded.
const MAX_CARDS_PER_REQUEST = 400;

// Print modes. `card` = page is the card itself (the stored PDF, unchanged behaviour).
const LAYOUTS = {
  card: {label: "بطاقة واحدة بمقاسها (PDF)", page: null, orientation: "portrait", cols: 1, rows: 1, marginMm: 0, gutterMm: 0, anchor: "top-left", marks: false},
  single: {label: "A4 عمودي · بطاقة واحدة أعلى اليسار", page: "A4", orientation: "portrait", cols: 1, rows: 1, marginMm: 10, gutterMm: 0, anchor: "top-left", marks: true},
  "a4-4up": {label: "A4 عمودي · 4 بطاقات (2×2)", page: "A4", orientation: "portrait", cols: 2, rows: 2, marginMm: 0, gutterMm: 3, anchor: "center", marks: true},
  "a5-2up": {label: "A5 أفقي · بطاقتان (2×1)", page: "A5", orientation: "landscape", cols: 2, rows: 1, marginMm: 0, gutterMm: 3, anchor: "center", marks: true}
};
const SIDES = ["front", "back", "both"];
// Duplex printing flips the sheet left↔right, so the back of the card in column c must sit in column (cols-1-c).
const BACK_MIRROR = true;

const fail = message => Object.assign(new Error(message), {status: 422});

function pageOf(layout, card) {
  if (!layout.page) return {w: card.w, h: card.h};
  const {widthMm, heightMm} = PAGES[layout.page];
  return layout.orientation === "landscape" ? {w: heightMm, h: widthMm} : {w: widthMm, h: heightMm};
}

// Positions of every card slot on one sheet, plus crop marks. `card` = {w, h} in mm.
function planSheet(layoutName, card = {w: CARD.widthMm, h: CARD.heightMm}) {
  // own keys only: "constructor", "__proto__"... must not resolve to inherited Object.prototype members
  const layout = typeof layoutName === "string" && Object.hasOwn(LAYOUTS, layoutName) ? LAYOUTS[layoutName] : null;
  if (!layout) throw fail("نمط الطباعة غير معروف.");
  const page = pageOf(layout, card);
  const gridW = layout.cols * card.w + (layout.cols - 1) * layout.gutterMm;
  const gridH = layout.rows * card.h + (layout.rows - 1) * layout.gutterMm;
  if (gridW > page.w + 0.001 || gridH > page.h + 0.001) throw fail("مقاس البطاقة لا يتسع في الورقة المختارة.");
  const x0 = layout.anchor === "center" ? (page.w - gridW) / 2 : layout.marginMm;
  const y0 = layout.anchor === "center" ? (page.h - gridH) / 2 : layout.marginMm;
  if (x0 + gridW > page.w + 0.001 || y0 + gridH > page.h + 0.001) throw fail("مقاس البطاقة لا يتسع في الورقة المختارة.");
  const slots = [];
  for (let row = 0; row < layout.rows; row++) {
    for (let col = 0; col < layout.cols; col++) {
      slots.push({col, row, x: x0 + col * (card.w + layout.gutterMm), y: y0 + row * (card.h + layout.gutterMm)});
    }
  }
  // Duplex: after flipping the sheet about its vertical axis, the back of a card sits at the mirrored position
  // (x' = pageWidth - x - cardWidth) -- true for off-centre layouts too (e.g. a single card at the top-left).
  const backSlots = slots.map(s => ({...s, x: BACK_MIRROR ? page.w - s.x - card.w : s.x}));
  if (!slots.length) throw fail("نمط الطباعة غير صالح."); // a sheet must hold at least one card (guards every page loop)

  // Tick length is limited by the free space beside the cards: the page margin, or half a gutter (each neighbour gets its half).
  const room = [x0, page.w - (x0 + gridW), y0, page.h - (y0 + gridH)];
  const gutters = [];
  if (layout.cols > 1) gutters.push(layout.gutterMm);
  if (layout.rows > 1) gutters.push(layout.gutterMm);
  const limit = Math.min(
    MARKS.lengthMm,
    ...room.map(space => space - MARKS.offsetMm),
    ...gutters.map(g => g / 2 - MARKS.offsetMm - MARKS.gapMm / 2)
  );
  const markLength = layout.marks ? Math.round(limit * 100) / 100 : 0;
  const marksFor = list => {
    const out = [];
    if (markLength < 0.5) return out;
    for (const s of list) {
      for (const [cx, dx] of [[s.x, -1], [s.x + card.w, 1]]) {
        for (const [cy, dy] of [[s.y, -1], [s.y + card.h, 1]]) {
          out.push({x1: cx + dx * MARKS.offsetMm, y1: cy, x2: cx + dx * (MARKS.offsetMm + markLength), y2: cy});
          out.push({x1: cx, y1: cy + dy * MARKS.offsetMm, x2: cx, y2: cy + dy * (MARKS.offsetMm + markLength)});
        }
      }
    }
    return out;
  };
  return {name: layoutName, page, card, cols: layout.cols, rows: layout.rows, slots, backSlots, marks: marksFor(slots), backMarks: marksFor(backSlots), markLength, perSheet: slots.length};
}

module.exports = {CARD, PAGES, MARKS, MAX_CARDS_PER_REQUEST, LAYOUTS, SIDES, BACK_MIRROR, planSheet};
