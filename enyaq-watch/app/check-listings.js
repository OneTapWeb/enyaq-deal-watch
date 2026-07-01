#!/usr/bin/env node
/*
 * Daily AutoTrader watch for Skoda Enyaq listings.
 *
 * 1. Scrapes the saved AutoTrader search (real Chromium via Playwright).
 * 2. Finds listing IDs not already present anywhere in listings.json.
 * 3. Scrapes each new car's detail page (best-effort field extraction).
 * 4. Appends them, re-runs rate.js (regenerates ratings.md + index.html).
 * 5. Emails a summary of the new cars with grades, index.html attached.
 *
 * Config comes from env vars (the HA add-on sets these from its options):
 *   ENYAQ_DATA_DIR   dir holding listings.json (default: this folder)
 *   SEARCH_URL       AutoTrader search URL (has a sensible default)
 *   PW_CHANNEL       Playwright browser channel, e.g. "chrome" (local test).
 *                    Omit on the add-on to use the bundled Chromium.
 *   GMAIL_USER, GMAIL_APP_PASSWORD, EMAIL_TO   email creds (omit = dry run)
 */

const fs = require("fs");
const path = require("path");
const { execFileSync } = require("child_process");
const { chromium } = require("playwright-core");

const DATA_DIR = process.env.ENYAQ_DATA_DIR || __dirname;
const APP_DIR = __dirname;

// Local-testing convenience: if email creds aren't in the environment, load them
// from secrets.local.json (git-ignored, never printed). The HA add-on sets these
// via env from its options instead, so this file is absent there.
if (!process.env.GMAIL_USER) {
  const sp = path.join(APP_DIR, "secrets.local.json");
  if (fs.existsSync(sp)) {
    try {
      const s = JSON.parse(fs.readFileSync(sp, "utf8"));
      for (const k of ["GMAIL_USER", "GMAIL_APP_PASSWORD", "EMAIL_TO", "PW_CHANNEL"]) {
        if (s[k]) process.env[k] = s[k];
      }
    } catch (e) {
      console.error("Could not parse secrets.local.json:", e.message);
    }
  }
}
const LISTINGS = path.join(DATA_DIR, "listings.json");
const SEARCH_URL =
  process.env.SEARCH_URL ||
  "https://www.autotrader.co.uk/car-search?battery-range=OVER_300&channel=cars&flrfc=1&make=Skoda&maximum-mileage=70000&model=Enyaq&postcode=SO50%207LR&price-to=20000&sort=relevance";

const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

const log = (...a) => console.log(new Date().toISOString(), ...a);

async function launch() {
  const opts = { headless: true, args: ["--no-sandbox", "--disable-dev-shm-usage"] };
  if (process.env.PW_CHANNEL) opts.channel = process.env.PW_CHANNEL;
  return chromium.launch(opts);
}

// All AutoTrader ids already known to us — from URLs *and* anything noted in text.
function knownAutotraderIds(listings) {
  const blob = JSON.stringify(listings);
  const ids = new Set();
  for (const m of blob.matchAll(/\b(20\d{13})\b/g)) ids.add(m[1]);
  return ids;
}

async function scrapeSearchIds(page) {
  await page.goto(SEARCH_URL, { waitUntil: "domcontentloaded", timeout: 45000 });
  await page.waitForTimeout(4000);
  return page.evaluate(() => {
    const set = new Set();
    document.querySelectorAll('a[href*="/car-details/"]').forEach((a) => {
      const m = a.getAttribute("href").match(/\/car-details\/(\d+)/);
      if (m) set.add(m[1]);
    });
    return [...set];
  });
}

const rx = (re, text, i = 1) => {
  const m = text.match(re);
  return m ? m[i].trim() : null;
};
const num = (s) => (s == null ? null : Number(String(s).replace(/[^\d]/g, "")) || null);

// Skoda interior trim → scored interior string. Suite/Lodge/ecoSuite = leather.
function interiorFromText(text) {
  const t = text.toLowerCase();
  if (/\bsuite\b/.test(t)) return "leather (Suite)";
  if (/\becosuite\b/.test(t)) return "leather (ecoSuite)";
  if (/\blodge\b/.test(t)) return "part-leather (Lodge)";
  if (/\bloft\b/.test(t)) return "grey cloth (Loft)";
  if (/\blounge\b/.test(t)) return "cloth (Lounge)";
  return "unknown";
}

async function scrapeDetail(page, id) {
  const url = `https://www.autotrader.co.uk/car-details/${id}`;
  await page.goto(url, { waitUntil: "domcontentloaded", timeout: 45000 });
  await page.waitForTimeout(2000);
  // Scroll to force lazy sections (esp. the vehicle history-check panel) to render.
  for (let i = 0; i < 7; i++) {
    await page.mouse.wheel(0, 1500);
    await page.waitForTimeout(300);
  }
  await page.waitForTimeout(500);
  const text = await page.evaluate(() => document.body.innerText);
  const title = (await page.title()) || "";

  const year = num(rx(/\b(20\d{2})\s*\(\d{2}\s*reg\)/i, text)) || num(rx(/\b(20\d{2})\b/, title));
  const priceMatch = [...text.matchAll(/£([\d,]{4,7})/g)].map((m) => num(m[1])).filter((n) => n && n <= 40000);
  const colour = rx(/(?:Body colour|Colour)\s*\n?\s*([A-Za-z]+)/i, text);
  const distance = num(rx(/([\d,]+)\s*miles?\s*away/i, text));
  const location = rx(/From\s+(.+)/i, text);

  const name = title
    .replace(/\s*\|\s*Auto ?trader.*$/i, "")
    .replace(/^Used\s*/i, "")
    .replace(/\s+for sale for .*$/i, "")
    .trim();
  // Insurance write-off category, if disclosed. Broad patterns; must not trip on
  // the clean-car phrasing "Not written off - All passed".
  let catLetter = null;
  const catM = text.match(/\bcat(?:egory)?[\s-]+([SNCD])\b/i);
  if (catM) catLetter = catM[1].toUpperCase();
  else if (/insurance (?:write[- ]?off|loss|total loss)|\bsalvage\b|previously written off|recorded (?:as )?(?:a )?(?:cat|category)\s*[sncd]/i.test(text))
    catLetter = "S";
  const category = catLetter ? `Cat ${catLetter}` : "Clean";
  // Battery state-of-health, if stated in the listing text (image-only reports aren't readable here).
  const sohM = text.match(/(?:state of health|battery health|\bsoh\b)[^\d%]{0,25}(\d{2}(?:\.\d)?)\s*%/i);
  const soh = sohM ? Number(sohM[1]) : null;
  const reportMentioned = /battery health report|state of health|clearwatt|\bsoh\b/i.test(text);
  const mileage = num(rx(/Mileage\s*\n?\s*([\d,]+)\s*miles/i, text));
  return {
    id,
    name: name || `Skoda Enyaq (${id})`,
    url,
    reg: "",
    price: priceMatch.length ? priceMatch[0] : null,
    year: year || null,
    mileage,
    range_miles: num(rx(/(?:Range|EV range|Battery range)\s*\n?\s*([\d,]+)\s*miles/i, text)) || num(rx(/([\d,]+)\s*miles\s*range/i, text)),
    battery_soh: soh,
    heat_pump: "unknown",
    colour: colour ? colour.toLowerCase() : "unknown",
    interior: interiorFromText(text),
    category,
    distance_miles: distance,
    location: location ? location.split("\n")[0].slice(0, 60) : "",
    history_notes: "Auto-scraped from AutoTrader; verify battery SoH, interior colour and heat pump with the dealer.",
    status: "active",
    battery_report: reportMentioned,
    notes:
      "NEW — added automatically by the daily watch. Fields best-effort scraped." +
      (soh ? ` SoH ${soh}% read from listing text.` : " SoH not in text.") +
      (reportMentioned ? " ⚠ Listing references a battery health report — check the gallery for the SoH image." : " Check the gallery for a battery health report image.") +
      (mileage != null && mileage < 20000 ? " ⚠ Under 20k miles — verify it isn't a prior Cat S/write-off (HPI check)." : ""),
  };
}

// True if this scraped car is really the same vehicle as one we already hold
// (same reg, or same year with near-identical mileage & price across sites).
function isDuplicate(car, listings) {
  const clean = (r) => String(r || "").replace(/\s/g, "").toUpperCase();
  return listings.some((x) => {
    if (x.reg && car.reg && clean(x.reg) === clean(car.reg)) return true;
    return (
      car.year && x.year === car.year &&
      car.mileage && x.mileage && Math.abs(x.mileage - car.mileage) <= 500 &&
      car.price && x.price && Math.abs(x.price - car.price) <= 300
    );
  });
}

function reRate() {
  execFileSync("node", [path.join(APP_DIR, "rate.js")], {
    stdio: "inherit",
    env: { ...process.env, ENYAQ_DATA_DIR: DATA_DIR },
  });
}

// Pull grade + score for a given url out of the freshly written ratings.md.
function gradeFor(url) {
  try {
    const md = fs.readFileSync(path.join(DATA_DIR, "ratings.md"), "utf8");
    const blocks = md.split(/^### /m);
    for (const b of blocks) {
      if (b.includes(url)) {
        const m = b.match(/^([A-F])\s+(\d+)\/100/);
        if (m) return `${m[1]} ${m[2]}/100`;
      }
    }
  } catch {}
  return "(see index.html)";
}

async function sendEmail(newCars) {
  const { GMAIL_USER, GMAIL_APP_PASSWORD, EMAIL_TO } = process.env;
  if (!GMAIL_USER || !GMAIL_APP_PASSWORD || !EMAIL_TO) {
    log("Email not configured (GMAIL_USER/GMAIL_APP_PASSWORD/EMAIL_TO) — skipping send. Would have emailed:");
    newCars.forEach((c) => log(`  • ${c.name} — ${c.grade} — £${c.price} — ${c.url}`));
    return;
  }
  const nodemailer = require("nodemailer");
  const transport = nodemailer.createTransport({
    service: "gmail",
    auth: { user: GMAIL_USER, pass: GMAIL_APP_PASSWORD },
  });
  const rows = newCars
    .map((c) => {
      const soh = c.battery_soh
        ? `\n    🔋 SoH ${c.battery_soh}% (read from listing text — verify)`
        : c.battery_report
        ? `\n    🔋 listing references a battery health report — check the gallery for the SoH`
        : "";
      return `• ${c.name}\n    ${c.grade} · £${c.price ? c.price.toLocaleString("en-GB") : "?"} · ${c.mileage ? c.mileage.toLocaleString("en-GB") + " mi" : "? mi"} · ${c.colour} · ${c.year || "?"}${soh}\n    ${c.url}`;
    })
    .join("\n\n");
  const body =
    `${newCars.length} new Skoda Enyaq listing(s) matched your AutoTrader search:\n\n${rows}\n\n` +
    `Full ranked comparison is attached (index.html) and lives at \\\\homeassistant\\share\\enyaq\\index.html.\n\n` +
    `Tips: open each listing's photo gallery — some dealers include a battery health report image with the SoH %, which isn't captured automatically. Battery SoH, interior colour and heat pump are worth confirming with the dealer.`;
  const indexPath = path.join(DATA_DIR, "index.html");
  await transport.sendMail({
    from: `Enyaq Watch <${GMAIL_USER}>`,
    to: EMAIL_TO,
    subject: `🚗 ${newCars.length} new Enyaq listing${newCars.length > 1 ? "s" : ""} — top ${newCars[0].grade}`,
    text: body,
    attachments: fs.existsSync(indexPath) ? [{ filename: "enyaq-ratings.html", path: indexPath }] : [],
  });
  log(`Emailed ${EMAIL_TO} about ${newCars.length} new listing(s).`);
}

(async () => {
  const listings = JSON.parse(fs.readFileSync(LISTINGS, "utf8"));
  const known = knownAutotraderIds(listings);
  log(`Loaded ${listings.length} listings; ${known.size} known AutoTrader ids.`);

  const browser = await launch();
  const page = await browser.newPage({ userAgent: UA });
  let added = [];
  try {
    const found = await scrapeSearchIds(page);
    log(`Search returned ${found.length} ids.`);
    const fresh = found.filter((id) => !known.has(id));
    log(`${fresh.length} genuinely new: ${fresh.join(", ") || "(none)"}`);

    for (const id of fresh) {
      try {
        const car = await scrapeDetail(page, id);
        if (!/enyaq/i.test(car.name)) {
          log(`  - skipped ${id}: not a Skoda Enyaq (${car.name})`);
          continue;
        }
        if (car.price && car.price > 22000) {
          log(`  - skipped ${id}: £${car.price} exceeds the £22k notify ceiling`);
          continue;
        }
        if (/cat\s*s/i.test(car.category)) {
          log(`  - skipped ${id}: Cat S write-off — Dave avoids these (${car.name})`);
          continue;
        }
        if (isDuplicate(car, listings)) {
          log(`  - skipped ${id}: duplicate of a car already listed (${car.year}, ${car.mileage} mi, £${car.price})`);
          continue;
        }
        listings.push(car);
        added.push(car);
        log(`  + ${car.name} — £${car.price} — ${car.mileage} mi`);
      } catch (e) {
        log(`  ! failed to scrape ${id}: ${e.message}`);
      }
    }
  } finally {
    await browser.close();
  }

  if (!added.length) {
    log("No new listings. Nothing to do.");
    // Still refresh HTML in case scoring config changed.
    reRate();
    return;
  }

  fs.writeFileSync(LISTINGS, JSON.stringify(listings, null, 2) + "\n");
  log(`Wrote ${listings.length} listings.`);
  reRate();
  added.forEach((c) => (c.grade = gradeFor(c.url)));
  await sendEmail(added);
  log("Done.");
})().catch((e) => {
  log("FATAL:", e.stack || e.message);
  process.exit(1);
});
