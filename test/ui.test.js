"use strict";
const {test, before, after} = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const sharp = require("sharp");
const {chromium} = require("playwright");
const {PDFDocument} = require("pdf-lib");
const {startApp, PASSWORD} = require("./helpers");

let app, browser, photoFile;
const shots = process.env.SHOTS_DIR;

before(async () => {
  app = await startApp();
  browser = await chromium.launch({executablePath: process.env.CHROME_PATH || undefined, args: ["--no-sandbox"]});
  photoFile = path.join(app.dir, "portrait.jpg");
  await sharp({create: {width: 700, height: 900, channels: 3, background: "#6b8f71"}}).jpeg().toFile(photoFile);
});
after(async () => { await browser.close(); await app.close(); });

const noHorizontalScroll = page => page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth);

for (const [label, viewport] of [["mobile", {width: 360, height: 740}], ["desktop", {width: 1280, height: 800}]]) {
  test(`admin flow in the browser (${label}): login, create & publish, downloads, disable`, async () => {
    const context = await browser.newContext({viewport, acceptDownloads: true});
    const page = await context.newPage();
    const errors = [];
    page.on("pageerror", e => errors.push(e.message));
    page.on("console", m => { if (m.type() === "error") errors.push(m.text()); });
    await page.goto(app.origin + "/kafil/admin/");
    await page.fill("input[name=email]", "admin@example.test");
    await page.fill("input[name=password]", "bad-password-xx");
    await page.click("button[type=submit]");
    await page.getByRole("alert").waitFor();
    await page.fill("input[name=password]", PASSWORD);
    await page.click("button[type=submit]");
    await page.getByText("+ عضو جديد").click();
    const name = `عضو واجهة ${label} (TEST)`;
    await page.fill("input[name=fullName]", name);
    await page.fill("input[name=role]", "مسؤول الإعلام");
    await page.fill("input[name=expiresAt]", "2099-12-31");
    await page.setInputFiles("input[name=photo]", photoFile);
    await page.getByRole("button", {name: "إنشاء ونشر"}).click();
    const dialog = page.locator("dialog[data-detail]");
    await dialog.getByText("منشورة").first().waitFor({timeout: 20000});
    await dialog.getByText("PDF جاهز").waitFor({timeout: 20000}).catch(async error => {
      throw new Error(error.message + "\n--- dialog ---\n" + (await dialog.innerText()).slice(0, 600));
    });
    // preview iframe is the same document as the PDF
    const frame = dialog.frameLocator("iframe");
    await frame.locator("#qr").waitFor();
    const printed = await frame.locator(".t").allInnerTexts();
    assert.ok(printed.includes("مسؤول الإعلام"), "role is on the printed card: " + printed.join(" | "));
    assert.ok(!printed.some(line => line.includes(name)), "recto prints role, not the member name, by default");
    const link = dialog.locator(".link");
    const url = await link.innerText();
    assert.match(url, /\/members\/[a-z0-9]{8}\/$/);
    const [qr] = await Promise.all([page.waitForEvent("download"), dialog.getByRole("link", {name: "تنزيل رمز QR"}).click()]);
    assert.match(qr.suggestedFilename(), /-qr\.png$/);
    const [pdf] = await Promise.all([page.waitForEvent("download"), dialog.getByRole("link", {name: "تنزيل PDF"}).click()]);
    assert.match(pdf.suggestedFilename(), /\.pdf$/);
    // print sheets: pick A4 2x2, both sides, download
    await dialog.locator("select[name=layout]").selectOption("a4-4up");
    await dialog.locator("select[name=side]").selectOption("both");
    const [sheet] = await Promise.all([page.waitForEvent("download"), dialog.getByRole("button", {name: "تنزيل ورقة الطباعة"}).click()]);
    assert.match(sheet.suggestedFilename(), /-a4-4up-both\.pdf$/);
    const sheetFile = path.join(app.dir, `sheet-${label}.pdf`);
    await sheet.saveAs(sheetFile);
    const sheetInfo = require("node:child_process").execFileSync("pdfinfo", [sheetFile]).toString();
    assert.match(sheetInfo, /Pages:\s+2\b/, "one sheet of fronts + one of backs");
    assert.match(sheetInfo, /Page size:\s+595\.\d+ x 841\.\d+ pts/, "A4 portrait");
    // out-of-range copies are refused in the form itself, before any request
    let requested = false;
    page.on("request", request => { if (request.url().includes("sheet.pdf")) requested = true; });
    await dialog.locator("input[name=copies]").fill("0");
    await dialog.getByRole("button", {name: "تنزيل ورقة الطباعة"}).click();
    await dialog.getByText("عدد النسخ : رقم صحيح بين 1 و400.").waitFor();
    await dialog.locator("input[name=copies]").fill("401");
    await dialog.getByRole("button", {name: "تنزيل ورقة الطباعة"}).click();
    await dialog.getByText("عدد النسخ : رقم صحيح بين 1 و400.").waitFor();
    assert.equal(requested, false, "no request sent for invalid copies");
    await dialog.locator("input[name=copies]").fill("");
    // unsaved size in the form is what the sheet uses (like the preview)
    await dialog.locator("input[name=widthMm]").fill("90");
    await dialog.locator("input[name=heightMm]").fill("130");
    await dialog.locator("select[name=layout]").selectOption("card");
    await dialog.locator("select[name=side]").selectOption("front");
    const [custom] = await Promise.all([page.waitForEvent("download"), dialog.getByRole("button", {name: "تنزيل ورقة الطباعة"}).click()]);
    const customFile = path.join(app.dir, `custom-${label}.pdf`);
    await custom.saveAs(customFile);
    assert.match(require("node:child_process").execFileSync("pdfinfo", [customFile]).toString(), /Page size:\s+255\.1\d* x 368\.5\d* pts/, "90 x 130 mm");
    // preview switches to the back side: logo + role only (no QR, no validity line)
    await dialog.locator("select[aria-label='الوجه المعروض في المعاينة']").selectOption("back");
    await page.waitForFunction(() => {
      const doc = document.querySelector("dialog[data-detail] iframe")?.contentDocument;
      return doc && doc.querySelector(".t") && !doc.getElementById("qr") && !doc.body.innerText.includes("صالحة إلى");
    }, null, {timeout: 10000});
    const backFrame = dialog.frameLocator("iframe");
    assert.deepEqual(await backFrame.locator(".t").allInnerTexts(), ["مسؤول الإعلام"], "back shows only the role title");
    assert.ok(await backFrame.locator(".pl img").count() === 1, "back shows the wide logo on its white plate");
    await dialog.locator("select[aria-label='الوجه المعروض في المعاينة']").selectOption("front");
    await backFrame.locator("#qr").waitFor();
    if (shots) await page.screenshot({path: path.join(shots, `admin-${label}.png`), fullPage: false});
    if (label === "mobile") assert.ok(await noHorizontalScroll(page), "admin has no horizontal scroll at 360px");
    // change print size in the UI and see the preview resize
    await dialog.locator("input[name=widthMm]").fill("85.6");
    await dialog.locator("input[name=heightMm]").fill("54");
    await dialog.locator("select[name=orientation]").selectOption("landscape");
    await page.waitForTimeout(900);
    await dialog.getByText("المقاس 85.6 × 54 ملم").waitFor();
    await dialog.getByText("تعطيل", {exact: true}).click();
    await dialog.getByText("معطّل").first().waitFor();
    await dialog.getByText("منشورة").first().waitFor({timeout: 20000});
    await page.goto(url);
    await page.getByText("بطاقة غير سارية").waitFor();
    assert.deepEqual(errors.filter(e => !/401/.test(e)), []);
    await context.close();
  });
}

test("public card at 320px, 360px and desktop", async () => {
  const c = await app.service.create({fullName: "فاطمة الزهراء بن عيسى (TEST)", role: "مسؤولة التواصل", expiresAt: "2099-12-31", memberNumber: "X1", photo: "data:image/jpeg;base64," + fs.readFileSync(photoFile).toString("base64")}, "test");
  await app.service.pipeline(c.id).catch(() => {});
  for (const [w, h] of [[320, 640], [360, 740], [1280, 800]]) {
    const context = await browser.newContext({viewport: {width: w, height: h}});
    const page = await context.newPage();
    await page.goto(c.url);
    await page.getByText("بطاقة سارية").waitFor();
    assert.ok(await noHorizontalScroll(page), `no horizontal scroll at ${w}px`);
    // the wide logo is the brand in the header and in the footer, loaded and inside the viewport
    for (const place of ["header", "footer"]) {
      const logo = page.locator(`${place} .brand img.wide`);
      await logo.waitFor();
      assert.ok(await logo.evaluate(img => img.complete && img.naturalWidth > 500), `${place} wide logo loaded`);
      const box = await logo.boundingBox();
      assert.ok(box.x >= 0 && box.x + box.width <= w + 0.5, `${place} logo fits a ${w}px screen`);
    }
    assert.ok(await page.locator(".portrait").isVisible());
    assert.equal(await page.locator("h1").innerText(), "فاطمة الزهراء بن عيسى (TEST)");
    // empty contacts are hidden: only the default address shows; the national block is present on every card
    assert.equal(await page.locator(".contact-grid .contact").count(), 2); // address + Facebook
    assert.equal(await page.getByRole("link", {name: /جمعية كافل اليتيم سيدي بلعباس الولائية/}).getAttribute("href"), "https://www.facebook.com/elyatim22/");
    await page.getByText("شارع ناصري عبد القادر، رقم 40، سيدي ياسين").waitFor();
    await page.getByText("المكتب الوطني للجمعية").waitFor();
    await page.getByText("هذه بيانات التواصل الوطنية، وليست أرقام مكتب سيدي بلعباس.").waitFor();
    assert.deepEqual(await page.locator(".national-links a").allInnerTexts(), ["0780 80 37 37", "0556 99 80 23", "0669 96 84 93", "contact@kafilyatim.dz"]);
    assert.equal(await page.locator(".national .button").getAttribute("href"), "https://kafilyatim.dz/");
    assert.ok(await noHorizontalScroll(page));
    await page.getByRole("button", {name: "نسخ رابط البطاقة"}).waitFor();
    await page.getByRole("button", {name: "رمز QR"}).click();
    assert.ok(await page.locator("#qr-image").isVisible());
    if (shots) await page.screenshot({path: path.join(shots, `public-${w}.png`), fullPage: true});
    await context.close();
  }
});

test("card management tab downloads matched front/back print sheet", async () => {
  const context = await browser.newContext({viewport: {width: 1280, height: 800}, acceptDownloads: true});
  const page = await context.newPage();
  await page.goto(app.origin + "/kafil/admin/");
  await page.fill("input[name=email]", "admin@example.test");
  await page.fill("input[name=password]", PASSWORD);
  await page.click("button[type=submit]");
  await page.getByRole("button", {name: "البطاقات والطباعة"}).click();
  await page.getByText("طباعة مجمّعة").waitFor();
  const checkbox = page.locator("#cards-list tbody input[type=checkbox]:not([disabled])").first();
  await checkbox.check();
  await page.locator("select[aria-label='وجه الطباعة']").selectOption("both");
  if (shots) await page.screenshot({path: path.join(shots, "cards-management.png"), fullPage: true});
  const [download] = await Promise.all([
    page.waitForEvent("download"),
    page.getByRole("button", {name: "تنزيل ورقة الطباعة للمحدد"}).click()
  ]);
  assert.match(download.suggestedFilename(), /-both\.pdf$/);
  const bytes = fs.readFileSync(await download.path());
  const doc = await PDFDocument.load(bytes);
  assert.equal(doc.getPageCount(), 2, "one selected member prints matching front and back");
  await page.getByRole("button", {name: "تفاصيل البطاقة"}).first().click();
  assert.ok(await page.getByRole("link", {name: "تنزيل الخلفي"}).last().isVisible());
  await context.close();
});
