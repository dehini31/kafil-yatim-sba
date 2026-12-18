"use strict";
const {test, before, after} = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const {PDFDocument} = require("pdf-lib");
const print = require("../server/print");
const pdf = require("../server/pdf");
const sheet = require("../server/sheet");
const {Visits} = require("../server/visits");
const {startApp, client, photoDataUrl, waitFor} = require("./helpers");

const PT = 72 / 25.4;
const config = {widthMm: 100, heightMm: 145, orientation: "portrait", fields: {logo: true, role: true}};
const member = {role: "رئيس اللجنة الإعلامية", fullName: "عضو الاختبار", expiresAt: "2100-01-01"};
const publicUrl = "https://dehini.com/kafil/members/abcd1234/";

test("reverse model contains only the wide logo and the Arabic role (plus ornament), at the card size", async () => {
  const model = print.makeBackModel({member, config, publicUrl});
  assert.equal(model.layout.fits, true, JSON.stringify(model.layout.issues));
  const kinds = new Set(model.boxes.map(b => b.kind));
  assert.ok(kinds.has("banner") && kinds.has("text") && !kinds.has("qr") && !kinds.has("photo"));
  assert.equal(model.boxes.find(b => b.kind === "text").lines.join(" ").includes("رئيس"), true);
  const output = await pdf.render(model);
  const file = await PDFDocument.load(output.pdf);
  assert.equal(file.getPageCount(), 1);
  const p = file.getPage(0);
  assert.ok(Math.abs(p.getWidth() / PT - 100) < 0.01);
  assert.ok(Math.abs(p.getHeight() / PT - 145) < 0.01);
});

test("duplex pages place each back behind its matching front (mirrored across the page width)", () => {
  const one = sheet.planSheet("single");
  assert.equal(one.slots[0].x, 10);
  assert.equal(one.backSlots[0].x, 100, "single card top-left -> its back is top-right after the flip");
  assert.deepEqual(one.backMarks[0], {x1: 99.5, y1: 10, x2: 99.5 - one.markLength, y2: 10}, "back crop marks follow the back card");
  const four = sheet.planSheet("a4-4up");
  assert.deepEqual(four.backSlots.map(s => [s.x, s.y]), [[106.5, 2], [3.5, 2], [106.5, 150], [3.5, 150]]);
  const two = sheet.planSheet("a5-2up");
  assert.deepEqual(two.backSlots.map(s => s.x), [106.5, 3.5]);
});

test("local page view counter deduplicates for one hour without storing visitor details", () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "kafil-views-"));
  let clock = Date.UTC(2026, 11, 4, 10, 0);
  const v = new Visits(folder, {now: () => clock, saveDelayMs: 60000});
  const hit = {ip:"192.0.2.5", userAgent:"Mozilla/5.0"};
  assert.equal(v.record("abcd1234", hit), true);
  assert.equal(v.record("abcd1234", hit), false);
  assert.equal(v.record("abcd1234", {ip:"192.0.2.5", userAgent:"Googlebot"}), false);
  assert.equal(v.get("abcd1234").views, 1);
  clock += 3600e3;
  assert.equal(v.record("abcd1234", hit), true);
  assert.equal(v.get("abcd1234").views, 2);
  assert.equal(JSON.stringify(v.pages).includes("192.0.2.5"), false);
  v.flush();
  const data = fs.readFileSync(path.join(folder,"visits.json"),"utf8");
  assert.equal(data.includes("192.0.2.5"),false);
  fs.rmSync(folder,{recursive:true,force:true});
});

let app, admin, id, slug, url;
before(async () => {
  app = await startApp();
  admin = client(app.origin);
  await admin.login();
  const result = await admin.call("POST", "/api/members", {
    fullName:"عضو خلفية (TEST)", role:"رئيس اللجنة", expiresAt:"2100-01-01", photo: await photoDataUrl(), requestId: crypto.randomUUID()
  });
  assert.equal(result.status,202);
  id=result.json.member.id;
  slug=result.json.member.slug;
  url=result.json.member.url;
  await waitFor(async () => (await admin.call("GET","/api/members/"+id)).json.member.pdf.state === "ready", {timeout:60000});
});
after(async () => {if(app) await app.close();});

test("reverse PDF and duplex print require admin authentication", async () => {
  const stranger = client(app.origin);
  assert.equal((await stranger.call("GET","/api/members/"+id+"/card.pdf?side=back")).status,401);
  const back = await admin.call("GET","/api/members/"+id+"/card.pdf?side=back",undefined,{raw:true});
  assert.equal(back.status,200);
  assert.match(back.headers.get("content-type"), /application\/pdf/);
  const doc=await PDFDocument.load(Buffer.from(await back.arrayBuffer()));
  assert.equal(doc.getPageCount(),1);
  assert.ok(Math.abs(doc.getPage(0).getWidth()/PT - 100) < 0.01);
  assert.ok(Math.abs(doc.getPage(0).getHeight()/PT - 145) < 0.01);
  const duplex=await admin.call("POST","/api/print-sheet",{layout:"a4-4up",memberIds:[id],side:"both"},{raw:true});
  assert.equal(duplex.status,200);
  assert.equal((await PDFDocument.load(Buffer.from(await duplex.arrayBuffer()))).getPageCount(),2);
  assert.equal((await admin.call("GET","/api/members/"+id+"/card.pdf?side=invalid")).status,422);
});

test("public page views are counted locally, but admin API stays protected", async () => {
  assert.equal((await client(app.origin).call("GET","/api/visits")).status,401);
  const visit=await fetch(url,{headers:{"user-agent":"Mozilla/5.0 test browser"}});
  assert.equal(visit.status,200);
  const count=await admin.call("GET","/api/visits");
  assert.equal(count.status,200);
  assert.equal(count.json.available,true);
  assert.ok(count.json.counts[id]>=1);
  assert.equal(count.json.dedupe,"hour");
});
