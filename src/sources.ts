// meridian — OSINT collectors. Most sources are free and keyless; the
// keyed-free ones (OCCRP Aleph, OpenFEC, Exa) read their keys through
// ./keys (env var wins, then the Keys screen, then none).
// Each collector returns graph nodes + edges; failures throw and are
// recorded per-source by the runner (best-effort: one dead source never
// kills the recon).

import { resolveKey } from "./keys";
import { enrichCompanySite } from "./enrich";

export type NodeType =
  | "city" | "place" | "culture" | "org" | "infra"
  | "person" | "news" | "data" | "note";

export interface GNode {
  id: string; label: string; type: NodeType; subtype?: string;
  source: string; detail?: string; url?: string; lat?: number; lon?: number;
  deepSearched?: boolean;
}
export interface GEdge { from: string; to: string; label: string; kind?: string }
export interface SourceResult { nodes: GNode[]; edges: GEdge[]; note?: string }

export interface Ctx {
  city: string;
  lat: number; lon: number;
  bbox: { s: number; w: number; n: number; e: number };
  country: string; countryCode: string;
  state: string | null; // 2-letter US state code when known (powers US-only sources)
  cityId: string;
  facts: Record<string, any>;
}

const UA = "meridian-osint/1.0 (local recon tool)";
const slug = (s: string) =>
  s.toLowerCase().normalize("NFKD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60) || "x";

async function fetchJson(url: string, opts: RequestInit = {}, timeoutMs = 25000): Promise<any> {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const r = await fetch(url, {
      ...opts, signal: ctrl.signal,
      headers: { "User-Agent": UA, ...(opts.headers || {}) },
    });
    if (!r.ok) throw new Error(`HTTP ${r.status} from ${new URL(url).hostname}`);
    return await r.json();
  } finally { clearTimeout(t); }
}

async function fetchText(url: string, opts: RequestInit = {}, timeoutMs = 25000): Promise<string> {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const r = await fetch(url, {
      ...opts, signal: ctrl.signal,
      headers: { "User-Agent": UA, ...(opts.headers || {}) },
    });
    if (!r.ok) throw new Error(`HTTP ${r.status} from ${new URL(url).hostname}`);
    return await r.text();
  } finally { clearTimeout(t); }
}

// ---------- 1. geocode (OpenStreetMap Nominatim) ----------

export async function collectGeocode(city: string): Promise<{ geo: any; result: SourceResult }> {
  const j = await fetchJson(
    `https://nominatim.openstreetmap.org/search?format=jsonv2&limit=1&addressdetails=1&q=${encodeURIComponent(city)}`,
    { headers: { "Accept-Language": "en" } }, 20000);
  if (!j?.length) throw new Error("city not found");
  const g = j[0];
  const lat = Number(g.lat), lon = Number(g.lon);
  const dLat = 0.12, dLon = 0.12 / Math.max(0.2, Math.cos((lat * Math.PI) / 180));
  const country = g.address?.country || "";
  const countryCode = (g.address?.country_code || "").toUpperCase();
  const cityId = `city:${slug(g.display_name?.split(",")[0] || city)}`;
  // US state code (2 letters) when available — powers the US-only sources.
  const stateRaw = String(g.address?.state_code || g.address?.["ISO3166-2-lvl4"] || "")
    .split("-").pop()?.toUpperCase() || "";
  const state = /^[A-Z]{2}$/.test(stateRaw) ? stateRaw : null;
  const geo = {
    lat, lon, country, countryCode, cityId, state,
    bbox: { s: lat - dLat, n: lat + dLat, w: lon - dLon, e: lon + dLon },
  };
  const result: SourceResult = {
    nodes: [{
      id: cityId, label: g.display_name?.split(",")[0] || city, type: "city",
      source: "geocode", detail: g.display_name || "", lat, lon,
      url: `https://www.openstreetmap.org/?mlat=${lat}&mlon=${lon}#map=12/${lat}/${lon}`,
    }],
    edges: [],
    note: g.display_name || "",
  };
  return { geo, result };
}

// ---------- 2. points of interest (OpenStreetMap Overpass) ----------

type Rule = [RegExp, RegExp, NodeType, string];
const POI_RULES: Rule[] = [
  [/^(amenity)$/, /^(restaurant|cafe|fast_food)$/, "place", "food & drink"],
  [/^(amenity)$/, /^(bar|pub|biergarten|nightclub)$/, "place", "nightlife"],
  [/^(tourism)$/, /^(hotel|hostel|guest_house)$/, "place", "stay"],
  [/^(shop)$/, /^(mall|department_store)$/, "place", "shopping"],
  [/^(tourism|amenity)$/, /^(museum|gallery)$/, "culture", "museum"],
  [/^(amenity)$/, /^(theatre|arts_centre|concert_hall|cinema)$/, "culture", "venue"],
  [/^(tourism|leisure)$/, /^(attraction|park|garden|zoo)$/, "culture", "attraction"],
  [/^(amenity)$/, /^(library)$/, "culture", "library"],
  [/^(office)$/, /^(coworking)$/, "org", "coworking"],
  [/^(amenity)$/, /^(university|college)$/, "org", "education"],
  [/^(office)$/, /^(diplomatic)$/, "org", "embassy"],
  [/^(amenity)$/, /^(hospital|clinic|doctors|pharmacy)$/, "infra", "health"],
  [/^(railway|aeroway)$/, /^(station|halt)$/, "infra", "transport"],
  [/^(aeroway)$/, /^(aerodrome|helipad)$/, "infra", "transport"],
  [/^(amenity)$/, /^(place_of_worship)$/, "infra", "worship"],
];

function classify(tags: Record<string, string>): { type: NodeType; subtype: string } | null {
  for (const [keyRe, valRe, type, subtype] of POI_RULES) {
    for (const [k, v] of Object.entries(tags)) {
      if (keyRe.test(k) && valRe.test(v)) return { type, subtype };
    }
  }
  return null;
}

const OVERPASS_Q = (b: Ctx["bbox"]) => `[out:json][timeout:40];
(
  nwr["amenity"~"^(restaurant|cafe|fast_food|bar|pub|biergarten|nightclub|theatre|arts_centre|concert_hall|cinema|hospital|clinic|doctors|pharmacy|university|college|library|place_of_worship)$"](${b.s},${b.w},${b.n},${b.e});
  nwr["tourism"~"^(hotel|hostel|guest_house|museum|gallery|attraction)$"](${b.s},${b.w},${b.n},${b.e});
  nwr["leisure"~"^(park|garden|zoo)$"](${b.s},${b.w},${b.n},${b.e});
  nwr["office"~"^(coworking|diplomatic)$"](${b.s},${b.w},${b.n},${b.e});
  nwr["shop"~"^(mall|department_store)$"](${b.s},${b.w},${b.n},${b.e});
  nwr["railway"~"^(station|halt)$"](${b.s},${b.w},${b.n},${b.e});
  nwr["aeroway"~"^(aerodrome|helipad)$"](${b.s},${b.w},${b.n},${b.e});
);
out center 600;`;

export async function collectOverpass(ctx: Ctx): Promise<SourceResult> {
  const q = OVERPASS_Q(ctx.bbox);
  const payload = "data=" + encodeURIComponent(q);
  let j: any = null, lastErr: any = null;
  for (const host of ["https://overpass-api.de/api/interpreter", "https://overpass.kumi.systems/api/interpreter"]) {
    try {
      j = await fetchJson(host, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: payload,
      }, 60000);
      break;
    } catch (e) { lastErr = e; }
  }
  if (!j) throw lastErr || new Error("overpass unreachable");
  const nodes: GNode[] = [], edges: GEdge[] = [];
  const perSubtype: Record<string, number> = {};
  const seen = new Set<string>();
  for (const el of j.elements || []) {
    const tags = el.tags || {};
    const name = (tags.name || "").trim();
    if (!name || seen.has(name.toLowerCase())) continue;
    const cls = classify(tags);
    if (!cls) continue;
    if ((perSubtype[cls.subtype] || 0) >= 14) continue;
    perSubtype[cls.subtype] = (perSubtype[cls.subtype] || 0) + 1;
    seen.add(name.toLowerCase());
    const id = `osm:${slug(name)}`;
    const lat = el.lat ?? el.center?.lat, lon = el.lon ?? el.center?.lon;
    const detailBits = [cls.subtype];
    if (tags.cuisine) detailBits.push(String(tags.cuisine).replace(/;/g, ", "));
    if (tags["addr:street"]) detailBits.push(`${tags["addr:street"]}${tags["addr:housenumber"] ? " " + tags["addr:housenumber"] : ""}`);
    nodes.push({
      id, label: name, type: cls.type, subtype: cls.subtype, source: "overpass",
      detail: detailBits.join(" · "), lat, lon,
      url: lat ? `https://www.openstreetmap.org/?mlat=${lat}&mlon=${lon}#map=16/${lat}/${lon}` : undefined,
    });
    edges.push({ from: id, to: ctx.cityId, label: "in" });
  }
  return { nodes, edges, note: `${nodes.length} POIs across ${Object.keys(perSubtype).length} categories` };
}

// ---------- 3. wikipedia city profile ----------

export async function collectWikipedia(ctx: Ctx): Promise<SourceResult> {
  const title = encodeURIComponent(ctx.city.replace(/ /g, "_"));
  let s: any = null;
  try { s = await fetchJson(`https://en.wikipedia.org/api/rest_v1/page/summary/${title}`); }
  catch { throw new Error("no wikipedia article"); }
  if (s.type === "disambiguation") throw new Error("wikipedia disambiguation — refine the city name");
  // enrich the city node in place (server merges by id)
  return {
    nodes: [{
      id: ctx.cityId, label: s.title || ctx.city, type: "city", source: "wikipedia",
      detail: s.extract || "", url: s.content_urls?.desktop?.page,
    }],
    edges: [],
    note: s.description || "city profile",
  };
}

// ---------- 4+5. wikidata: companies + notable people ----------

async function resolveQid(city: string): Promise<string> {
  const j = await fetchJson(
    `https://www.wikidata.org/w/api.php?action=wbsearchentities&search=${encodeURIComponent(city)}&language=en&format=json&limit=6&origin=*`);
  const cands = (j.search || []).filter((c: any) =>
    /city|capital|municipality|town|metropolis/i.test(c.description || "") || (c.label || "").toLowerCase() === city.toLowerCase());
  const pick = cands[0] || j.search?.[0];
  if (!pick) throw new Error("city not resolved on wikidata");
  return pick.id;
}

async function sparql(query: string): Promise<any[]> {
  const j = await fetchJson(
    `https://query.wikidata.org/sparql?format=json&query=${encodeURIComponent(query)}`,
    { headers: { Accept: "application/sparql-results+json" } }, 30000);
  return j.results?.bindings || [];
}

export async function collectBusiness(ctx: Ctx): Promise<SourceResult> {
  const qid = await resolveQid(ctx.city);
  const rows = await sparql(`SELECT DISTINCT ?c ?cLabel WHERE {
    ?c wdt:P159/wdt:P131* wd:${qid} .
    ?c wdt:P31/wdt:P279* wd:Q4830453 .
    SERVICE wikibase:label { bd:serviceParam wikibase:language "en". } } LIMIT 15`);
  const nodes: GNode[] = rows
    .map((r: any) => r.cLabel?.value)
    .filter(Boolean)
    .filter((v: string, i: number, a: string[]) => a.indexOf(v) === i)
    .slice(0, 15)
    .map((name: string) => ({
      id: `wd:org:${slug(name)}`, label: name, type: "org" as NodeType, subtype: "company",
      source: "wikidata", detail: "headquartered here",
    }));
  return {
    nodes,
    edges: nodes.map((n) => ({ from: n.id, to: ctx.cityId, label: "headquartered in" })),
    note: `${nodes.length} companies`,
  };
}

export async function collectPeople(ctx: Ctx): Promise<SourceResult> {
  const qid = await resolveQid(ctx.city);
  const rows = await sparql(`SELECT DISTINCT ?p ?pLabel WHERE {
    ?p wdt:P19/wdt:P131* wd:${qid} .
    ?p wdt:P31 wd:Q5 .
    SERVICE wikibase:label { bd:serviceParam wikibase:language "en". } } LIMIT 15`);
  const nodes: GNode[] = rows
    .map((r: any) => r.pLabel?.value)
    .filter(Boolean)
    .filter((v: string, i: number, a: string[]) => a.indexOf(v) === i)
    .slice(0, 15)
    .map((name: string) => ({
      id: `wd:person:${slug(name)}`, label: name, type: "person" as NodeType,
      source: "wikidata", detail: "born here",
    }));
  return {
    nodes,
    edges: nodes.map((n) => ({ from: n.id, to: ctx.cityId, label: "born in" })),
    note: `${nodes.length} notable people`,
  };
}

// ---------- 6. music scene (MusicBrainz) ----------

export async function collectMusic(ctx: Ctx): Promise<SourceResult> {
  const j = await fetchJson(
    `https://musicbrainz.org/ws/2/artist/?query=${encodeURIComponent(`area:"${ctx.city}"`)}&fmt=json&limit=15`,
    { headers: { Accept: "application/json" } }, 20000);
  const artists = (j.artists || []).filter((a: any) => a.name && a.type !== "Other");
  const nodes: GNode[] = artists.slice(0, 12).map((a: any) => ({
    id: `mb:${slug(a.name)}`, label: a.name, type: "culture" as NodeType, subtype: "music",
    source: "musicbrainz",
    detail: [a["type"], a.country ? `(${a.country})` : "", a.disambiguation].filter(Boolean).join(" "),
    url: `https://musicbrainz.org/artist/${a.id}`,
  }));
  return {
    nodes,
    edges: nodes.map((n) => ({ from: n.id, to: ctx.cityId, label: "from" })),
    note: `${nodes.length} artists`,
  };
}

// ---------- 7. news (Google News RSS) ----------

export async function collectNews(ctx: Ctx): Promise<SourceResult> {
  const xml = await fetchText(
    `https://news.google.com/rss/search?q=${encodeURIComponent(ctx.city)}&hl=en-US&gl=US&ceid=US:en`, {}, 20000);
  const items = [...xml.matchAll(/<item>([\s\S]*?)<\/item>/g)].slice(0, 12);
  const nodes: GNode[] = [];
  for (const [, item] of items) {
    const title = (/\<title\>([\s\S]*?)\<\/title\>/.exec(item)?.[1] || "").replace(/<!\[CDATA\[|\]\]>/g, "").trim();
    const link = (/\<link\>([\s\S]*?)\<\/link\>/.exec(item)?.[1] || "").trim();
    const pub = (/\<pubDate\>([\s\S]*?)\<\/pubDate\>/.exec(item)?.[1] || "").trim();
    const srcName = (/\<source[^>]*\>([\s\S]*?)\<\/source\>/.exec(item)?.[1] || "").replace(/<!\[CDATA\[|\]\]>/g, "").trim();
    if (!title) continue;
    const clean = title.replace(/\s*-\s*[^-]+$/, ""); // strip trailing " - Source"
    nodes.push({
      id: `news:${slug(clean)}`, label: clean.slice(0, 90), type: "news" as NodeType,
      source: "news", detail: [srcName, pub].filter(Boolean).join(" · "), url: link || undefined,
    });
  }
  return {
    nodes,
    edges: nodes.map((n) => ({ from: n.id, to: ctx.cityId, label: "about" })),
    note: `${nodes.length} headlines`,
  };
}

// ---------- 8. country dossier (REST Countries) ----------

export async function collectCountry(ctx: Ctx): Promise<SourceResult> {
  if (!ctx.countryCode) throw new Error("no country code from geocode");
  const j = await fetchJson(`https://restcountries.com/v3.1/alpha/${ctx.countryCode}`, {}, 20000);
  const c = j[0] || j;
  const curCode = Object.keys(c.currencies || {})[0] || "";
  const curName = c.currencies?.[curCode]?.name || "";
  const langs = Object.values(c.languages || {}).join(", ");
  const calling = (c.idd?.root || "") + (c.idd?.suffixes?.[0] || "");
  const tz = (c.timezones || [])[0] || "";
  const drive = c.car?.side ? `drives on the ${c.car.side}` : "";
  ctx.facts.country = c.name?.common || ctx.country;
  ctx.facts.currency = curCode ? `${curCode} — ${curName}` : "";
  ctx.facts.currencyCode = curCode;
  ctx.facts.languages = langs;
  ctx.facts.callingCode = calling;
  ctx.facts.timezone = tz;
  ctx.facts.region = [c.subregion || c.region].filter(Boolean).join(", ");
  const nodes: GNode[] = [];
  if (curCode) nodes.push({ id: `data:currency`, label: curCode, type: "data", subtype: "currency", source: "restcountries", detail: curName });
  if (langs) nodes.push({ id: `data:languages`, label: "Languages", type: "data", subtype: "language", source: "restcountries", detail: langs });
  if (calling) nodes.push({ id: `data:calling`, label: calling, type: "data", subtype: "calling code", source: "restcountries", detail: "international dial code" });
  if (drive) nodes.push({ id: `data:driving`, label: drive, type: "data", subtype: "driving", source: "restcountries", detail: "" });
  return {
    nodes,
    edges: nodes.map((n) => ({ from: n.id, to: ctx.cityId, label: "fact" })),
    note: c.name?.common || ctx.country,
  };
}

// ---------- 9. money + local time ----------

export async function collectMoneyTime(ctx: Ctx): Promise<SourceResult> {
  const nodes: GNode[] = [], edges: GEdge[] = [];
  const cur = ctx.facts.currencyCode;
  if (cur && cur !== "USD") {
    try {
      const j = await fetchJson(`https://open.er-api.com/v6/latest/${cur}`, {}, 20000);
      const usd = j.rates?.USD;
      if (usd) {
        ctx.facts.usdRate = `1 ${cur} ≈ ${usd} USD`;
        nodes.push({ id: "data:fx", label: `1 ${cur} ≈ ${usd} USD`, type: "data", subtype: "exchange", source: "er-api", detail: `base ${cur}` });
        edges.push({ from: "data:fx", to: ctx.cityId, label: "fact" });
      }
    } catch { /* best effort */ }
  }
  if (ctx.facts.timezone) {
    try {
      const j = await fetchJson(`http://worldtimeapi.org/api/timezone/${encodeURIComponent(ctx.facts.timezone)}`, {}, 20000);
      if (j.datetime) {
        ctx.facts.localTime = j.datetime.slice(11, 16);
        ctx.facts.localDate = j.datetime.slice(0, 10);
        nodes.push({ id: "data:time", label: `Local ${ctx.facts.localTime}`, type: "data", subtype: "time", source: "worldtimeapi", detail: ctx.facts.timezone });
        edges.push({ from: "data:time", to: ctx.cityId, label: "fact" });
      }
    } catch { /* best effort */ }
  }
  return { nodes, edges, note: [ctx.facts.usdRate, ctx.facts.localTime && `local ${ctx.facts.localTime}`].filter(Boolean).join(" · ") || "—" };
}

// ---------- 10. weather (Open-Meteo) ----------

const WMO: Record<number, string> = {
  0: "Clear", 1: "Mainly clear", 2: "Partly cloudy", 3: "Overcast",
  45: "Fog", 48: "Icy fog", 51: "Light drizzle", 53: "Drizzle", 55: "Heavy drizzle",
  61: "Light rain", 63: "Rain", 65: "Heavy rain", 71: "Light snow", 73: "Snow", 75: "Heavy snow",
  80: "Light showers", 81: "Showers", 82: "Violent showers", 95: "Thunderstorm",
};

export async function collectWeather(ctx: Ctx): Promise<SourceResult> {
  const j = await fetchJson(
    `https://api.open-meteo.com/v1/forecast?latitude=${ctx.lat}&longitude=${ctx.lon}` +
    `&current=temperature_2m,relative_humidity_2m,weather_code,wind_speed_10m&timezone=auto`, {}, 20000);
  const c = j.current || {};
  const cond = WMO[c.weather_code] || "—";
  ctx.facts.temp = `${Math.round(c.temperature_2m)}°C`;
  ctx.facts.condition = cond;
  return {
    nodes: [{
      id: "data:weather", label: `${Math.round(c.temperature_2m)}°C · ${cond}`, type: "data",
      subtype: "weather", source: "open-meteo",
      detail: [`humidity ${c.relative_humidity_2m}%`, `wind ${c.wind_speed_10m} km/h`].join(" · "),
    }],
    edges: [{ from: "data:weather", to: ctx.cityId, label: "fact" }],
    note: `${Math.round(c.temperature_2m)}°C ${cond}`,
  };
}

// ---------- 11. live events & headlines (GDELT 2.0 DOC API) ----------
// GDELT 2.0 DOC API, artlist mode. Response shape (per GDELT docs / public
// API knowledge; not verified live from this environment — parsed
// defensively): { articles: [ { title, url, seendate, domain, language,
// sourcecountry, ... } ] }. A missing/empty articles list yields zero nodes,
// never a throw.

export async function collectGdelt(ctx: Ctx): Promise<SourceResult> {
  const j = await fetchJson(
    `https://api.gdeltproject.org/api/v2/doc/doc?query=${encodeURIComponent(ctx.city)}` +
    `&mode=artlist&maxrecords=50&format=json`, {}, 25000);
  const articles = Array.isArray(j?.articles) ? j.articles : [];
  const nodes: GNode[] = [];
  for (const a of articles.slice(0, 40)) {
    const title = String(a?.title || "").trim();
    const domain = String(a?.domain || a?.sourceCommonName || "").trim();
    const seendate = String(a?.seendate || "").trim();
    const url = String(a?.url || "").trim();
    const label = (title || domain || "untitled").slice(0, 90);
    if (!title && !url) continue;
    nodes.push({
      id: `gdelt:${slug(label)}`, label, type: "news" as NodeType, subtype: "event",
      source: "gdelt",
      detail: [domain, seendate].filter(Boolean).join(" · "),
      url: url || undefined,
    });
  }
  return {
    nodes,
    edges: nodes.map((n) => ({ from: n.id, to: ctx.cityId, label: "about" })),
    note: `${nodes.length} GDELT mentions`,
  };
}

// ---------- 12. legal entities (GLEIF LEI) ----------
// GLEIF v1 REST, CC0. Filter syntax below follows GLEIF's documented
// JSON:API filters (filter[entity.legalAddress.city]) — the parameter shape
// could not be verified against the live docs from this environment, so a
// 400/422 from a wrong filter name just fails this source (best-effort),
// never the recon. Response: { data: [ { id: "<20-char LEI>",
// attributes: { entity: { legalName: { name }, legalAddress: { addressLines[],
// city, region, country, postalCode }, status }, relationships:
// { "direct-parent": { "relationship-record": { relationship:
// { endNode: { id } } } }, "ultimate-parent": ... } } } ] }.

const LEI_RE = /^[A-Z0-9]{20}$/;

function gleifAddress(e: any): string {
  const a = e?.legalAddress || {};
  const lines = Array.isArray(a.addressLines) ? a.addressLines : [];
  return [lines.join(" "), a.city, a.region, a.country, a.postalCode]
    .filter(Boolean).join(", ").slice(0, 160);
}

export function gleifParentLei(attrs: any, rel: "direct-parent" | "ultimate-parent"): string | null {
  const rr = attrs?.relationships?.[rel]?.["relationship-record"];
  const id = rr?.relationship?.endNode?.id || rr?.endNode?.id || null;
  return typeof id === "string" && LEI_RE.test(id) ? id : null;
}

export function parseGleifRecord(rec: any): { lei: string; name: string; detail: string; url: string } | null {
  const lei = String(rec?.id || "").toUpperCase();
  if (!LEI_RE.test(lei)) return null;
  const ent = rec?.attributes?.entity || {};
  const name = String(ent?.legalName?.name || lei);
  return {
    lei,
    name: name.slice(0, 90),
    detail: [gleifAddress(ent), ent?.status ? `status ${ent.status}` : ""].filter(Boolean).join(" · "),
    url: `https://search.gleif.org/#/record/${lei}`,
  };
}

// Shared by the city-based collector and the name-search collector: push the
// org node plus direct/ultimate parent nodes, deduped via `seen`.
function pushGleifRecord(rec: any, seen: Set<string>, nodes: GNode[], edges: GEdge[],
  cityId: string, edgeLabel: string, source: string): void {
  const p = parseGleifRecord(rec);
  if (!p || seen.has(p.lei)) return;
  seen.add(p.lei);
  const id = `gleif:${p.lei.toLowerCase()}`;
  nodes.push({
    id, label: p.name, type: "org" as NodeType, subtype: "legal entity",
    source, detail: p.detail, url: p.url,
  });
  edges.push({ from: id, to: cityId, label: edgeLabel });
  for (const rel of ["direct-parent", "ultimate-parent"] as const) {
    const plei = gleifParentLei(rec?.attributes, rel);
    if (!plei || plei === p.lei || seen.has(plei)) continue;
    seen.add(plei);
    const pid = `gleif:${plei.toLowerCase()}`;
    nodes.push({
      id: pid, label: plei, type: "org" as NodeType, subtype: "parent entity",
      source, detail: `${rel.replace("-", " ")} of ${p.name.slice(0, 60)} (name not fetched)`,
      url: `https://search.gleif.org/#/record/${plei}`,
    });
    edges.push({ from: id, to: pid, label: rel.replace("-", " ") });
  }
}

export async function collectGleif(ctx: Ctx): Promise<SourceResult> {
  const j = await fetchJson(
    `https://api.gleif.org/api/v1/lei-records?filter[entity.legalAddress.city]=${encodeURIComponent(ctx.city)}&page[size]=40`,
    {}, 30000);
  const records = Array.isArray(j?.data) ? j.data : [];
  const nodes: GNode[] = [], edges: GEdge[] = [];
  const seen = new Set<string>();
  for (const rec of records.slice(0, 40))
    pushGleifRecord(rec, seen, nodes, edges, ctx.cityId, "registered in", "gleif");
  return {
    nodes, edges,
    note: `${nodes.length} legal entities`,
  };
}

// ---------- 13. live aircraft (OpenSky Network) ----------
// Anonymous, keyless. One call per recon — well inside the ~10 req/10s
// anonymous limit. Response: { states: [ [icao24, callsign, origin_country,
// time_position, last_contact, lon, lat, baro_altitude, on_ground, velocity,
// true_track, vertical_rate, ...], ... ] }. Nulls are common; parse
// defensively.

export async function collectOpensky(ctx: Ctx): Promise<SourceResult> {
  const pad = 0.05;
  const b = ctx.bbox;
  const j = await fetchJson(
    `https://opensky-network.org/api/states/all?lamin=${(b.s - pad).toFixed(4)}&lomin=${(b.w - pad).toFixed(4)}` +
    `&lamax=${(b.n + pad).toFixed(4)}&lomax=${(b.e + pad).toFixed(4)}`, {}, 25000);
  const states = Array.isArray(j?.states) ? j.states : [];
  const nodes: GNode[] = [];
  for (const s of states.slice(0, 50)) {
    if (!Array.isArray(s)) continue;
    const icao24 = String(s[0] || "").toLowerCase();
    if (!icao24) continue;
    const callsign = String(s[1] || "").trim();
    const country = String(s[2] || "").trim();
    const lon = Number(s[5]), lat = Number(s[6]);
    const alt = s[7] == null ? null : Math.round(Number(s[7]));
    const vel = s[9] == null ? null : Math.round(Number(s[9]) * 3.6);
    const hdg = s[10] == null ? null : Math.round(Number(s[10]));
    const label = (callsign || icao24.toUpperCase()).slice(0, 24);
    nodes.push({
      id: `adsb:${icao24}`, label, type: "infra" as NodeType, subtype: "aircraft",
      source: "opensky",
      detail: [country, alt != null ? `alt ${alt} m` : "", vel != null ? `${vel} km/h` : "",
        hdg != null ? `hdg ${hdg}°` : ""].filter(Boolean).join(" · "),
      lat: Number.isFinite(lat) ? lat : undefined,
      lon: Number.isFinite(lon) ? lon : undefined,
    });
  }
  return {
    nodes,
    edges: nodes.map((n) => ({ from: n.id, to: ctx.cityId, label: "over" })),
    note: `${nodes.length} aircraft aloft`,
  };
}

// ---------- 14. research (OpenAlex) ----------
// CC0, keyless. Polite-pool guidance asks for a mailto contact; this
// environment has no standing contact address, so a descriptive User-Agent
// with the project URL is used instead of a fabricated mailto.
// institutions?search=<city> → top institutions; then up to 3 extra calls
// for top authors of the top 3 institutions (author-call failure never
// sinks the institutions already collected).

const OA_UA = "meridian-osint/1.0 (local city recon tool; https://github.com/sefuwunder/meridian)";

function openAlexId(url: string): string {
  const m = /\/([A-Z]\d+)$/.exec(String(url || ""));
  return m ? m[1] : "";
}

export async function collectOpenalex(ctx: Ctx): Promise<SourceResult> {
  const nodes: GNode[] = [], edges: GEdge[] = [];
  const j = await fetchJson(
    `https://api.openalex.org/institutions?search=${encodeURIComponent(ctx.city)}&per-page=25`,
    { headers: { "User-Agent": OA_UA } }, 25000);
  const insts = (Array.isArray(j?.results) ? j.results : []).slice(0, 12);
  const instIds: { id: string; short: string; label: string }[] = [];
  for (const inst of insts) {
    const name = String(inst?.display_name || "").trim();
    if (!name) continue;
    const short = openAlexId(inst?.id);
    const id = `openalex:${slug(name)}`;
    const works = Number(inst?.works_count) || 0;
    const cc = String(inst?.country_code || "").toUpperCase();
    nodes.push({
      id, label: name.slice(0, 90), type: "org" as NodeType, subtype: "research",
      source: "openalex",
      detail: [`${works.toLocaleString("en-US")} works`, cc].filter(Boolean).join(" · "),
      url: String(inst?.homepage_url || inst?.id || "") || undefined,
    });
    edges.push({ from: id, to: ctx.cityId, label: "in" });
    if (short) instIds.push({ id, short, label: name });
  }
  for (const inst of instIds.slice(0, 3)) {
    let a: any = null;
    try {
      a = await fetchJson(
        `https://api.openalex.org/authors?filter=last_known_institutions.id:${inst.short}` +
        `&per-page=8&sort=works_count:desc`,
        { headers: { "User-Agent": OA_UA } }, 25000);
    } catch { continue; } // author lookup is bonus; institutions already landed
    const authors = (Array.isArray(a?.results) ? a.results : []).slice(0, 5);
    for (const au of authors) {
      const name = String(au?.display_name || "").trim();
      if (!name) continue;
      const orcid = String(au?.orcid || "").replace(/^https?:\/\/orcid\.org\//, "");
      const aid = `openalex-author:${slug(name)}`;
      if (nodes.some((n) => n.id === aid)) continue;
      nodes.push({
        id: aid, label: name.slice(0, 90), type: "person" as NodeType, subtype: "researcher",
        source: "openalex",
        detail: [`${(Number(au?.works_count) || 0).toLocaleString("en-US")} works`,
          orcid ? `ORCID ${orcid}` : ""].filter(Boolean).join(" · "),
        url: orcid ? `https://orcid.org/${orcid}` : (String(au?.id || "") || undefined),
      });
      edges.push({ from: aid, to: inst.id, label: "affiliated" });
    }
    if (nodes.length >= 30) break;
  }
  return {
    nodes: nodes.slice(0, 30), edges,
    note: `${nodes.length} institutions & researchers`,
  };
}

// ---------- 15. disaster alerts (GDACS) ----------
// GDACS API, keyless, free with attribution ("Global Disaster Alert and
// Coordination System, GDACS"). SEARCH endpoint per the official swagger
// docs: https://www.gdacs.org/gdacsapi/api/Events/geteventlist/SEARCH with
// filters eventlist (EQ/TC/FL/VO/DR/WF), fromdate/todate, alertlevel, and
// pagination (pagenumber/pagesize). The exact parameter spelling and the
// response envelope were NOT verified against live traffic from this
// environment, so parsing is defensive: a bare array, a GeoJSON
// FeatureCollection, or { events: [...] } / { results: [...] } are all
// accepted; unrecognized shapes yield zero nodes, never a throw.

const GDACS_TYPES = "EQ,TC,FL,VO,DR,WF";
const GDACS_NEAR_KM = 250; // centroid within this radius of the city counts as relevant

const GDACS_LABEL: Record<string, string> = {
  EQ: "earthquake", TC: "cyclone", FL: "flood",
  VO: "volcano", DR: "drought", WF: "wildfire",
};

function gdacsRecords(j: any): any[] {
  if (Array.isArray(j)) return j;
  if (Array.isArray(j?.features))
    return j.features.map((f: any) => ({ ...(f?.properties || {}), geometry: f?.geometry }));
  if (Array.isArray(j?.events)) return j.events;
  if (Array.isArray(j?.results)) return j.results;
  return [];
}

function gdacsCentroid(e: any): { lat?: number; lon?: number } {
  const coords = e?.geometry?.coordinates;
  if (Array.isArray(coords) && coords.length >= 2) {
    const lon = Number(coords[0]), lat = Number(coords[1]);
    if (Number.isFinite(lat) && Number.isFinite(lon)) return { lat, lon };
  }
  const lat = Number(e?.latitude ?? e?.lat ?? e?.centroidLat);
  const lon = Number(e?.longitude ?? e?.lon ?? e?.lng ?? e?.centroidLon);
  return {
    lat: Number.isFinite(lat) ? lat : undefined,
    lon: Number.isFinite(lon) ? lon : undefined,
  };
}

function gdacsCountries(e: any): string[] {
  const c = e?.countries ?? e?.country ?? e?.affectedCountries ?? e?.countrylist;
  if (Array.isArray(c))
    return c.map((x: any) => (typeof x === "string" ? x : String(x?.name ?? x?.code ?? "")))
      .map((s: string) => s.trim()).filter(Boolean);
  if (typeof c === "string") return c.split(/[;,|]/).map((s) => s.trim()).filter(Boolean);
  return [];
}

function havKm(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const R = 6371, r = Math.PI / 180;
  const dLat = (lat2 - lat1) * r, dLon = (lon2 - lon1) * r;
  const a = Math.sin(dLat / 2) ** 2 +
    Math.cos(lat1 * r) * Math.cos(lat2 * r) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(Math.min(1, a)));
}

// Relevant = country list matches the recon's country/code, or the event
// centroid is close to the city. Everything else is dropped — a global
// disaster feed would otherwise flood the graph.
function gdacsRelevant(e: any, ctx: Ctx): boolean {
  const want = [ctx.country, ctx.countryCode].filter(Boolean).map((s) => s.toLowerCase());
  const countries = gdacsCountries(e).map((s) => s.toLowerCase());
  if (want.length && countries.length &&
    countries.some((c) => want.some((w) => c === w || c.includes(w) || w.includes(c)))) return true;
  const { lat, lon } = gdacsCentroid(e);
  if (lat !== undefined && lon !== undefined && havKm(ctx.lat, ctx.lon, lat, lon) <= GDACS_NEAR_KM) return true;
  return false;
}

export async function collectGdacs(ctx: Ctx): Promise<SourceResult> {
  const to = new Date();
  const from = new Date(to.getTime() - 90 * 86400000);
  const iso = (d: Date) => d.toISOString().slice(0, 10);
  const j = await fetchJson(
    `https://www.gdacs.org/gdacsapi/api/Events/geteventlist/SEARCH` +
    `?eventlist=${GDACS_TYPES}&fromdate=${iso(from)}&todate=${iso(to)}&pagesize=100`,
    {}, 30000);
  const nodes: GNode[] = [];
  const seen = new Set<string>();
  for (const e of gdacsRecords(j)) {
    if (!e || typeof e !== "object") continue;
    const eventid = String(e?.eventid ?? e?.id ?? "").trim();
    if (!eventid || seen.has(eventid)) continue;
    if (!gdacsRelevant(e, ctx)) continue;
    seen.add(eventid);
    const type = String(e?.eventtype ?? e?.type ?? "").toUpperCase();
    const alert = String(e?.alertlevel ?? e?.alertLevel ?? "").toLowerCase();
    const title = String(e?.title ?? e?.name ?? "").trim() ||
      `${GDACS_LABEL[type] || "disaster"} ${eventid}`;
    const when = String(e?.fromdate ?? e?.fromDate ?? e?.date ?? "").slice(0, 10);
    const countries = gdacsCountries(e);
    const { lat, lon } = gdacsCentroid(e);
    const report = String(e?.url ?? e?.link ?? e?.reportUrl ?? "").trim() ||
      `https://www.gdacs.org/report.aspx?eventid=${encodeURIComponent(eventid)}` +
      (e?.episodeid ? `&episodeid=${encodeURIComponent(String(e.episodeid))}` : "");
    nodes.push({
      id: `gdacs:${slug(eventid)}`, label: title.slice(0, 90),
      type: "news" as NodeType, subtype: "disaster", source: "gdacs",
      detail: [GDACS_LABEL[type] || type.toLowerCase(), alert ? `alert ${alert}` : "",
        when, countries.slice(0, 4).join(", ")].filter(Boolean).join(" · "),
      url: report, lat, lon,
    });
    if (nodes.length >= 20) break;
  }
  return {
    nodes,
    edges: nodes.map((n) => ({ from: n.id, to: ctx.cityId, label: "affects" })),
    note: `${nodes.length} disaster alerts (90d)`,
  };
}

// ---------- 16. historic newspapers (Library of Congress Chronicling America) ----------
// Keyless OpenSearch JSON, per https://chroniclingamerica.loc.gov/about/api/:
// /search/pages/results/?andtext={q}&format=json — "no special key".
// LC guideline is ~10 req/min, so this collector makes ONE request per
// recon: a single city query, sequential, no burst. US-only archive
// (1770–1963): non-US cities no-op cleanly with zero nodes and a success
// status. Response shape parsed defensively — not verified against live
// traffic from this environment.

export async function collectChronicling(ctx: Ctx): Promise<SourceResult> {
  if (ctx.countryCode !== "US") {
    return { nodes: [], edges: [], note: "US archive — skipped (city outside the US)" };
  }
  const j = await fetchJson(
    `https://chroniclingamerica.loc.gov/search/pages/results/` +
    `?andtext=${encodeURIComponent(ctx.city)}&format=json`,
    {}, 30000);
  const items = Array.isArray(j?.items) ? j.items
    : Array.isArray(j?.results) ? j.results : [];
  const nodes: GNode[] = [];
  const seen = new Set<string>();
  for (const it of items.slice(0, 12)) {
    if (!it || typeof it !== "object") continue;
    const lccn = String(it?.lccn ?? "").trim();
    const date = String(it?.date ?? "").slice(0, 10);
    const seq = String(it?.sequence ?? it?.seq ?? "").trim();
    const title = String(it?.title ?? "").trim();
    if (!title) continue;
    const id = `loc:${slug(lccn || title)}:${slug(date || "nodate")}${seq ? `-${slug(seq)}` : ""}`;
    if (seen.has(id)) continue;
    seen.add(id);
    const paper = String(it?.newspaper ?? it?.paper ?? "").trim();
    const place = String(it?.place_of_publication ?? "").trim();
    const url = String(it?.url ?? it?.id ?? "").trim() ||
      (lccn && date
        ? `https://chroniclingamerica.loc.gov/lccn/${lccn}/${date}/ed-1/seq-${seq || "1"}/`
        : undefined);
    nodes.push({
      id, label: title.slice(0, 90), type: "news" as NodeType, subtype: "historic press",
      source: "chronicling",
      detail: [paper, place, date].filter(Boolean).join(" · "),
      url,
    });
  }
  return {
    nodes,
    edges: nodes.map((n) => ({ from: n.id, to: ctx.cityId, label: "mentions" })),
    note: `${nodes.length} historic pages (1770–1963)`,
  };
}

// ---------- 17. offshore leaks (ICIJ) ----------
// Reconciliation API, keyless: POST https://offshoreleaks.icij.org/api/v1/reconcile
// with a batch of { query, type, limit } entries. Response (W3C reconciliation
// spec v0.2): { "<key>": { "result": [ { id, name, type: [ { id, name } ],
// score, match, description } ] } }. Covers all five leak namespaces
// (Panama/Paradise/Pandora/Bahamas/Offshore) through the default endpoint.
// Parsed defensively — type names map to graph node types; anything else is
// dropped, never thrown.

const ICIJ_TYPES = ["Entity", "Officer", "Intermediary"] as const;

function icijNodeType(typeName: string): { type: NodeType; subtype: string } {
  const t = typeName.toLowerCase();
  if (t.includes("officer")) return { type: "person", subtype: "offshore officer" };
  if (t.includes("intermediary")) return { type: "org", subtype: "offshore intermediary" };
  if (t.includes("address")) return { type: "place", subtype: "offshore address" };
  if (t.includes("other")) return { type: "data", subtype: "offshore other" };
  return { type: "org", subtype: "offshore entity" };
}

export async function collectIcig(ctx: Ctx): Promise<SourceResult> {
  const queries: Record<string, any> = {};
  ICIJ_TYPES.forEach((t, i) => { queries[`q${i}`] = { query: ctx.city, type: t, limit: 10 }; });
  const j = await fetchJson(
    "https://offshoreleaks.icij.org/api/v1/reconcile",
    { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ queries }) },
    30000);
  const nodes: GNode[] = [];
  const seen = new Set<string>();
  for (const val of Object.values(j || {})) {
    const results = Array.isArray((val as any)?.result) ? (val as any).result : [];
    for (const r of results) {
      if (!r || typeof r !== "object") continue;
      const id = String((r as any).id || "").trim();
      if (!id || seen.has(id)) continue;
      seen.add(id);
      const name = String((r as any).name || "").trim() || id;
      const types = Array.isArray((r as any).type) ? (r as any).type : [];
      const typeName = String(types[0]?.name || types[0]?.id || "").trim() || "entity";
      const score = Number((r as any).score);
      const { type, subtype } = icijNodeType(typeName);
      nodes.push({
        id: `icij:${slug(id)}`, label: name.slice(0, 90), type, subtype,
        source: "icij",
        detail: [typeName.toLowerCase(),
          Number.isFinite(score) ? `match ${Math.round(score)}%` : ""].filter(Boolean).join(" · "),
        url: `https://offshoreleaks.icij.org/nodes/${encodeURIComponent(id)}`,
      });
      if (nodes.length >= 15) break;
    }
    if (nodes.length >= 15) break;
  }
  return {
    nodes,
    edges: nodes.map((n) => ({ from: n.id, to: ctx.cityId, label: "offshore link" })),
    note: `${nodes.length} offshore matches`,
  };
}

// ---------- 18. investigative data (OCCRP Aleph) ----------
// Keyed-free: anonymous search 401s since mid-2026. The key resolves via
// ./keys (OCCRP_API_KEY env var wins, then the Keys screen) — never
// committed. With no key the collector stays
// idle (zero nodes, success state, setup hint in the note) and never breaks
// the sprint. Endpoint shape follows the public Aleph API
// (Authorization: ApiKey header, /api/2/search?q=, results[] with
// id/schema/name/caption/properties/collection) — not verified against live
// traffic from this environment, so parsing is fully defensive.

const OCCRP_HOST = "https://data.occrp.org";

function alephNodeType(schema: string): { type: NodeType; subtype: string } {
  const s = schema.toLowerCase();
  if (s.includes("person")) return { type: "person", subtype: "aleph" };
  if (s.includes("company") || s.includes("legalentity") || s.includes("organization"))
    return { type: "org", subtype: "aleph" };
  if (s.includes("contract") || s.includes("procurement")) return { type: "data", subtype: "contract" };
  if (s.includes("address")) return { type: "place", subtype: "aleph" };
  if (s.includes("document") || s.includes("email")) return { type: "news", subtype: "document" };
  return { type: "data", subtype: "aleph" };
}

export async function collectOccrp(ctx: Ctx): Promise<SourceResult> {
  const key = resolveKey("OCCRP_API_KEY");
  if (!key) {
    return {
      nodes: [], edges: [],
      note: "idle — add a free key on the Keys screen (top bar) to activate",
    };
  }
  const j = await fetchJson(
    `${OCCRP_HOST}/api/2/search?q=${encodeURIComponent(ctx.city)}&limit=25`,
    { headers: { Authorization: `ApiKey ${key}` } }, 30000);
  const results = Array.isArray(j?.results) ? j.results : [];
  const nodes: GNode[] = [];
  const seen = new Set<string>();
  for (const r of results.slice(0, 15)) {
    if (!r || typeof r !== "object") continue;
    const id = String(r.id || "").trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const name = String(r.name || r.caption || "").trim() || id;
    const schema = String(r.schema || "");
    const props = r.properties && typeof r.properties === "object" ? r.properties : {};
    const propStr = (k: string) => Array.isArray(props[k]) ? props[k].map(String).slice(0, 2).join(", ") : "";
    const { type, subtype } = alephNodeType(schema);
    const coll = typeof r.collection === "object" ? String(r.collection?.label || "") : "";
    nodes.push({
      id: `aleph:${slug(id)}`, label: name.slice(0, 90), type, subtype,
      source: "occrp",
      detail: [coll, propStr("country"), propStr("address")].filter(Boolean).join(" · ").slice(0, 200),
      url: `${OCCRP_HOST}/entities/${encodeURIComponent(id)}`,
    });
  }
  return {
    nodes,
    edges: nodes.map((n) => ({ from: n.id, to: ctx.cityId, label: "in archive" })),
    note: `${nodes.length} OCCRP entities`,
  };
}

// ---------- 19. web scans (urlscan.io) ----------
// Keyless anonymous search: GET https://urlscan.io/api/v1/search/?q=...&size=.
// Anonymous quota is ~30 search requests/min per IP — one request per recon.
// Response: { total, results: [ { _id, page: { domain, url, ip, country,
// server, asn }, task: { url, time, visibility }, verdicts: { overall:
// { score, malicious } } } ] }. A 429 is a hard stop for this run (thrown,
// never retried); properties may be missing and are handled gracefully.

function throwIfRateLimited(e: any, src: string): never {
  if (/HTTP 429/.test(String(e?.message || "")))
    throw new Error(`${src}: rate-limited (HTTP 429) — paused for this run`);
  throw e;
}

export async function collectUrlscan(ctx: Ctx): Promise<SourceResult> {
  const token = ctx.city.toLowerCase().replace(/[^a-z0-9]/g, "");
  if (!token) throw new Error("urlscan: empty city token");
  let j: any;
  try {
    j = await fetchJson(
      `https://urlscan.io/api/v1/search/?q=${encodeURIComponent(`page.url:*${token}*`)}&size=25`,
      {}, 25000);
  } catch (e) { throwIfRateLimited(e, "urlscan"); }
  const results = Array.isArray(j?.results) ? j.results : [];
  const nodes: GNode[] = [], edges: GEdge[] = [];
  const seen = new Set<string>();
  for (const r of results.slice(0, 8)) {
    if (!r || typeof r !== "object") continue;
    const page = r.page && typeof r.page === "object" ? r.page : {};
    const verdicts = r.verdicts && typeof r.verdicts === "object" ? r.verdicts : {};
    const domain = String(page.domain || "").trim().toLowerCase();
    if (!domain || seen.has(`d:${domain}`)) continue;
    seen.add(`d:${domain}`);
    // stash discovered domains for the hackertarget/mnemonic/certspotter
    // collectors (run later, reuse urlscan's `urlscan:domain:<slug>` ids)
    (ctx.facts.domains ||= []).push(domain);
    const did = `urlscan:domain:${slug(domain)}`;
    const scanId = String(r._id || "").trim();
    const v = verdicts.overall && typeof verdicts.overall === "object" ? verdicts.overall : {};
    const malicious = v.malicious === true ? "flagged malicious" : "";
    nodes.push({
      id: did, label: domain.slice(0, 60), type: "infra" as NodeType, subtype: "domain",
      source: "urlscan",
      detail: [String(page.country || "").toUpperCase(), String(page.server || ""),
        String(page.asn || ""), malicious].filter(Boolean).join(" · "),
      url: scanId ? `https://urlscan.io/result/${scanId}/` : (String(page.url || "") || undefined),
    });
    edges.push({ from: did, to: ctx.cityId, label: "scanned" });
    const ip = String(page.ip || "").trim();
    if (ip && !seen.has(`i:${ip}`)) {
      seen.add(`i:${ip}`);
      // stash discovered IPs for the ipquery collector (runs later, enriches
      // these same nodes with geo/ASN/risk intel via matching node ids)
      if (/^[0-9a-fA-F.:]+$/.test(ip)) (ctx.facts.ips ||= []).push(ip);
      const iid = `urlscan:ip:${slug(ip)}`;
      nodes.push({
        id: iid, label: ip, type: "infra" as NodeType, subtype: "ip",
        source: "urlscan", detail: "resolved by urlscan",
      });
      edges.push({ from: iid, to: did, label: "resolves" });
      const asn = String(page.asn || "").trim();
      if (asn && !seen.has(`a:${asn}`)) {
        seen.add(`a:${asn}`);
        const aid = `urlscan:asn:${slug(asn)}`;
        nodes.push({
          id: aid, label: asn.slice(0, 60), type: "infra" as NodeType, subtype: "asn",
          source: "urlscan", detail: "autonomous system",
        });
        edges.push({ from: aid, to: iid, label: "routes" });
      }
    }
    if (nodes.length >= 24) break;
  }
  return { nodes, edges, note: `${nodes.length} scan artifacts` };
}

// ---------- 20. nonprofits (ProPublica Nonprofit Explorer) ----------
// Keyless: GET https://projects.propublica.org/nonprofits/api/v2/search.json
// ?q=<city>&per_page=25. The q param searches name, alternate name, and city,
// so results are filtered client-side on the org's own city field matching
// the recon city (case-insensitive) — non-matching orgs are dropped. One
// request per recon. Response: { organizations: [ { ein, name, city, state,
// ntee_code, subseccd, guidestar_url, nccs_url } ], total_results }.

const NTEE_LABEL: Record<string, string> = {
  "1": "arts", "2": "education", "3": "environment", "4": "health",
  "5": "human services", "6": "international", "7": "public benefit",
  "8": "religion", "9": "mutual benefit", "10": "unclassified",
};

export async function collectNonprofits(ctx: Ctx): Promise<SourceResult> {
  const j = await fetchJson(
    `https://projects.propublica.org/nonprofits/api/v2/search.json` +
    `?q=${encodeURIComponent(ctx.city)}&per_page=25`, {}, 25000);
  const orgs = Array.isArray(j?.organizations) ? j.organizations : [];
  const want = ctx.city.toLowerCase();
  const nodes: GNode[] = [];
  const seen = new Set<string>();
  for (const o of orgs) {
    if (!o || typeof o !== "object") continue;
    const ein = String(o.ein || "").trim();
    const name = String(o.name || "").trim();
    const ocity = String(o.city || "").trim().toLowerCase();
    if (!name || !ein || seen.has(ein)) continue;
    if (ocity !== want) continue; // keep only orgs actually based in the recon city
    seen.add(ein);
    const sub = o.subseccd != null ? `501(c)(${o.subseccd})` : "";
    const ntee = NTEE_LABEL[String(o.ntee_code || "")] || "";
    nodes.push({
      id: `npe:${ein}`, label: name.slice(0, 90), type: "org" as NodeType, subtype: "nonprofit",
      source: "nonprofits",
      detail: [String(o.city || ""), String(o.state || ""), sub, ntee].filter(Boolean).join(" · "),
      url: String(o.guidestar_url || o.nccs_url || "") || undefined,
    });
    if (nodes.length >= 12) break;
  }
  return {
    nodes,
    edges: nodes.map((n) => ({ from: n.id, to: ctx.cityId, label: "based in" })),
    note: nodes.length ? `${nodes.length} nonprofits` : "no nonprofits matched the city",
  };
}

// ---------- 21. campaign finance (OpenFEC) ----------
// Keyed-free: DEMO_KEY works keyless at 30 req/hr; a personal free key via
// OPENFEC_API_KEY (env var or the Keys screen) raises it to 1,000/hr. Two sequential requests
// per recon, well inside either quota. US-only (state filter required), so
// non-US cities or an unknown state skip cleanly with zero nodes.
// Endpoints (public OpenFEC v1 API): /committee/?state=&per_page=,
// /schedules/schedule_a/?state=&per_page= (itemized receipts with
// contributor_name/city/occupation/amount). Parsed defensively.

const FEC_BASE = "https://api.open.fec.gov/v1";

function fecMoney(n: any): string {
  const v = Number(n);
  if (!Number.isFinite(v)) return "";
  return v >= 1000 ? `$${(v / 1000).toFixed(1)}k` : `$${Math.round(v)}`;
}

export async function collectOpenfec(ctx: Ctx): Promise<SourceResult> {
  if (ctx.countryCode !== "US") {
    return { nodes: [], edges: [], note: "US dataset — skipped (city outside the US)" };
  }
  if (!ctx.state) {
    return { nodes: [], edges: [], note: "skipped — US state not resolved from geocode" };
  }
  const key = resolveKey("OPENFEC_API_KEY") || "DEMO_KEY";
  const get = async (path: string): Promise<any> => {
    try {
      return await fetchJson(`${FEC_BASE}${path}${path.includes("?") ? "&" : "?"}api_key=${key}`, {}, 25000);
    } catch (e) { throwIfRateLimited(e, "openfec"); }
  };
  const nodes: GNode[] = [], edges: GEdge[] = [];
  const seenC = new Set<string>();
  const comms = await get(`/committee/?state=${ctx.state}&per_page=20`);
  for (const c of (Array.isArray(comms?.results) ? comms.results : []).slice(0, 12)) {
    if (!c || typeof c !== "object") continue;
    const cid = String(c.committee_id || "").trim();
    if (!cid || seenC.has(cid)) continue;
    seenC.add(cid);
    const name = String(c.name || "").trim() || cid;
    nodes.push({
      id: `fec:committee:${slug(cid)}`, label: name.slice(0, 90),
      type: "org" as NodeType, subtype: "campaign committee", source: "openfec",
      detail: [String(c.committee_type_full || c.committee_type || ""),
        String(c.party_full || ""), String(c.treasurer_name || "") && `treasurer ${c.treasurer_name}`]
        .filter(Boolean).join(" · ").slice(0, 200),
      url: `https://www.fec.gov/data/committee/${encodeURIComponent(cid)}/`,
    });
  }
  const sched = await get(`/schedules/schedule_a/?state=${ctx.state}&per_page=15`);
  const seenD = new Set<string>();
  const cById = new Map(nodes.filter((n) => n.id.startsWith("fec:committee:"))
    .map((n) => [n.id.replace("fec:committee:", ""), n.id]));
  for (const r of (Array.isArray(sched?.results) ? sched.results : []).slice(0, 15)) {
    if (!r || typeof r !== "object") continue;
    const dname = String(r.contributor_name || "").trim();
    if (!dname || seenD.has(dname.toLowerCase())) continue;
    seenD.add(dname.toLowerCase());
    const did = `fec:donor:${slug(dname)}`;
    const com = r.committee && typeof r.committee === "object" ? r.committee : {};
    const cid = slug(String(com.committee_id || ""));
    nodes.push({
      id: did, label: dname.slice(0, 90), type: "person" as NodeType, subtype: "donor",
      source: "openfec",
      detail: [String(r.contributor_city || ""), String(r.contributor_state || ""),
        String(r.contributor_occupation || ""),
        fecMoney(r.contribution_receipt_amount)].filter(Boolean).join(" · "),
    });
    if (cid && cById.has(cid)) edges.push({ from: did, to: cById.get(cid)!, label: "donated to" });
  }
  return {
    nodes,
    edges: [...edges, ...nodes.filter((n) => n.type === "org")
      .map((n) => ({ from: n.id, to: ctx.cityId, label: "in" }))],
    note: `${nodes.length} committees & donors`,
  };
}

// ---------- 22. ip intel (IPQuery.io) ----------
// Keyless: GET https://api.ipquery.io/<ip>?format=json → { ip,
// isp: { asn, org, isp }, location: { country, country_code, city, state,
// zipcode, latitude, longitude }, risk: { is_mobile, is_vpn, is_tor,
// is_proxy, is_datacenter, risk_score } }. No key, unlimited free tier.
// Runs after urlscan and enriches the IPs urlscan discovered (stashed on
// ctx.facts.ips): node ids reuse urlscan's `urlscan:ip:<slug>` ids so
// mergeGraph folds the geo/ASN/risk detail into the existing nodes instead
// of duplicating them. One request per IP, max 8 per recon.
export async function collectIpquery(ctx: Ctx): Promise<SourceResult> {
  const ips: string[] = Array.isArray(ctx.facts.ips) ? ctx.facts.ips : [];
  if (!ips.length)
    return { nodes: [], edges: [], note: "no IPs discovered by the web-scan source this run" };
  const nodes: GNode[] = [], edges: GEdge[] = [];
  for (const ip of ips.slice(0, 8)) {
    let j: any;
    try {
      j = await fetchJson(`https://api.ipquery.io/${encodeURIComponent(ip)}?format=json`, {}, 15000);
    } catch { continue; } // one bad IP never sinks the rest
    if (!j || typeof j !== "object" || !j.ip) continue;
    const loc = j.location && typeof j.location === "object" ? j.location : {};
    const isp = j.isp && typeof j.isp === "object" ? j.isp : {};
    const risk = j.risk && typeof j.risk === "object" ? j.risk : {};
    const flags = ["is_vpn", "is_tor", "is_proxy", "is_datacenter"]
      .filter((k) => risk[k] === true).map((k) => k.replace("is_", ""));
    const geo = [loc.city, loc.country].filter(Boolean).join(", ");
    const asn = [isp.asn, isp.org].filter(Boolean).join(" ");
    const detail = [
      geo || null, asn || null,
      flags.length ? `risk: ${flags.join("/")}` : null,
      typeof risk.risk_score === "number" && risk.risk_score > 0 ? `risk score ${risk.risk_score}` : null,
    ].filter(Boolean).join(" · ").slice(0, 220);
    nodes.push({
      id: `urlscan:ip:${slug(ip)}`, label: ip, type: "infra" as NodeType, subtype: "ip",
      source: "ipquery", detail: detail || undefined,
    });
    edges.push({ from: `urlscan:ip:${slug(ip)}`, to: ctx.cityId, label: "touches" });
  }
  return { nodes, edges, note: `${nodes.length} IPs enriched` };
}

// ---------- 23. banks (FDIC BankFind Suite) ----------
// Keyless as of 2026-09-16 (verified live; FDIC has announced a Data.gov API
// key requirement "beginning September 8th" — if that starts being enforced
// this collector will fail gracefully until a key flow is added).
// GET https://api.fdic.gov/banks/institutions?filters=...&fields=...&limit=..&format=json
// Filter syntax is ElasticSearch query-string: CITY:"Springfield" AND STALP:IL.
// Response: { meta: { total }, data: [ { data: { NAME, CITY, STALP, CERT,
// ACTIVE, ASSET ($ thousands), WEBADDR } } ] }.
// US-only: idles when the recon city has no US state code.
export async function collectFdic(ctx: Ctx): Promise<SourceResult> {
  if (!ctx.state)
    return { nodes: [], edges: [], note: "US-only source — idle for non-US recon" };
  const shortCity = ctx.city.split(",")[0].trim().replace(/"/g, "");
  const q = `CITY:"${shortCity}" AND STALP:${ctx.state} AND ACTIVE:1`;
  let j: any;
  try {
    j = await fetchJson(
      `https://api.fdic.gov/banks/institutions?filters=${encodeURIComponent(q)}` +
      `&fields=NAME,CITY,STALP,CERT,ACTIVE,ASSET,WEBADDR&limit=25&offset=0&format=json`, {}, 25000);
  } catch (e) { throwIfRateLimited(e, "fdic"); }
  const rows = Array.isArray(j?.data) ? j.data : [];
  const nodes: GNode[] = [], edges: GEdge[] = [];
  const seen = new Set<string>();
  for (const r of rows) {
    const d = r && typeof r === "object" && r.data && typeof r.data === "object" ? r.data : null;
    if (!d) continue;
    const cert = String(d.CERT || "").trim();
    const name = String(d.NAME || "").trim();
    if (!cert || !name || seen.has(cert)) continue;
    seen.add(cert);
    const assets = Number(d.ASSET); // FDIC reports $ thousands
    const web = String(d.WEBADDR || "").trim();
    const id = `fdic:inst:${slug(cert)}`;
    nodes.push({
      id, label: name.slice(0, 80), type: "org" as NodeType, subtype: "bank",
      source: "fdic",
      detail: [
        `${String(d.CITY || "").trim()}, ${ctx.state}`,
        Number.isFinite(assets) && assets > 0
          ? `assets $${assets >= 1e6 ? (assets / 1e6).toFixed(1) + "B" : Math.round(assets / 1e3) + "M"}`
          : "",
        `FDIC cert ${cert}`,
      ].filter(Boolean).join(" · "),
      url: /^https?:\/\//i.test(web) ? web
        : `https://banks.data.fdic.gov/bankfind-suite/bankfind?cert=${encodeURIComponent(cert)}`,
    });
    edges.push({ from: id, to: ctx.cityId, label: "in" });
    if (nodes.length >= 20) break;
  }
  const total = Number(j?.meta?.total);
  return {
    nodes, edges,
    note: `${nodes.length} FDIC-insured banks${Number.isFinite(total) ? ` (${total} total)` : ""}`,
  };
}

// ---------- 24. web archive (Arquivo.pt) ----------
// Keyless: GET https://arquivo.pt/textsearch?q=<terms>&maxItems=50 → JSON
// with responseItems: [ { title, linkToArchive, linkToOriginalFile, tstamp } ].
// Full-text search over the Portuguese/EU web archive — the recon city's
// historic web presence. Parsed defensively: field names vary between API
// versions, so every field has a fallback chain; a dead or reshaped endpoint
// fails this collector gracefully, never the recon.
export async function collectArquivo(ctx: Ctx): Promise<SourceResult> {
  let j: any;
  try {
    j = await fetchJson(
      `https://arquivo.pt/textsearch?q=${encodeURIComponent(ctx.city)}&maxItems=25`, {}, 30000);
  } catch (e) { throwIfRateLimited(e, "arquivo"); }
  const items = Array.isArray(j) ? j
    : Array.isArray(j?.responseItems) ? j.responseItems
    : Array.isArray(j?.items) ? j.items : [];
  const nodes: GNode[] = [], edges: GEdge[] = [];
  const seen = new Set<string>();
  for (const it of items) {
    if (!it || typeof it !== "object") continue;
    const arch = String(it.linkToArchive || it.linkToOriginalFile || it.originalURL || it.url || "").trim();
    const title = String(it.title || it.originalURL || "")
      .replace(/<[^>]*>/g, "").trim();
    if (!arch || seen.has(arch)) continue;
    seen.add(arch);
    const year = /(\d{4})/.exec(String(it.tstamp || it.date || ""))?.[1] || "";
    const id = `arquivo:${slug(arch)}`;
    nodes.push({
      id, label: (title || "archived page").slice(0, 90),
      type: "data" as NodeType, subtype: "web archive", source: "arquivo",
      detail: year ? `captured ${year}` : "wayback capture",
      url: arch,
    });
    edges.push({ from: id, to: ctx.cityId, label: "archived" });
    if (nodes.length >= 12) break;
  }
  return { nodes, edges, note: `${nodes.length} archived pages` };
}

// ---------- 25. wireless networks (WiGLE) ----------
// Keyed-free: free registration at wigle.net → the account page shows an API
// name + API token. The pair is stored as one WIGLE_API_KEY value in
// "ApiName:ApiToken" form (env var wins, then the Keys screen) and sent as
// HTTP Basic auth.
// GET https://api.wigle.net/api/v2/network/search?latrange1=..&latrange2=..
// &longrange1=..&longrange2=..&resultsPerPage=100 → { success, totalResults,
// results: [ { netid, ssid, trilat, trilong, channel, encryption } ] }.
// Without a key the source idles (same pattern as OCCRP).
export async function collectWigle(ctx: Ctx): Promise<SourceResult> {
  const raw = resolveKey("WIGLE_API_KEY");
  if (!raw)
    return {
      nodes: [], edges: [],
      note: "idle — add free WiGLE API credentials on the Keys screen (top bar) to activate",
    };
  const ci = raw.indexOf(":");
  if (ci <= 0) throw new Error("wigle: key must be in ApiName:ApiToken form");
  const basic = Buffer.from(`${raw.slice(0, ci)}:${raw.slice(ci + 1)}`).toString("base64");
  const { s, w, n, e } = ctx.bbox;
  let j: any;
  try {
    j = await fetchJson(
      `https://api.wigle.net/api/v2/network/search?latrange1=${s}&latrange2=${n}` +
      `&longrange1=${w}&longrange2=${e}&resultsPerPage=100`,
      { headers: { Authorization: `Basic ${basic}` } }, 30000);
  } catch (e2) { throwIfRateLimited(e2, "wigle"); }
  if (j && j.success === false)
    throw new Error(`wigle: ${String(j.message || "search rejected").slice(0, 120)}`);
  const results = Array.isArray(j?.results) ? j.results : [];
  const nodes: GNode[] = [], edges: GEdge[] = [];
  const seen = new Set<string>();
  for (const r of results) {
    if (!r || typeof r !== "object") continue;
    const netid = String(r.netid || r.bssid || "").trim().toUpperCase();
    if (!netid || seen.has(netid)) continue;
    seen.add(netid);
    const ssid = String(r.ssid || "").trim();
    const lat = Number(r.trilat ?? r.latitude), lon = Number(r.trilong ?? r.longitude);
    const id = `wigle:net:${slug(netid)}`;
    nodes.push({
      id, label: (ssid || netid).slice(0, 60),
      type: "infra" as NodeType, subtype: "wifi", source: "wigle",
      detail: [
        netid,
        r.channel ? `ch ${r.channel}` : "",
        String(r.encryption || "").trim(),
      ].filter(Boolean).join(" · ").slice(0, 120) || undefined,
      lat: Number.isFinite(lat) ? lat : undefined,
      lon: Number.isFinite(lon) ? lon : undefined,
    });
    edges.push({ from: id, to: ctx.cityId, label: "observed in" });
    if (nodes.length >= 15) break;
  }
  const total = Number(j?.totalResults);
  return {
    nodes, edges,
    note: `${nodes.length} wireless networks${Number.isFinite(total) ? ` (${total} in area)` : ""}`,
  };
}

// ---------- 26. ip ports/vulns (Shodan InternetDB) ----------
// Keyless: GET https://internetdb.shodan.io/<ip> → { ip, hostnames,
// domains, ports, cpes, tags, vulns }. No key, generous free tier; 404 for
// unknown hosts. Runs after urlscan like IPQuery and enriches the IPs
// urlscan discovered (ctx.facts.ips), reusing urlscan's `urlscan:ip:<slug>`
// node ids so mergeGraph appends port/vuln detail to the existing IP nodes
// instead of duplicating them. One request per IP, max 8 per recon.
export async function collectInternetdb(ctx: Ctx): Promise<SourceResult> {
  const ips: string[] = Array.isArray(ctx.facts.ips) ? ctx.facts.ips : [];
  if (!ips.length)
    return { nodes: [], edges: [], note: "no IPs discovered by the web-scan source this run" };
  const nodes: GNode[] = [], edges: GEdge[] = [];
  for (const ip of ips.slice(0, 8)) {
    let j: any;
    try {
      j = await fetchJson(`https://internetdb.shodan.io/${encodeURIComponent(ip)}`, {}, 15000);
    } catch { continue; } // 404 = unknown host; one bad IP never sinks the rest
    if (!j || typeof j !== "object" || !j.ip) continue;
    const ports = Array.isArray(j.ports)
      ? j.ports.map((p: any) => Number(p)).filter((p: number) => Number.isFinite(p)) : [];
    const hostnames = Array.isArray(j.hostnames) ? j.hostnames.map(String).filter(Boolean) : [];
    const vulns = Array.isArray(j.vulns) ? j.vulns.map(String).filter(Boolean) : [];
    const tags = Array.isArray(j.tags) ? j.tags.map(String).filter(Boolean) : [];
    const detail = [
      ports.length ? `open ports: ${ports.slice(0, 12).join(", ")}${ports.length > 12 ? "…" : ""}` : null,
      hostnames.length ? hostnames.slice(0, 3).join(", ") : null,
      vulns.length ? `${vulns.length} known vuln${vulns.length > 1 ? "s" : ""}: ${vulns.slice(0, 3).join(", ")}` : null,
      tags.length ? `tags: ${tags.slice(0, 4).join(", ")}` : null,
    ].filter(Boolean).join(" · ").slice(0, 240);
    if (!detail) continue;
    const id = `urlscan:ip:${slug(ip)}`;
    nodes.push({
      id, label: ip, type: "infra" as NodeType, subtype: "ip",
      source: "internetdb", detail,
    });
    edges.push({ from: id, to: ctx.cityId, label: "touches" });
  }
  return { nodes, edges, note: `${nodes.length} IPs enriched` };
}

// ---------- 27. live aircraft (adsb.lol) ----------
// Keyless: GET https://api.adsb.lol/v2/lat/<lat>/lon/<lon>/dist/<nm> →
// { ac: [ { hex, flight, r (registration), t (type), alt_baro, gs, lat,
// lon, ... } ] }. Community ADS-B feeder network, often better coverage
// than OpenSky in some regions; complements (not replaces) the OpenSky
// collector. 25nm radius around the city, max 15 aircraft per recon.
export async function collectAdsblol(ctx: Ctx): Promise<SourceResult> {
  let j: any;
  try {
    j = await fetchJson(
      `https://api.adsb.lol/v2/lat/${ctx.lat.toFixed(3)}/lon/${ctx.lon.toFixed(3)}/dist/25`,
      {}, 25000);
  } catch (e) { throwIfRateLimited(e, "adsb.lol"); }
  const ac = Array.isArray(j?.ac) ? j.ac : [];
  const nodes: GNode[] = [], edges: GEdge[] = [];
  const seen = new Set<string>();
  for (const a of ac) {
    if (!a || typeof a !== "object") continue;
    const hex = String(a.hex || "").trim().toLowerCase();
    if (!hex || seen.has(hex)) continue;
    seen.add(hex);
    const flight = String(a.flight || "").trim();
    const reg = String(a.r || "").trim();
    const atype = String(a.t || "").trim();
    const alt = a.alt_baro == null ? NaN : Number(a.alt_baro);
    const gs = a.gs == null ? NaN : Number(a.gs);
    const lat = a.lat == null ? NaN : Number(a.lat);
    const lon = a.lon == null ? NaN : Number(a.lon);
    const id = `adsblol:ac:${slug(hex)}`;
    nodes.push({
      id, label: (flight || reg || hex.toUpperCase()).slice(0, 40),
      type: "infra" as NodeType, subtype: "aircraft", source: "adsb.lol",
      detail: [
        reg && reg !== flight ? reg : null,
        atype || null,
        Number.isFinite(alt) ? `${Math.round(alt).toLocaleString("en-US")} ft` : null,
        Number.isFinite(gs) ? `${Math.round(gs)} kt` : null,
      ].filter(Boolean).join(" · ") || undefined,
      lat: Number.isFinite(lat) ? lat : undefined,
      lon: Number.isFinite(lon) ? lon : undefined,
    });
    edges.push({ from: id, to: ctx.cityId, label: "over" });
    if (nodes.length >= 15) break;
  }
  return { nodes, edges, note: `${nodes.length} aircraft overhead (25nm)` };
}

// ---------- 28. natural events (NASA EONET) ----------
// Keyless: GET https://eonet.gsfc.nasa.gov/api/v3/events?bbox=<w>,<s>,<e>,<n>
// &status=open&limit=20 → { events: [ { id, title, categories: [{ title }],
// geometry: [ { date, type, coordinates } ], link } ] }. Wildfires, storms,
// volcanoes and other natural events currently active in the recon bbox.
// Point geometries give lat/lon; polygons are kept without coordinates.
export async function collectEonet(ctx: Ctx): Promise<SourceResult> {
  const { s, w, n, e } = ctx.bbox;
  let j: any;
  try {
    j = await fetchJson(
      `https://eonet.gsfc.nasa.gov/api/v3/events?bbox=${w},${s},${e},${n}&status=open&limit=20`,
      {}, 25000);
  } catch (e2) { throwIfRateLimited(e2, "eonet"); }
  const events = Array.isArray(j?.events) ? j.events : [];
  const nodes: GNode[] = [], edges: GEdge[] = [];
  const seen = new Set<string>();
  for (const ev of events) {
    if (!ev || typeof ev !== "object") continue;
    const eid = String(ev.id || "").trim();
    if (!eid || seen.has(eid)) continue;
    seen.add(eid);
    const title = String(ev.title || "natural event").trim();
    const cats = Array.isArray(ev.categories)
      ? ev.categories.map((c: any) => String(c?.title || c?.id || "")).filter(Boolean) : [];
    const geoms = Array.isArray(ev.geometry) ? ev.geometry : [];
    const pt = geoms.find((g: any) => g?.type === "Point" && Array.isArray(g?.coordinates));
    const lon = pt ? Number(pt.coordinates[0]) : NaN;
    const lat = pt ? Number(pt.coordinates[1]) : NaN;
    const when = String(pt?.date ?? geoms[0]?.date ?? "").slice(0, 10);
    const id = `eonet:evt:${slug(eid)}`;
    nodes.push({
      id, label: title.slice(0, 90),
      type: "news" as NodeType, subtype: "natural event", source: "eonet",
      detail: [cats[0] || null, when || null].filter(Boolean).join(" · ") || undefined,
      url: String(ev.link || "").trim() ||
        `https://eonet.gsfc.nasa.gov/api/v3/events/${encodeURIComponent(eid)}`,
      lat: Number.isFinite(lat) ? lat : undefined,
      lon: Number.isFinite(lon) ? lon : undefined,
    });
    edges.push({ from: id, to: ctx.cityId, label: "affects" });
    if (nodes.length >= 15) break;
  }
  return { nodes, edges, note: `${nodes.length} open natural events in area` };
}

// ---------- 29. earthquakes (USGS FDSN) ----------
// Keyless: GET https://earthquake.usgs.gov/fdsnws/event/1/query?format=geojson
// &latitude=..&longitude=..&maxradiuskm=200&minmagnitude=2&limit=15&orderby=time
// → GeoJSON FeatureCollection; each feature has id, properties { mag, place,
// time, url }, geometry { coordinates: [lon, lat, depthKm] }. Complements the
// GDACS disaster collector with authoritative seismic data.
export async function collectUsgs(ctx: Ctx): Promise<SourceResult> {
  let j: any;
  try {
    j = await fetchJson(
      `https://earthquake.usgs.gov/fdsnws/event/1/query?format=geojson` +
      `&latitude=${ctx.lat.toFixed(3)}&longitude=${ctx.lon.toFixed(3)}` +
      `&maxradiuskm=200&minmagnitude=2&limit=15&orderby=time`, {}, 25000);
  } catch (e) { throwIfRateLimited(e, "usgs"); }
  const feats = Array.isArray(j?.features) ? j.features : [];
  const nodes: GNode[] = [], edges: GEdge[] = [];
  const seen = new Set<string>();
  for (const f of feats) {
    if (!f || typeof f !== "object") continue;
    const fid = String(f.id || "").trim();
    if (!fid || seen.has(fid)) continue;
    seen.add(fid);
    const p = f.properties && typeof f.properties === "object" ? f.properties : {};
    const coords = f.geometry && Array.isArray(f.geometry.coordinates)
      ? f.geometry.coordinates : [];
    const mag = p.mag == null ? NaN : Number(p.mag);
    const place = String(p.place || "").trim();
    const t = p.time == null ? NaN : Number(p.time);
    const when = Number.isFinite(t) ? new Date(t).toISOString().slice(0, 10) : "";
    const depth = coords[2] == null ? NaN : Number(coords[2]);
    const lat = coords[1] == null ? NaN : Number(coords[1]);
    const lon = coords[0] == null ? NaN : Number(coords[0]);
    const id = `usgs:quake:${slug(fid)}`;
    nodes.push({
      id,
      label: `${Number.isFinite(mag) ? `M${mag.toFixed(1)}` : "quake"}${place ? ` — ${place}` : ""}`.slice(0, 90),
      type: "news" as NodeType, subtype: "earthquake", source: "usgs",
      detail: [
        when || null,
        Number.isFinite(depth) ? `${depth.toFixed(0)} km deep` : null,
      ].filter(Boolean).join(" · ") || undefined,
      url: String(p.url || "").trim() || undefined,
      lat: Number.isFinite(lat) ? lat : undefined,
      lon: Number.isFinite(lon) ? lon : undefined,
    });
    edges.push({ from: id, to: ctx.cityId, label: "affects" });
    if (nodes.length >= 15) break;
  }
  return { nodes, edges, note: `${nodes.length} earthquakes within 200km` };
}

// ---------- 30. infra recon (HackerTarget free API) ----------
// Keyless plain-text GETs: reverseiplookup/?q=<ip> → hostnames on that IP,
// hostsearch/?q=<domain> → "hostname,ip" CSV lines, dnslookup/?q=<domain> →
// "TYPE : value" records. Free tier is tight (~100 req/day per source IP), so
// caps are hard: 4 IPs + 2 domains × 2 lookups = max 8 requests per recon.
// Works off the IPs/domains urlscan stashed on ctx.facts (idles when urlscan
// found nothing). API error lines ("error check your search parameter",
// "no records found", "no ptr records found") are treated as no-data for
// that request — one bad request never sinks the rest.
const HT_ERR_LINE = /^\s*(error|no (ptr |a )?records? found)/i;

function htLines(t: string): string[] {
  return t.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !HT_ERR_LINE.test(l));
}

export async function collectHackertarget(ctx: Ctx): Promise<SourceResult> {
  const ips: string[] = Array.isArray(ctx.facts.ips) ? ctx.facts.ips : [];
  const domains: string[] = Array.isArray(ctx.facts.domains) ? ctx.facts.domains : [];
  if (!ips.length && !domains.length)
    return { nodes: [], edges: [], note: "no IPs/domains discovered by the web-scan source this run" };
  const nodes: GNode[] = [], edges: GEdge[] = [];
  const seen = new Set<string>();
  let requests = 0;
  for (const ip of ips.slice(0, 4)) { // reverse lookup: who shares this IP
    let lines: string[];
    try {
      requests++;
      lines = htLines(await fetchText(`https://api.hackertarget.com/reverseiplookup/?q=${encodeURIComponent(ip)}`, {}, 15000));
    } catch { continue; } // one bad request never sinks the rest
    const iid = `urlscan:ip:${slug(ip)}`;
    for (const host of lines.slice(0, 20)) {
      const hid = `hackertarget:host:${slug(host)}`;
      if (seen.has(hid)) continue;
      seen.add(hid);
      nodes.push({
        id: hid, label: host.slice(0, 60), type: "infra" as NodeType, subtype: "host",
        source: "hackertarget", detail: `shares IP ${ip}`,
      });
      edges.push({ from: hid, to: iid, label: "shares IP" });
    }
  }
  for (const domain of domains.slice(0, 2)) {
    let lines: string[];
    try { // host search: all hosts the API knows under this domain
      requests++;
      lines = htLines(await fetchText(`https://api.hackertarget.com/hostsearch/?q=${encodeURIComponent(domain)}`, {}, 15000));
    } catch { continue; }
    for (const line of lines.slice(0, 25)) {
      const [host, ip] = line.split(",").map((s) => s.trim());
      if (!host || !ip || seen.has(`hackertarget:host:${slug(host)}`)) continue;
      seen.add(`hackertarget:host:${slug(host)}`);
      nodes.push({
        id: `hackertarget:host:${slug(host)}`, label: host.slice(0, 60),
        type: "infra" as NodeType, subtype: "host",
        source: "hackertarget", detail: `found under ${domain}`,
      });
      edges.push({ from: `hackertarget:host:${slug(host)}`, to: `urlscan:ip:${slug(ip)}`, label: "resolves" });
      nodes.push({
        id: `urlscan:ip:${slug(ip)}`, label: ip, type: "infra" as NodeType, subtype: "ip",
        source: "hackertarget", detail: "resolved by hostsearch",
      });
    }
    try { // dns lookup: A/AAAA/MX/NS/TXT records
      requests++;
      lines = htLines(await fetchText(`https://api.hackertarget.com/dnslookup/?q=${encodeURIComponent(domain)}`, {}, 15000));
    } catch { continue; }
    const did = `urlscan:domain:${slug(domain)}`;
    for (const line of lines.slice(0, 30)) {
      const m = /^([A-Z]+)\s*:\s*(.+)$/.exec(line);
      if (!m) continue;
      const [_, type, val] = m;
      if (type === "A" || type === "AAAA") {
        nodes.push({
          id: `urlscan:ip:${slug(val)}`, label: val, type: "infra" as NodeType, subtype: "ip",
          source: "hackertarget", detail: `${type} record for ${domain}`,
        });
        edges.push({ from: did, to: `urlscan:ip:${slug(val)}`, label: "resolves" });
      } else {
        const rid = `hackertarget:dns:${slug(`${domain}-${type}-${val}`)}`;
        if (seen.has(rid)) continue;
        seen.add(rid);
        nodes.push({
          id: rid, label: `${type}: ${val}`.slice(0, 80), type: "infra" as NodeType, subtype: "record",
          source: "hackertarget", detail: `DNS ${type} record for ${domain}`,
        });
        edges.push({ from: rid, to: did, label: "record of" });
      }
    }
  }
  return { nodes, edges, note: `${nodes.length} infra artifacts (${requests} requests)` };
}

// ---------- 31. passive DNS (mnemonic PassiveDNS v3) ----------
// Keyless JSON: GET https://api.mnemonic.no/pdns/v3/{domain} →
// { data: [ { query, answer, rrtype, times, firstSeenTimestamp,
// lastSeenTimestamp } ] }. Queries the domains urlscan stashed on
// ctx.facts.domains, cap 3 domains; keeps the top ~15 A/AAAA/CNAME answers by
// observation count. Reuses urlscan's `urlscan:ip:<slug>` node ids so the
// passive-DNS detail folds into the existing IP nodes instead of duplicating
// them. Idles with a note when urlscan found no domains.
export async function collectMnemonic(ctx: Ctx): Promise<SourceResult> {
  const domains: string[] = Array.isArray(ctx.facts.domains) ? ctx.facts.domains : [];
  if (!domains.length)
    return { nodes: [], edges: [], note: "no domains discovered by the web-scan source this run" };
  const nodes: GNode[] = [], edges: GEdge[] = [];
  const seen = new Set<string>();
  for (const domain of domains.slice(0, 3)) {
    let j: any;
    try {
      j = await fetchJson(`https://api.mnemonic.no/pdns/v3/${encodeURIComponent(domain)}`, {}, 20000);
    } catch (e) { throwIfRateLimited(e, "mnemonic"); continue; }
    const records = Array.isArray(j?.data) ? j.data : [];
    const did = `urlscan:domain:${slug(domain)}`;
    const scored = records
      .filter((r: any) => r && typeof r === "object" && ["A", "AAAA", "CNAME"].includes(String(r.rrtype || "").toUpperCase()))
      .map((r: any) => ({
        answer: String(r.answer || "").trim().replace(/\.$/, ""),
        rrtype: String(r.rrtype || "").toUpperCase(),
        times: Number(r.times) || 0,
        lastSeen: Number(r.lastSeenTimestamp) || 0,
      }))
      .filter((r: any) => r.answer)
      .sort((a: any, b: any) => b.times - a.times)
      .slice(0, 15);
    for (const r of scored) {
      const last = r.lastSeen ? ` · last seen ${new Date(r.lastSeen).toISOString().slice(0, 10)}` : "";
      const detail = `passive DNS: ${r.times.toLocaleString("en-US")} observations${last}`;
      if (r.rrtype === "CNAME") {
        const cid = `mnemonic:domain:${slug(r.answer)}`;
        if (!seen.has(cid)) {
          seen.add(cid);
          nodes.push({
            id: cid, label: r.answer.slice(0, 60), type: "infra" as NodeType, subtype: "domain",
            source: "mnemonic", detail,
          });
        }
        edges.push({ from: did, to: cid, label: "points to" });
      } else {
        nodes.push({
          id: `urlscan:ip:${slug(r.answer)}`, label: r.answer,
          type: "infra" as NodeType, subtype: "ip", source: "mnemonic", detail,
        });
        edges.push({ from: did, to: `urlscan:ip:${slug(r.answer)}`, label: "resolves" });
      }
    }
  }
  return { nodes, edges, note: `${nodes.length} passive-DNS answers` };
}

// ---------- 32. cert transparency (Cert Spotter) ----------
// Keyless JSON: GET https://api.certspotter.com/v1/issuances
// ?domain=<d>&include_subdomains=true&expand=dns_names →
// [ { dns_names: [...], issuer?, not_before } ]. Builds subdomain nodes for
// the domains urlscan stashed (cap 3 domains, 40 names each). Wildcards are
// stripped to the base name; the parent domain itself is skipped; names that
// are plain subdomains of the parent link to it, anything else links to the
// city as cert-transparency context. Issuer org is noted when the API
// exposes it (defensive — the field isn't always returned).
export async function collectCertspotter(ctx: Ctx): Promise<SourceResult> {
  const domains: string[] = Array.isArray(ctx.facts.domains) ? ctx.facts.domains : [];
  if (!domains.length)
    return { nodes: [], edges: [], note: "no domains discovered by the web-scan source this run" };
  const nodes: GNode[] = [], edges: GEdge[] = [];
  const seen = new Set<string>();
  for (const domain of domains.slice(0, 3)) {
    let j: any;
    try {
      j = await fetchJson(
        `https://api.certspotter.com/v1/issuances?domain=${encodeURIComponent(domain)}` +
        `&include_subdomains=true&expand=dns_names`, {}, 20000);
    } catch (e) { throwIfRateLimited(e, "certspotter"); continue; }
    const rows = Array.isArray(j) ? j : [];
    const names = new Map<string, string>(); // name -> issuer hint
    for (const r of rows) {
      if (!r || typeof r !== "object") continue;
      const iss = r.issuer && typeof r.issuer === "object"
        ? String(r.issuer.o || r.issuer.organization || "").trim() : "";
      const dns = Array.isArray(r.dns_names) ? r.dns_names : [];
      for (const raw of dns) {
        const name = String(raw || "").trim().toLowerCase().replace(/^\*\./, "").replace(/\.$/, "");
        if (!name || name === domain || !/^[a-z0-9][a-z0-9.-]*\.[a-z]{2,}$/.test(name)) continue;
        if (!names.has(name) && iss) names.set(name, iss);
        else if (!names.has(name)) names.set(name, "");
      }
      if (names.size >= 40) break;
    }
    const did = `urlscan:domain:${slug(domain)}`;
    for (const [name, iss] of names) {
      if (seen.has(name)) continue;
      seen.add(name);
      nodes.push({
        id: `certspotter:domain:${slug(name)}`, label: name.slice(0, 60),
        type: "infra" as NodeType, subtype: "subdomain",
        source: "certspotter",
        detail: `certificate transparency${iss ? ` · issued by ${iss.slice(0, 50)}` : ""}`,
      });
      edges.push(name.endsWith(`.${domain}`)
        ? { from: `certspotter:domain:${slug(name)}`, to: did, label: "subdomain of" }
        : { from: `certspotter:domain:${slug(name)}`, to: ctx.cityId, label: "cert-linked" });
    }
  }
  return { nodes, edges, note: `${nodes.length} cert-transparency DNS names` };
}

// ---------- 33. brazil data (brasilapi) ----------
// Keyless REST at https://brasilapi.com.br. Design choice: a city recon has
// no CNPJ numbers, so the corporate endpoint (/api/cnpj/v1/{cnpj}) can't be
// used directly — instead:
//   (a) Brazil recon (countryCode BR): /api/feriados/v1/{year} → national
//       holiday data nodes (cultural/scheduling context for the city).
//       DDD is deliberately NOT reverse-looked-up: there is no city→DDD
//       endpoint, and scanning all ~68 DDD lists to match the city name
//       would be a burst of requests for low signal.
//   (b) Opportunistic CNPJ enrichment: any 14-digit string carrying a VALID
//       CNPJ check digit, found in the recon's stashed facts, is enriched
//       via /api/cnpj/v1/{cnpj} → org node (company, activity) + person
//       nodes for QSA partners. Check-digit validation means junk numbers
//       never trigger a request. Cap 2 per recon.
// Non-Brazilian cities idle with a clear note.
function validCnpj(d: string): boolean {
  if (!/^\d{14}$/.test(d) || /^(\d)\1{13}$/.test(d)) return false;
  const calc = (base: string, start: number) => {
    let sum = 0, w = start;
    for (const ch of base) { sum += Number(ch) * w; w = w === 2 ? 9 : w - 1; }
    const r = sum % 11; return r < 2 ? 0 : 11 - r;
  };
  return calc(d.slice(0, 12), 5) === Number(d[12]) && calc(d.slice(0, 13), 6) === Number(d[13]);
}

export async function collectBrasilapi(ctx: Ctx): Promise<SourceResult> {
  const nodes: GNode[] = [], edges: GEdge[] = [];
  // (b) opportunistic CNPJ enrichment from any stashed facts
  const candidates = new Set<string>();
  for (const m of JSON.stringify(ctx.facts || {}).match(/\d{14}/g) || []) {
    if (validCnpj(m)) candidates.add(m);
    if (candidates.size >= 2) break;
  }
  for (const cnpj of candidates) {
    let j: any;
    try {
      j = await fetchJson(`https://brasilapi.com.br/api/cnpj/v1/${cnpj}`, {}, 15000);
    } catch (e) { throwIfRateLimited(e, "brasilapi"); continue; }
    if (!j || typeof j !== "object" || !j.cnpj) continue;
    const name = String(j.nome_fantasia || j.razao_social || "").trim();
    if (!name) continue;
    const oid = `brasilapi:org:${slug(cnpj)}`;
    nodes.push({
      id: oid, label: name.slice(0, 90), type: "org" as NodeType, subtype: "company",
      source: "brasilapi",
      detail: [
        `CNPJ ${cnpj.replace(/(\d{2})(\d{3})(\d{3})(\d{4})(\d{2})/, "$1.$2.$3/$4-$5")}`,
        String(j.cnae_fiscal_descricao || "").trim().slice(0, 60),
        String(j.descricao_situacao_cadastral || "").trim(),
      ].filter(Boolean).join(" · "),
    });
    edges.push({ from: oid, to: ctx.cityId, label: "cited in recon" });
    const qsa = Array.isArray(j.qsa) ? j.qsa : [];
    for (const p of qsa.slice(0, 5)) {
      if (!p || typeof p !== "object") continue;
      const pname = String(p.nome_socio || "").trim();
      if (!pname) continue;
      const pid = `brasilapi:person:${slug(pname)}`;
      if (!nodes.some((n) => n.id === pid))
        nodes.push({
          id: pid, label: pname.slice(0, 90), type: "person" as NodeType, subtype: "partner",
          source: "brasilapi", detail: String(p.qualificacao_socio || "partner").trim().slice(0, 60),
        });
      edges.push({ from: pid, to: oid, label: "partner in" });
    }
  }
  // (a) national holidays for Brazilian cities
  if (ctx.countryCode !== "BR")
    return { nodes, edges, note: nodes.length
      ? `${nodes.length} CNPJ orgs enriched · holidays are Brazil-only`
      : "Brazil-only source — idle for non-Brazilian recon (no valid CNPJ found in facts)" };
  const year = new Date().getFullYear();
  let j: any;
  try {
    j = await fetchJson(`https://brasilapi.com.br/api/feriados/v1/${year}`, {}, 15000);
  } catch (e) { throwIfRateLimited(e, "brasilapi"); }
  const rows = Array.isArray(j) ? j : [];
  let added = 0;
  for (const h of rows) {
    if (!h || typeof h !== "object") continue;
    if (String(h.type || "").toLowerCase() !== "national") continue;
    const name = String(h.name || "").trim();
    const date = String(h.date || "").trim();
    if (!name || !/^\d{4}-\d{2}-\d{2}$/.test(date)) continue;
    nodes.push({
      id: `brasilapi:holiday:${slug(date + "-" + name)}`,
      label: `${name} · ${date.slice(5)}`, type: "data" as NodeType, subtype: "holiday",
      source: "brasilapi", detail: `national holiday ${date}`,
    });
    edges.push({ from: `brasilapi:holiday:${slug(date + "-" + name)}`, to: ctx.cityId, label: "observed in" });
    if (++added >= 15) break;
  }
  return { nodes, edges, note: `${added} national holidays ${year} · ${candidates.size} CNPJ checks` };
}

// ---------- 34. legal-entity name search (GLEIF) ----------
// The city-based GLEIF collector (#12) finds entities by registered address.
// This one searches by NAME: company-name keywords derived from the recon's
// stashed domains (urlscan etc.) are looked up via GLEIF's
// filter[entity.legalName] — keyless, CC0. Cap: 3 keywords x 1 request.
// Matches link to the city hub and back to the domain node whose name they
// matched (urlscan:domain:<slug> ids are reused by convention).
export interface CompanyKeyword { kw: string; domain: string }

// Company part of a domain, aware of ccTLD second-level suffixes:
// hsbc.com.hk -> hsbc (not "com"), example.co.uk -> example.
const SECOND_LEVEL = new Set(["com", "co", "org", "net", "gov", "edu", "ac"]);

export function domainLabel(d: string): string {
  const parts = String(d || "").toLowerCase().split(".").filter(Boolean);
  if (parts.length >= 3 && parts[parts.length - 1].length === 2 &&
      SECOND_LEVEL.has(parts[parts.length - 2]))
    return parts[parts.length - 3];
  return parts.slice(-2)[0] || "";
}

export function companyKeywordPairs(ctx: Ctx, cap = 3): CompanyKeyword[] {
  const domains: string[] = Array.isArray(ctx.facts?.domains) ? ctx.facts.domains : [];
  const out: CompanyKeyword[] = [];
  const seen = new Set<string>();
  for (const d of domains) {
    const label = domainLabel(d);
    for (const kw of extractKeywords(label)) {
      if (kw.length < 4 || seen.has(kw)) continue;
      seen.add(kw);
      out.push({ kw, domain: String(d) });
      if (out.length >= cap) return out;
    }
  }
  return out;
}

export async function collectGleifName(ctx: Ctx): Promise<SourceResult> {
  const pairs = companyKeywordPairs(ctx, 3);
  if (!pairs.length)
    return { nodes: [], edges: [], note: "no company keywords — no domains stashed this run" };
  const nodes: GNode[] = [], edges: GEdge[] = [];
  const seen = new Set<string>();
  for (const { kw, domain } of pairs) {
    let j: any;
    try {
      j = await fetchJson(
        `https://api.gleif.org/api/v1/lei-records?filter[entity.legalName]=${encodeURIComponent(kw)}&page[size]=10`,
        {}, 25000);
    } catch (e) { throwIfRateLimited(e, "gleif-name"); continue; }
    const records = Array.isArray(j?.data) ? j.data : [];
    for (const rec of records.slice(0, 10)) {
      const p = parseGleifRecord(rec);
      if (!p || seen.has(p.lei)) continue;
      const id = `gleif:${p.lei.toLowerCase()}`;
      pushGleifRecord(rec, seen, nodes, edges, ctx.cityId, "name match", "gleif-name");
      edges.push({ from: id, to: `urlscan:domain:${slug(domain)}`, label: "name matches domain" });
    }
  }
  return {
    nodes, edges,
    note: `${nodes.length} entities matching ${pairs.map((p) => p.kw).join(", ")}`,
  };
}

// ---------- 35. SEC filers (EDGAR) ----------
// Keyless. Two-step: (1) EFTS full-text search-index for the company keyword
// (quoted phrase) → filer CIKs from the top hits; (2) data.sec.gov
// submissions JSON per CIK → org node with legal name, tickers, SIC and
// business address. SEC asks for a descriptive User-Agent and modest rates —
// we send one and stay far under 10 req/s. Cap: 2 keywords x (1 + 3) requests.
const SEC_UA = "meridian-osint/1.0 (local recon tool; research use)";

export function eftsFilers(s: any, cap = 3): { cik: string; name: string }[] {
  const hits = Array.isArray(s?.hits?.hits) ? s.hits.hits : [];
  const out: { cik: string; name: string }[] = [];
  const seen = new Set<string>();
  for (const h of hits) {
    const src = h?._source || {};
    const ciks: any[] = Array.isArray(src.ciks) ? src.ciks : [];
    const names: any[] = Array.isArray(src.display_names) ? src.display_names : [];
    ciks.forEach((c: any, i: number) => {
      const cik = String(c || "").replace(/\D/g, "").padStart(10, "0");
      if (!/^\d{10}$/.test(cik) || /^0{10}$/.test(cik) || seen.has(cik)) return;
      seen.add(cik);
      const raw = String(names[i] ?? names[0] ?? "");
      out.push({ cik, name: raw.split(/\s+\(CIK/i)[0].trim() });
    });
    if (out.length >= cap) break;
  }
  return out.slice(0, cap);
}

export function parseSecFiler(cik: string, fallbackName: string, sub: any): GNode | null {
  if (!sub || typeof sub !== "object") return null;
  const name = String(sub.name || fallbackName || "").trim();
  if (!name) return null;
  const tickers = [...new Set((Array.isArray(sub.tickers) ? sub.tickers : []).map((t: any) => String(t || "").trim()).filter(Boolean))];
  const biz = sub.addresses && typeof sub.addresses === "object" ? sub.addresses.business || {} : {};
  const addr = [biz.city, biz.stateOrCountry].filter(Boolean).join(", ");
  return {
    id: `secedgar:${cik}`,
    label: name.slice(0, 90),
    type: "org" as NodeType,
    subtype: "SEC filer",
    source: "sec-edgar",
    detail: [
      `CIK ${cik}`,
      tickers.length ? `ticker ${tickers.slice(0, 4).join("/")}` : "",
      String(sub.sicDescription || "").trim(),
      addr,
    ].filter(Boolean).join(" · "),
    url: `https://www.sec.gov/cgi-bin/browse-edgar?action=getcompany&CIK=${cik}&type=&dateb=&owner=include&count=40`,
  };
}

export function secNameMatches(legalName: string, kw: string): boolean {
  const n = legalName.trim().toLowerCase(), k = kw.trim().toLowerCase();
  return !!n && !!k && n.includes(k);
}

export async function collectSecEdgar(ctx: Ctx): Promise<SourceResult> {
  const pairs = companyKeywordPairs(ctx, 2);
  if (!pairs.length)
    return { nodes: [], edges: [], note: "no company keywords — no domains stashed this run" };
  const nodes: GNode[] = [], edges: GEdge[] = [];
  const seen = new Set<string>();
  let dropped = 0;
  for (const { kw, domain } of pairs) {
    let s: any;
    try {
      s = await fetchJson(
        `https://efts.sec.gov/LATEST/search-index?q=${encodeURIComponent(`"${kw}"`)}`,
        { headers: { "User-Agent": SEC_UA } }, 25000);
    } catch (e) { throwIfRateLimited(e, "sec-edgar"); continue; }
    for (const { cik, name } of eftsFilers(s, 3)) {
      if (seen.has(cik)) continue;
      seen.add(cik);
      let sub: any;
      try {
        sub = await fetchJson(
          `https://data.sec.gov/submissions/CIK${cik}.json`,
          { headers: { "User-Agent": SEC_UA } }, 20000);
      } catch (e) { throwIfRateLimited(e, "sec-edgar"); continue; }
      const node = parseSecFiler(cik, name, sub);
      if (!node) continue;
      // EFTS matches filing *text*, so a hit can be a company whose filings
      // merely mention the keyword (e.g. a 13F holding the stock). Only keep
      // filers whose own legal name contains the keyword — otherwise the
      // "name matches domain" edge below would be a lie.
      const legalName = String(sub?.name || name || "").toLowerCase();
      if (!secNameMatches(legalName, kw)) { dropped++; continue; }
      nodes.push(node);
      edges.push({ from: node.id, to: ctx.cityId, label: "name match" });
      edges.push({ from: node.id, to: `urlscan:domain:${slug(domain)}`, label: "name matches domain" });
    }
  }
  return {
    nodes, edges,
    note: `${nodes.length} SEC filers for ${pairs.map((p) => p.kw).join(", ")}` +
      (dropped ? ` (${dropped} filing-text-only mention${dropped === 1 ? "" : "s"} excluded)` : ""),
  };
}

// ---------- 36. organization name search (Wikidata) ----------
// Keyless. wbsearchentities for the company keyword, then ONE batched
// wbgetentities call (claims+labels+descriptions) per keyword; an item becomes
// an org node only when one of its direct P31 (instance of) values is a known
// organization class. Deliberately no SPARQL here: the transitive
// P31/P279* path query 502s or takes 20s+ on the public endpoint, while the
// MediaWiki API answers in ~3s. Trade-off: rarer org subclasses are missed
// (false negatives), but nothing non-org slips in.
const WD_ORG_CLASSES = new Set([
  "Q43229", // organization
  "Q4830453", // business
  "Q891723", // public company
  "Q6881511", // enterprise
  "Q167037", // corporation
  "Q18388277", // technology company
]);

export function parseWikidataOrgEntity(qid: string, e: any): { qid: string; label: string; desc: string } | null {
  if (!/^Q\d+$/.test(qid) || !e || typeof e !== "object" || e.missing) return null;
  const p31: string[] = ((e.claims || {}).P31 || [])
    .map((cl: any) => cl?.mainsnak?.datavalue?.value?.id)
    .filter((id: any) => typeof id === "string");
  if (!p31.some((id) => WD_ORG_CLASSES.has(id))) return null;
  const label = String(e.labels?.en?.value || "").trim();
  if (!label) return null;
  const desc = String(e.descriptions?.en?.value || "").trim().slice(0, 120);
  return { qid, label: label.slice(0, 90), desc };
}

export async function collectWikidataOrg(ctx: Ctx): Promise<SourceResult> {
  const pairs = companyKeywordPairs(ctx, 3);
  if (!pairs.length)
    return { nodes: [], edges: [], note: "no company keywords — no domains stashed this run" };
  const nodes: GNode[] = [], edges: GEdge[] = [];
  const seen = new Set<string>();
  for (const { kw, domain } of pairs) {
    let s: any;
    try {
      s = await fetchJson(
        `https://www.wikidata.org/w/api.php?action=wbsearchentities&search=${encodeURIComponent(kw)}` +
        `&language=en&format=json&type=item&limit=10`, {}, 20000);
    } catch (e) { throwIfRateLimited(e, "wikidata-org"); continue; }
    const qids = (Array.isArray(s?.search) ? s.search : [])
      .map((r: any) => String(r?.id || ""))
      .filter((id: string) => /^Q\d+$/.test(id) && !seen.has(id))
      .slice(0, 10);
    if (!qids.length) continue;
    let e: any;
    try {
      e = await fetchJson(
        `https://www.wikidata.org/w/api.php?action=wbgetentities&ids=${qids.join("|")}` +
        `&props=claims|labels|descriptions&languages=en&languagefallback=1&format=json`,
        {}, 25000);
    } catch (err) { throwIfRateLimited(err, "wikidata-org"); continue; }
    const entities = (e && typeof e === "object" && e.entities) || {};
    for (const qid of qids) {
      const p = parseWikidataOrgEntity(qid, entities[qid]);
      if (!p || seen.has(p.qid)) continue;
      seen.add(p.qid);
      const id = `wd:org:${slug(p.label)}`;
      nodes.push({
        id, label: p.label, type: "org" as NodeType, subtype: "organization",
        source: "wikidata-org", detail: p.desc,
        url: `https://www.wikidata.org/wiki/${p.qid}`,
      });
      edges.push({ from: id, to: ctx.cityId, label: "name match" });
      edges.push({ from: id, to: `urlscan:domain:${slug(domain)}`, label: "name matches domain" });
    }
  }
  return {
    nodes, edges,
    note: `${nodes.length} organizations for ${pairs.map((p) => p.kw).join(", ")}`,
  };
}

// ---------- 37. Hong Kong companies (Companies Registry open data) ----------
// data.cr.gov.hk open-data API, keyless, refreshed daily. Covers live local
// companies: English + Chinese name, BRN, registered office address, company
// type, incorporation date. No officers, filings, or dissolved entities —
// those live behind the paid ICRIS Cyber Search. Name search is prefix-only
// (Comp_name / begins_with; an address operator returns 400 "Invalid
// requested Item.", so no district-scoped query is possible). Like the
// GLEIF name collector this is keyword-driven: company-name keywords from
// the recon's stashed domains (urlscan etc.) become search prefixes.
// Cap: 3 keywords x 1 request, 10 results each. Idles when no domains were
// stashed. Response: [ { Brn, Chinese_Company_Name, English_Company_Name,
// Address_of_Registered_Office, Company_Type, Date_of_Incorporation,
// Re-domiciliation_Date } ].
export interface HkCompany { brn: string; name: string; detail: string }

export function parseHkCompany(row: any): HkCompany | null {
  if (!row || typeof row !== "object") return null;
  const brn = String(row.Brn || "").trim().toUpperCase();
  if (!/^[A-Z0-9]{1,12}$/.test(brn)) return null;
  const name = String(row.English_Company_Name || row.Chinese_Company_Name || "").trim();
  if (!name) return null;
  const inc = String(row.Date_of_Incorporation || "").trim();
  const detail = [
    `BRN ${brn}`,
    String(row.Company_Type || "").trim(),
    String(row.Address_of_Registered_Office || "").trim().slice(0, 140),
    inc ? `inc. ${inc}` : "",
  ].filter(Boolean).join(" · ");
  return { brn, name: name.slice(0, 90), detail: detail.slice(0, 240) };
}

function hkSearchUrl(prefix: string): string {
  const q = `query[0][key1]=Comp_name&query[0][key2]=begins_with` +
    `&query[0][key3]=${encodeURIComponent(prefix)}&format=json`;
  return `https://data.cr.gov.hk/cr/api/api/v1/api_builder/json/local/search?${q}`;
}

export async function collectHkcr(ctx: Ctx): Promise<SourceResult> {
  const pairs = companyKeywordPairs(ctx, 3);
  if (!pairs.length)
    return { nodes: [], edges: [], note: "no company keywords — no domains stashed this run" };
  const nodes: GNode[] = [], edges: GEdge[] = [];
  const seen = new Set<string>();
  for (const { kw, domain } of pairs) {
    let j: any;
    try {
      j = await fetchJson(hkSearchUrl(kw.toUpperCase()), {}, 25000);
    } catch (e) { throwIfRateLimited(e, "hkcr"); continue; }
    const rows = Array.isArray(j) ? j : [];
    for (const row of rows.slice(0, 10)) {
      const p = parseHkCompany(row);
      if (!p || seen.has(p.brn)) continue;
      seen.add(p.brn);
      const id = `hkcr:${p.brn.toLowerCase()}`;
      nodes.push({
        id, label: p.name, type: "org" as NodeType, subtype: "company",
        source: "hkcr", detail: p.detail,
      });
      edges.push({ from: id, to: ctx.cityId, label: "registered in" });
      edges.push({ from: id, to: `urlscan:domain:${slug(domain)}`, label: "name matches domain" });
    }
  }
  return {
    nodes, edges,
    note: `${nodes.length} HK companies matching ${pairs.map((p) => p.kw).join(", ")}`,
  };
}

// ---------- 38. Norwegian entities (Enhetsregisteret) ----------
// data.brreg.no open JSON API, keyless, NLOD 2.0. Native municipality
// scoping via kommunenummer: a built-in table maps the recon city to a
// 4-digit kommunenummer (post-2020 reform). Non-Norwegian cities and cities
// outside the table idle with a clear note — no fuzzy municipality
// guessing. One request per recon (size=40, ≤25 nodes). Response:
// { _embedded: { enheter: [ { organisasjonsnummer, navn,
// organisasjonsform: { beskrivelse }, forretningsadresse:
// { adresse[], postnummer, poststed, kommune }, aktivitet[],
// konkurs, underAvvikling, ... } ] } }.
const KOMMUNER: Record<string, string> = {
  oslo: "0301", bergen: "4601", trondheim: "5001", stavanger: "1103",
  tromso: "5401", drammen: "3005", fredrikstad: "3004", kristiansand: "4204",
  sandnes: "1108", alesund: "1507", bodo: "1804", moss: "3002",
  haugesund: "1106", arendal: "4203", hamar: "3403", halden: "3001",
  larvik: "3909", tonsberg: "3905", sandefjord: "3907", sarpsborg: "3003",
  skien: "3808", porsgrunn: "3806", molde: "1506", harstad: "5403",
  gjovik: "3402", kongsberg: "3006", asker: "3025", sandvika: "3024",
  lillestrom: "3030", jessheim: "3033",
};

export function kommunenummerFor(city: string): string | null {
  // slug() drops "ø" entirely, so normalize Scandinavian letters first.
  const norm = city.toLowerCase()
    .replace(/æ/g, "ae").replace(/ø/g, "o").replace(/å/g, "a");
  return KOMMUNER[slug(norm)] || null;
}

export interface BrregEnhet { orgnr: string; name: string; detail: string; url: string }

export function parseBrregEnhet(e: any): BrregEnhet | null {
  if (!e || typeof e !== "object") return null;
  const orgnr = String(e.organisasjonsnummer || "").replace(/\D/g, "");
  if (!/^\d{9}$/.test(orgnr)) return null;
  // Some names carry leading dash runs from the registry ("----FOO AS").
  const name = String(e.navn || "").replace(/^[^A-Za-z0-9À-ɏ]+/u, "").trim();
  if (!name) return null;
  const fa = e.forretningsadresse || {};
  const addrParts = Array.isArray(fa.adresse) ? fa.adresse.map(String) : [];
  const post = [fa.postnummer, fa.poststed].filter(Boolean).join(" ");
  if (post) addrParts.push(String(post));
  const addr = addrParts.join(", ").slice(0, 120);
  const flags = [
    e.konkurs ? "konkurs" : "",
    e.underAvvikling ? "under avvikling" : "",
  ].filter(Boolean);
  const aktivitet = (Array.isArray(e.aktivitet) ? e.aktivitet : [])
    .map(String).join("; ").slice(0, 80);
  const detail = [
    `org.nr ${orgnr.replace(/(\d{3})(\d{3})(\d{3})/, "$1 $2 $3")}`,
    String(e.organisasjonsform?.beskrivelse || "").trim(),
    addr, aktivitet, ...flags,
  ].filter(Boolean).join(" · ");
  return {
    orgnr, name: name.slice(0, 90), detail: detail.slice(0, 240),
    url: `https://data.brreg.no/enhetsregisteret/api/enheter/${orgnr}`,
  };
}

export async function collectEnhetsregisteret(ctx: Ctx): Promise<SourceResult> {
  if (ctx.countryCode !== "NO")
    return { nodes: [], edges: [], note: "Norway-only source — idle for non-Norwegian recon" };
  const knr = kommunenummerFor(ctx.city);
  if (!knr)
    return { nodes: [], edges: [], note: `no kommunenummer mapping for "${ctx.city}" — table covers the largest kommuner only` };
  let j: any;
  try {
    j = await fetchJson(
      `https://data.brreg.no/enhetsregisteret/api/enheter?kommunenummer=${knr}&size=40`,
      {}, 25000);
  } catch (e) { throwIfRateLimited(e, "enhetsregisteret"); }
  const rows = Array.isArray(j?._embedded?.enheter) ? j._embedded.enheter : [];
  const nodes: GNode[] = [], edges: GEdge[] = [];
  const seen = new Set<string>();
  for (const row of rows.slice(0, 25)) {
    const p = parseBrregEnhet(row);
    if (!p || seen.has(p.orgnr)) continue;
    seen.add(p.orgnr);
    const id = `brreg:${p.orgnr}`;
    nodes.push({
      id, label: p.name, type: "org" as NodeType, subtype: "company",
      source: "enhetsregisteret", detail: p.detail, url: p.url,
    });
    edges.push({ from: id, to: ctx.cityId, label: "registered in" });
  }
  return { nodes, edges, note: `${nodes.length} entities in kommune ${knr}` };
}

// ---------- 39. company enrichment (own-site scrape + principal contacts) ----------
// Keyword-driven like the other business sources: the first stashed company
// domain is scraped (its own public pages only — /team, /about, …) for the
// company profile and principal contacts, then the keyless registries
// (GLEIF / SEC EDGAR / Wikidata orgs) are folded in for the same domain.
// Budget-capped and best-effort: a slow site degrades to a note, never a
// failed recon. Registry org nodes are linked back to the enriched company.
export async function collectEnrich(ctx: Ctx): Promise<SourceResult> {
  const pairs = companyKeywordPairs(ctx, 1);
  if (!pairs.length)
    return { nodes: [], edges: [], note: "no company keywords — no domains stashed this run" };
  const domain = pairs[0].domain;
  const cid = `enrich:company:${slug(domain)}`;
  let nodes: GNode[] = [], edges: GEdge[] = [];
  let principalCount = 0, companyName = domain, scrapeNote = "";
  try {
    const r = await enrichCompanySite(domain, { budgetMs: 45000 });
    ({ nodes, edges } = mergeGraph({ nodes, edges }, r));
    principalCount = r.result.principals.length;
    companyName = r.result.company.name;
    if (r.result.notes.length) scrapeNote = r.result.notes.join("; ");
  } catch (e: any) {
    return {
      nodes: [], edges: [],
      note: `enrich failed for ${domain}: ${String(e?.message || e).slice(0, 100)}`,
    };
  }
  const sub: Ctx = { ...ctx, facts: { ...(ctx.facts || {}), domains: [domain] } };
  for (const fn of [collectGleifName, collectSecEdgar, collectWikidataOrg]) {
    try {
      const before = new Set(nodes.map((n) => n.id));
      const rr = await fn(sub);
      ({ nodes, edges } = mergeGraph({ nodes, edges }, rr));
      for (const n of nodes) {
        if (!before.has(n.id) && n.type === "org")
          edges.push({ from: n.id, to: cid, label: "registry match" });
      }
    } catch { /* best-effort: one dead registry never kills the enrichment */ }
  }
  const ps = principalCount === 1 ? "1 principal" : `${principalCount} principals`;
  return {
    nodes, edges,
    note: `${companyName}: ${ps} · registries folded in` + (scrapeNote ? ` (${scrapeNote})` : ""),
  };
}

// ---------- 40. web search (Exa) ----------
// Keyword-driven, keyed source: company-name keywords from stashed domains
// are searched via Exa's JSON API (POST api.exa.ai/search, x-api-key header,
// type:"keyword" with text:true snippets). Exa returns mixed general-web
// payloads (news, people, companies, blogs), so this is business:false —
// excluded from Milton business-only runs (see the "when in doubt,
// exclude" rule above the registry). Quota-capped at 3 keywords ×
// 5 results per run (the free tier is ~1,000 searches/month, shared with
// the user's other tooling). Failures throw; the runner records them
// per-source so one dead source never kills the recon.

const EXA_API = "https://api.exa.ai/search";
const EXA_RESULTS = 5;
const EXA_TIMEOUT_MS = 25000;

export interface ExaResult { title: string; url: string; snippet: string }

// Tracking-parameter-stripped, lowercased URL used for cross-query dedupe.
export function normalizeWebUrl(u: string): string {
  try {
    const x = new URL(u);
    x.hash = "";
    for (const k of [...x.searchParams.keys()])
      if (/^(utm_|gclid$|gclsrc|fbclid|igshid|mc_|yclid|_hsenc)/i.test(k))
        x.searchParams.delete(k);
    return x.href.replace(/\/$/, "").toLowerCase();
  } catch {
    return String(u || "").toLowerCase();
  }
}

// Defensive: missing titles fall back to the URL, missing text falls back
// to the first highlight; junk (no http(s) URL) is dropped.
export function parseExaResults(j: any, cap = EXA_RESULTS): ExaResult[] {
  const arr = Array.isArray(j?.results) ? j.results : [];
  const out: ExaResult[] = [];
  const seen = new Set<string>();
  for (const r of arr) {
    if (!r || typeof r !== "object") continue;
    const url = String(r.url || "").trim();
    if (!/^https?:\/\//i.test(url)) continue;
    const norm = normalizeWebUrl(url);
    if (seen.has(norm)) continue;
    seen.add(norm);
    const title = String(r.title || "").trim() || url;
    let snippet = "";
    if (typeof r.text === "string" && r.text.trim()) snippet = r.text.trim();
    else if (Array.isArray(r.highlights) && typeof r.highlights[0] === "string")
      snippet = r.highlights[0].trim();
    out.push({ title: title.slice(0, 90), url, snippet: snippet.slice(0, 300) });
    if (out.length >= cap) break;
  }
  return out;
}

async function exaSearch(query: string, key: string, numResults: number): Promise<any> {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), EXA_TIMEOUT_MS);
  try {
    const r = await fetch(EXA_API, {
      method: "POST",
      signal: ctrl.signal,
      headers: {
        "Content-Type": "application/json",
        "User-Agent": UA,
        "x-api-key": key,
      },
      body: JSON.stringify({ query, numResults, type: "keyword", text: true }),
    });
    if (r.status === 401)
      throw new Error("exa: invalid API key (HTTP 401) — check EXA_API_KEY on the Keys screen");
    if (r.status === 402)
      throw new Error("exa: free quota exhausted (HTTP 402) — renews monthly");
    if (r.status === 429)
      throw new Error("exa: rate-limited (HTTP 429) — paused for this run");
    if (!r.ok) throw new Error(`HTTP ${r.status} from api.exa.ai`);
    return await r.json();
  } finally { clearTimeout(t); }
}

export async function collectExa(ctx: Ctx): Promise<SourceResult> {
  const key = resolveKey("EXA_API_KEY");
  if (!key) {
    return {
      nodes: [], edges: [],
      note: "idle — add a free Exa key on the Keys screen (top bar) to activate",
    };
  }
  const pairs = companyKeywordPairs(ctx, 3);
  if (!pairs.length)
    return { nodes: [], edges: [], note: "no company keywords — no domains stashed this run" };
  const nodes: GNode[] = [], edges: GEdge[] = [];
  const seen = new Set<string>();
  for (const { kw, domain } of pairs) {
    const j = await exaSearch(kw, key, EXA_RESULTS);
    for (const r of parseExaResults(j, EXA_RESULTS)) {
      const norm = normalizeWebUrl(r.url);
      if (seen.has(norm)) continue;
      seen.add(norm);
      const id = `exa:${slug(r.url)}`;
      nodes.push({
        id, label: r.title, type: "data" as NodeType, subtype: "web",
        source: "exa", detail: r.snippet, url: r.url,
      });
      // Link back to the stashed-company node by convention
      // (urlscan:domain:<slug>, like the other keyword-driven sources);
      // mergeGraph drops the edge if that source wasn't ticked, so the
      // city hub is always added as the guaranteed anchor.
      edges.push({ from: `urlscan:domain:${slug(domain)}`, to: id, label: "web result" });
      edges.push({ from: ctx.cityId, to: id, label: "web result" });
    }
  }
  return {
    nodes, edges,
    note: `${nodes.length} web results for ${pairs.map((p) => p.kw).join(", ")}`,
  };
}

// ---------- 41. web search (Parallel) ----------
// Keyword-driven, keyed source: company-name keywords from stashed domains
// are searched via Parallel's Search API (POST api.parallel.ai/v1/search,
// Bearer auth, objective + search_queries with LLM-optimized excerpts).
// Parallel returns mixed general-web payloads (news, people, companies,
// blogs), so this is business:false — excluded from Milton business-only
// runs (see the "when in doubt, exclude" rule above the registry).
// Quota-capped at 3 keywords per run; mode "basic" keeps latency low and
// max_chars_total caps excerpt volume per call. Failures throw; the runner
// records them per-source so one dead source never kills the recon.

const PARALLEL_API = "https://api.parallel.ai/v1/search";
const PARALLEL_RESULTS = 5;
const PARALLEL_TIMEOUT_MS = 25000;

export interface ParallelResult {
  title: string; url: string; snippet: string; publishDate: string | null;
}

// Defensive: missing titles fall back to the URL, excerpts are joined into
// one snippet; junk (no http(s) URL) is dropped. Dedupe reuses the shared
// normalizeWebUrl (tracking params stripped) so Exa/Parallel cross-results
// collapse on the same canonical URL downstream.
export function parseParallelResults(j: any, cap = PARALLEL_RESULTS): ParallelResult[] {
  const arr = Array.isArray(j?.results) ? j.results : [];
  const out: ParallelResult[] = [];
  const seen = new Set<string>();
  for (const r of arr) {
    if (!r || typeof r !== "object") continue;
    const url = String(r.url || "").trim();
    if (!/^https?:\/\//i.test(url)) continue;
    const norm = normalizeWebUrl(url);
    if (seen.has(norm)) continue;
    seen.add(norm);
    const title = String(r.title || "").trim() || url;
    let snippet = "";
    if (Array.isArray(r.excerpts))
      snippet = r.excerpts.filter((e: any) => typeof e === "string").join(" ").trim();
    out.push({
      title: title.slice(0, 90), url, snippet: snippet.slice(0, 300),
      publishDate: typeof r.publish_date === "string" ? r.publish_date : null,
    });
    if (out.length >= cap) break;
  }
  return out;
}

async function parallelSearch(objective: string, queries: string[], key: string): Promise<any> {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), PARALLEL_TIMEOUT_MS);
  try {
    const r = await fetch(PARALLEL_API, {
      method: "POST",
      signal: ctrl.signal,
      headers: {
        "Content-Type": "application/json",
        "User-Agent": UA,
        "Authorization": `Bearer ${key}`,
      },
      body: JSON.stringify({
        objective, search_queries: queries,
        mode: "basic", max_chars_total: 6000,
      }),
    });
    if (r.status === 401)
      throw new Error("parallel: invalid API key (HTTP 401) — check PARALLEL_API_KEY on the Keys screen");
    if (r.status === 402)
      throw new Error("parallel: quota exhausted (HTTP 402) — check usage at platform.parallel.ai");
    if (r.status === 429)
      throw new Error("parallel: rate-limited (HTTP 429) — paused for this run");
    if (!r.ok) throw new Error(`HTTP ${r.status} from api.parallel.ai`);
    return await r.json();
  } finally { clearTimeout(t); }
}

export async function collectParallel(ctx: Ctx): Promise<SourceResult> {
  const key = resolveKey("PARALLEL_API_KEY");
  if (!key) {
    return {
      nodes: [], edges: [],
      note: "idle — add a Parallel API key on the Keys screen (top bar) to activate",
    };
  }
  const pairs = companyKeywordPairs(ctx, 3);
  if (!pairs.length)
    return { nodes: [], edges: [], note: "no company keywords — no domains stashed this run" };
  const nodes: GNode[] = [], edges: GEdge[] = [];
  const seen = new Set<string>();
  for (const { kw, domain } of pairs) {
    const j = await parallelSearch(
      `Find recent web results about the company "${kw}" — news, company pages, and mentions.`,
      [kw], key);
    for (const r of parseParallelResults(j, PARALLEL_RESULTS)) {
      const norm = normalizeWebUrl(r.url);
      if (seen.has(norm)) continue;
      seen.add(norm);
      const id = `parallel:${slug(r.url)}`;
      const detail = [r.snippet, r.publishDate ? `published ${r.publishDate}` : ""]
        .filter(Boolean).join(" · ");
      nodes.push({
        id, label: r.title, type: "data" as NodeType, subtype: "web",
        source: "parallel", detail, url: r.url,
      });
      // Link back to the stashed-company node by convention
      // (urlscan:domain:<slug>, like the other keyword-driven sources);
      // mergeGraph drops the edge if that source wasn't ticked, so the
      // city hub is always added as the guaranteed anchor.
      edges.push({ from: `urlscan:domain:${slug(domain)}`, to: id, label: "web result" });
      edges.push({ from: ctx.cityId, to: id, label: "web result" });
    }
  }
  return {
    nodes, edges,
    note: `${nodes.length} web results for ${pairs.map((p) => p.kw).join(", ")}`,
  };
}

// ---------- 42. company discovery (Parallel FindAll entity-search) ----------
// Keyed source: Parallel's synchronous entity-search endpoint
// (POST api.parallel.ai/v1beta/findall/entity-search, x-api-key header —
// NOTE: unlike the v1 Search API above, this beta endpoint authenticates via
// the x-api-key header, not Bearer). Given a natural-language objective it
// returns structured company entities {name, url, description} — companies
// ONLY (entity_type: "companies"), so this is business:true and included in
// Milton business-only recons.
// The objective is city-anchored: companies headquartered or operating in
// the recon city. match_limit 25 per the API's fast-search guidance
// (results are ranked; relevance declines toward the tail). Failures throw;
// the runner records them per-source so one dead source never kills the recon.

const PARALLEL_ENTITY_API = "https://api.parallel.ai/v1beta/findall/entity-search";
const PARALLEL_ENTITY_LIMIT = 25;
const PARALLEL_ENTITY_TIMEOUT_MS = 60000;

export interface ParallelEntity {
  name: string; url: string; description: string;
}

// Defensive: entities need a non-empty name and an http(s) URL; junk is
// dropped. Dedupe reuses the shared normalizeWebUrl so cross-source
// duplicates collapse downstream.
export function parseParallelEntities(j: any, cap = PARALLEL_ENTITY_LIMIT): ParallelEntity[] {
  const arr = Array.isArray(j?.entities) ? j.entities : [];
  const out: ParallelEntity[] = [];
  const seen = new Set<string>();
  for (const e of arr) {
    if (!e || typeof e !== "object") continue;
    const name = String(e.name || "").trim();
    const url = String(e.url || "").trim();
    if (!name || !/^https?:\/\//i.test(url)) continue;
    const norm = normalizeWebUrl(url);
    if (seen.has(norm)) continue;
    seen.add(norm);
    out.push({
      name: name.slice(0, 90), url,
      description: String(e.description || "").trim().slice(0, 300),
    });
    if (out.length >= cap) break;
  }
  return out;
}

async function parallelEntitySearch(objective: string, key: string): Promise<any> {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), PARALLEL_ENTITY_TIMEOUT_MS);
  try {
    const r = await fetch(PARALLEL_ENTITY_API, {
      method: "POST",
      signal: ctrl.signal,
      headers: {
        "Content-Type": "application/json",
        "User-Agent": UA,
        "x-api-key": key,
      },
      body: JSON.stringify({
        entity_type: "companies",
        objective,
        match_limit: PARALLEL_ENTITY_LIMIT,
      }),
    });
    if (r.status === 401)
      throw new Error("parallel-entities: invalid API key (HTTP 401) — check PARALLEL_API_KEY on the Keys screen");
    if (r.status === 402)
      throw new Error("parallel-entities: quota exhausted (HTTP 402) — check usage at platform.parallel.ai");
    if (r.status === 429)
      throw new Error("parallel-entities: rate-limited (HTTP 429) — paused for this run");
    if (!r.ok) throw new Error(`HTTP ${r.status} from api.parallel.ai/v1beta/findall`);
    return await r.json();
  } finally { clearTimeout(t); }
}

export function parallelEntitiesObjective(ctx: Ctx): string {
  const place = ctx.country ? `${ctx.city}, ${ctx.country}` : ctx.city;
  return `Companies headquartered or with significant operations in ${place} — ` +
    `established businesses with a public web presence.`;
}

export async function collectParallelEntities(ctx: Ctx): Promise<SourceResult> {
  const key = resolveKey("PARALLEL_API_KEY");
  if (!key) {
    return {
      nodes: [], edges: [],
      note: "idle — add a Parallel API key on the Keys screen (top bar) to activate",
    };
  }
  const objective = parallelEntitiesObjective(ctx);
  const j = await parallelEntitySearch(objective, key);
  const nodes: GNode[] = [], edges: GEdge[] = [];
  for (const e of parseParallelEntities(j)) {
    const id = `parallelent:${slug(e.url || e.name)}`;
    nodes.push({
      id, label: e.name, type: "org" as NodeType, subtype: "company",
      source: "parallel-entities", detail: e.description, url: e.url,
    });
    edges.push({ from: ctx.cityId, to: id, label: "company" });
  }
  return {
    nodes, edges,
    note: `${nodes.length} companies discovered in ${ctx.city} via Parallel FindAll`,
  };
}

// ---------- source registry ----------
// `business` classifies each collector for business-only recon runs
// (e.g. runs initiated from Milton): true ONLY when the collector emits
// business entities — companies, legal entities, organizations, filings,
// registries, business places. Everything emitting people, news, events,
// weather, aircraft, IP/infra, web scans, disasters, music, research
// papers, or mixed payloads including any of those is false. When in
// doubt, exclude: a missing/new source must default to false (there is an
// exhaustiveness test enforcing every entry carries an explicit boolean).
//
// `geocode` is plumbing, not data: it resolves the city to coordinates for
// the hub pin and searches nothing. It is business:false but stays included
// in BOTH modes — the run router always ensures it (see router.ts).
export const SOURCE_DEFS = [
  { key: "geocode", label: "Geocode · OpenStreetMap", business: false },          // plumbing — always on
  { key: "overpass", label: "Places · OpenStreetMap", business: true },           // business places (shops, offices, hotels…)
  { key: "wikipedia", label: "Profile · Wikipedia", business: false },           // city profile, general web
  { key: "business", label: "Companies · Wikidata", business: true },             // companies/orgs
  { key: "people", label: "People · Wikidata", business: false },                 // individuals
  { key: "music", label: "Music scene · MusicBrainz", business: false },         // music
  { key: "news", label: "Headlines · Google News", business: false },             // news
  { key: "country", label: "Country dossier · REST Countries", business: false }, // general dossier
  { key: "moneytime", label: "Money & time · ER API", business: false },         // FX/time, not entities
  { key: "weather", label: "Weather · Open-Meteo", business: false },             // weather
  { key: "gdelt", label: "Events · GDELT", business: false },                     // events/news
  { key: "gleif", label: "Legal entities · GLEIF", business: true },             // legal-entity registry
  { key: "opensky", label: "Live aircraft · OpenSky", business: false },          // aircraft
  { key: "openalex", label: "Research · OpenAlex", business: false },            // papers/researchers
  { key: "gdacs", label: "Disasters · GDACS", business: false },                  // disasters
  { key: "chronicling", label: "Historic press · Library of Congress", business: false }, // historic press, mixed incl. people
  { key: "icij", label: "Offshore leaks · ICIJ", business: false },              // leaks, mixed incl. people
  { key: "occrp", label: "Investigations · OCCRP Aleph", business: false },      // investigations, mixed incl. people
  { key: "urlscan", label: "Web scans · urlscan.io", business: false },          // web scans/infra
  { key: "ipquery", label: "IP intel · IPQuery", business: false },              // IP intel
  { key: "nonprofits", label: "Nonprofits · ProPublica", business: true },       // nonprofit org registry
  { key: "openfec", label: "Campaign finance · OpenFEC", business: false },      // donors (individuals)
  { key: "fdic", label: "Banks · FDIC", business: true },                        // bank registry
  { key: "arquivo", label: "Web archive · Arquivo.pt", business: false },        // web archive
  { key: "wigle", label: "Wireless · WiGLE", business: false },                  // wireless
  { key: "internetdb", label: "IP ports/vulns · Shodan InternetDB", business: false }, // IP vulns
  { key: "adsblol", label: "Live aircraft · adsb.lol", business: false },        // aircraft
  { key: "eonet", label: "Natural events · NASA EONET", business: false },      // natural events
  { key: "usgs", label: "Earthquakes · USGS", business: false },                 // earthquakes
  { key: "hackertarget", label: "Infra recon · HackerTarget", business: false }, // infra
  { key: "mnemonic", label: "Passive DNS · mnemonic", business: false },         // passive DNS
  { key: "certspotter", label: "Cert transparency · Cert Spotter", business: false }, // certs/infra
  { key: "brasilapi", label: "Brazil data · brasilapi", business: false },       // mixed incl. person partners
  { key: "gleifname", label: "Entity search · GLEIF", business: true },          // legal-entity search
  { key: "secedgar", label: "Filers · SEC EDGAR", business: true },              // SEC filers (companies)
  { key: "wikidataorg", label: "Organizations · Wikidata", business: true },     // organizations
  { key: "hkcr", label: "HK companies · Companies Registry", business: true },   // HK company registry
  { key: "enhetsregisteret", label: "Norwegian entities · Enhetsregisteret", business: true }, // NO entity registry
  { key: "exa", label: "Web search · Exa", business: false },                   // keyword web search — mixed payloads incl. people/news
  { key: "parallel", label: "Web search · Parallel", business: false },         // LLM-excerpt web search — mixed payloads incl. people/news
  { key: "parallel-entities", label: "Companies · Parallel FindAll", business: true }, // entity-search, companies only
  { key: "enrich", label: "Enrichment · company principals", business: false },  // emits executive person nodes
];

// Keys that may run in a business-only recon (geocode plumbing is handled
// separately — it is always included by the router).
export const BUSINESS_SOURCES: ReadonlySet<string> = new Set(
  SOURCE_DEFS.filter((d) => d.business).map((d) => d.key)
);

// ---------- keyword interlinking ----------
// Any two non-city nodes sharing a keyword get an edge labeled with the
// shared keyword(s). City/country name tokens are excluded (they'd link
// everything), stopwords in four languages are dropped, and keywords
// appearing on more than maxNodesPerKeyword nodes are treated as noise.
// Re-running strips old keyword edges first, so labels stay current and
// re-runs never duplicate.

const STOPWORDS = new Set(
  ("the and for with from that this these those are was were has have had will would " +
   "can its our your their about into over after before between through during under " +
   "above among within without also just than then when where which while what been " +
   "being does each more most other some such only same very should now new old " +
   "les des une dans sur plus est sont avec pour " +
   "los las del con una uno " +
   "dos das uma com por " +
   "saint sainte").split(" ")
);

export function extractKeywords(text: string): string[] {
  const stem = (w: string) =>
    w.length > 4 && w.endsWith("s") && !w.endsWith("ss") ? w.slice(0, -1) : w;
  const words = text.toLowerCase().normalize("NFKD").replace(/[\u0300-\u036f]/g, "").split(/[^a-z0-9]+/)
    .filter((w) => w.length >= 3 && !/^\d+$/.test(w) && !STOPWORDS.has(w))
    .map(stem);
  return [...new Set(words)];
}

export function addKeywordEdges(
  nodes: GNode[], edges: GEdge[],
  opts: { excludeTokens?: string[]; maxNodesPerKeyword?: number } = {}
): GEdge[] {
  const exclude = new Set((opts.excludeTokens || []).map((t) => t.toLowerCase()));
  const maxPer = opts.maxNodesPerKeyword ?? 15;
  const index = new Map<string, string[]>();
  for (const n of nodes) {
    if (n.type === "city") continue;
    const text = [n.label, n.subtype, (n.detail || "").slice(0, 300)].filter(Boolean).join(" ");
    for (const kw of extractKeywords(text)) {
      if (exclude.has(kw)) continue;
      if (!index.has(kw)) index.set(kw, []);
      index.get(kw)!.push(n.id);
    }
  }
  const pairKw = new Map<string, Set<string>>();
  for (const [kw, ids] of index) {
    if (ids.length < 2 || ids.length > maxPer) continue;
    for (let i = 0; i < ids.length; i++) {
      for (let j = i + 1; j < ids.length; j++) {
        const a = ids[i] < ids[j] ? ids[i] : ids[j];
        const b = ids[i] < ids[j] ? ids[j] : ids[i];
        const pk = a + ">" + b;
        if (!pairKw.has(pk)) pairKw.set(pk, new Set());
        pairKw.get(pk)!.add(kw);
      }
    }
  }
  const kept = edges.filter((e) => e.kind !== "keyword");
  const out = [...kept];
  for (const [pk, kws] of pairKw) {
    const [a, b] = pk.split(">");
    out.push({ from: a, to: b, label: [...kws].slice(0, 3).join(", "), kind: "keyword" });
  }
  return out;
}

// City/country name tokens, shared by keyword interlinking and deep search
// (they'd otherwise link/search everything).
export function cityExcludeTokens(city: string, country: string | null): string[] {
  return (city + " " + (country || "")).toLowerCase().split(/[^a-z0-9]+/).filter((t) => t.length >= 3);
}

// ---------- directed deep search ----------
// Pick any node: its contents (label, subtype, detail) go through the SAME
// extractKeywords used for interlinking — verbatim, no second extractor —
// then the top keywords are searched against three keyless backends. New
// nodes graft onto the graph with edges back to the source node.
// Every backend is best-effort: a failing backend yields empty results for
// its keywords, never a throw out of deepSearchNode.

const DS_KEYWORDS = 6;    // keyword budget per deep search
const DS_PER_BACKEND = 8; // node cap per keyword per backend

export function deepSearchKeywords(node: GNode, city: string, country: string | null): string[] {
  const text = [node.label, node.subtype, (node.detail || "").slice(0, 300)].filter(Boolean).join(" ");
  const exclude = new Set(cityExcludeTokens(city, country));
  return extractKeywords(text).filter((kw) => !exclude.has(kw)).slice(0, DS_KEYWORDS);
}

async function dsGdelt(kw: string): Promise<GNode[]> {
  const j = await fetchJson(
    `https://api.gdeltproject.org/api/v2/doc/doc?query=${encodeURIComponent(kw)}` +
    `&mode=artlist&maxrecords=10&format=json`, {}, 25000);
  const articles = Array.isArray(j?.articles) ? j.articles : [];
  const out: GNode[] = [];
  for (const a of articles.slice(0, DS_PER_BACKEND)) {
    const title = String(a?.title || "").trim();
    const domain = String(a?.domain || a?.sourceCommonName || "").trim();
    const seendate = String(a?.seendate || "").trim();
    const url = String(a?.url || "").trim();
    const label = (title || domain || "untitled").slice(0, 90);
    if (!title && !url) continue;
    out.push({
      id: `gdelt:${slug(label)}`, label, type: "news" as NodeType, subtype: "event",
      source: "deep-search:gdelt",
      detail: [domain, seendate].filter(Boolean).join(" · "),
      url: url || undefined,
    });
  }
  return out;
}

// Wikipedia search API (not the page-summary endpoint the profile
// collector uses): { query: { search: [ { pageid, title, snippet } ] } }.
// Snippets carry <span class="searchmatch"> markup — stripped for detail.
function wpGuessType(hay: string): { type: NodeType; subtype: string } {
  if (/actor|actress|musician|singer|politician|scientist|writer|author|player|footballer|artist|director|founder|activist/i.test(hay))
    return { type: "person", subtype: "wikipedia" };
  if (/city|town|village|district|river|mountain|country|island|neighbourhood|neighborhood|province|state/i.test(hay))
    return { type: "place", subtype: "wikipedia" };
  return { type: "org", subtype: "wikipedia" };
}

async function dsWikipedia(kw: string): Promise<GNode[]> {
  const j = await fetchJson(
    `https://en.wikipedia.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(kw)}` +
    `&format=json&srlimit=10&origin=*`, {}, 25000);
  const results = Array.isArray(j?.query?.search) ? j.query.search : [];
  const out: GNode[] = [];
  for (const r of results.slice(0, DS_PER_BACKEND)) {
    const title = String(r?.title || "").trim();
    const pageid = Number(r?.pageid);
    if (!title || !Number.isFinite(pageid)) continue;
    const { type, subtype } = wpGuessType(String(r?.snippet || ""));
    out.push({
      id: `wp:${pageid}`, label: title.slice(0, 90), type, subtype,
      source: "deep-search:wikipedia",
      detail: String(r?.snippet || "").replace(/<[^>]*>/g, "").slice(0, 200),
      url: `https://en.wikipedia.org/?curid=${pageid}`,
    });
  }
  return out;
}

async function dsWikidata(kw: string): Promise<GNode[]> {
  const j = await fetchJson(
    `https://www.wikidata.org/w/api.php?action=wbsearchentities&search=${encodeURIComponent(kw)}` +
    `&language=en&format=json&limit=10&origin=*`, {}, 25000);
  const results = Array.isArray(j?.search) ? j.search : [];
  const out: GNode[] = [];
  for (const r of results.slice(0, DS_PER_BACKEND)) {
    const qid = String(r?.id || "").trim();
    const label = String(r?.label || "").trim();
    if (!qid || !label) continue;
    const { type } = wpGuessType(String(r?.description || ""));
    out.push({
      id: `wd:${qid.toLowerCase()}`, label: label.slice(0, 90), type, subtype: "wikidata",
      source: "deep-search:wikidata",
      detail: String(r?.description || "").slice(0, 200),
      url: `https://www.wikidata.org/wiki/${qid}`,
    });
  }
  return out;
}

export interface DeepSearchResult extends SourceResult { keywords: string[] }

// Dedupe: never emit a node whose id or non-empty URL already exists in the
// recon — so a repeat deep search of the same node adds zero nodes.
export async function deepSearchNode(
  node: GNode,
  existing: GNode[],
  opts: { city: string; country: string | null }
): Promise<DeepSearchResult> {
  const keywords = deepSearchKeywords(node, opts.city, opts.country);
  const seenIds = new Set(existing.map((n) => n.id));
  const seenUrls = new Set(existing.map((n) => n.url).filter((u): u is string => !!u));
  const nodes: GNode[] = [];
  const edges: GEdge[] = [];
  const take = (cands: GNode[], kw: string) => {
    for (const n of cands) {
      if (seenIds.has(n.id)) continue;
      if (n.url && seenUrls.has(n.url)) continue;
      seenIds.add(n.id);
      if (n.url) seenUrls.add(n.url);
      nodes.push(n);
      edges.push({ from: node.id, to: n.id, label: `deep search: ${kw}` });
    }
  };
  for (const kw of keywords) {
    try { take(await dsGdelt(kw), kw); } catch { /* one backend failing never sinks the others */ }
    try { take(await dsWikipedia(kw), kw); } catch { /* best effort */ }
    try { take(await dsWikidata(kw), kw); } catch { /* best effort */ }
  }
  return { nodes, edges, keywords, note: `${nodes.length} deep-search nodes` };
}

// Merge a collector result into the running graph: nodes dedupe by id
// (later collectors enrich earlier fields), edges dedupe by endpoints+label
// and are only kept when both endpoints exist.
export function mergeGraph(
  cur: { nodes: GNode[]; edges: GEdge[] }, add: SourceResult
): { nodes: GNode[]; edges: GEdge[] } {
  const byId = new Map(cur.nodes.map((n) => [n.id, n]));
  for (const n of add.nodes) {
    const ex = byId.get(n.id);
    if (!ex) { byId.set(n.id, { ...n }); continue; }
    for (const [k, v] of Object.entries(n)) {
      if (v !== undefined && v !== "" && (ex as any)[k] === "") (ex as any)[k] = v;
    }
    if (n.detail && ex.detail !== n.detail && !ex.detail?.includes(n.detail.slice(0, 40)))
      ex.detail = [ex.detail, n.detail].filter(Boolean).join(" — ");
    if (n.url && !ex.url) ex.url = n.url;
  }
  const ekey = (e: GEdge) => `${e.from}>${e.to}:${e.label}`;
  const seen = new Set(cur.edges.map(ekey));
  const edges = [...cur.edges];
  for (const e of add.edges) {
    const k = ekey(e);
    if (!seen.has(k) && byId.has(e.from) && byId.has(e.to)) { seen.add(k); edges.push(e); }
  }
  return { nodes: [...byId.values()], edges };
}

// Probe a configured key against its live API (used by the Keys screen
// "test" button). One tiny request; throws on HTTP/auth errors so the
// caller can report pass/fail. Never leaks the key anywhere.
export async function probeKeySource(id: string, key: string): Promise<{ ok: boolean; detail: string }> {
  if (!key) throw new Error("no key configured");
  if (id === "OCCRP_API_KEY") {
    const j = await fetchJson(
      `${OCCRP_HOST}/api/2/search?q=test&limit=1`,
      { headers: { Authorization: `ApiKey ${key}` } }, 15000);
    const total = Number(j?.total ?? (Array.isArray(j?.results) ? j.results.length : 0));
    return { ok: true, detail: Number.isFinite(total) ? `authenticated — search returned (total ${total})` : "authenticated" };
  }
  if (id === "OPENFEC_API_KEY") {
    const j = await fetchJson(`${FEC_BASE}/candidates/?api_key=${key}&per_page=1`, {}, 15000);
    const results = Array.isArray(j?.results) ? j.results : [];
    return { ok: true, detail: `authenticated — ${results.length ? "sample candidate returned" : "query accepted"}` };
  }
  if (id === "WIGLE_API_KEY") {
    const ci = key.indexOf(":");
    if (ci <= 0) throw new Error("use ApiName:ApiToken form");
    const basic = Buffer.from(key).toString("base64");
    const j = await fetchJson(
      "https://api.wigle.net/api/v2/network/search?latrange1=40&latrange2=40.01&longrange1=-74&longrange2=-73.99&resultsPerPage=1",
      { headers: { Authorization: `Basic ${basic}` } }, 15000);
    if (j?.success === false) throw new Error(String(j.message || "rejected").slice(0, 120));
    return { ok: true, detail: "authenticated — area search accepted" };
  }
  if (id === "EXA_API_KEY") {
    const j = await exaSearch("test", key, 1);
    const n = Array.isArray(j?.results) ? j.results.length : 0;
    return { ok: true, detail: `authenticated — probe search returned (${n} result${n === 1 ? "" : "s"})` };
  }
  if (id === "PARALLEL_API_KEY") {
    const j = await parallelSearch("Probe query to verify the Parallel API key.", ["parallel api probe"], key);
    const n = Array.isArray(j?.results) ? j.results.length : 0;
    return { ok: true, detail: `authenticated — probe search returned (${n} result${n === 1 ? "" : "s"})` };
  }
  if (id === "BALTICFIRMS_API_KEY") {
    const j = await fetchJson(
      "https://www.balticfirms.eu/api/v1/companies?country=lt&limit=1",
      { headers: { "X-API-Key": key } }, 15000);
    const total = Number(j?.total_count);
    return { ok: true, detail: Number.isFinite(total) ? `authenticated — LT register search returned (total ${total})` : "authenticated" };
  }
  throw new Error(`no probe for key ${id}`);
}
