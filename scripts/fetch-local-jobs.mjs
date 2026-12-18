// IncomeHub 2.11 · Local jobs feed (CV + jobs app)
// Pulls entry-level jobs near our users from official job APIs (never scraped), drops scams and
// senior roles, sorts each job into one of the 8 IncomeHub job types, and writes local-jobs.json.
// Runs once a day on GitHub Actions (.github/workflows/local-jobs.yml). Node 20+, no dependencies.
//
// Keys live only in repo secrets, never in the app:
//   ADZUNA_APP_ID, ADZUNA_APP_KEY   South Africa (Adzuna has no NG/KE/UG market)
//   JSEARCH_KEY                     JSearch (RapidAPI) for Kenya and Uganda; free plan 200 requests/month
//   JOOBLE_KEY                      Jooble, all countries (one call per country per run; the free key has a request cap)
//   JOOBLE_KEY_ZA / _NG / _KE / _UG  optional per-country Jooble keys, used with that country's Jooble site
//   BRANDFETCH_ID                   Brandfetch Logo API client ID (free, 1M requests/month, no attribution).
//                                   It is a public ID by design: it ends up inside the logo URLs in local-jobs.json.
// Without keys the file keeps its last jobs (or stays empty) and the app shows its "jobs coming" state.

import { writeFileSync, readFileSync, existsSync } from "node:fs";

// A job must name a place in its own country, or a link on that country's own site. Stops US or UK listings leaking in.
const PLACES = {
  ZA: /south africa|gauteng|western cape|kwazulu|natal|eastern cape|free state|limpopo|mpumalanga|north west|northern cape|johannesburg|joburg|cape town|durban|pretoria|tshwane|sandton|midrand|centurion|randburg|roodepoort|soweto|ekurhuleni|benoni|boksburg|germiston|kempton|port elizabeth|gqeberha|east london|bloemfontein|polokwane|nelspruit|mbombela|pietermaritzburg|rustenburg|kimberley|stellenbosch|paarl|bellville|george|umhlanga|pinetown|vereeniging|vanderbijlpark|krugersdorp|witbank|emalahleni|richards bay|remote/i,
  NG: /nigeria|lagos|abuja|ibadan|kano|port harcourt|rivers|benin city|kaduna|enugu|ogun|oyo|delta|anambra|ikeja|lekki|victoria island|abeokuta|jos|ilorin|owerri|uyo|calabar|warri|remote/i,
  KE: /kenya|nairobi|mombasa|kisumu|nakuru|eldoret|thika|machakos|kiambu|nyeri|meru|malindi|kakamega|westlands|remote/i,
  UG: /uganda|kampala|entebbe|jinja|mbarara|gulu|mukono|wakiso|lira|mbale|fort portal|masaka|arua|remote/i,
};
const HOST = { ZA: "za.jooble.org", NG: "ng.jooble.org", KE: "ke.jooble.org", UG: "ug.jooble.org" };
const inCountry = (j, cc) => PLACES[cc].test(j.loc || "") || (j.src === "Adzuna" && cc === "ZA") || (!j.loc && String(j.url).includes(HOST[cc]));

const OUT = "local-jobs.json";
const MAX_AGE_D = 21, PER_COUNTRY = 160;
const COUNTRIES = {
  ZA: { name: "South Africa", jooble: "za", adzuna: "za", cities: ["Johannesburg", "Cape Town", "Durban", "Pretoria"] },
  NG: { name: "Nigeria", jooble: "ng", cities: ["Lagos", "Abuja"] },
  KE: { name: "Kenya", jsearch: "ke", cities: ["Nairobi", "Mombasa"], q: ["cashier OR shop assistant OR sales jobs in Nairobi", "customer service OR call centre OR admin jobs in Kenya", "driver OR waiter OR internship jobs in Kenya"] },
  UG: { name: "Uganda", jsearch: "ug", cities: ["Kampala"], q: ["jobs in Kampala", "internship OR entry level jobs in Uganda"] },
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
  if (!inCountry(j, cc)) return drop("wrong_country"), false;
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

// Employer logos. Order: the logo the job API sends (JSearch, Himalayas) → our own list of big employers' websites,
// or the employer website JSearch sends → Brandfetch logo by that website. No match = no logo field, and the app
// shows a coloured initials badge. We never guess a website from a name with a search API (Brandfetch's terms
// forbid storing search results), so only this hand-kept list (checked by hand against Brandfetch) and websites the job API gives us are used.
const BRANDFETCH = process.env.BRANDFETCH_ID || "";
const DOMAINS = [
  // South Africa
  [/^shoprite/, "shoprite.co.za"], [/^checkers/, "checkers.co.za"], [/^pick ?n ?pay|^pnp\b/, "pnp.co.za"], [/^woolworths/, "woolworths.co.za"],
  [/^spar\b/, "spar.co.za"], [/^clicks\b/, "clicks.co.za"], [/^dis-?chem/, "dischem.co.za"], [/^mr ?price/, "mrpricegroup.com"],
  [/^pep\b|^pep stores/, "pepstores.com"], [/^ackermans/, "ackermans.co.za"], [/^takealot/, "takealot.com"], [/^makro\b/, "makro.co.za"],
  [/^game\b|^game stores/, "game.co.za"], [/^builders\b/, "builders.co.za"], [/^capitec/, "capitecbank.co.za"], [/^fnb\b|^first national bank/, "fnb.co.za"],
  [/^standard bank/, "standardbank.co.za"], [/^absa\b/, "absa.co.za"], [/^nedbank/, "nedbank.co.za"], [/^vodacom/, "vodacom.co.za"],
  [/^transnet/, "transnet.net"], [/^rcl foods/, "rclfoods.com"], [/^tsebo/, "tsebo.com"], [/^kfc\b/, "kfc.co.za"], [/^nando'?s/, "nandos.co.za"],
  [/^mcdonald'?s/, "mcdonalds.co.za"], [/^adcorp/, "adcorpgroup.com"], [/^manpower/, "manpowergroup.com"],
  // Global employers hiring in our countries
  [/^foundever/, "foundever.com"], [/^teleperformance/, "teleperformance.com"], [/^concentrix/, "concentrix.com"], [/^hilton\b/, "hilton.com"],
  [/^marriott/, "marriott.com"], [/^international medical corps/, "internationalmedicalcorps.org"], [/\(ilri\)|^international livestock research/, "ilri.org"],
  [/international trade centre/, "intracen.org"],
  // Nigeria, Kenya, Uganda
  [/^dangote/, "dangote.com"], [/^mtn nigeria/, "mtn.ng"], [/^mtn uganda/, "mtn.co.ug"], [/^jumia/, "jumia.com"], [/^safaricom/, "safaricom.co.ke"],
  [/^kcb\b/, "kcbgroup.com"], [/^car (and|&) general/, "cargen.com"], [/chandarana|^foodplus/, "foodplus.co.ke"], [/^equity bank/, "equitygroupholdings.com"],
  [/^first ?bank/, "firstbanknigeria.com"],
];
const normCo = (co) => String(co || "").toLowerCase().replace(/®|™/g, "").replace(/\s+/g, " ").trim();
const hostOf = (u) => { try { const h = new URL(u).hostname.replace(/^www\./, ""); return /^(linkedin|indeed|facebook|glassdoor|jooble|google|brightermonday|myjobmag|jobberman|careers24|pnet)\./.test(h) ? "" : h; } catch { return ""; } };
function logoFor(j) {
  const given = j.lg; delete j.lg;
  const web = j.web; delete j.web;
  if (given && /^https:\/\//.test(given)) return (j.logo = given), "api";
  const co = normCo(j.co), hit = co && DOMAINS.find(([re]) => re.test(co));
  const domain = hit ? hit[1] : hostOf(web);
  if (domain && BRANDFETCH) return (j.logo = `https://cdn.brandfetch.io/${domain}/w/96/h/96/fallback/404/icon?c=${encodeURIComponent(BRANDFETCH)}`), hit ? "list" : "website";
  return "none";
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
  // Jooble serves each country from its own site (za.jooble.org, ng.jooble.org...). jooble.org is the US site and
  // ignores a foreign location, so always ask the country's own host. A per-country key wins if one is set.
  const key = process.env["JOOBLE_KEY_" + cc] || process.env.JOOBLE_KEY;
  if (!key || !C.jooble) return [];
  const body = { keywords: TYPES.map((t) => t[2].split(" ")[0]).join(", "), location: "", page: "1", ResultOnPage: "100", companysearch: "false" };
  const j = await req(`https://${C.jooble}.jooble.org/api/${key}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }, `jooble:${cc}`);
  return ((j && j.jobs) || []).map((r) => ({
    id: "jb" + r.id, t: clean(r.title), co: clean(r.company), loc: clean(r.location), pay: 0, payText: clean(r.salary), posted: r.updated,
    url: r.link, snip: clean(r.snippet).slice(0, 400), src: "Jooble",
  }));
}

// JSearch (Google for Jobs via RapidAPI) for Kenya and Uganda, which Jooble and Adzuna don't cover.
// Free plan: 200 requests a month. Budget: 3 (KE) + 2 (UG) = 5 a day, about 155 a month. One page per query.
async function jsearch(cc, C) {
  // Either a key from OpenWeb Ninja's own portal (JSEARCH_KEY_OWN, x-api-key on api.openwebninja.com)
  // or a RapidAPI key (JSEARCH_KEY). Same job fields either way.
  const own = process.env.JSEARCH_KEY_OWN, rapid = process.env.JSEARCH_KEY;
  if ((!own && !rapid) || !C.jsearch) return [];
  const base = own ? "https://api.openwebninja.com/jsearch/search-v2" : "https://jsearch.p.rapidapi.com/search";
  const headers = own ? { "x-api-key": own } : { "X-RapidAPI-Key": rapid, "X-RapidAPI-Host": "jsearch.p.rapidapi.com" };
  const out = [];
  for (const q of C.q) {
    const u = new URL(base);
    for (const [k, v] of Object.entries({ query: q, page: "1", num_pages: "1", country: C.jsearch, date_posted: "week" })) u.searchParams.set(k, v);
    const j = await req(u, { headers }, `jsearch:${cc}`);
    const rows = Array.isArray(j && j.data) ? j.data : (j && j.data && (j.data.jobs || j.data.data)) || (j && j.jobs) || [];
    if (rows[0] && !DIAG.jsearchKeys) DIAG.jsearchKeys = Object.keys(rows[0]).slice(0, 40);
    if (j && !rows.length) DIAG["jsearchEmpty_" + cc] = Object.keys(j).slice(0, 10);
    for (const r of rows) {
      const loc = [r.job_city, r.job_state, r.job_country === C.jsearch.toUpperCase() ? C.name : r.job_country].filter(Boolean).join(", ");
      const pay = r.job_min_salary ? `${r.job_salary_currency || ""} ${r.job_min_salary}${r.job_max_salary ? "–" + r.job_max_salary : ""} ${r.job_salary_period ? "/" + String(r.job_salary_period).toLowerCase() : ""}`.trim() : "";
      out.push({ id: "js" + r.job_id, t: clean(r.job_title), co: clean(r.employer_name), loc, pay: 0, payText: pay, posted: r.job_posted_at_datetime_utc,
        url: r.job_apply_link, snip: clean(r.job_description).slice(0, 400), src: r.job_publisher ? clean(r.job_publisher) : "Google Jobs", lg: r.employer_logo || "", web: r.employer_website || "" });
    }
  }
  return out;
}

// Remote jobs from Himalayas (free public API, no key). Saved to remote-jobs.json for review only:
// the 2.11 app doesn't read this key yet, so nothing changes for users until the remote UI is approved.
// Only Entry-level roles that are open worldwide or name the country. 3 pages worldwide + 1 per country.
const REMOTE_OK = /customer (support|service|success)|support (agent|specialist|representative)|chat|data entry|virtual assistant|admin|assistant|sales|appointment|lead gen|recruit|moderat|transcri|tutor|teach|writer|content|copywrit|social media|community|translat|bookkeep|research|qa tester|tester|operations|coordinator|intern|trainee|junior/i;
async function himalayas() {
  const urls = [1, 2, 3].map((p) => `https://himalayas.app/jobs/api/search?worldwide=true&seniority=Entry-level&sort=recent&page=${p}`)
    .concat(["KE", "UG", "NG", "ZA"].map((c) => `https://himalayas.app/jobs/api/search?country=${c}&seniority=Entry-level&sort=recent&page=1`));
  const out = new Map();
  for (const u of urls) {
    const j = await req(u, { headers: { "User-Agent": "IncomeHub jobs feed (incomehubapp@gmail.com)" } }, "himalayas");
    const rows = (j && (j.jobs || j.data)) || [];
    if (rows[0] && !DIAG.himalayasKeys) DIAG.himalayasKeys = Object.keys(rows[0]);
    for (const r of rows) {
      const url = r.applicationLink || r.url || r.link;
      const where = [].concat(r.locationRestrictions || []).map((x) => (typeof x === "string" ? x : x.name || "")).filter(Boolean);
      const t = clean(r.title);
      if (!url || !t) continue;
      if (SCAM.test(`${t} ${r.excerpt || ""}`)) { drop("remote_scam"); continue; }
      if (SENIOR.test(t)) { drop("remote_senior"); continue; }
      if (/18\+|adult|onlyfans|fan chat|creator subscription|webcam|cam model|poker|casino|betting|gambl|crypto|forex|trading signals/i.test(`${t} ${r.excerpt || ""}`)) { drop("remote_blocked"); continue; }
      out.set(url, { id: "hm" + String(r.guid || url).slice(-24), t, co: clean(r.companyName), where: where.length ? where : ["Worldwide"],
        pay: r.minSalary ? `${r.currency || "USD"} ${r.minSalary}${r.maxSalary ? "–" + r.maxSalary : ""}` : "", posted: r.pubDate ? new Date(r.pubDate * (r.pubDate < 1e12 ? 1000 : 1)).toISOString() : null,
        url, logo: /^https:\/\//.test(r.companyLogo || "") ? r.companyLogo : undefined, snip: clean(r.excerpt || r.description || "").slice(0, 300), kind: clean(r.employmentType || ""), cats: [].concat(r.categories || []).slice(0, 3), src: "Himalayas", fit: REMOTE_OK.test(t) });
    }
  }
  return [...out.values()];
}

const prev = existsSync(OUT) ? JSON.parse(readFileSync(OUT, "utf8")) : { countries: {} };
const feed = { updated: new Date().toISOString(), note: "Jobs from Adzuna, Jooble and JSearch. Apply links open the original ad. Logos via the job API or Brandfetch; no logo means show initials.", countries: {} };
for (const [cc, C] of Object.entries(COUNTRIES)) {
  const raw = [...(await adzuna(cc, C)), ...(await jooble(cc, C)), ...(await jsearch(cc, C))];
  const seen = new Set(), list = [];
  for (const j of raw) {
    const k = (j.t + "|" + j.co).toLowerCase();
    if (seen.has(k)) { drop("dupe"); continue; }
    seen.add(k);
    if (keep(j, cc)) { const how = logoFor(j); DIAG.logos = DIAG.logos || {}; DIAG.logos[cc + ":" + how] = (DIAG.logos[cc + ":" + how] || 0) + 1; list.push(j); }
  }
  list.sort((a, b) => new Date(b.posted || 0) - new Date(a.posted || 0));
  // A failed run never wipes yesterday's jobs; keep them until they age out.
  const old = (prev.countries[cc] || []).map((j) => (j.logo ? j : (logoFor(j), j))).filter((j) => inCountry(j, cc) && Date.now() - new Date(j.posted || 0).getTime() < MAX_AGE_D * 864e5 && !seen.has((j.t + "|" + j.co).toLowerCase()));
  feed.countries[cc] = (C.jsearch ? list.concat(old) : list.concat(raw.length ? [] : old)).sort((a, b) => new Date(b.posted || 0) - new Date(a.posted || 0)).slice(0, PER_COUNTRY);
}
writeFileSync(OUT, JSON.stringify(feed));
{ const rj = await himalayas(); DIAG.remote = { total: rj.length, fit: rj.filter((x) => x.fit).length, worldwide: rj.filter((x) => x.where.includes("Worldwide")).length };
  writeFileSync("remote-jobs.json", JSON.stringify({ updated: new Date().toISOString(), note: "Entry-level remote jobs from Himalayas, for review. Not read by the app yet.", jobs: rj })); }
console.log(JSON.stringify({ counts: Object.fromEntries(Object.entries(feed.countries).map(([k, v]) => [k, v.length])), ...DIAG }, null, 1));
