"use strict";
// Public page view counter, server-side, ONLY for pages this server serves itself (PUBLISHER=local).
// Static hosting (GitHub Pages / FTP) never reaches this server, so nothing is counted there and nothing is invented.
//
// Privacy: no cookie, no script, no IP or user agent stored. To count a visitor at most once per page per clock hour,
// an HMAC of (page, ip, user agent) under a random key is kept IN MEMORY for the current hour only; the key and the
// set are thrown away at the next hour. Only per-page totals are written to disk.
// These are public page views (any visit to the page), not QR scans.
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");

const HOUR = 3600e3;
const MAX_SEEN = 50000; // memory bound per hour; beyond it new visitors are not counted (under-count, never over-count)
const BOT = /bot|crawl|spider|slurp|preview|facebookexternalhit|whatsapp|telegram|discord|skype|monitor|curl|wget|python-requests|headless/i;

class Visits {
  constructor(dir, {now = () => Date.now(), saveDelayMs = 2000} = {}) {
    this.file = path.join(dir, "visits.json");
    this.now = now;
    this.saveDelayMs = saveDelayMs;
    let data = null;
    try { data = JSON.parse(fs.readFileSync(this.file, "utf8")); } catch {}
    this.since = typeof data?.since === "string" ? data.since : new Date(now()).toISOString();
    this.pages = data?.pages && typeof data.pages === "object" ? data.pages : {};
    this.rotate(true);
    this.timer = null;
  }
  rotate(force) {
    const hour = Math.floor(this.now() / HOUR);
    if (!force && hour === this.hour) return;
    this.hour = hour;
    this.key = crypto.randomBytes(32);
    this.seen = new Set();
  }
  // Returns true when the view was counted.
  record(slug, {ip = "", userAgent = ""} = {}) {
    if (!/^[a-z0-9]{8}$/.test(slug) || BOT.test(userAgent)) return false;
    this.rotate(false);
    const tag = crypto.createHmac("sha256", this.key).update(`${slug}\0${ip}\0${userAgent}`).digest("base64url");
    if (this.seen.has(tag) || this.seen.size >= MAX_SEEN) return false;
    this.seen.add(tag);
    const entry = this.pages[slug] ||= {views: 0};
    entry.views++;
    this.scheduleSave();
    return true;
  }
  get(slug) { return Object.hasOwn(this.pages, slug) ? {views: this.pages[slug].views} : null; }
  scheduleSave() {
    if (this.timer) return;
    this.timer = setTimeout(() => this.flush(), this.saveDelayMs);
    this.timer.unref?.();
  }
  flush() {
    if (!this.timer) return; // nothing pending
    clearTimeout(this.timer);
    this.timer = null;
    const tmp = this.file + ".tmp";
    fs.writeFileSync(tmp, JSON.stringify({since: this.since, pages: this.pages}), {mode: 0o600});
    fs.renameSync(tmp, this.file);
  }
}
module.exports = {Visits, BOT};
