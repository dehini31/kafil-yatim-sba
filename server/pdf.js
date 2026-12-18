"use strict";
// Draws the card model straight into a PDF (vector text with real Arabic shaping, vector QR).
// No browser needed: works on any Node host.
const {PDFDocument, PDFHexString, rgb, pushGraphicsState, popGraphicsState, beginText, endText,
  setFontAndSize, setTextMatrix, setFillingColor, showText, moveTo, appendBezierCurve, closePath, clip, endPath} = require("pdf-lib");
const fontkit = require("@pdf-lib/fontkit");
const fs = require("node:fs");
const path = require("node:path");
const qr = require("./qr");
const {root} = require("./config");

const PT = 72 / 25.4;
const color = hex => rgb(parseInt(hex.slice(1, 3), 16) / 255, parseInt(hex.slice(3, 5), 16) / 255, parseInt(hex.slice(5, 7), 16) / 255);
const GREEN = "#163f38", GOLD = "#e9bd76", PHOTO_BG = "#21483f";

function circleOps(cx, cy, r) {
  const c = 0.5522847498 * r;
  return [moveTo(cx + r, cy), appendBezierCurve(cx + r, cy + c, cx + c, cy + r, cx, cy + r), appendBezierCurve(cx - c, cy + r, cx - r, cy + c, cx - r, cy),
    appendBezierCurve(cx - r, cy - c, cx - c, cy - r, cx, cy - r), appendBezierCurve(cx + c, cy - r, cx + r, cy - c, cx + r, cy), closePath()];
}

// Fonts and the logo are embedded once per document; member photos are cached by key.
async function createContext(doc, faces) {
  doc.registerFontkit(fontkit);
  // pdf-lib reads `.buffer` and ignores byteOffset: small Node Buffers are views on a shared pool, so give it private copies.
  const own = buffer => Uint8Array.from(buffer);
  const regular = await doc.embedFont(faces.regular.bytes, {subset: false});
  const bold = await doc.embedFont(faces.bold.bytes, {subset: false});
  // Images are embedded on first use only (a card without a banner / photo fallback carries no unused image).
  const lazy = file => { let promise; return () => promise ||= doc.embedJpg(own(fs.readFileSync(path.join(root, "assets", file)))); };
  const logo = lazy("logo.jpg"), wide = lazy("logo-wide.jpg");
  const photos = new WeakMap(); // by Buffer object: the same member's photo is embedded once, different photos never collide
  return {
    fonts: {regular, bold}, logo, wide,
    photo: async buffer => {
      if (!buffer) return logo();
      if (!photos.has(buffer)) photos.set(buffer, await doc.embedJpg(own(buffer)));
      return photos.get(buffer);
    }
  };
}

// Draws one card model with its top-left corner at (ox, oy) mm on the page.
async function drawCard(page, ctx, model, ox = 0, oy = 0) {
  const H = page.getHeight();
  const X = mm => (ox + mm) * PT, Y = mm => H - (oy + mm) * PT;
  const keys = {regular: page.node.newFontDictionary(ctx.fonts.regular.name, ctx.fonts.regular.ref), bold: page.node.newFontDictionary(ctx.fonts.bold.name, ctx.fonts.bold.ref)};

  page.drawRectangle({x: X(0), y: Y(model.h), width: model.w * PT, height: model.h * PT, color: color(GREEN)});

  // Gold rounded frame.
  const fr = model.frame, half = fr.bw / 2;
  const x0 = ox + fr.x + half, y0 = oy + fr.y + half, x1 = ox + fr.x + fr.w - half, y1 = oy + fr.y + fr.h - half, r = fr.r - half;
  const p = n => (n * PT).toFixed(3);
  page.drawSvgPath(`M ${p(x0 + r)} ${p(y0)} H ${p(x1 - r)} A ${p(r)} ${p(r)} 0 0 1 ${p(x1)} ${p(y0 + r)} V ${p(y1 - r)} A ${p(r)} ${p(r)} 0 0 1 ${p(x1 - r)} ${p(y1)} H ${p(x0 + r)} A ${p(r)} ${p(r)} 0 0 1 ${p(x0)} ${p(y1 - r)} V ${p(y0 + r)} A ${p(r)} ${p(r)} 0 0 1 ${p(x0 + r)} ${p(y0)} Z`,
    {x: 0, y: H, borderColor: color(GOLD), borderWidth: fr.bw * PT});

  for (const b of model.boxes) {
    if (b.kind === "text") {
      const face = b.bold ? model.faces.bold : model.faces.regular;
      const key = b.bold ? keys.bold : keys.regular;
      b.lines.forEach((line, i) => {
        const shaped = face.shape(line);
        const top = b.y + i * b.lh;
        const baseline = top + (b.lh - (face.ascent + face.descent) * b.size) / 2 + face.ascent * b.size;
        let pen = b.cx - shaped.width * b.size / 2;
        const ops = [beginText(), setFillingColor(color(b.color)), setFontAndSize(key, b.size * PT)];
        for (const g of shaped.glyphs) {
          if (g.id !== 0 || g.adv) {
            ops.push(setTextMatrix(1, 0, 0, 1, X(pen + g.dx * b.size), Y(baseline - g.dy * b.size)), showText(PDFHexString.of(g.id.toString(16).padStart(4, "0"))));
          }
          pen += g.adv * b.size;
        }
        ops.push(endText());
        page.pushOperators(...ops);
      });
    } else if (b.kind === "banner") {
      // white plate with rounded corners, the wide logo inside
      const x0 = X(b.x), x1 = X(b.x + b.w), r = b.r * PT;
      const y0 = (oy + b.y) * PT, y1 = (oy + b.y + b.h) * PT; // drawSvgPath is y-down from {y: H}, like the frame path above
      page.drawSvgPath(`M ${x0 + r} ${y0} H ${x1 - r} A ${r} ${r} 0 0 1 ${x1} ${y0 + r} V ${y1 - r} A ${r} ${r} 0 0 1 ${x1 - r} ${y1} H ${x0 + r} A ${r} ${r} 0 0 1 ${x0} ${y1 - r} V ${y0 + r} A ${r} ${r} 0 0 1 ${x0 + r} ${y0} Z`,
        {x: 0, y: H, color: color("#ffffff"), borderWidth: 0});
      const image = await ctx.wide();
      page.drawImage(image, {x: X(b.img.x), y: Y(b.img.y + b.img.h), width: b.img.w * PT, height: b.img.h * PT});
    } else if (b.kind === "photo") {
      const photo = await ctx.photo(model.photoBuffer); // embedded only when a photo is actually drawn
      const cx = X(b.x + b.d / 2), cy = Y(b.y + b.d / 2), R = b.d * PT / 2, bw = b.d * 0.7 / 24 * PT;
      page.drawCircle({x: cx, y: cy, size: R - bw / 2, color: color(PHOTO_BG), borderColor: color(GOLD), borderWidth: bw});
      const clipR = b.d * 22.6 / 48 * PT, box = b.d * 21.4 / 24 * PT;
      const scale = Math.max(box / photo.width, box / photo.height);
      const dw = photo.width * scale, dh = photo.height * scale;
      const left = cx - box / 2 + (box - dw) * 0.5, topY = cy + box / 2 - (box - dh) * 0.25; // object-position: 50% 25%
      page.pushOperators(pushGraphicsState(), ...circleOps(cx, cy, clipR), clip(), endPath());
      page.drawImage(photo, {x: left, y: topY - dh, width: dw, height: dh});
      page.pushOperators(popGraphicsState());
    } else if (b.kind === "dot") {
      page.drawCircle({x: X(b.cx), y: Y(b.cy), size: b.r * PT, color: color(GOLD)});
    } else if (b.kind === "rule") {
      page.drawRectangle({x: X(b.x), y: Y(b.y + b.h), width: b.w * PT, height: b.h * PT, color: color(GOLD)});
    } else if (b.kind === "qr") {
      const m = qr.matrix(model.publicUrl), n = m.length, total = n + 8, cell = b.s / total;
      page.drawRectangle({x: X(b.x), y: Y(b.y + b.s), width: b.s * PT, height: b.s * PT, color: color("#ffffff")});
      let d = "";
      m.forEach((row, ry) => {
        let cx = 0;
        while (cx < n) {
          if (!row[cx]) { cx++; continue; }
          let end = cx;
          while (end < n && row[end]) end++;
          d += `M ${p(ox + b.x + (cx + 4) * cell)} ${p(oy + b.y + (ry + 4) * cell)} h ${p((end - cx) * cell)} v ${p(cell)} h ${p(-(end - cx) * cell)} Z `;
          cx = end;
        }
      });
      page.drawSvgPath(d, {x: 0, y: H, color: color("#000000"), borderWidth: 0});
    }
  }
}

function newDocument() {
  return PDFDocument.create().then(doc => {
    doc.setTitle("بطاقة عضو · كافل اليتيم");
    doc.setProducer("Kafil El Yatim");
    return doc;
  });
}

// One card on a page of exactly the card's size (the stored PDF).
async function render(model) {
  const doc = await newDocument();
  if (model.title) doc.setTitle(model.title);
  const ctx = await createContext(doc, model.faces);
  const page = doc.addPage([model.w * PT, model.h * PT]);
  await drawCard(page, ctx, model);
  return {pdf: Buffer.from(await doc.save()), layout: model.layout};
}

// Print sheets. pages: [{pageMm: {w, h}, cards: [{model, x, y}], marks: [{x1,y1,x2,y2}]}]; markStyle: {weightPt, color}
async function renderSheets(pages, markStyle) {
  const doc = await newDocument();
  const first = pages.flatMap(p => p.cards)[0];
  if (!first) throw new Error("No cards to print");
  const ctx = await createContext(doc, first.model.faces); // every card shapes its text with these same faces
  if (pages.some(p => p.cards.some(c => c.model.faces !== first.model.faces))) throw new Error("Cards must share one set of fonts");
  for (const spec of pages) {
    const page = doc.addPage([spec.pageMm.w * PT, spec.pageMm.h * PT]);
    const H = page.getHeight();
    for (const c of spec.cards) await drawCard(page, ctx, c.model, c.x, c.y);
    for (const m of spec.marks) {
      page.drawLine({start: {x: m.x1 * PT, y: H - m.y1 * PT}, end: {x: m.x2 * PT, y: H - m.y2 * PT}, thickness: markStyle.weightPt, color: color(markStyle.color)});
    }
  }
  return Buffer.from(await doc.save());
}

module.exports = {render, renderSheets, close: async () => {}};
