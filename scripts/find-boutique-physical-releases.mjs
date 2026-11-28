// Coverage audit for boutique physical publishers that turn digital-only
// games into physical releases: Limited Run Games (LRG) and Lost in Cult's
// EDITIONS label. Neither is in physicalreleases.com's allowlist reliably,
// so their catalogs are a separate source of confirmed-physical titles.
//
// What it does:
// 1. Reads each store's catalog (cached under .cache/boutique, so a re-run
//    doesn't re-fetch). Polite by design: robots.txt allows every path used
//    here (LRG blocks only sort/filter/cart URLs; Lost in Cult blocks
//    ?format=json, so its normal HTML page is parsed instead), requests go
//    one at a time with a delay, and the User-Agent says who's asking.
// 2. Collapses edition SKUs (Standard / Collector's / SteelBook / numbered
//    "Switch Limited Run #N" listings...) into one entry per game, since all
//    editions of a game share the same cartridge.
// 3. Keeps only titles that have shipped. LRG: tagged "Shipping Complete" /
//    "Shipping", retail or distribution stock, or archived 2+ years ago.
//    Preorder tags (In Production, PREORDER, Coming Soon, On Sale Now) are
//    excluded. Lost in Cult: "SOLD OUT" / in stock on the Editions page;
//    "Pre-Order" is excluded.
// 4. Matches shipped Switch titles against nsw-titledb (US/EU name, then
//    titleId across regions — same approach as fetch-titledb-seed.mjs) and
//    diffs against prisma/seed-data.json and unmatched-physical-releases.json.
// 5. Switch 2 titles are listed separately: titledb has no Switch 2 data,
//    so they can't get language data and are never added automatically.
//
// Both publishers print North American carts (ESRB covers, shipped from the
// US), so each matched game gets ONE US revision — not one per titledb eShop
// region, which would invent EU/JP/Asia prints that don't exist. Languages
// come from the US titledb listing (EU if the US one has none).
//
// Usage:
//   node scripts/find-boutique-physical-releases.mjs              # report only
//   node scripts/find-boutique-physical-releases.mjs --write-seed # also append
//     matched new games to prisma/seed-data.json; then insert them with
//     `npx tsx scripts/apply-new-seed-games.ts`
//
// Needs the titledb cache from fetch-titledb-seed.mjs (.cache/titledb); it's
// downloaded here if missing.

import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, "..");
const CACHE_DIR = path.join(ROOT, ".cache", "boutique");
const TITLEDB_DIR = path.join(ROOT, ".cache", "titledb");
const SEED_FILE = path.join(ROOT, "prisma", "seed-data.json");
const UNMATCHED_FILE = path.join(ROOT, "prisma", "unmatched-physical-releases.json");
const OUT_FILE = path.join(ROOT, "prisma", "boutique-physical-releases.json");

const USER_AGENT = "ToraShelfCatalogBot/1.0 (+https://www.torashelf.com; catalog check)";
const REQUEST_DELAY_MS = 4000;
const LRG_FEED = "https://limitedrungames.com/collections/all/products.json?limit=250&page=";
const LIC_EDITIONS = "https://www.lostincult.co.uk/editions";
// Archived LRG listings with no ship tag count as shipped only once they're
// this old — LRG production commonly runs a year or more past the sale.
const ARCHIVE_SHIPPED_BEFORE = "2024-11-28";

const TITLEDB_BASE = "https://raw.githubusercontent.com/ch0c01dxyz/nsw-titledb/master";
const REGION_FILES = { US: "US.en.json", JP: "JP.ja.json", EU: "DE.de.json", ASIA: "HK.zh.json" };

// --- helpers kept in sync with fetch-titledb-seed.mjs ----------------------

const LANG_CODE_MAP = {
  ja: "JA", en: "EN", es: "ES", fr: "FR", de: "DE", it: "IT",
  nl: "NL", ru: "RU", ko: "KO", zh: "ZH", pt: "PT",
};

function normalize(s) {
  return s
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[™®©]/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function cleanTitle(name) {
  const stripped = name.replace(/[™®©]/g, "").trim();
  if (stripped === stripped.toUpperCase() && /[A-Z]/.test(stripped)) {
    return stripped.replace(/\w\S*/g, (w) => w.charAt(0) + w.slice(1).toLowerCase());
  }
  return stripped;
}

function mapLanguages(codes) {
  const mapped = codes.map((c) => LANG_CODE_MAP[c.toLowerCase()]).filter(Boolean);
  return Array.from(new Set(mapped));
}

function yyyymmddToIso(n) {
  if (!n) return null;
  const s = String(n);
  if (s.length < 8) return null;
  const iso = `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}`;
  if (s.slice(4, 6) === "00" || s.slice(6, 8) === "00") return null;
  return isNaN(new Date(iso).getTime()) ? null : iso;
}

function buildRegionIndex(entries) {
  const byId = new Map();
  const byName = new Map();
  for (const e of entries) {
    if (!e.name || !e.publisher) continue;
    if (e.id && !byId.has(e.id)) byId.set(e.id, e);
    const key = normalize(e.name);
    if (!byName.has(key)) byName.set(key, e);
  }
  return { byId, byName };
}

function inferLanguageLocked(regionEntries) {
  const langSets = regionEntries.map((e) => mapLanguages(e.languages || []));
  if (langSets.length > 1) {
    const key = (langs) => [...langs].sort().join(",");
    return !langSets.every((l) => key(l) === key(langSets[0]));
  }
  const langs = langSets[0] ?? [];
  if (langs.includes("JA") && langs.length >= 4) return false;
  return true;
}

// --- fetching ----------------------------------------------------------------

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function cachedFetch(url, file) {
  const dest = path.join(CACHE_DIR, file);
  try {
    return await readFile(dest, "utf8");
  } catch {
    // not cached
  }
  await sleep(REQUEST_DELAY_MS);
  console.error(`fetching: ${url}`);
  const res = await fetch(url, { headers: { "User-Agent": USER_AGENT } });
  if (!res.ok) throw new Error(`Failed to fetch ${url}: ${res.status}`);
  const text = await res.text();
  await writeFile(dest, text);
  return text;
}

async function loadTitledb() {
  await mkdir(TITLEDB_DIR, { recursive: true });
  const indices = {};
  for (const [region, file] of Object.entries(REGION_FILES)) {
    const dest = path.join(TITLEDB_DIR, file);
    let raw;
    try {
      raw = await readFile(dest, "utf8");
    } catch {
      console.error(`downloading: ${file}`);
      const res = await fetch(`${TITLEDB_BASE}/${file}`);
      if (!res.ok) throw new Error(`Failed to fetch ${file}: ${res.status}`);
      raw = await res.text();
      await writeFile(dest, raw);
    }
    indices[region] = buildRegionIndex(Object.values(JSON.parse(raw)).filter((e) => e && !e.isDemo));
  }
  return indices;
}

// --- Limited Run Games ------------------------------------------------------

const LRG_PREORDER_TAGS = new Set([
  "In Production", "PREORDER", "Coming Soon", "On Sale Now",
  "purple-dot-has-variant-on-preorder", "purple-dot-live-waitlist",
]);
const NON_GAME =
  /\b(contents|soundtrack|vinyl|LP|cassette|poster|shirt|hoodie|pin|plush|figure|blind ?box|art ?book|bundle|mystery|sleeves?|binder|keychain|coin)\b/i;
const EDITION_WORD =
  "(standard|collector'?s|classic|limited|deluxe|steelbook|signature|retail|premium|special|launch|anniversary|day one|big box|super ?deluxe|exclusive)";
const EDITION_SUFFIX = new RegExp(`\\s*[-–:]?\\s*${EDITION_WORD}(\\s+${EDITION_WORD})*\\s+(edition|version|pack)\\s*$`, "i");
const EVENT_SUFFIX = /\s*[-–]?\s*(event|convention|pax|gamescom)\s+(special|exclusive)\s*$/i;

function lrgPlatform(p) {
  const t = p.title;
  if (/Switch 2 Limited Run|\(Switch 2\b|Switch™? 2 Edition/.test(t)) return "Switch 2";
  if (/\([^)]*\bSwitch\b(?! 2)[^)]*\)|Switch Limited Run #/.test(t) || p.tags.includes("Switch")) return "Switch";
  if (p.tags.includes("Switch 2")) return "Switch 2";
  return null;
}

function lrgBaseTitle(raw) {
  let t = raw.replace(/’/g, "'").replace(/[™®]/g, "");
  t = t.replace(/^Switch( 2)? Limited Run #\d+:\s*/, "");
  t = t.replace(/\s*\([^)]*(Switch|PS\d|Xbox|PC|Vita)[^)]*\)/g, "");
  t = t.replace(/\s*-\s*Retail$/i, "").replace(/\s*\[PREORDER\]\s*/i, " ");
  t = t.replace(/\s*Nintendo Switch 2 Edition/i, "");
  for (let i = 0; i < 3; i++) {
    const next = t.replace(EVENT_SUFFIX, "").replace(EDITION_SUFFIX, "").replace(/\s*[-–]\s*(game|edition)$/i, "").trim();
    if (next === t) break;
    t = next;
  }
  return t.replace(/\s+/g, " ").replace(/^[\s\-–:]+|[\s\-–:]+$/g, "");
}

function lrgStatus(p) {
  const tags = new Set(p.tags);
  const listed = (p.published_at || p.created_at || "").slice(0, 10);
  const pre = [...tags].filter((t) => LRG_PREORDER_TAGS.has(t));
  if (pre.length || /\[PREORDER\]/i.test(p.title)) return ["preorder", pre.join(", ") || "title says preorder"];
  if (tags.has("Shipping Complete")) return ["shipped", "tag: Shipping Complete"];
  if (tags.has("Shipping")) return ["shipped", "tag: Shipping"];
  if (/retail/i.test(p.title) || tags.has("Distro")) return ["shipped", "retail/distribution stock"];
  if (tags.has("Archive") && listed && listed <= ARCHIVE_SHIPPED_BEFORE) return ["shipped", `archived, listed ${listed}`];
  return ["unclear", `no ship tag, listed ${listed}`];
}

async function collectLrg() {
  const products = [];
  for (let page = 1; page <= 60; page++) {
    const body = await cachedFetch(`${LRG_FEED}${page}`, `lrg-all-${page}.json`);
    const batch = JSON.parse(body).products ?? [];
    if (batch.length === 0) break;
    products.push(...batch);
  }

  const games = new Map();
  for (const p of products) {
    const platform = lrgPlatform(p);
    if (!platform) continue;
    if (!["Games", ""].includes(p.product_type) || NON_GAME.test(p.title) || p.tags.includes("CE CONTS")) continue;
    const title = lrgBaseTitle(p.title);
    const key = `${normalize(title)}|${platform}`;
    const [status, evidence] = lrgStatus(p);
    if (!games.has(key)) {
      games.set(key, {
        source: "Limited Run Games",
        title,
        platform,
        statuses: new Set(),
        evidence: new Set(),
        distro: false,
        skus: [],
        url: `https://limitedrungames.com/products/${p.handle}`,
      });
    }
    const g = games.get(key);
    g.statuses.add(status);
    g.evidence.add(evidence);
    if (p.tags.includes("Distro")) g.distro = true;
    g.skus.push(p.title);
  }

  console.error(`LRG products read: ${products.length}`);
  return [...games.values()].map(({ statuses, evidence, ...g }) => ({
    ...g,
    status: statuses.has("shipped") ? "shipped" : statuses.has("preorder") ? "preorder" : "unclear",
    evidence: [...evidence].sort(),
  }));
}

// --- Lost in Cult EDITIONS ---------------------------------------------------

function htmlLines(html) {
  const text = html
    .replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/g, "")
    .replace(/<[^>]+>/g, "\n")
    .replace(/&amp;/g, "&")
    .replace(/&#39;|&rsquo;|’/g, "'")
    .replace(/&quot;|&ldquo;|&rdquo;/g, '"')
    .replace(/&nbsp;/g, " ");
  return text.split("\n").map((l) => l.trim()).filter(Boolean);
}

function licPlatforms(code) {
  const parts = code.toUpperCase().split(/[\/,]/).map((s) => s.trim());
  const out = new Set();
  for (const p of parts) {
    if (p === "SW2" || p === "NINTENDO SWITCH 2") out.add("Switch 2");
    else if (p === "SW" || p === "NS" || p === "NINTENDO SWITCH") out.add("Switch");
  }
  return [...out];
}

async function collectLostInCult() {
  const lines = htmlLines(await cachedFetch(LIC_EDITIONS, "lic-editions.html"));
  // Store grid: "Title: Edition (PS5/SW)" followed by a status line.
  const itemRe = /^(.+?)["']?:\s*(Edition|Retail\+?|Variant)\s*\(([^)]+)\)$/i;
  const games = new Map();
  for (let i = 0; i < lines.length - 1; i++) {
    const m = lines[i].match(itemRe);
    if (!m) continue;
    const statusLine = lines[i + 1].toLowerCase();
    const status = /pre-?order/.test(statusLine)
      ? "preorder"
      : /sold out|purchase|add to cart|in stock/.test(statusLine)
        ? "shipped"
        : "unclear";
    for (const platform of licPlatforms(m[3])) {
      const title = m[1].replace(/"$/, "").trim();
      const key = `${normalize(title)}|${platform}`;
      if (!games.has(key)) {
        games.set(key, {
          source: "Lost in Cult EDITIONS",
          title,
          platform,
          statuses: new Set(),
          evidence: new Set(),
          distro: false,
          skus: [],
          url: LIC_EDITIONS,
        });
      }
      const g = games.get(key);
      g.statuses.add(status);
      g.evidence.add(`store: ${lines[i + 1]}`);
      g.skus.push(lines[i]);
    }
  }
  return [...games.values()].map(({ statuses, evidence, ...g }) => ({
    ...g,
    status: statuses.has("shipped") ? "shipped" : statuses.has("preorder") ? "preorder" : "unclear",
    evidence: [...evidence].sort(),
  }));
}

// --- matching ----------------------------------------------------------------

// Candidate names to try, longest first: the title as listed, then with
// trailing "<Name> Edition" chunks removed one at a time. Real titles that
// end in "Edition" (e.g. "Divinity: Original Sin II Definitive Edition")
// match on the first try; LRG-only edition names ("Master Edition") fall
// away until the base title matches.
// Only one word is dropped with each "Edition" (two would turn "Golf Story
// Winner's Edition" into "Golf"), and a " - subtitle" is dropped only when
// the subtitle is itself an edition/collection name, so a different product
// ("Pinball FX – Williams Pinball Anthology") can't collapse onto its base
// game. Shorter candidates must keep at least two words.
function candidateNames(title) {
  const out = [title];
  let t = title;
  for (let i = 0; i < 3; i++) {
    const next = t.replace(/\s*[-–:]?\s*[\w'.&+-]+\s+(Edition|Version|Package)\s*$/i, "").trim();
    if (!next || next === t || next.split(/\s+/).length < 2) break;
    out.push(next);
    t = next;
  }
  const dash = title.match(/^(.+?)\s+[-–]\s+(.+)$/);
  if (dash && /\b(edition|collection|version|cut)\s*$/i.test(dash[2]) && dash[1].split(/\s+/).length >= 2) {
    out.push(dash[1]);
  }
  const article = title.match(/^(.*),\s*(The|A|An)$/i);
  if (article) out.push(`${article[2]} ${article[1]}`);
  return [...new Set(out)];
}

function matchTitle(indices, title) {
  for (const name of candidateNames(title)) {
    const norm = normalize(name);
    const anchor = indices.US.byName.get(norm) ?? indices.EU.byName.get(norm);
    if (anchor) return { anchor, matchedAs: name };
  }
  return null;
}

// Review aid only — never used to add a game. titledb names that START with
// one of the candidate names (e.g. "Hyper Light Drifter" -> "Hyper Light
// Drifter - Special Edition"). A prefix can just as easily be a different
// game ("Fear Effect" -> "Fear Effect Sedna"), so these go in a separate
// list for a person to confirm.
function possibleMatches(indices, title) {
  const out = new Map();
  for (const name of candidateNames(title)) {
    const norm = normalize(name);
    if (norm.split(" ").length < 2) continue;
    for (const region of ["US", "EU"]) {
      for (const [key, entry] of indices[region].byName) {
        if (key.startsWith(norm + " ") && !out.has(entry.id ?? key)) out.set(entry.id ?? key, `${entry.name} (${entry.id})`);
        if (out.size >= 3) return [...out.values()];
      }
    }
  }
  return [...out.values()];
}

function regionEntriesFor(indices, anchor) {
  const out = {};
  for (const region of Object.keys(REGION_FILES)) {
    const byId = anchor.id ? indices[region].byId.get(anchor.id) : null;
    const entry = byId ?? (region === "US" || region === "EU" ? indices[region].byName.get(normalize(anchor.name)) : null);
    if (entry && mapLanguages(entry.languages || []).length) out[region] = entry;
  }
  return out;
}

async function main() {
  await mkdir(CACHE_DIR, { recursive: true });
  const writeSeed = process.argv.includes("--write-seed");

  const [lrg, lic] = [await collectLrg(), await collectLostInCult()];
  const all = [...lrg, ...lic];
  const indices = await loadTitledb();

  const seed = JSON.parse(await readFile(SEED_FILE, "utf8"));
  const seedTitles = new Set(seed.map((g) => normalize(g.title)));
  const unmatchedPrev = JSON.parse(await readFile(UNMATCHED_FILE, "utf8"));
  const unmatchedPrevTitles = new Set(unmatchedPrev.titles.map((t) => normalize(t.title)));

  const report = {
    generatedAt: new Date().toISOString(),
    sources: [LRG_FEED.replace(/\?.*/, ""), LIC_EDITIONS],
    rules: {
      shipped:
        "LRG: tag Shipping Complete/Shipping, retail or distribution stock, or archived before " +
        `${ARCHIVE_SHIPPED_BEFORE}. Lost in Cult: SOLD OUT or in stock on the Editions page.`,
      excluded: "Preorders (LRG In Production/PREORDER/Coming Soon/On Sale Now; Lost in Cult Pre-Order) and merchandise.",
      revisions: "One US revision per game: both publishers print North American carts.",
    },
    counts: {},
    matchedNew: [],
    alreadyInCatalog: [],
    unmatched: [],
    switch2: [],
    notShipped: [],
  };

  const seenAnchorIds = new Set();
  const newGames = [];
  for (const g of all) {
    const summary = { title: g.title, source: g.source, status: g.status, evidence: g.evidence, url: g.url };
    if (g.platform === "Switch 2") {
      report.switch2.push(summary);
      continue;
    }
    if (g.status !== "shipped") {
      report.notShipped.push(summary);
      continue;
    }
    const match = matchTitle(indices, g.title);
    if (!match) {
      const possible = possibleMatches(indices, g.title);
      report.unmatched.push({
        ...summary,
        inPreviousUnmatchedList: unmatchedPrevTitles.has(normalize(g.title)),
        ...(possible.length ? { possibleTitledbMatches: possible } : {}),
      });
      continue;
    }
    const { anchor, matchedAs } = match;
    const canonicalTitle = cleanTitle(anchor.name);
    const inCatalog =
      seedTitles.has(normalize(canonicalTitle)) || seedTitles.has(normalize(g.title)) || seedTitles.has(normalize(matchedAs));
    if (inCatalog) {
      report.alreadyInCatalog.push({ ...summary, catalogTitle: canonicalTitle });
      continue;
    }
    // Same game listed by both publishers, or twice by LRG under different
    // edition names: one entry per titleId.
    const dupeKey = anchor.id ?? normalize(canonicalTitle);
    if (seenAnchorIds.has(dupeKey)) continue;
    seenAnchorIds.add(dupeKey);

    const regions = regionEntriesFor(indices, anchor);
    const usEntry = regions.US ?? regions.EU;
    if (!usEntry) {
      report.unmatched.push({ ...summary, inPreviousUnmatchedList: unmatchedPrevTitles.has(normalize(g.title)), reason: "titledb entry has no language data" });
      continue;
    }
    const languages = mapLanguages(usEntry.languages || []);
    const languageLocked = inferLanguageLocked(Object.values(regions));
    const sourceNote =
      g.source === "Limited Run Games"
        ? g.distro
          ? "Physical release distributed by Limited Run Games; print region assumed North American, not confirmed."
          : "Physical release by Limited Run Games (North American print)."
        : "Physical release by Lost in Cult EDITIONS (North American print).";
    const langNote = regions.US ? "" : " Languages taken from the EU eShop listing.";

    newGames.push({
      title: canonicalTitle,
      publisher: cleanTitle(usEntry.publisher || anchor.publisher),
      releaseDate: yyyymmddToIso(usEntry.releaseDate ?? anchor.releaseDate),
      revisions: [
        {
          regionOfCart: "US",
          regionFree: "REGION_FREE",
          cartridgeFormat: "FULL_CARTRIDGE",
          languages,
          languageLockedToRegion: languageLocked,
          dataSource: "SCRAPED",
          sourceCitation: g.url,
          notes: sourceNote + langNote,
        },
      ],
    });
    report.matchedNew.push({
      ...summary,
      titledbName: anchor.name,
      titleId: anchor.id ?? null,
      matchedAs,
      wasInPreviousUnmatchedList: unmatchedPrevTitles.has(normalize(g.title)) || unmatchedPrevTitles.has(normalize(canonicalTitle)),
    });
  }

  const shippedSwitch = all.filter((g) => g.platform === "Switch" && g.status === "shipped");
  report.counts = {
    lrgGames: lrg.length,
    lostInCultGames: lic.length,
    confirmedPhysicalSwitch: shippedSwitch.length,
    alreadyInCatalog: report.alreadyInCatalog.length,
    matchedNew: report.matchedNew.length,
    unmatched: report.unmatched.length,
    unmatchedWithPossibleMatch: report.unmatched.filter((u) => u.possibleTitledbMatches).length,
    switch2: report.switch2.length,
    notShippedSwitch: report.notShipped.length,
  };
  for (const key of ["matchedNew", "alreadyInCatalog", "unmatched", "switch2", "notShipped"]) {
    report[key].sort((a, b) => a.title.localeCompare(b.title));
  }

  await writeFile(OUT_FILE, JSON.stringify(report, null, 2) + "\n");
  console.error(JSON.stringify(report.counts, null, 2));
  console.error(`Wrote ${path.relative(ROOT, OUT_FILE)}`);

  if (writeSeed) {
    const merged = [...seed, ...newGames];
    await writeFile(SEED_FILE, JSON.stringify(merged, null, 2));
    console.error(`Appended ${newGames.length} games to ${path.relative(ROOT, SEED_FILE)} (${seed.length} -> ${merged.length})`);
  }
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
