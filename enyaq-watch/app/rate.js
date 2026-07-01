#!/usr/bin/env node
/*
 * Skoda Enyaq deal-rating engine.
 *
 * Reads listings.json, scores each car against Dave's criteria, prints a
 * ranked report to the console and writes ratings.md.
 *
 * Usage:  node rate.js
 *
 * Every knob lives in CONFIG below — tweak weights, thresholds and the
 * fair-value model to taste and re-run.
 */

const fs = require("fs");
const path = require("path");

// ---------------------------------------------------------------------------
// CONFIG — edit these to change how cars are judged
// ---------------------------------------------------------------------------
const CONFIG = {
  budget: 20000, // ceiling (£) — Dave will stretch to ~£20k

  // Weighted scoring criteria. Weights are relative; they are normalised to
  // 100 automatically, so you can add/remove criteria freely.
  weights: {
    value: 22, // price vs. estimated fair value + budget headroom
    battery_soh: 20, // documented state of health %
    range: 12, // battery range (miles)
    heat_pump: 5, // nice-to-have bonus (better winter range), not a requirement
    mileage: 8,
    colour: 8, // black or blue preferred
    interior: 10, // prefers leather (non-brown) > part-leather > cloth; brown/cognac = dealbreaker
    distance: 1, // miles from SO50 7LR — negligible; shown for info, faint tiebreaker only
  },

  // Rough fair-value model for a Skoda Enyaq iV 80 82kWh (mid-2026 UK market).
  // fairValue = anchorPrice + (year - anchorYear)*yearAdj - (mileage - anchorMiles)*perMile
  fairValue: {
    anchorPrice: 18500, // a 2022 car at 30k miles ≈ £18,500
    anchorYear: 2022,
    anchorMiles: 30000,
    yearAdj: 2200, // £ per model year
    perMile: 0.1, // £ lost per mile over/under the anchor
    min: 8000,
    max: 32000,
  },

  // Grade bands (lower bound of final 0-100 score).
  bands: [
    { min: 90, grade: "A", verdict: "Excellent deal — act fast" },
    { min: 75, grade: "B", verdict: "Strong buy" },
    { min: 60, grade: "C", verdict: "Decent — negotiate on price" },
    { min: 45, grade: "D", verdict: "Weak — only if desperate" },
    { min: 0, grade: "F", verdict: "Pass" },
  ],
};

// ---------------------------------------------------------------------------
// Per-criterion scorers. Each returns { score: 0..1, note: string }.
// A null/undefined/"unknown" input returns a neutral score plus an ⚠ note so
// missing data is visible rather than silently rewarded.
// ---------------------------------------------------------------------------
const UNKNOWN = new Set([null, undefined, "unknown", "Unknown", "", "n/a", "N/A"]);
const isUnknown = (v) => UNKNOWN.has(v) || (typeof v === "number" && Number.isNaN(v));

function scoreValue(car) {
  if (isUnknown(car.price)) return { score: 0.5, note: "⚠ no price" };
  const fv = fairValue(car);
  // Fair-value gap: how far under the estimate the asking price is.
  const gapRatio = fv ? (fv - car.price) / fv : 0;
  const valueGap = clamp(0.5 + gapRatio * 3, 0, 1); // +16.7% under → 1.0
  // Budget headroom: cars at/under £12k score full, at budget score 0.
  const budget = clamp((CONFIG.budget - car.price) / 6000, 0, 1);
  const score = 0.65 * valueGap + 0.35 * budget;
  const fvTxt = fv ? `est. fair £${fmt(fv)}` : "no fair-value est.";
  const delta = fv ? `${car.price <= fv ? "-" : "+"}£${fmt(Math.abs(fv - car.price))} vs est.` : "";
  return { score, note: `£${fmt(car.price)} (${fvTxt}, ${delta})` };
}

function scoreSoh(car) {
  const s = car.battery_soh;
  if (isUnknown(s)) return { score: 0.45, note: "⚠ SoH undocumented" };
  let score;
  if (s >= 95) score = 1.0;
  else if (s >= 90) score = 0.8;
  else if (s >= 85) score = 0.5;
  else if (s >= 80) score = 0.3;
  else score = 0.15;
  return { score, note: `${s}% SoH` };
}

function scoreRange(car) {
  const r = car.range_miles;
  if (isUnknown(r)) return { score: 0.5, note: "⚠ range unknown" };
  let score;
  if (r >= 300) score = 1.0;
  else if (r >= 280) score = 0.7;
  else if (r >= 250) score = 0.4;
  else score = 0.15;
  return { score, note: `${r} mi range` };
}

function scoreHeatPump(car) {
  const h = car.heat_pump;
  if (isUnknown(h)) return { score: 0.5, note: "⚠ heat pump unconfirmed" };
  const yes = h === true || /^(y|yes|true)$/i.test(String(h));
  return { score: yes ? 1.0 : 0.55, note: yes ? "heat pump ✓" : "no heat pump" };
}

function scoreMileage(car) {
  const m = car.mileage;
  if (isUnknown(m)) return { score: 0.5, note: "⚠ mileage unknown" };
  // Both extremes are bad: high miles = wear; very low miles on a cheap older
  // car is a red flag for a prior write-off/clocking. Sweet spot ~20–40k.
  let score, note = `${fmt(m)} mi`;
  if (m < 20000) {
    score = 0.3;
    note += " ⚠ suspiciously low";
  } else if (m <= 40000) score = 1.0;
  else if (m <= 55000) score = 0.7;
  else if (m <= 70000) score = 0.45;
  else score = 0.25;
  return { score, note };
}

function scoreColour(car) {
  if (isUnknown(car.colour)) return { score: 0.6, note: "⚠ colour unknown" };
  const c = String(car.colour).toLowerCase();
  if (/(black|blue)/.test(c)) return { score: 1.0, note: `${car.colour} ✓` };
  if (/(grey|gray|silver|white|graphite)/.test(c)) return { score: 0.6, note: car.colour };
  return { score: 0.4, note: car.colour };
}

function scoreInterior(car) {
  if (isUnknown(car.interior)) return { score: 0.6, note: "⚠ interior unknown" };
  const i = String(car.interior).toLowerCase();
  if (/(cognac|brown|tan)/.test(i)) return { score: 0.0, note: `${car.interior} ✗ (brown — disliked)` };
  if (/part.?leather/.test(i)) return { score: 0.85, note: `${car.interior} ✓` };
  if (/leather/.test(i)) return { score: 1.0, note: `${car.interior} ✓ (leather — preferred)` };
  return { score: 0.6, note: `${car.interior}` }; // cloth / other non-brown — acceptable, not preferred
}

function scoreDistance(car) {
  const d = car.distance_miles;
  if (isUnknown(d)) return { score: 0.5, note: "⚠ distance unknown" };
  let score;
  if (d <= 15) score = 1.0;
  else if (d <= 40) score = 0.8;
  else if (d <= 80) score = 0.6;
  else if (d <= 150) score = 0.4;
  else score = 0.2;
  return { score, note: `${d} mi away` };
}

const SCORERS = {
  value: scoreValue,
  battery_soh: scoreSoh,
  range: scoreRange,
  heat_pump: scoreHeatPump,
  mileage: scoreMileage,
  colour: scoreColour,
  interior: scoreInterior,
  distance: scoreDistance,
};

// ---------------------------------------------------------------------------
// Deal-breaker gates — applied after scoring to cap the grade / flag the car.
// ---------------------------------------------------------------------------
function gates(car) {
  const flags = [];
  let cap = 100;
  const cat = String(car.category || "").toLowerCase();
  if (/cat\s*s|category\s*s/.test(cat)) {
    flags.push("🚫 Cat S write-off — Dave wants to AVOID");
    cap = 0;
  } else if (/cat\s*[cnd]|category\s*[cnd]/.test(cat)) {
    flags.push("⚠ insurance-marked (Cat N/C/D) — verify repairs");
    cap = Math.min(cap, 55);
  }
  if (!isUnknown(car.price) && car.price > CONFIG.budget) {
    flags.push(`💸 £${fmt(car.price)} is over the £${fmt(CONFIG.budget)} budget`);
    cap = Math.min(cap, 60);
  }
  if (!isUnknown(car.mileage) && car.mileage < 20000) {
    flags.push("⚠ Under 20k miles — unusually low for the age; check the history for a prior Cat S / write-off");
  }
  return { flags, cap };
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
function fairValue(car) {
  if (isUnknown(car.year) && isUnknown(car.mileage)) return null;
  const c = CONFIG.fairValue;
  const year = isUnknown(car.year) ? c.anchorYear : car.year;
  const miles = isUnknown(car.mileage) ? c.anchorMiles : car.mileage;
  const v = c.anchorPrice + (year - c.anchorYear) * c.yearAdj - (miles - c.anchorMiles) * c.perMile;
  return Math.round(clamp(v, c.min, c.max));
}

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const fmt = (n) => (n == null ? "—" : Math.round(n).toLocaleString("en-GB"));

function median(nums) {
  const s = nums.filter((n) => !isUnknown(n)).sort((a, b) => a - b);
  if (!s.length) return null;
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : Math.round((s[mid - 1] + s[mid]) / 2);
}
function range(nums) {
  const s = nums.filter((n) => !isUnknown(n));
  return s.length ? { min: Math.min(...s), max: Math.max(...s), median: median(s) } : { min: null, max: null, median: null };
}
function computeMarket(cars) {
  if (!cars.length) return null;
  const colourCounts = {};
  cars.forEach((c) => {
    const k = (c.colour || "unknown").toLowerCase();
    colourCounts[k] = (colourCounts[k] || 0) + 1;
  });
  return {
    n: cars.length,
    price: range(cars.map((c) => c.price)),
    miles: range(cars.map((c) => c.mileage)),
    year: range(cars.map((c) => c.year)),
    colours: Object.entries(colourCounts)
      .sort((a, b) => b[1] - a[1])
      .map(([k, v]) => `${v} ${k}`)
      .join(", "),
    sohKnown: cars.filter((c) => !isUnknown(c.battery_soh)).length,
    leather: cars.filter((c) => /leather/.test(String(c.interior || "").toLowerCase()) && !/(cognac|brown|tan)/.test(String(c.interior || "").toLowerCase())).length,
  };
}

function bandFor(score) {
  return CONFIG.bands.find((b) => score >= b.min) || CONFIG.bands[CONFIG.bands.length - 1];
}

function rate(car) {
  const wTotal = Object.values(CONFIG.weights).reduce((a, b) => a + b, 0);
  const breakdown = [];
  let raw = 0;
  for (const [key, weight] of Object.entries(CONFIG.weights)) {
    const { score, note } = SCORERS[key](car);
    const contribution = (weight / wTotal) * 100 * score;
    raw += contribution;
    breakdown.push({ key, weight, score, note, contribution });
  }
  const { flags, cap } = gates(car);
  const final = Math.round(Math.min(raw, cap));
  const band = bandFor(final);
  return { final, raw: Math.round(raw), band, flags, breakdown, fair: fairValue(car) };
}

// ---------------------------------------------------------------------------
// Reporting
// ---------------------------------------------------------------------------
// Data lives in __dirname by default; the HA add-on overrides this to /share/enyaq.
const DATA_DIR = process.env.ENYAQ_DATA_DIR || __dirname;

function main() {
  const file = path.join(DATA_DIR, "listings.json");
  const listings = JSON.parse(fs.readFileSync(file, "utf8"));

  const rated = listings.map((car) => ({ car, r: rate(car) }));
  const INACTIVE = /sold|withdrawn|rejected/i;
  const active = rated.filter((x) => !INACTIVE.test(x.car.status || ""));
  const inactive = rated.filter((x) => INACTIVE.test(x.car.status || ""));
  active.sort((a, b) => b.r.final - a.r.final);
  inactive.sort((a, b) => b.r.final - a.r.final);

  const lines = [];
  const say = (s = "") => lines.push(s);

  say(`# Skoda Enyaq — Deal Ratings`);
  say(``);
  say(`Budget £${fmt(CONFIG.budget)} · scored against SoH, range, heat pump, price/value, mileage, colour, interior, distance from SO50 7LR.`);
  say(``);

  const market = computeMarket(active.map((x) => x.car));
  if (market) {
    say(`## Market overview (${market.n} live listings)`);
    say(``);
    say(`| Metric | Low | Median | High |`);
    say(`|---|---|---|---|`);
    say(`| Price | £${fmt(market.price.min)} | £${fmt(market.price.median)} | £${fmt(market.price.max)} |`);
    say(`| Mileage | ${fmt(market.miles.min)} | ${fmt(market.miles.median)} | ${fmt(market.miles.max)} |`);
    say(`| Year | ${market.year.min} | — | ${market.year.max} |`);
    say(``);
    say(`Colours: ${market.colours}. SoH documented on ${market.sohKnown}/${market.n}. Leather/part-leather: ${market.leather}/${market.n}.`);
    say(``);
  }

  if (active.length) {
    say(`## Active listings (best first)`);
    say(``);
    for (const { car, r } of active) say(...renderCar(car, r));
  } else {
    say(`_No active listings yet — add cars to listings.json._`);
    say(``);
  }

  if (inactive.length) {
    say(`## Not in the running — sold / withdrawn / Cat S rejected (reference only)`);
    say(``);
    for (const { car, r } of inactive) say(...renderCar(car, r));
  }

  const md = lines.join("\n");
  fs.writeFileSync(path.join(DATA_DIR, "ratings.md"), md + "\n");

  // Self-contained visual dashboard.
  const view = [...active, ...inactive].map(({ car, r }) => ({
    name: car.name,
    url: car.url || "",
    location: car.location || "",
    price: car.price ?? null,
    final: r.final,
    grade: r.band.grade,
    verdict: r.band.verdict,
    fair: r.fair,
    active: !/sold|withdrawn/i.test(car.status || ""),
    status: car.status || "active",
    flags: r.flags,
    notes: car.notes || "",
    breakdown: r.breakdown
      .slice()
      .sort((a, b) => b.weight - a.weight)
      .map((b) => ({ label: label(b.key), pct: Math.round(b.score * 100), weight: b.weight, note: b.note })),
  }));
  fs.writeFileSync(path.join(DATA_DIR, "index.html"), buildHtml(view, market));

  // Console output (plain, works in any terminal).
  console.log(md.replace(/^#+\s/gm, "").replace(/\*\*/g, ""));
  console.log(`\n(Report: ratings.md · Visual: index.html)`);
}

function buildHtml(view, market) {
  const json = JSON.stringify(view).replace(/</g, "\\u003c");
  const mjson = JSON.stringify(market || null).replace(/</g, "\\u003c");
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Skoda Enyaq — Deal Ratings</title>
<style>
  :root{
    --bg:#0f1216; --panel:#171c23; --panel2:#1e252e; --line:#2a333f;
    --ink:#e8edf3; --muted:#93a1b1; --faint:#5f6d7c;
    --a:#3fb950; --b:#2dd4bf; --c:#e3b341; --d:#f0883e; --f:#f85149; --accent:#58a6ff;
  }
  *{box-sizing:border-box}
  body{margin:0;background:var(--bg);color:var(--ink);
    font:15px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Helvetica,Arial,sans-serif}
  .wrap{max-width:1100px;margin:0 auto;padding:32px 20px 80px}
  h1{font-size:26px;margin:0 0 4px;letter-spacing:-.02em}
  .sub{color:var(--muted);margin:0 0 28px;font-size:14px}
  .sub b{color:var(--ink)}
  h2{font-size:13px;text-transform:uppercase;letter-spacing:.08em;color:var(--faint);
    margin:36px 0 14px;border-bottom:1px solid var(--line);padding-bottom:8px}

  /* comparison table */
  .tablewrap{overflow-x:auto;border:1px solid var(--line);border-radius:12px;background:var(--panel)}
  table{border-collapse:collapse;width:100%;min-width:760px;font-size:13.5px}
  th,td{padding:11px 12px;text-align:left;border-bottom:1px solid var(--line);white-space:nowrap}
  th{color:var(--muted);font-weight:600;font-size:12px;text-transform:uppercase;letter-spacing:.04em}
  tbody tr:last-child td{border-bottom:none}
  tbody tr:hover{background:var(--panel2)}
  td.num{text-align:right;font-variant-numeric:tabular-nums}
  .car-name{font-weight:600;white-space:normal;min-width:220px}
  .car-name a{color:var(--ink);text-decoration:none}
  .car-name a:hover{color:var(--accent);text-decoration:underline}
  .loc{color:var(--faint);font-size:12px;font-weight:400}
  .sold-row td{opacity:.5}

  /* grade badge */
  .badge{display:inline-flex;align-items:center;justify-content:center;min-width:30px;height:30px;
    padding:0 8px;border-radius:8px;font-weight:800;font-size:15px;color:#0b0e12}
  .g-A{background:var(--a)} .g-B{background:var(--b)} .g-C{background:var(--c)}
  .g-D{background:var(--d)} .g-F{background:var(--f)}
  .score{font-weight:700;font-variant-numeric:tabular-nums}
  .of{color:var(--faint);font-size:12px}

  /* cards */
  .cards{display:grid;grid-template-columns:repeat(auto-fill,minmax(330px,1fr));gap:18px}
  .card{background:var(--panel);border:1px solid var(--line);border-radius:14px;padding:18px 18px 20px;
    border-top:3px solid var(--line)}
  .card.t-A{border-top-color:var(--a)} .card.t-B{border-top-color:var(--b)}
  .card.t-C{border-top-color:var(--c)} .card.t-D{border-top-color:var(--d)} .card.t-F{border-top-color:var(--f)}
  .card.sold{opacity:.6}
  .card h3{margin:0;font-size:15.5px;line-height:1.35}
  .card h3 a{color:var(--ink);text-decoration:none}
  .card h3 a:hover{color:var(--accent)}
  .chead{display:flex;gap:12px;align-items:flex-start;margin-bottom:6px}
  .chead .badge{flex:none}
  .verdict{color:var(--muted);font-size:13px;margin:2px 0 12px}
  .price{font-size:20px;font-weight:700}
  .fair{color:var(--faint);font-size:12px;margin-left:6px;font-weight:400}
  .over{color:var(--f)} .under{color:var(--a)}
  .flag{background:rgba(248,81,73,.12);border:1px solid rgba(248,81,73,.35);color:#ffb3ad;
    border-radius:8px;padding:6px 10px;font-size:12.5px;margin:10px 0 0}
  .rows{margin-top:14px;display:flex;flex-direction:column;gap:9px}
  .row{font-size:12.5px}
  .rowtop{display:flex;justify-content:space-between;gap:8px;margin-bottom:3px}
  .rlabel{color:var(--muted)} .rlabel .w{color:var(--faint);font-size:11px}
  .rnote{color:var(--ink);text-align:right;white-space:normal}
  .rnote.warn{color:var(--c)}
  .bar{height:6px;border-radius:4px;background:var(--panel2);overflow:hidden}
  .bar>i{display:block;height:100%;border-radius:4px}
  .status-tag{font-size:11px;text-transform:uppercase;letter-spacing:.06em;color:var(--faint);
    border:1px solid var(--line);border-radius:20px;padding:2px 9px;margin-left:auto;flex:none}
  .notes{color:var(--faint);font-size:12px;margin-top:12px;font-style:italic}
  footer{color:var(--faint);font-size:12px;margin-top:40px;text-align:center}
  .market{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:12px;margin:0 0 8px}
  .stat{background:var(--panel);border:1px solid var(--line);border-radius:12px;padding:14px 16px}
  .stat .k{color:var(--faint);font-size:11px;text-transform:uppercase;letter-spacing:.06em;margin-bottom:6px}
  .stat .v{font-size:18px;font-weight:700;font-variant-numeric:tabular-nums}
  .stat .d{color:var(--muted);font-size:12px;margin-top:3px}
</style>
</head>
<body>
<div class="wrap">
  <h1>Skoda Enyaq — Deal Ratings</h1>
  <p class="sub">Budget <b>&pound;${fmt(CONFIG.budget)}</b> &middot; scored on battery SoH, range, heat pump, price/value, mileage, colour &amp; interior (leather preferred, never brown; black/blue). Higher is a better deal.</p>
  <div id="market"></div>
  <div id="app"></div>
  <footer>Generated by rate.js &middot; edit listings.json and re-run <code>node rate.js</code> to refresh.</footer>
</div>
<script>
const DATA = ${json};
const MARKET = ${mjson};
const gcol = {A:'--a',B:'--b',C:'--c',D:'--d',F:'--f'};
const money = n => n==null ? '&mdash;' : '&pound;'+Math.round(n).toLocaleString('en-GB');
function barColor(pct){
  if(pct>=80) return 'var(--a)';
  if(pct>=60) return 'var(--b)';
  if(pct>=45) return 'var(--c)';
  if(pct>=25) return 'var(--d)';
  return 'var(--f)';
}
function nameCell(c){
  const t = c.url ? '<a href="'+c.url+'" target="_blank" rel="noopener">'+c.name+'</a>' : c.name;
  return '<div class="car-name">'+t+(c.location?'<div class="loc">'+c.location+'</div>':'')+'</div>';
}
function find(bd,label){ const r=bd.find(x=>x.label===label); return r?r.note:'&mdash;'; }

// ---- comparison table ----
const active = DATA.filter(c=>c.active);
const sold = DATA.filter(c=>!c.active);
function table(rows){
  const head='<tr><th>Grade</th><th>Score</th><th>Car</th><th class="num">Price</th>'+
    '<th>Battery SoH</th><th>Range</th><th>Heat pump</th><th class="num">Mileage</th><th>Colour</th><th>Distance</th></tr>';
  const body=rows.map(c=>{
    return '<tr class="'+(c.active?'':'sold-row')+'">'+
      '<td><span class="badge g-'+c.grade+'">'+c.grade+'</span></td>'+
      '<td class="score">'+c.final+'<span class="of">/100</span></td>'+
      '<td>'+nameCell(c)+'</td>'+
      '<td class="num">'+money(c.price)+'</td>'+
      '<td>'+find(c.breakdown,'Battery SoH')+'</td>'+
      '<td>'+find(c.breakdown,'Range')+'</td>'+
      '<td>'+find(c.breakdown,'Heat pump')+'</td>'+
      '<td class="num">'+find(c.breakdown,'Mileage')+'</td>'+
      '<td>'+find(c.breakdown,'Colour')+'</td>'+
      '<td>'+find(c.breakdown,'Distance')+'</td></tr>';
  }).join('');
  return '<div class="tablewrap"><table><thead>'+head+'</thead><tbody>'+body+'</tbody></table></div>';
}

// ---- detail card ----
function card(c){
  const fair = c.fair!=null && c.price!=null
    ? '<span class="fair '+(c.price>c.fair?'over':'under')+'">'+(c.price>c.fair?'+':'-')+money(Math.abs(c.price-c.fair)).replace('&pound;','&pound;')+' vs est. &pound;'+Math.round(c.fair).toLocaleString('en-GB')+'</span>'
    : '';
  const flags = c.flags.map(f=>'<div class="flag">'+f+'</div>').join('');
  const rows = c.breakdown.map(b=>{
    const warn = /⚠/.test(b.note);
    return '<div class="row"><div class="rowtop">'+
      '<span class="rlabel">'+b.label+' <span class="w">&times;'+b.weight+'</span></span>'+
      '<span class="rnote'+(warn?' warn':'')+'">'+b.note+'</span></div>'+
      '<div class="bar"><i style="width:'+b.pct+'%;background:'+barColor(b.pct)+'"></i></div></div>';
  }).join('');
  const tag = c.active ? '' : '<span class="status-tag">'+c.status+'</span>';
  return '<div class="card t-'+c.grade+(c.active?'':' sold')+'">'+
    '<div class="chead"><span class="badge g-'+c.grade+'">'+c.grade+'</span>'+
      '<div><h3>'+(c.url?'<a href="'+c.url+'" target="_blank" rel="noopener">'+c.name+'</a>':c.name)+'</h3></div>'+tag+'</div>'+
    '<div class="verdict">'+c.final+'/100 &middot; '+c.verdict+'</div>'+
    '<div class="price">'+money(c.price)+' '+fair+'</div>'+
    flags+
    '<div class="rows">'+rows+'</div>'+
    (c.notes?'<div class="notes">'+c.notes+'</div>':'')+
    '</div>';
}

let html='';
if(active.length){
  html+='<h2>Compare &mdash; active listings ('+active.length+')</h2>'+table(active);
  html+='<h2>Details</h2><div class="cards">'+active.map(card).join('')+'</div>';
} else {
  html+='<h2>No active listings yet</h2><p class="sub">Add cars to listings.json and re-run.</p>';
}
if(sold.length){
  html+='<h2>Sold / withdrawn &mdash; benchmarks</h2><div class="cards">'+sold.map(card).join('')+'</div>';
}
document.getElementById('app').innerHTML=html;

if(MARKET){
  const stat=(k,v,d)=>'<div class="stat"><div class="k">'+k+'</div><div class="v">'+v+'</div>'+(d?'<div class="d">'+d+'</div>':'')+'</div>';
  document.getElementById('market').innerHTML=
    stat('Live listings', MARKET.n, 'compared against each other')+
    stat('Price', money(MARKET.price.median), money(MARKET.price.min)+' – '+money(MARKET.price.max))+
    stat('Mileage', fmtn(MARKET.miles.median)+' mi', fmtn(MARKET.miles.min)+' – '+fmtn(MARKET.miles.max))+
    stat('Year', MARKET.year.min+'–'+MARKET.year.max, '')+
    stat('SoH documented', MARKET.sohKnown+'/'+MARKET.n, 'the key missing data')+
    stat('Leather (non-brown)', MARKET.leather+'/'+MARKET.n, 'your preference');
}
function fmtn(n){return n==null?'—':Math.round(n).toLocaleString('en-GB');}
</script>
</body>
</html>
`;
}

function renderCar(car, r) {
  const out = [];
  out.push(`### ${r.band.grade}  ${r.final}/100 — ${car.name}`);
  out.push(`**${r.band.verdict}.**`);
  if (car.url) out.push(car.url);
  if (r.flags.length) out.push(r.flags.map((f) => `- ${f}`).join("\n"));
  const rows = r.breakdown
    .sort((a, b) => b.weight - a.weight)
    .map((b) => `| ${label(b.key)} | ${(b.score * 100).toFixed(0)}% | ${b.weight} | ${b.note} |`)
    .join("\n");
  out.push(
    [
      "",
      "| Criterion | Score | Weight | Detail |",
      "|---|---|---|---|",
      rows,
      "",
    ].join("\n")
  );
  return [out.join("\n")];
}

const LABELS = {
  value: "Price / value",
  battery_soh: "Battery SoH",
  range: "Range",
  heat_pump: "Heat pump",
  mileage: "Mileage",
  colour: "Colour",
  interior: "Interior",
  distance: "Distance",
};
const label = (k) => LABELS[k] || k;

main();
