// IncomeHub 2.11 · Local jobs feed (CV + jobs app)
// Pulls entry-level jobs near our users from official job APIs (never scraped), drops scams and
// senior roles, sorts each job into one of the 8 IncomeHub job types, and writes local-jobs.json.
// Runs once a day on GitHub Actions (.github/workflows/local-jobs.yml). Node 20+, no dependencies.
//
// Keys live only in repo secrets, never in the app:
//   ADZUNA_APP_ID, ADZUNA_APP_KEY   South Africa (Adzuna has no NG/KE/UG market)
//   JOOBLE_KEY                      Jooble, all countries (one call per country per run; the free key has a request cap)
//   JOOBLE_KEY_ZA / _NG / _KE / _UG  optional per-country Jooble keys, used with that country's Jooble site
// Without keys the file keeps its last jobs (or stays empty) and the app shows its "jobs coming" state.

import { writeFileSync, readFileSync, existsSync } from "node:fs";

const OUT = "local-jobs.json";
const MAX_AGE_D = 21, PER_COUNTRY = 160;
const COUNTRIES = {
  ZA: { name: "South Africa", jooble: "za", adzuna: "za", cities: ["Johannesburg", "Cape Town", "Durban", "Pretoria"] },
  NG: { name: "Nigeria", jooble: "ng", cities: ["Lagos", "Abuja"] },
  KE: { name: "Kenya", jooble: "ke", cities: ["Nairobi", "Mombasa"] },
  UG: { name: "Uganda", jooble: "ug", cities: ["Kampala"] },
};
// Same ids as public/v211/js/cv.js IH.JOBS. Order matters: first match wins.
const TYPES = [
  ["learnership", /\b(learnerships?|internships?|interns?|bursary|bursaries|apprentice\w*|graduate (programme|program|trainee)|trainee|yes programme|youth employment service|work experience programme|in-?service training)\b/i, "learnership internship"],
  ["callcentre", /\b(call cent(re|er)|contact cent(re|er)|customer (service|care|support)|telesales|call agent|cx agent|helpdesk)\b/i, "call centre agent"],
  ["security", /\b(security (officer|guard)|guard|patroller|access control)\b/i, "security officer"],
  ["driver", /\b(driver|delivery|courier|rider|dispatch rider)\b/i, "driver delivery"],
  ["hospitality", /\b(waiter|waitress|waitron|barista|chef|cook|kitchen|bartender|hostess|housekeep\w*|room attendant|scullery|restaurant)\b/i, "waiter kitchen"],
  ["admin", /\b(admin\w*|reception\w*|data capturer|clerk|office assistant|filing|secretary)\b/i, "admin receptionist"],
  ["sales", /\b(sales|merchandiser|promoter|brand ambassador|field agent|marketer)\b/i, "sales merchandiser"],
  ["retail", /\b(cashier|retail|shop assistant|store assistant|till|packer|shelf|stock controller|picker)\b/i, "cashier retail"],
  ["general", /\b(general worker|cleaner|cleaning|labourer|laborer|handyman|gardener|helper|loader|warehouse)\b/i, "general worker cleaner"],
];
const SCAM = /\b(registration fee|application fee|pay (a|the|for) |deposit|training fee|uniform fee|send money|whats\s?app me|telegram|crypto|bitcoin|forex|investment|betting|casino|mlm|network marketing|commission only|work from home and earn|earn \$?\d+ (daily|per day))\b/i;
const SENIOR = /\b(senior|manager|head of|director|lead|supervisor|professional nurse|doctor|pharmacist|lecturer|5\+ years|\d{2,}\s*years)\b/i;
// Engineer/developer/accountant roles are only kept when they are learnerships or internships.
const SKILLED = /\b(engineer|developer|specialist|accountant)\b/i;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const clean = (s) => String(s || "").replace(/<[^>]+>/g, " ").replace(/&nbsp;|&amp;|&#\d+;/g, " ").replace(/\s+/g, " ").trim();
const typeOf = (t) => (TYPES.find(([, re]) => re.test(t)) || [null])[0];
const DIAG = { calls: [], dropped: {} };
const drop = (why) => (DIAG.dropped[why] = (DIAG.dropped[why] || 0) + 1);

async function req(url, opts, label) {
  for (let i = 0; i < 2; i++) {
    try {
      const r = await fetch(url, opts);
      DIAG.calls.push({ label, status: r.status });
      if (r.ok) return r.json();
      if (r.status === 401 || r.status === 403) return null;
    } catch (e) { DIAG.calls.push({ label, error: String(e).slice(0, 80) }); }
    await sleep(2000);
  }
  return null;
}

function keep(j, cc) {
  const text = `${j.t} ${j.snip}`;
  if (!j.t || !j.url || !/^https:\/\//.test(j.url)) return drop("bad"), false;
  if (SCAM.test(text)) return drop("scam"), false;
  if (SENIOR.test(j.t)) return drop("senior"), false;
  if (SKILLED.test(j.t) && typeOf(j.t) !== "learnership") return drop("skilled"), false;
  if (j.posted && Date.now() - new Date(j.posted).getTime() > MAX_AGE_D * 864e5) return drop("old"), false;
  j.type = typeOf(j.t) || typeOf(j.snip);
  if (!j.type) return drop("no_type"), false;
  j.cc = cc;
  return true;
}

async function adzuna(cc, C) {
  const id = process.env.ADZUNA_APP_ID, key = process.env.ADZUNA_APP_KEY;
  if (!id || !key || !C.adzuna) return [];
  const out = [];
  for (const [type, , what] of TYPES) {
    const u = new URL(`https://api.adzuna.com/v1/api/jobs/${C.adzuna}/search/1`);
    Object.entries({ app_id: id, app_key: key, results_per_page: 50, what_or: what, max_days_old: MAX_AGE_D, sort_by: "date", "content-type": "application/json" }).forEach(([k, v]) => u.searchParams.set(k, v));
    const j = await req(u, {}, `adzuna:${cc}:${type}`);
    for (const r of (j && j.results) || []) {
      out.push({
        id: "az" + r.id, t: clean(r.title), co: clean(r.company && r.company.display_name), loc: clean(r.location && r.location.display_name),
        pay: r.salary_min ? Math.round(r.salary_min / 12) : 0, payMax: r.salary_max ? Math.round(r.salary_max / 12) : 0, payPer: "month",
        posted: r.created, url: r.redirect_url, snip: clean(r.description).slice(0, 400), src: "Adzuna",
      });
    }
    await sleep(1200);
  }
  return out;
}

async function jooble(cc, C) {
  const own = process.env["JOOBLE_KEY_" + cc], shared = process.env.JOOBLE_KEY;
  if (!own && !shared) return [];
  const host = own ? `https://${C.jooble}.jooble.org` : "https://jooble.org";
  const body = { keywords: TYPES.map((t) => t[2].split(" ")[0]).join(", "), location: own ? "" : C.name, page: "1", ResultOnPage: "100", companysearch: "false" };
  const j = await req(`${host}/api/${own || shared}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }, `jooble:${cc}`);
  return ((j && j.jobs) || []).map((r) => ({
    id: "jb" + r.id, t: clean(r.title), co: clean(r.company), loc: clean(r.location), pay: 0, payText: clean(r.salary), posted: r.updated,
    url: r.link, snip: clean(r.snippet).slice(0, 400), src: "Jooble",
  }));
}

const prev = existsSync(OUT) ? JSON.parse(readFileSync(OUT, "utf8")) : { countries: {} };
const feed = { updated: new Date().toISOString(), note: "Jobs from Adzuna and Jooble. Apply links open the original ad.", countries: {} };
for (const [cc, C] of Object.entries(COUNTRIES)) {
  const raw = [...(await adzuna(cc, C)), ...(await jooble(cc, C))];
  const seen = new Set(), list = [];
  for (const j of raw) {
    const k = (j.t + "|" + j.co).toLowerCase();
    if (seen.has(k)) { drop("dupe"); continue; }
    seen.add(k);
    if (keep(j, cc)) list.push(j);
  }
  list.sort((a, b) => new Date(b.posted || 0) - new Date(a.posted || 0));
  // A failed run never wipes yesterday's jobs; keep them until they age out.
  const old = (prev.countries[cc] || []).filter((j) => Date.now() - new Date(j.posted || 0).getTime() < MAX_AGE_D * 864e5 && !seen.has((j.t + "|" + j.co).toLowerCase()));
  feed.countries[cc] = list.concat(raw.length ? [] : old).slice(0, PER_COUNTRY);
}
writeFileSync(OUT, JSON.stringify(feed));
console.log(JSON.stringify({ counts: Object.fromEntries(Object.entries(feed.countries).map(([k, v]) => [k, v.length])), ...DIAG }, null, 1));
