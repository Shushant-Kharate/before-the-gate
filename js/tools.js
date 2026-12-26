// The agent's tools. All free, keyless public services, called from the browser.
import { distanceKm } from './agent.js';

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

async function getJson(url, options = {}, ms = 20000) {
  const r = await fetch(url, { ...options, signal: AbortSignal.timeout(ms) });
  if (!r.ok) throw Object.assign(new Error(`Service answered ${r.status}`), { status: r.status, retryAfter: Number(r.headers.get('retry-after')) || null });
  return r.json();
}

// Nominatim allows one request a second, so space the calls out.
let nextSlot = 0;
const AREA = /^(postcode|city|town|village|suburb|neighbourhood|city_district|district|state_district|county|state|municipality|quarter|hamlet|locality|road|region|subdistrict)$/;

async function geocode({ query, postal }) {
  try { return await nominatim(query, postal); } catch (e) {
    if (postal) throw e;
    return photon(query); // the other search service covers for an outage
  }
}

async function nominatim(query, postal) {
  const slot = Math.max(Date.now(), nextSlot);
  nextSlot = slot + 1100;
  await wait(slot - Date.now());
  const p = new URLSearchParams({ [postal ? 'postalcode' : 'q']: query, format: 'jsonv2', limit: '1', countrycodes: 'in', 'accept-language': 'en' });
  const [hit] = await getJson(`https://nominatim.openstreetmap.org/search?${p}`);
  if (!hit) return null;
  return {
    lat: Number(hit.lat), lon: Number(hit.lon), name: hit.display_name,
    precision: AREA.test(hit.addresstype) ? 'area' : 'exact',
  };
}

async function photon(query) {
  const p = new URLSearchParams({ q: query, limit: '1', lang: 'en', bbox: '68,6,98,36' });
  const f = (await getJson(`https://photon.komoot.io/api/?${p}`)).features?.[0];
  if (!f) return null;
  const { name, street, district, city, state } = f.properties;
  const [lon, lat] = f.geometry.coordinates;
  return { lat, lon, name: [name, street, district, city, state].filter(Boolean).join(', '), precision: /^(city|district|locality|county|state|street)$/.test(f.properties.type) ? 'area' : 'exact' };
}

// Ask a different search service, and look up where the PIN code is.
async function secondOpinion({ queries, pin }) {
  const first = async () => { for (const q of queries) { const hit = await photon(q); if (hit) return hit; } return null; };
  const [other, area] = await Promise.allSettled([first(), pin ? geocode({ query: pin, postal: true }) : null]);
  if (other.status === 'rejected' && area.status === 'rejected') throw new Error('Neither check answered');
  return { other: other.value ?? null, pin: area.value ?? null };
}

async function route({ from, to }) {
  const d = await getJson(`https://router.project-osrm.org/route/v1/driving/${from.lon},${from.lat};${to.lon},${to.lat}?overview=simplified&geometries=geojson`);
  const r = d.routes?.[0];
  if (!r) throw new Error('No road route found');
  return { km: r.distance / 1000, driveMin: r.duration / 60, line: r.geometry.coordinates.map(([x, y]) => [y, x]) };
}

export function summariseWeather(hourly, date, until) {
  const end = Number(until.slice(0, 2)), start = Math.max(0, Math.min(4, end - 5)); // from before dawn, when fog is worst
  const idx = hourly.time.map((t, i) => [t, i]).filter(([t]) => t.startsWith(date) && Number(t.slice(11, 13)) >= start && Number(t.slice(11, 13)) <= end).map(([, i]) => i);
  const pick = (k) => idx.map((i) => hourly[k]?.[i]).filter((v) => v != null);
  const rain = pick('precipitation_probability'), vis = pick('visibility'), temp = pick('temperature_2m');
  if (!temp.length) return null;
  return { rainProb: rain.length ? Math.max(...rain) : null, minVisibility: vis.length ? Math.min(...vis) : null, minTemp: Math.min(...temp), maxTemp: Math.max(...temp) };
}

async function weather({ place, date, until }) {
  const p = new URLSearchParams({
    latitude: place.lat.toFixed(3), longitude: place.lon.toFixed(3), start_date: date, end_date: date,
    hourly: 'precipitation_probability,visibility,temperature_2m', timezone: 'Asia/Kolkata',
  });
  const d = await getJson(`https://api.open-meteo.com/v1/forecast?${p}`);
  return summariseWeather(d.hourly, date, until);
}

const KINDS = {
  lodging: [5000, '[tourism~"^(hotel|guest_house|hostel|motel)$"]', 'Place to stay'],
  station: [5000, '[railway~"^(station|halt)$"]', 'Station'],
  stationery: [3000, '[shop~"^(stationery|copyshop|photo|photo_studio)$"]', 'Stationery or photo shop'],
};

async function places({ place, kind }) {
  const [radius, filter, fallback] = KINDS[kind];
  const q = `[out:json][timeout:15];nwr(around:${radius},${place.lat},${place.lon})${filter};out center 60;`;
  const ask = (host) => getJson(`https://${host}/api/interpreter`, { method: 'POST', body: new URLSearchParams({ data: q }) }, 15000);
  const d = await ask('overpass-api.de').catch(() => ask('overpass.kumi.systems'));
  return d.elements.map((e) => {
    const lat = e.lat ?? e.center?.lat, lon = e.lon ?? e.center?.lon;
    return { name: e.tags?.['name:en'] || e.tags?.name || fallback, named: Boolean(e.tags?.name), lat, lon, phone: e.tags?.phone || e.tags?.['contact:phone'] || '', metres: Math.round(distanceKm(place, { lat, lon }) * 100) * 10 };
  }).filter((p) => p.lat != null).sort((a, b) => b.named - a.named || a.metres - b.metres).slice(0, 5);
}

export const tools = { geocode, secondOpinion, route, weather, places };

/* ---------- Language model: free and keyless, one reply per 45 seconds per network ---------- */

async function askModel(system, user) {
  const d = await getJson('https://text.pollinations.ai/openai', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'openai', messages: [{ role: 'system', content: system }, { role: 'user', content: user }] }),
  }, 40000);
  const text = d.choices?.[0]?.message?.content ?? '';
  return JSON.parse(text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1));
}

// The model may only make the plan earlier, and by at most 45 minutes.
export function guardReview(r) {
  const n = Math.round(Number(r?.extra_minutes));
  const extra = Number.isFinite(n) ? Math.min(45, Math.max(0, n)) : 0;
  return { extra: Math.ceil(extra / 5) * 5, risk: String(r?.biggest_risk ?? '').slice(0, 240), tip: String(r?.tip ?? '').slice(0, 240) };
}

// Sends numbers only: no names, addresses, coordinates or admit card text.
export async function reviewPlan(facts) {
  return guardReview(await askModel(
    'You review travel plans for students in India who will be locked out of an exam if they reach after gate closing. You get facts as JSON. Name the single biggest remaining risk that these facts support, and say how many extra minutes of buffer it deserves (0 if the plan is already safe, at most 45). Do not invent facts such as strikes, events or road names. Reply with JSON only: {"extra_minutes": integer, "biggest_risk": "one short sentence", "tip": "one short practical sentence"}',
    JSON.stringify(facts)));
}

export const scrub = (t) => t.replace(/\S+@\S+/g, '[email]').replace(/[\d\s-]{8,}/g, ' [number] ').slice(0, 300);

const EVENT_KINDS = ['delay', 'breakdown', 'missed', 'lost', 'forgot', 'not_left', 'other'];
export function guardEvent(r) {
  if (!EVENT_KINDS.includes(r?.kind) || r.kind === 'other') return null;
  const n = Math.round(Number(r.minutes));
  return {
    kind: r.kind, minutes: r.minutes != null && n > 0 ? Math.min(n, 2880) : null, road: Boolean(r.road),
    item: r.kind === 'forgot' ? (['id', 'photo', 'printout', 'pen'].includes(r.item) ? r.item : 'item') : null,
  };
}

export async function readWithModel(text) {
  return guardEvent(await askModel(
    'A student travelling to an exam in India describes a problem, in any Indian language or English. Classify it. Reply with JSON only: {"kind": "delay" | "breakdown" | "missed" | "lost" | "forgot" | "not_left" | "other", "minutes": integer or null, "road": true or false, "item": "id" | "photo" | "printout" | "pen" | "item" | null}. "minutes" is only a delay or waiting time the student states. "road" is true when the cause is traffic, rain or a blocked road. "missed" means they missed a train or bus. "lost" means they cannot find the centre or went to the wrong one. "not_left" means they have not started yet. Use "other" if it is not a travel or missing-item problem.',
    scrub(text)));
}
