"use strict";
const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const {root, load} = require("./config");
const {Store} = require("./store");
const auth = require("./auth");
const {Service} = require("./service");
const pdf = require("./pdf");
const qr = require("./qr");
const printSheet = require("./print-sheet");
const {Visits} = require("./visits");

const MIME = {".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8",
  ".json": "application/json", ".jpg": "image/jpeg", ".png": "image/png", ".ttf": "font/ttf", ".txt": "text/plain", ".svg": "image/svg+xml"};
const ADMIN_CSP = "default-src 'self'; img-src 'self' data: blob:; style-src 'self'; script-src 'self'; frame-src 'self'; frame-ancestors 'self'; base-uri 'none'; form-action 'self'";
const PREVIEW_CSP = "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data:; font-src data:; frame-ancestors 'self'";

function createApp(options = {}) {
  const config = {...load(), ...options};
  const store = new Store(config.dataDir);
  let publisher = options.publisher;
  if (!publisher) {
    const {LocalPublisher} = require("./publisher/local");
    const {GithubPublisher} = require("./publisher/github");
    const {FtpPublisher} = require("./publisher/ftp");
    publisher = config.publisher === "github" ? new GithubPublisher(config)
      : config.publisher === "ftp" ? new FtpPublisher(config) : new LocalPublisher(config);
  }
  const service = new Service({config, store, publisher, pdf: options.pdf || pdf, fetchImpl: options.fetchImpl});
  // Page views can only be measured when this server serves the public site; GitHub/FTP static hosting is never counted.
  const visits = config.publisher === "local" ? new Visits(config.dataDir) : null;
  const MEMBER_PAGE = /^\/members\/([a-z0-9]{8})\/(?:index\.html)?$/;

  const send = (res, status, body, headers = {}) => {
    res.writeHead(status, {"x-content-type-options": "nosniff", "referrer-policy": "no-referrer", "cache-control": "no-store", ...headers});
    res.end(body);
  };
  const json = (res, status, data, headers) => send(res, status, JSON.stringify(data), {"content-type": "application/json", ...headers});

  async function body(req) {
    const chunks = []; let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > 14 * 1024 * 1024) throw Object.assign(new Error("الطلب كبير جداً."), {status: 413});
      chunks.push(chunk);
    }
    if (!chunks.length) return {};
    try { return JSON.parse(Buffer.concat(chunks).toString("utf8")); }
    catch { throw Object.assign(new Error("بيانات غير صالحة."), {status: 400}); }
  }

  function serveFile(res, base, rel, headers = {}) {
    const file = path.resolve(base, "." + path.sep + decodeURIComponent(rel));
    if (!file.startsWith(base + path.sep) && file !== base) return send(res, 403, "Forbidden");
    let target = file;
    if (fs.existsSync(target) && fs.statSync(target).isDirectory()) target = path.join(target, "index.html");
    if (!fs.existsSync(target) || !fs.statSync(target).isFile()) return send(res, 404, "Not found");
    send(res, 200, fs.readFileSync(target), {"content-type": MIME[path.extname(target)] || "application/octet-stream", ...headers});
  }

  // Every /api route except login/health passes through here: authentication is checked server-side on each call.
  async function api(req, res, url) {
    const route = url.pathname.slice(4);
    const method = req.method;
    if (route === "/health") return json(res, 200, {ok: true});
    if (route === "/login" && method === "POST") {
      guardCsrf(req);
      const {email, password} = await body(req);
      const result = await auth.login(store, config, email, password, clientIp(req));
      if (result.error) return json(res, result.status, {error: result.error});
      return json(res, 200, {email: result.admin.email, name: result.admin.name}, {"set-cookie": auth.cookie(config, result.token, config.sessionHours * 3600)});
    }
    const admin = auth.sessionAdmin(store, req);
    if (!admin) return json(res, 401, {error: "يلزم تسجيل الدخول."});
    if (method !== "GET") guardCsrf(req);
    const actor = admin.email;
    let m;

    if (route === "/me") return json(res, 200, {email: admin.email, name: admin.name, baseUrl: config.baseUrl});
    if (route === "/logout" && method === "POST") { auth.logout(store, req); return json(res, 200, {ok: true}, {"set-cookie": auth.cookie(config, "", 0)}); }
    if (route === "/settings") {
      if (method === "GET") return json(res, 200, {settings: service.getSettings(), publication: store.db.settingsPublication || null});
      if (method === "PUT") { service.updateSettings(await body(req), actor); return json(res, 200, {settings: service.getSettings(), publication: store.db.settingsPublication || null}); }
    }
    if (route === "/members" && method === "GET") return json(res, 200, {members: service.list({q: url.searchParams.get("q"), status: url.searchParams.get("status")})});
    if (route === "/members" && method === "POST") return json(res, 202, {member: await service.create(await body(req), actor)});
    if (route === "/print-preview" && method === "POST") return json(res, 200, await service.preview(await body(req)));
    if (route === "/print-sheet" && method === "GET") {
      return json(res, 200, {layouts: Object.entries(printSheet.LAYOUTS).map(([id, l]) => ({id, label: l.label, perPage: l.cols * l.rows})),
        maxMembers: printSheet.MAX_MEMBERS, card: printSheet.CARD});
    }
    // POST (CSRF-guarded) with the selected ids; the response is the PDF itself, nothing is stored server-side.
    if (route === "/print-sheet" && method === "POST") {
      const {layout, memberIds, side} = printSheet.parseRequest(await body(req));
      const members = memberIds.map(id => service.db.members.find(x => x.id === id));
      if (members.some(x => !x)) return json(res, 404, {error: "بطاقة غير موجودة في التحديد."});
      // Front needs the stored, ready PDF; back needs the verified public URL (its QR). "both" needs both.
      const notReady = members.filter(x => (side !== "back" && (x.pdf?.state !== "ready" || !fs.existsSync(service.pdfFile(x))))
        || (side !== "front" && !x.verifiedUrl));
      if (notReady.length) return json(res, 409, {error: "ملف PDF غير جاهز لـ : " + notReady.map(x => x.fullName).join("، "), notReady: notReady.map(x => x.id)});
      const cards = [];
      for (const x of members) {
        cards.push({label: x.fullName, bytes: side === "back" ? null : fs.readFileSync(service.pdfFile(x)), back: side === "front" ? null : await service.backPdf(x)});
      }
      const sheet = await printSheet.buildPrintSheet(layout, cards, {side});
      const name = side === "front" ? `cards-${layout}.pdf` : `cards-${layout}-${side}.pdf`;
      return send(res, 200, sheet, {"content-type": "application/pdf", "content-disposition": `attachment; filename="${name}"`});
    }
    // Read-only public page view counts (never QR scans). Only measurable when this server serves the public pages.
    if (route === "/visits" && method === "GET") {
      if (!visits) return json(res, 200, {available: false, reason: "static"});
      const counts = {};
      for (const x of service.db.members) { const c = visits.get(x.slug); if (c) counts[x.id] = c.views; }
      return json(res, 200, {available: true, mode: "local", since: visits.since, dedupe: "hour", counts});
    }
    if ((m = /^\/print-preview\/([0-9a-f-]{36})$/.exec(route)) && method === "GET") {
      const entry = service.previews.get(m[1]);
      if (!entry) return send(res, 404, "Expired");
      return send(res, 200, entry.html, {"content-type": "text/html; charset=utf-8", "content-security-policy": PREVIEW_CSP});
    }
    if ((m = /^\/members\/([0-9a-f-]{36})(?:\/([a-z.-]+))?$/.exec(route))) {
      const [, id, action] = m;
      const member = service.find(id);
      if (!action && method === "GET") return json(res, 200, {member: service.view(member)});
      if (!action && method === "PUT") return json(res, 200, {member: await service.update(id, await body(req), actor)});
      if (action === "renew" && method === "POST") return json(res, 202, {member: await service.renew(id, (await body(req)).expiresAt, actor)});
      if (action === "disable" && method === "POST") return json(res, 202, {member: await service.setDisabled(id, true, actor)});
      if (action === "enable" && method === "POST") return json(res, 202, {member: await service.setDisabled(id, false, actor)});
      if (action === "publish" && method === "POST") return json(res, 202, {member: service.retry(id, actor)});
      if (action === "pdf" && method === "POST") return json(res, 200, {member: await service.regeneratePdf(id, actor)});
      if (action === "print" && method === "PUT") return json(res, 200, {member: await service.setPrint(id, (await body(req)).config ?? null, actor)});
      if (action === "photo" && method === "GET") {
        const photo = service.photoBuffer(member);
        return photo ? send(res, 200, photo, {"content-type": "image/jpeg"}) : send(res, 404, "No photo");
      }
      // Downloads need a verified public URL: the QR only ever encodes that URL.
      if (action === "qr.png" && method === "GET") {
        if (!member.verifiedUrl) return json(res, 409, {error: "البطاقة غير منشورة : رمز QR غير متاح."});
        return send(res, 200, await qr.png(member.verifiedUrl), {"content-type": "image/png", "content-disposition": `attachment; filename="${member.slug}-qr.png"`});
      }
      if (action === "qr.svg" && method === "GET") {
        if (!member.verifiedUrl) return json(res, 409, {error: "البطاقة غير منشورة : رمز QR غير متاح."});
        return send(res, 200, qr.svg(member.verifiedUrl), {"content-type": "image/svg+xml", "content-disposition": `attachment; filename="${member.slug}-qr.svg"`});
      }
      if (action === "card.pdf" && method === "GET") {
        // ?side=back -> reverse side (role + same QR), generated on demand; ?inline=1 -> open in the browser (preview).
        const side = url.searchParams.get("side") || "front";
        if (!["front", "back"].includes(side)) return json(res, 422, {error: "وجه البطاقة غير صالح."});
        const disposition = url.searchParams.get("inline") === "1" ? "inline" : "attachment";
        if (side === "back") {
          return send(res, 200, await service.backPdf(member), {"content-type": "application/pdf", "content-disposition": `${disposition}; filename="${member.slug}-back.pdf"`});
        }
        if (member.pdf?.state !== "ready" || !fs.existsSync(service.pdfFile(member))) return json(res, 409, {error: "ملف PDF غير متاح."});
        return send(res, 200, fs.readFileSync(service.pdfFile(member)), {"content-type": "application/pdf", "content-disposition": `${disposition}; filename="${member.slug}.pdf"`});
      }
    }
    return json(res, 404, {error: "مسار غير معروف."});
  }

  // Behind a trusted reverse proxy the client address is the last X-Forwarded-For hop it appended.
  function clientIp(req) {
    const forwarded = String(req.headers["x-forwarded-for"] || "").split(",").map(x => x.trim()).filter(Boolean);
    return config.trustProxy && forwarded.length ? forwarded[forwarded.length - 1] : req.socket.remoteAddress;
  }

  // Same-origin only: SameSite=Strict cookie + custom header + Origin check on every state-changing call.
  function guardCsrf(req) {
    const origin = req.headers.origin;
    if (req.headers["x-requested-with"] !== "kafil-admin" || (origin && new URL(origin).host !== req.headers.host)) {
      throw Object.assign(new Error("الطلب مرفوض."), {status: 403});
    }
  }

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, "http://localhost");
      // The reverse proxy may or may not strip the prefix: accept both.
      const prefix = config.basePath;
      if (prefix && (url.pathname === prefix)) return send(res, 301, "", {location: prefix + "/"});
      if (prefix && url.pathname.startsWith(prefix + "/")) url.pathname = url.pathname.slice(prefix.length);
      // The browser UI calls /admin/api/* (one mount point, convenient behind cPanel Passenger); /api/* stays valid.
      if (url.pathname.startsWith("/admin/api/")) url.pathname = url.pathname.slice(6);
      if (url.pathname.startsWith("/api/")) return await api(req, res, url);
      if (url.pathname === "/admin") return send(res, 301, "", {location: prefix + "/admin/"});
      if (url.pathname.startsWith("/admin/")) return serveFile(res, path.join(root, "admin"), url.pathname.slice(7), {"content-security-policy": ADMIN_CSP});
      // Self-hosted publisher: this server also serves the public site (cards, registry, assets).
      if (config.publisher === "local") {
        const isAsset = url.pathname.startsWith("/assets/");
        const page = req.method === "GET" && MEMBER_PAGE.exec(url.pathname);
        // Count server-side (no cookie/script), only real member pages, never the admins' own visits.
        if (page && service.db.members.some(x => x.slug === page[1]) && !auth.sessionAdmin(store, req)) {
          visits.record(page[1], {ip: clientIp(req), userAgent: String(req.headers["user-agent"] || "")});
        }
        return serveFile(res, config.siteDir, url.pathname.slice(1), {"cache-control": isAsset ? "public, max-age=3600" : "no-cache"});
      }
      if (url.pathname.startsWith("/assets/")) return serveFile(res, path.join(root, "assets"), url.pathname.slice(8));
      if (url.pathname === "/") return send(res, 302, "", {location: prefix + "/admin/"});
      return send(res, 404, "Not found");
    } catch (error) {
      const status = error.status || 500;
      if (status === 500) console.error(error);
      json(res, status, {error: status === 500 ? "خطأ داخلي." : error.message});
    }
  });
  return {server, service, store, config, visits, async close() { await new Promise(r => server.close(r)); visits?.flush(); await pdf.close(); }};
}
module.exports = {createApp};
