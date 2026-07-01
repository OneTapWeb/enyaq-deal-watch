#!/usr/bin/env node
/*
 * Home Assistant add-on entrypoint.
 * - Reads options from /data/options.json (set via the add-on's Configuration tab).
 * - Keeps the data in /share/enyaq (persists across rebuilds; reachable over Samba).
 * - Runs the watcher once at startup, then daily at run_hour.
 */
const fs = require("fs");
const path = require("path");
const { execFileSync } = require("child_process");

const opts = readOptions();
const DATA = "/share/enyaq";

fs.mkdirSync(DATA, { recursive: true });
// Seed the data file on first run so scoring works before any scrape.
const seed = path.join(DATA, "listings.json");
if (!fs.existsSync(seed)) {
  fs.copyFileSync("/app/listings.json", seed);
  console.log("Seeded /share/enyaq/listings.json");
}

const env = {
  ...process.env,
  ENYAQ_DATA_DIR: DATA,
  SEARCH_URL: opts.search_url || "",
  GMAIL_USER: opts.gmail_user || "",
  GMAIL_APP_PASSWORD: opts.gmail_app_password || "",
  EMAIL_TO: opts.email_to || "",
  // No PW_CHANNEL → use the Chromium bundled in the Playwright base image.
};

function readOptions() {
  try {
    return JSON.parse(fs.readFileSync("/data/options.json", "utf8"));
  } catch {
    return {};
  }
}

function runOnce() {
  console.log(new Date().toISOString(), "running check-listings…");
  try {
    execFileSync("node", ["/app/check-listings.js"], { stdio: "inherit", env });
  } catch (e) {
    console.error("check-listings failed:", e.message);
  }
}

function schedule() {
  const h = Number.isFinite(opts.interval_hours) && opts.interval_hours > 0 ? opts.interval_hours : 4;
  const ms = h * 3600 * 1000;
  console.log(`Next run in ${h}h`);
  setTimeout(() => {
    runOnce();
    schedule();
  }, ms);
}

runOnce(); // run immediately on (re)start
schedule(); // then every interval_hours (default 4). Email is only sent when new listings appear.
