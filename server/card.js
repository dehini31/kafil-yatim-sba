"use strict";
// Layout model of the printed card. One model feeds both the PDF drawing and the HTML preview,
// so what you preview is what prints. Units: millimetres, origin top-left, y down.
const qr = require("./qr");
const {CARD} = require("./sheet");
const {loadFaces, wrap} = require("./text");

const ASSOCIATION = "الجمعية الخيرية كافل اليتيم الوطنية";
const OFFICE = "المكتب الولائي سيدي بلعباس";
const MIN_MODULE_MM = 0.33; // below this a phone camera struggles to resolve the QR on paper
const dmy = d => d.split("-").reverse().join("/");
// The wide logo (assets/logo-wide.*) already carries the association's Arabic and English names and the wilaya,
// so it replaces the old round logo + name lines. It sits on a white plate: its green Arabic text needs a light ground.
// aspect = width / height of assets/logo-wide.jpg (a test keeps this in step with the file).
const BANNER = {aspect: 1014 / 296, radiusU: 3.2, padXU: 3, padYU: 2.2};
function bannerItem(maxW, k, u, widthLimit = Infinity) {
  const plateW = Math.min(maxW, widthLimit) * k;
  const imgW = plateW - 2 * BANNER.padXU * u * k, imgH = imgW / BANNER.aspect;
  return {kind: "banner", plateW, h: imgH + 2 * BANNER.padYU * u * k, imgW, imgH, padX: BANNER.padXU * u * k, padY: BANNER.padYU * u * k, r: BANNER.radiusU * u};
}
function bannerBox(it, cx, y) {
  const x = cx - it.plateW / 2;
  return {kind: "banner", x, y, w: it.plateW, h: it.h, r: it.r, img: {x: x + it.padX, y: y + it.padY, w: it.imgW, h: it.imgH}};
}
const GOLD = "#e9bd76", LIGHT_GOLD = "#f5d299", WHITE = "#fffefa", SOFT = "#e3eee8";

function textBlock(face, str, sizeMm, lhf, color, bold, maxW) {
  const lines = wrap(face, str, sizeMm, maxW);
  return {kind: "text", lines, size: sizeMm, lh: sizeMm * lhf, bold, color, face, h: lines.length * sizeMm * lhf};
}

function layoutCard({member, config, publicUrl, photoBuffer, size}) {
  const {w, h} = size;
  const landscape = w > h;
  const short = Math.min(w, h), long = Math.max(w, h);
  const u = Math.min(short / CARD.widthMm, long / CARD.heightMm); // design reference = the standard card size
  const f = config.fields;
  const faces = loadFaces();
  const qrMm = Math.round(36 * u * 10) / 10;
  const modules = qr.modules(publicUrl) + 8;
  const left = (3.2 + 0.4 + 2.4) * u, top = (3.2 + 0.4 + 3.5) * u;
  const cw = w - 2 * left, ch = h - 2 * top;
  const mainW = landscape ? cw - qrMm - 2 * u : cw;
  const showRole = !!(f.role && member.role);
  const issues = [];


  function build(k) {
    const regular = faces.regular, bold = faces.bold;
    const groups = [];
    const head = [], who = [], tail = [];
    if (f.logo) head.push(bannerItem(mainW, k, u)); // carries the names: no separate association / office lines
    else {
      if (f.association) head.push(textBlock(bold, ASSOCIATION, 4.9 * k * u, 1.3, WHITE, true, mainW));
      if (f.office) head.push(textBlock(regular, OFFICE, 4 * k * u, 1.3, GOLD, false, mainW));
    }
    if (f.photo) who.push({kind: "photo", d: 24 * k * u, h: 24 * k * u});
    let nameWrapped = false;
    if (f.name) {
      let size = 6.4 * k * u;
      const min = size * 0.55;
      let item = textBlock(bold, member.fullName, size, 1.25, WHITE, true, mainW);
      while (item.lines.length > 2 && size > min) { size *= 0.96; item = textBlock(bold, member.fullName, size, 1.25, WHITE, true, mainW); }
      nameWrapped = item.lines.length > 3;
      who.push(item);
    }
    if (showRole) tail.push(f.name
      ? textBlock(bold, member.role, 4.6 * k * u, 1.3, LIGHT_GOLD, true, mainW)
      : textBlock(bold, member.role, 7.4 * k * u, 1.3, WHITE, true, mainW));
    if ((showRole || f.expiry) && (f.expiry || f.number)) tail.push({kind: "rule", w: 14 * u, h: 0.35 * u});
    if (f.expiry) tail.push({
      kind: "stack", gap: 0,
      items: [textBlock(regular, "صالحة إلى", 3.4 * k * u, 1.5, SOFT, false, mainW), textBlock(bold, dmy(member.expiresAt), 6.2 * k * u, 1.3, WHITE, true, mainW)]
    });
    if (f.number && member.memberNumber) tail.push(textBlock(regular, "رقم العضوية : " + member.memberNumber, 3.3 * k * u, 1.5, SOFT, false, mainW));
    const packs = [["head", head], ["who", who]];
    if (!landscape && f.qr) packs.push(["qr", [{kind: "qr", s: qrMm, h: qrMm}]]);
    packs.push(["tail", tail]);
    for (const [name, items] of packs) {
      if (!items.length) continue;
      const gap = 1.2 * k * u;
      const heightOf = it => it.kind === "stack" ? it.items.reduce((s, x) => s + x.h, 0) : it.h;
      const gh = items.reduce((s, it) => s + heightOf(it), 0) + gap * (items.length - 1);
      groups.push({name, items, gap, h: gh, heightOf});
    }
    const gapBetween = 1.6 * k * u;
    const total = groups.reduce((s, g) => s + g.h, 0) + gapBetween * Math.max(groups.length - 1, 0);
    const qrTooTall = landscape && f.qr && qrMm > ch + 0.01;
    return {groups, gapBetween, total, fits: total <= ch + 0.01 && !qrTooTall, nameWrapped};
  }

  let k = 1;
  let built = build(k);
  while (!built.fits && k > 0.55) { k = Math.round((k - 0.04) * 100) / 100; built = build(k); }
  if (!built.fits) issues.push({code: "overflow", blocking: true, message: "المحتوى المختار لا يتسع في هذا المقاس : كبّر البطاقة أو عطّل بعض الحقول."});
  if (built.nameWrapped) issues.push({code: "name-wrap", blocking: false, message: "الاسم طويل جداً : يشغل أكثر من 3 أسطر."});
  const moduleMm = f.qr ? qrMm / modules : 0;
  if (f.qr && moduleMm < MIN_MODULE_MM) issues.push({code: "qr-small", blocking: true, message: `رمز QR صغير جداً فلا يُقرأ بشكل موثوق (الوحدة < ${MIN_MODULE_MM} ملم).`});

  // Positions: groups spread with equal space (CSS "space-evenly"), centred horizontally.
  const boxes = [];
  const mainCx = cw / 2 + left - (landscape && f.qr ? (qrMm + 2 * u) / 2 : 0) * 1; // main column centre
  const regionLeft = left;
  const cx = landscape ? regionLeft + mainW / 2 : left + cw / 2;
  const free = Math.max(0, ch - built.groups.reduce((s, g) => s + g.h, 0) - built.gapBetween * Math.max(built.groups.length - 1, 0));
  // The header (logo plate) is pinned near the top frame, at the same height as on the back; the groups below
  // share the remaining space evenly. Without a header group everything is spread evenly as before.
  const pinned = built.groups[0] && built.groups[0].name === "head";
  const edge = free / (pinned ? built.groups.length : built.groups.length + 1);
  let y = top + (pinned ? 0 : edge);
  const place = (it, ity) => {
    if (it.kind === "text") {
      boxes.push({kind: "text", cx, y: ity, lines: it.lines, size: it.size, lh: it.lh, bold: it.bold, color: it.color, w: mainW});
    } else if (it.kind === "banner") boxes.push(bannerBox(it, cx, ity));
    else if (it.kind === "photo") boxes.push({kind: "photo", x: cx - it.d / 2, y: ity, d: it.d, u: it.d / 24});
    else if (it.kind === "rule") boxes.push({kind: "rule", x: cx - it.w / 2, y: ity, w: it.w, h: it.h});
    else if (it.kind === "qr") boxes.push({kind: "qr", x: cx - it.s / 2, y: ity, s: it.s});
    else if (it.kind === "stack") { let yy = ity; for (const sub of it.items) { place(sub, yy); yy += sub.h; } }
  };
  for (const group of built.groups) {
    let yy = y;
    for (const it of group.items) { place(it, yy); yy += group.heightOf(it) + group.gap; }
    y += group.h + built.gapBetween + edge;
  }
  if (landscape && f.qr) boxes.push({kind: "qr", x: left + cw - qrMm, y: top + (ch - qrMm) / 2, s: qrMm});

  return {
    w, h, u, k, landscape, boxes, issues, faces, photoBuffer, publicUrl,
    frame: {x: 3.2 * u, y: 3.2 * u, w: w - 6.4 * u, h: h - 6.4 * u, r: 5 * u, bw: 0.4 * u},
    layout: {ready: true, issues, qrMm: f.qr ? qrMm : 0, moduleMm, scale: k, fits: !issues.some(i => i.blocking)}
  };
}
// Reverse side: only the logo and the role title: the wide logo on a white plate, a small gold ornament,
// then the role in large type, centred on a quiet background.
const BACK = {bannerU: 88, ornamentU: {rule: 11, dot: 1.7, gap: 2.4}, roleSizeU: 12, gapU: 8};
function layoutBack({member, config, publicUrl, size}) {
  const {w, h} = size;
  const short = Math.min(w, h), long = Math.max(w, h);
  const u = Math.min(short / CARD.widthMm, long / CARD.heightMm);
  const landscape = w > h;
  const faces = loadFaces();
  const left = (3.2 + 0.4 + 2.4) * u, top = (3.2 + 0.4 + 3.5) * u;
  const cw = w - 2 * left, ch = h - 2 * top;
  const showLogo = !!config.fields.logo; // opt-in, like the front
  const role = config.fields.role && member.role ? String(member.role) : "";
  const orn = BACK.ornamentU;
  const issues = [];
  const build = k => {
    // the plate never takes more than about half the height (matters for landscape cards)
    const banner = showLogo ? bannerItem(cw, k, u, Math.min(BACK.bannerU * u, ch * 0.5 * BANNER.aspect)) : null;
    const ornament = role && showLogo ? {kind: "ornament", h: orn.dot * u} : null;
    const roleItem = role ? textBlock(faces.bold, role, BACK.roleSizeU * k * u, 1.3, WHITE, true, cw) : null;
    const items = [banner, ornament, roleItem].filter(Boolean);
    const gap = BACK.gapU * k * u;
    const total = items.reduce((sum, it) => sum + it.h, 0) + gap * Math.max(items.length - 1, 0);
    return {items, gap, total, fits: total <= ch + 0.01};
  };
  let k = 1, built = build(k);
  while (!built.fits && k > 0.4) { k = Math.round((k - 0.05) * 100) / 100; built = build(k); }
  if (!built.fits) issues.push({code: "overflow", blocking: true, message: "المحتوى المختار لا يتسع في هذا المقاس : كبّر البطاقة أو عطّل بعض الحقول."});
  const boxes = [];
  const cx = left + cw / 2;
  // The logo plate sits at the same height as on the front (just under the frame); the ornament and the role
  // are centred in the space below it. Without a plate the stack is centred as a whole.
  const plate = built.items[0] && built.items[0].kind === "banner" ? built.items[0] : null;
  let y;
  if (plate) {
    const rest = built.total - plate.h - built.gap, avail = ch - plate.h - built.gap;
    y = top; // placed first below; afterwards y jumps to the centred block
    built.restStart = top + plate.h + built.gap + Math.max(0, avail - rest) / 2;
  } else {
    y = top + Math.max(0, ch - built.total) / 2;
  }
  for (const it of built.items) {
    if (it.kind === "banner") {
      boxes.push(bannerBox(it, cx, y));
    } else if (it.kind === "ornament") {
      const rule = orn.rule * u, dot = orn.dot * u, gp = orn.gap * u, ry = y + dot / 2 - 0.175 * u;
      boxes.push({kind: "rule", x: cx - dot / 2 - gp - rule, y: ry, w: rule, h: 0.35 * u}, {kind: "dot", cx, cy: y + dot / 2, r: dot / 2},
        {kind: "rule", x: cx + dot / 2 + gp, y: ry, w: rule, h: 0.35 * u});
    } else {
      boxes.push({kind: "text", cx, y, lines: it.lines, size: it.size, lh: it.lh, bold: true, color: WHITE, w: cw});
    }
    y = it === plate ? built.restStart : y + it.h + built.gap;
  }
  return {
    w, h, u, k, landscape, boxes, issues, faces, publicUrl, side: "back", title: "بطاقة عضو · الوجه الخلفي",
    frame: {x: 3.2 * u, y: 3.2 * u, w: w - 6.4 * u, h: h - 6.4 * u, r: 5 * u, bw: 0.4 * u},
    layout: {ready: true, issues, qrMm: 0, moduleMm: 0, scale: k, fits: !issues.some(i => i.blocking)}
  };
}

module.exports = {layoutCard, layoutBack, BACK, BANNER, MIN_MODULE_MM, ASSOCIATION, OFFICE, GOLD};
