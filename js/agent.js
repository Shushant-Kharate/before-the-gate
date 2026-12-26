// The agent: decides what it still needs to know, calls a tool, reads the result, repeats.
// No DOM and no network in this file, so every decision can be tested.

export const MIN = 60000;
const DAY = 1440 * MIN;
const IST = 330 * MIN;

export const at = (date, time) => Date.parse(`${date}T${time}:00+05:30`);
export const istDate = (t) => new Date(t + IST).toISOString().slice(0, 10);
export const istTime = (t) => new Date(t + IST).toISOString().slice(11, 16);
const istMinutes = (t) => { const [h, m] = istTime(t).split(':').map(Number); return h * 60 + m; };
const round5 = (m) => Math.ceil(m / 5) * 5;

// Planning assumptions. The router gives driving time on empty roads; these stretch it.
export const MODES = {
  car: { label: 'Car or cab', city: 1.6, far: 1.25, fixed: 5 },
  bike: { label: 'Two-wheeler', city: 1.4, far: 1.35, fixed: 5 },
  public: { label: 'Bus or train', city: 2.2, far: 1.6, fixed: 25 },
};
export const EARLIEST_LEAVE = 4 * 60 + 30; // 04:30: earlier than this, travel the day before
export const LONGEST_MORNING = 240; // minutes of travel we accept on exam morning
const FORECAST_DAYS = 15;

export function estimateTravel(route, mode) {
  const m = MODES[mode];
  // City roads are slower than highways. Blend between the two so a longer trip is never quicker.
  const far = Math.min(1, Math.max(0, (route.km - 30) / 70));
  return round5(route.driveMin * (m.city + (m.far - m.city) * far) + m.fixed);
}

// Queries to try for a messy address, most exact first.
export function addressQueries(text) {
  const clean = text.replace(/\s+/g, ' ').trim();
  const pin = clean.match(/\b[1-9]\d{2}\s?\d{3}\b/)?.[0].replace(' ', '');
  const parts = clean.replace(/[-–,]?\s*\b[1-9]\d{2}\s?\d{3}\b/, '').split(',').map((p) => p.trim()).filter(Boolean);
  const list = [parts.join(', ')];
  if (parts.length > 2) list.push(`${parts[0]}, ${parts.at(-1)}`, `${parts[0]}, ${parts.at(-2)}`);
  for (let i = 1; i < parts.length && i < 4; i++) list.push(parts.slice(i).join(', '));
  return [...new Set([...list.slice(0, 5), pin])].filter(Boolean);
}

export const pinOf = (text) => text.match(/\b[1-9]\d{2}\s?\d{3}\b/)?.[0].replace(' ', '') ?? null;

export function newState(input, now) {
  return {
    input, now,
    gate: at(input.date, input.gate),
    report: input.report ? at(input.date, input.report) : null,
    start: null, centre: null, route: null, weather: null,
    lodging: null, station: null,
    tried: {}, extra: 0, mapDown: false,
    queries: { start: addressQueries(input.start), centre: input.centreFixed ? [] : addressQueries(input.centre) },
    ...(input.centreFixed && { centre: { ...input.centreFixed }, check: { status: 'chosen', candidates: [] } }),
  };
}

// What should the agent do next? Returns null when nothing left could change the plan.
export function nextAction(s) {
  if (!s.start && s.queries.start.length) {
    return { tool: 'geocode', as: 'start', args: { query: s.queries.start[0] }, why: 'I need a starting point on the map.' };
  }
  if (!s.start) return null;
  if (s.queries.centre.length && (!s.centre || s.centre.precision === 'area')) {
    return {
      tool: 'geocode', as: 'centre', args: { query: s.queries.centre[0] },
      why: s.centre ? 'I only found the area, not the building. Trying the address another way.' : 'I need the exam centre on the map.',
    };
  }
  if (!s.centre) return null;
  if (!s.check) {
    const parts = addressQueries(s.input.centre);
    return {
      tool: 'secondOpinion', as: 'check', args: { queries: parts.slice(0, 2), pin: pinOf(s.input.centre) },
      why: 'A wrong map pin can cost the exam, so I am checking this location against a second map and the PIN code.',
    };
  }
  if (!s.tried.route) return { tool: 'route', as: 'route', args: { from: s.start, to: s.centre }, why: 'Travel time decides everything else.' };
  if (!s.tried.weather && s.gate - s.now < FORECAST_DAYS * DAY && s.gate > s.now) {
    return { tool: 'weather', as: 'weather', args: { place: s.centre, date: s.input.date, until: s.input.gate }, why: 'Rain or fog that morning would need a bigger buffer.' };
  }
  const draft = decide(s);
  if (draft.mode === 'night_before' && !s.tried.lodging) {
    return { tool: 'places', as: 'lodging', args: { place: s.centre, kind: 'lodging' }, why: 'Going that morning is too risky, so I am looking for places to stay nearby.' };
  }
  if (draft.mode === 'same_day' && s.input.mode === 'public' && !s.tried.station) {
    return { tool: 'places', as: 'station', args: { place: s.centre, kind: 'station' }, why: 'You are using public transport, so the last stop matters.' };
  }
  return null;
}

export function applyResult(s, action, result, error) {
  if (action.tool === 'geocode') {
    s.queries[action.as].shift();
    s.mapDown = Boolean(error);
    if (result && action.as === 'centre' && !sameName(s.input.centre, result.name)) result = { ...result, precision: 'area' };
    if (result && (!s[action.as] || result.precision === 'exact')) s[action.as] = result;
    // Once the area is known, queries without the building's name cannot tell us more.
    if (action.as === 'centre' && s.centre) {
      const name = s.input.centre.split(',')[0].trim();
      s.queries.centre = s.queries.centre.filter((q) => q.startsWith(name));
    }
    return;
  }
  if (action.as === 'check') { judgePin(s, error ? null : result); return; }
  s.tried[action.as] = true;
  if (action.as === 'route' && error) {
    const km = distanceKm(s.start, s.centre) * 1.4;
    s.route = { km, driveMin: (km / (km < 40 ? 25 : 45)) * 60, estimated: true };
    return;
  }
  if (!error) s[action.as] = result;
}

// Is this map result really the named building, or just something else in the same area?
export function sameName(address, found) {
  const words = (t) => t.toLowerCase().normalize('NFKC').replace(/['’.]/g, '').split(/[^\p{L}\p{M}\p{N}]+/u).filter((w) => w.length > 2 && !/^(the|and|for)$/.test(w));
  const [name, ...rest] = address.split(',');
  const want = words(name), have = words(found);
  if (!want.length) return false;
  // "No 1" and "No 2" are different schools, and so are two with the same name in different cities.
  const digits = (t) => t.match(/\d+/g) ?? [];
  if (digits(name).some((d) => !digits(found.split(',')[0]).includes(d))) return false;
  const area = words(rest.join(' ').replace(/\d/g, ''));
  if (area.length && !area.some((w) => have.includes(w))) return false;
  const hits = want.filter((w) => have.some((h) => h === w || (w.length > 5 && h.slice(0, 5) === w.slice(0, 5)))).length;
  return hits / want.length >= 0.7;
}

// Compare the pin with a second map and the PIN code area. Switch, confirm, or ask the student.
const SAME_SPOT = 2, SAME_PIN_AREA = 8; // km
export function judgePin(s, found) {
  let other = found?.other ?? null;
  if (other && !sameName(s.input.centre, other.name)) other = { ...other, precision: 'area' };
  const pin = found?.pin ?? null, main = s.centre;
  const onPin = (p) => distanceKm(p, pin) <= SAME_PIN_AREA;
  const candidates = [{ ...main, source: 'OpenStreetMap search' }];
  if (other) candidates.push({ ...other, source: 'Photon search', km: distanceKm(main, other) });
  const pinKm = pin ? distanceKm(main, pin) : null;
  let status;
  if (pin && !onPin(main) && other?.precision === 'exact' && onPin(other)) { s.centre = { ...other }; status = 'switched'; }
  else if (pin && !onPin(main)) status = 'conflict';
  else if (main.precision === 'area' && other?.precision === 'exact' && (pin ? onPin(other) : distanceKm(main, other) <= SAME_PIN_AREA)) { s.centre = { ...other }; status = 'refined'; }
  else if (main.precision === 'area') status = 'area';
  else if (other?.precision === 'exact' && distanceKm(main, other) <= SAME_SPOT) status = 'agree';
  else if (other?.precision === 'exact') status = 'conflict';
  else status = pin ? 'pin' : 'unchecked';
  s.check = { status, candidates, pinKm };
}

export function distanceKm(a, b) {
  const r = Math.PI / 180;
  const h = Math.sin((b.lat - a.lat) * r / 2) ** 2
    + Math.cos(a.lat * r) * Math.cos(b.lat * r) * Math.sin((b.lon - a.lon) * r / 2) ** 2;
  return 12742 * Math.asin(Math.sqrt(h));
}

// Keep asking "what next?" until nothing left to learn could change the plan.
export async function gather(s, tools, onStep = () => {}) {
  for (let n = 1; n <= 20; n++) {
    const action = nextAction(s);
    if (!action) break;
    onStep({ n, ...action, status: 'running' });
    try {
      const result = await tools[action.tool](action.args);
      applyResult(s, action, result);
      onStep({ n, ...action, status: result ? 'done' : 'empty', result });
    } catch (error) {
      applyResult(s, action, null, error);
      onStep({ n, ...action, status: 'failed', error: error.message });
    }
  }
}

export async function runAgent(input, tools, { now = Date.now(), onStep = () => {} } = {}) {
  const s = newState(input, now);
  await gather(s, tools, onStep);
  if (!s.start || !s.centre) {
    if (s.mapDown) throw new Error('The map search services are not answering. Wait a minute and try again.');
    const which = s.start ? 'exam centre' : 'starting place';
    throw new Error(`I could not find your ${which} on the map. Try a nearby landmark, area or PIN code.`);
  }
  return { state: s, plan: decide(s) };
}

export function buffersFor(s, travel, withWeather = true) {
  const list = [
    { label: 'Everyday delays', min: Math.max(15, round5(travel * 0.2)), why: 'One fifth of the trip, never under 15 minutes.', source: 'assumption' },
    { label: 'Finding the gate', min: 10, why: 'Walking from the drop point and joining the queue.', source: 'assumption' },
  ];
  const w = withWeather ? s.weather : null;
  if (w?.rainProb >= 50) list.push({ label: 'Rain likely', min: Math.max(15, round5(travel * 0.2)), why: `${w.rainProb}% chance before the gate closes.`, source: 'data' });
  if (w?.minVisibility != null && w.minVisibility < 1000) {
    list.push({ label: 'Fog likely', min: Math.max(20, round5(travel * 0.25)), why: `Visibility may drop to about ${Math.round(w.minVisibility / 100) * 100} m.`, source: 'data' });
  }
  if (s.check?.status === 'conflict') list.push({ label: 'Location in doubt', min: 30, why: 'My sources disagree about where the centre is.', source: 'data' });
  else if (s.centre.precision === 'area') list.push({ label: 'Centre not pinpointed', min: 20, why: 'I found the area but not the building. Confirm the location before exam day.', source: 'data' });
  if (s.route.estimated) list.push({ label: 'Route service was down', min: 20, why: 'Travel time comes from straight-line distance.', source: 'assumption' });
  if (s.extra) list.push({ label: 'AI safety review', min: s.extra, why: s.extraWhy, source: 'AI' });
  return list;
}

const LOCAL_TRIP = 30, LOCAL_CAB = 20; // minutes from a stay within 3 km
const SLEEP = 6 * 60; // arriving later than this before the morning start is not a normal night

export function decide(s) {
  const travel = s.input.travelMin || estimateTravel(s.route, s.input.mode);
  // A fast train says nothing about how long the same trip takes by road.
  const carTravel = s.input.mode === 'car' ? travel : estimateTravel(s.route, 'car');
  const sum = (list) => list.reduce((a, b) => a + b.min, 0);
  const buffers = buffersFor(s, travel);
  const buffer = sum(buffers);
  const arriveBy = Math.min(s.report ?? s.gate - 60 * MIN, s.gate - 30 * MIN);
  const morningLeave = arriveBy - (travel + buffer) * MIN;

  const reasons = [];
  if (istDate(morningLeave) < s.input.date || istMinutes(morningLeave) < EARLIEST_LEAVE) reasons.push(`Going that same morning would mean leaving at ${istTime(morningLeave)}${istDate(morningLeave) < s.input.date ? ' the evening before' : ''}.`);
  if (travel > LONGEST_MORNING) reasons.push(`The trip takes about ${duration(travel)}, too long for one morning with no second chance.`);
  const base = { travel, carTravel, buffers, buffer, arriveBy, gate: s.gate, morningLeave, lastLeave: s.gate - (travel + 10) * MIN };

  // The forecast is for exam morning, so it belongs to the short morning leg, not to the day before.
  const dayBefore = buffersFor(s, travel, false);
  const localBuffers = buffersFor(s, LOCAL_TRIP);
  const localLeave = arriveBy - (LOCAL_TRIP + sum(localBuffers)) * MIN;
  const reach = (travel + sum(dayBefore)) * MIN;
  if (reasons.length && s.now + reach <= localLeave - SLEEP * MIN) {
    const ideal = Math.min(at(istDate(s.gate - DAY), '19:00'), localLeave - SLEEP * MIN) - reach;
    const leave = Math.max(ideal, s.now);
    return {
      ...base, buffers: dayBefore, buffer: sum(dayBefore), localBuffers, mode: 'night_before', leave, eta: leave + travel * MIN,
      reachStay: leave + reach, localLeave, status: 'ok', reasons, lateStart: ideal < s.now,
    };
  }
  const leave = Math.max(morningLeave, s.now);
  const eta = leave + travel * MIN;
  const lost = Math.round((leave - morningLeave) / MIN);
  let status = verdict(eta, arriveBy, s.gate);
  if (status === 'ok' && lost > buffer / 2) status = 'tight';
  return {
    ...base, mode: 'same_day', leave, eta, status, lateStart: lost > 0,
    reasons: [
      reasons.length ? 'There is no longer time to travel the day before.' : `The trip takes about ${duration(travel)}, and I planned ${duration(buffer)} of spare time on top.`,
      lost > 0 && `You are ${duration(lost)} past the time I would have picked, so ${lost >= buffer ? 'none of that spare time is left' : `only ${duration(buffer - lost)} of it is left`}.`,
    ].filter(Boolean),
  };
}

// Add the reviewer's minutes, but only if the student ends up leaving earlier. Returns null when it would not help.
export function withExtra(s, plan, minutes, why) {
  const old = [s.extra, s.extraWhy];
  Object.assign(s, { extra: minutes, extraWhy: why });
  const next = decide(s);
  if (next.leave < plan.leave) return next;
  [s.extra, s.extraWhy] = old;
  return null;
}

export const verdict = (eta, arriveBy, gate) => (eta > gate - 5 * MIN ? 'miss' : eta > arriveBy ? 'tight' : 'ok');
export function duration(min) {
  const h = Math.floor(min / 60), m = Math.round(min % 60);
  return [h && `${h} h`, (m || !h) && `${m} min`].filter(Boolean).join(' ');
}

export function timeline(s, plan) {
  const items = [];
  const add = (t, title, detail = '', kind = '') => items.push({ t, title, detail, kind });
  if (plan.mode === 'night_before') {
    if (plan.leave - 60 * MIN > s.now) add(plan.leave - 60 * MIN, 'Pack and check documents');
    add(plan.leave, plan.lateStart ? 'Leave as soon as you can' : 'Leave for the exam city', `About ${duration(plan.travel)} on the way`, 'leave');
    add(plan.reachStay, 'Be at your stay by now', 'Walk or ride to the centre once this evening if you can');
    add(plan.localLeave - 75 * MIN, 'Wake up');
    add(plan.localLeave, 'Leave your stay', `Allows ${duration((plan.arriveBy - plan.localLeave) / MIN)}, from a stay within 3 km`, 'leave');
  } else {
    const wake = plan.leave - 75 * MIN;
    if (wake > s.now) add(wake, 'Wake up');
    add(plan.leave, plan.lateStart ? 'Leave now' : 'Leave home', `About ${duration(plan.travel)} on the way`, 'leave');
    if (plan.travel >= 30) add(plan.leave + plan.travel * MIN / 2, 'Halfway check', 'Not halfway yet? Tell the agent below.');
  }
  add(plan.arriveBy, s.report && plan.arriveBy === s.report ? 'Reporting time' : 'Be at the centre', plan.mode === 'same_day' ? `${duration(Math.max(0, (plan.arriveBy - plan.eta) / MIN))} spare if nothing goes wrong` : '');
  add(s.gate, 'Gate closes', '', 'gate');
  return items.sort((a, b) => a.t - b.t);
}

/* ---------- When something goes wrong ---------- */

const FINE = /\b(not|isn'?t) (late|delayed|stuck)\b|\bno (traffic|delay|jam|problem)|(didn'?t|did not) forget|nahi bh(oo|u)l|\b(is|are|am|i'?m|running|still) on time\b|\ball good\b/gi;
// Words that may stay behind after the good news is taken out. Anything else means there is more to the message.
const FILLER = /\b(the|my|our|a|bus|train|metro|cab|car|auto|i|we|it|is|am|are|and|so|far|now|still|yet|today|here|there|everything|anything|good|ok|okay|yes|all|also|very|moving|going)\b|[\s.,!]+/gi;
const KIND = [
  ['lost', /\b(i am|i'?m|we are|got) lost\b|lost my way|wrong (exam )?(cent(re|er)|place|school|college|address|location)|(can'?t|cannot|can not|unable to|not able to) find (the |my )?(exam )?(cent(re|er)|school|college|gate|venue)|galat (cent|jagah|school|college)|ra(a)?sta bh(oo|u)l|रास्ता भूल|गलत (सेंटर|जगह|स्कूल|कॉलेज)/i],
  ['missed', /\bmiss(ed)? (my |the |our )?(train|bus|flight|metro|cab|local)|\b(train|bus|metro|local|gaa?di) (chh?(oo|u)t|nikal)|(ट्रेन|बस|गाड़ी|मेट्रो).{0,4}(छूट|निकल)/i],
  ['forgot', /forg[eo]t|\blost my\b|bhool|bhul|kho g|left (my|the) .*(home|behind)|re?h ga?y|(can'?t|cannot) find my|भूल|खो ग|विसर|रह ग/i],
  ['delay', /\b(auto|cab|taxi|bus|rickshaw|ola|uber|train)\b.{0,12}\b(nahi|nhi|not)\b.{0,3}(mil|com|aa|avail|arriv)/i],
  ['forgot', /(nahi|nhi) mil|नहीं मिल/i],
  ['not_left', /overslept|woke up|not left|haven'?t left|still (at )?home|abhi ghar|der se utha|घर पर|नींद/i],
  ['breakdown', /br(oke|eak|eaking|oken) ?-?down|\bbroke\b|puncture|flat tyre|kharab|accident|cancel|खराब|पंचर|रद्द|दुर्घटना/i],
  ['delay', /\bon time\b|\blate\b|\bdelay|\bstuck\b|\bjam\b|traffic|\bslow|\bder (ho|se)|lag (raha|rahe|jayega)|लेट|देर|जाम|ट्रैफिक/i],
];
const ON_ROAD = /traffic|\bjam\b|stuck|\broad\b|\brain|flood|ट्रैफिक|जाम|बारिश/i;
const ITEM = [
  ['id', /aadha?ar|\bid\b|id card|id proof|\bpan\b|passport|licen[cs]e|आधार|पहचान/i],
  ['photo', /photo|फोटो/i],
  ['printout', /admit|hall ticket|print|undertaking|declaration|प्रवेश|एडमिट/i],
  ['pen', /\bpen\b|pencil|पेन/i],
];

const NUMBER = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12, fifteen: 15, twenty: 20, thirty: 30, forty: 40, fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90, thirteen: 13, fourteen: 14, sixteen: 16, seventeen: 17, eighteen: 18, nineteen: 19,
  ek: 1, do: 2, teen: 3, char: 4, chaar: 4, paanch: 5, panch: 5, chhe: 6, che: 6, saat: 7, aath: 8, nau: 9, das: 10, dus: 10, pandrah: 15, bees: 20, tees: 30, chalis: 40, chaalis: 40, pachas: 50, pachaas: 50,
  एक: 1, दो: 2, तीन: 3, चार: 4, पांच: 5, पाँच: 5, छह: 6, सात: 7, आठ: 8, नौ: 9, दस: 10, पंद्रह: 15, बीस: 20, तीस: 30, चालीस: 40, पचास: 50 };
const HOUR = String.raw`(?:h(?:ou)?rs?(?![a-z])|h(?![a-z])|ghant|घंट)`, MINUTE = String.raw`(?:m(?:in(?:ute)?s?)?(?![a-z])|मिनट|मिनिट)`;

// Every duration in the text, in digits or words. The longest one wins, to stay on the safe side.
export function readMinutes(text) {
  const word = Object.keys(NUMBER).join('|');
  const t = text.toLowerCase().replace(/[०-९]/g, (d) => '०१२३४५६७८९'.indexOf(d)).replace(/घण्ट/g, 'घंट')
    .replace(new RegExp(String.raw`(?<![\p{L}\p{M}])(twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety)[ -](one|two|three|four|five|six|seven|eight|nine)(?![a-z])`, 'gu'), (_, a, b) => NUMBER[a] + NUMBER[b])
    .replace(new RegExp(String.raw`(?<![\p{L}\p{M}])(${word})(?=\s*(?:and (?:a )?half|${HOUR}|${MINUTE}))`, 'gu'), (w) => NUMBER[w])
    .replace(/\ban? hour and a half/g, '1.5 hour').replace(/(\d+) (?:hours? )?and (?:a )?half/g, '$1.5').replace(/\bcouple of(?= h)/g, '2').replace(/\ban? (hour|minute) or two/g, '2 $1')
    .replace(/\b(?:half an? hour|half hour|aadh[ae] ghant\w*)|आध[ाे] घंट[ाे]/g, '30 min')
    .replace(new RegExp(String.raw`(?:sa+d?dh?e|साढ़े|साढ़े)\s*(\d+)`, 'g'), '$1.5').replace(/(?:dedh|डेढ़|डेढ़)/g, '1.5').replace(/(?:dhai|ढाई)/g, '2.5')
    .replace(/\ban? (?=hour)/g, '1 ');
  if (/hundred|\bsau\b|सौ/.test(t)) return null; // not worth guessing
  const found = [];
  const each = (re, f) => { for (const m of t.matchAll(new RegExp(re, 'gu'))) found.push(f(m)); };
  each(String.raw`(\d+):(\d{2})\s*${HOUR}`, (m) => m[1] * 60 + Number(m[2]));
  each(String.raw`(?<![\d:.])(\d+(?:\.\d+)?)\s*${HOUR}[\p{L}\p{M}]*\s*(?:and\s*)?(?:(\d+)(?!\.|:)\s*(?:${MINUTE})?)?`, (m) => m[1] * 60 + Number(m[2] ?? 0));
  each(String.raw`(\d+)\s*${MINUTE}`, (m) => Number(m[1]));
  each(String.raw`(?<![\d:.])(\d{1,3})\s*late\b|\blate (?:by )?(\d{1,3})(?![\d:.])(?!\s*(?:${HOUR}|${MINUTE}))`, (m) => Number(m[1] ?? m[2]));
  return found.length ? Math.round(Math.max(...found)) || null : null;
}

export function readDisruption(text) {
  // Take out the "not late", "didn't forget" parts first: whatever is left may still be a problem.
  const rest = text.replace(FINE, ' ');
  const match = KIND.find(([kind, re]) => re.test(rest) && !(kind === 'forgot' && /(nahi|nhi) mil|नहीं मिल/i.test(rest) && !ITEM.some(([, item]) => item.test(rest))));
  if (!match) return rest !== text && !rest.replace(FILLER, '') ? { kind: 'fine', minutes: null, item: null } : null;
  const [kind] = match, minutes = readMinutes(rest);
  // An amount is mentioned but not understood: ask, never guess.
  const unclear = minutes == null && /[\d०-९]|hour|\bhrs?\b|minute|\bmins?\b|ghant|घंट|घण्ट|मिनट|मिनिट/i.test(rest.replace(/\b(no|number|gate|platform|nh)[ -]?\d+/gi, ''));
  const also = kind === 'forgot' && minutes == null && KIND.some(([k, re]) => ['breakdown', 'missed', 'delay'].includes(k) && re.test(rest));
  return { kind, minutes, unclear, also, road: ON_ROAD.test(rest), item: kind === 'forgot' ? ITEM.find(([, re]) => re.test(rest))?.[0] ?? 'item' : null };
}

export const ITEM_LABEL = { id: 'original photo ID', photo: 'photograph', printout: 'printout', pen: 'pen', item: 'item' };
const REPLACEABLE = ['photo', 'printout', 'pen'];

/* The journey is tracked on its own, so lateness is never mistaken for distance:
   done = share of the road covered at `asOf`; waitV = standstill tied to the vehicle; waitR = standstill on the road itself;
   ret = travel back home before starting again;
   tail = time needed at the far end. All in minutes except the two clock times. */
const newTrip = (leg, start, base, carBase, vehicle) => ({ leg, start, asOf: start, done: 0, base, carBase, vehicle, waitV: 0, waitR: 0, ret: 0, tail: 0 });

export function moveTrip(trip, now) {
  if (now <= trip.asOf) return { ...trip };
  let gone = (now - trip.asOf) / MIN;
  const spend = (amount) => { const used = Math.min(amount, gone); gone -= used; return amount - used; };
  const waitV = spend(trip.waitV), waitR = spend(trip.waitR), ret = spend(trip.ret), toGo = spend((1 - trip.done) * trip.base), tail = spend(trip.tail);
  return { ...trip, asOf: now, waitV, waitR, ret, tail, done: 1 - toGo / trip.base };
}
export const tripEta = (t) => t.asOf + (t.waitV + t.waitR + t.ret + (1 - t.done) * t.base + t.tail) * MIN;

const FIND_CAB = 15, BUY = 20;

// Compare the ways out, pick one, and explain it. `event` comes from readDisruption or the AI reader.
export async function replan(s, plan, event, now, tools, onStep = () => {}) {
  now = Math.max(now, plan.lastEvent ?? 0);
  let trip = moveTrip(plan.trip ?? newTrip('main', plan.leave, plan.travel, plan.carTravel, s.input.mode), now);
  if (plan.mode === 'night_before' && trip.leg === 'main' && now >= tripEta(trip) && trip.done >= 1) {
    trip = moveTrip(newTrip('local', plan.localLeave, LOCAL_TRIP, LOCAL_CAB, 'car'), now);
  }
  const overnight = plan.mode === 'night_before' && trip.leg === 'main';
  const left = now > trip.start;
  const judge = (eta) => {
    const v = verdict(eta, plan.arriveBy - 10 * MIN, s.gate); // under 10 minutes spare is not "time in hand"
    return overnight && v === 'ok' && eta > plan.localLeave - SLEEP * MIN ? 'tight' : v;
  };
  const options = [];
  // `itemEta` is when a forgotten item reaches the gate with someone else. The student needs both.
  const opt = (id, title, next, detail, { needs = '', itemEta = plan.itemEta ?? 0, unsure = Boolean(next.unsure) } = {}) => {
    const eta = Math.max(tripEta(next), itemEta), status = judge(eta);
    options.push({ id, title, eta, trip: next, itemEta, detail, needs, unsure, status: unsure && status === 'ok' ? 'tight' : status });
  };
  const cab = (t) => ({ ...t, base: t.carBase, vehicle: 'car', waitV: FIND_CAB });
  let pick = (list) => list.find((o) => o.status === 'ok') || [...list].sort((a, b) => a.eta - b.eta)[0];

  if (event.kind === 'forgot') {
    if (event.minutes) trip = { ...trip, waitR: trip.waitR + event.minutes };
    const name = ITEM_LABEL[event.item] ?? 'item';
    const home = trip.ret + trip.done * trip.base + (trip.leg === 'local' ? plan.travel : 0); // minutes back home
    if (trip.leg === 'main' && !left) opt('pack', `Pack the ${name} before you leave`, trip, 'You are still at your starting place.');
    else {
      if (trip.leg === 'local') {
        opt('stay', left ? `If the ${name} is at your stay, go back there for it` : `If the ${name} is at your stay, pack it now`,
          left ? { ...trip, done: 0, ret: trip.ret + trip.done * trip.base } : trip, 'If it is at home, look at the other options.');
      }
      if (REPLACEABLE.includes(event.item)) {
        const action = { tool: 'places', args: { place: s.centre, kind: 'stationery' }, why: `A ${name} can be replaced, so I am looking for shops near the centre.` };
        onStep({ ...action, status: 'running' });
        let shops = null;
        try { shops = await tools.places(action.args); onStep({ ...action, status: 'done', result: shops }); }
        catch (e) { onStep({ ...action, status: 'failed', error: e.message }); }
        const first = shops?.[0];
        opt('replace', `Carry on and get a new ${name} near the centre`, { ...trip, tail: trip.tail + BUY, unsure: trip.unsure || !shops?.length },
          first ? `Closest on the map: ${first.name}, ${first.metres} m from the centre. It may not be open yet.` : 'I found no shop on the map there, so this is a gamble. Ask at any shop on the way.');
      }
      opt('back', 'Go back home for it', { ...trip, leg: 'main', unsure: false, start: now, asOf: now, done: 0, base: trip.leg === 'main' ? trip.base : plan.travel, carBase: plan.carTravel, ret: home },
        `About ${duration(home)} back, then the whole trip again.`);
      const helper = now + (10 + plan.carTravel) * MIN;
      opt('bring', 'Keep going and have someone bring it', trip, `Call home now. By road it would reach the centre around ${istTime(helper)}, if they leave within 10 minutes.`, { needs: 'Depends on another person', itemEta: Math.max(helper, plan.itemEta ?? 0) });
    }
    const base = pick;
    // Prefer what the student controls: going back beats waiting for a helper while it leaves half an hour at the gate.
    pick = (list) => list.find((o) => o.id !== 'bring' && o.status === 'ok') 
      || (!overnight && list.filter((o) => ['back', 'replace'].includes(o.id) && !o.unsure && o.eta <= s.gate - 30 * MIN).sort((a, b) => a.eta - b.eta)[0]) || base(list);
  } else if (event.kind === 'breakdown' || event.kind === 'missed') {
    const missed = event.kind === 'missed', wait = event.minutes ?? (missed ? 60 : 45);
    opt('switch', missed ? 'Take a cab or auto instead' : 'Leave the vehicle and take a cab or auto', cab(trip), 'Allows 15 minutes to find one.');
    opt('wait', missed ? 'Wait for the next one' : 'Wait for it to be fixed or replaced', { ...trip, waitV: trip.waitV + wait }, event.minutes ? '' : `Assumes ${wait} minutes, which is a guess.`);
  } else if (event.kind === 'not_left') {
    const start = Math.max(now + (event.minutes ?? 10) * MIN, left ? 0 : trip.start);
    const fresh = { ...trip, start, asOf: start, done: 0, ret: 0 };
    opt('continue', `Leave by ${istTime(start)}, same way as planned`, fresh, 'Do not wait for anything that can be skipped.');
    if (trip.vehicle !== 'car') opt('switch', 'Leave by cab or auto', { ...cab(fresh), asOf: start }, 'Allows 15 minutes to find one.');
  } else {
    const lost = event.kind === 'lost', minutes = event.minutes ?? (lost ? 30 : 20);
    const road = lost || event.road || trip.vehicle !== 'public';
    const slow = { ...trip, [road ? 'waitR' : 'waitV']: trip[road ? 'waitR' : 'waitV'] + minutes };
    opt('continue', lost ? 'Stop, confirm the address by phone, then go' : 'Stay on your current route', slow,
      event.minutes == null ? `You gave no number, so I assumed ${duration(minutes)}.` : 'No change needed on your side.');
    if (trip.vehicle === 'public') opt('switch', 'Change to a cab or auto', cab(slow), road ? 'Allows 15 minutes to find one. It would sit in the same traffic.' : 'Allows 15 minutes to find one.');
  }

  const chosen = pick(options);
  const next = { ...plan, trip: chosen.trip, itemEta: chosen.itemEta, eta: chosen.eta, status: chosen.status, lastEvent: now, replanned: true };
  return { event, options, chosen, plan: next, overnight, spare: Math.round((s.gate - chosen.eta) / MIN) };
}

/* ---------- Admit card text, read on the device ---------- */

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const TIME = String.raw`(\d{1,2})[:.](\d{2})\s*(a\.?m\.?|p\.?m\.?)?`;

function readDate(line) {
  const iso = line.match(/\b(\d{4})-(\d{1,2})-(\d{1,2})\b/);
  const dmy = line.match(/\b(\d{1,2})(?:st|nd|rd|th)?[-/. ]+(\d{1,2}|[a-z]{3,9})[-/., ]+(\d{4})\b/i);
  const mdy = line.match(/\b([a-z]{3,9})\.? (\d{1,2})(?:st|nd|rd|th)?,? (\d{4})\b/i);
  const [y, m, d] = iso ? iso.slice(1) : dmy ? [dmy[3], dmy[2], dmy[1]] : mdy ? [mdy[3], mdy[1], mdy[2]] : [];
  if (!y) return null;
  const month = /\d/.test(m) ? Number(m) : MONTHS.indexOf(m.slice(0, 3).toLowerCase()) + 1;
  const out = `${y}-${String(month).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
  const check = new Date(`${out}T00:00:00Z`);
  return !Number.isNaN(+check) && check.toISOString().startsWith(out) ? out : null; // rejects 31 February
}

// Leaves a field out rather than guess it: a wrong date or time here is worse than an empty box.
export function readAdmitCard(text) {
  const out = {};
  const time = (label) => {
    const all = [...text.matchAll(new RegExp(`(?:${label})[^\\d\\n]{0,40}\\n?[ \\t]*${TIME}`, 'gi'))].map((m) => {
      let h = Number(m[1]) % 24;
      if (!m[3] && h >= 1 && h <= 6) return undefined; // "01:30" could be day or night
      if (/^p/i.test(m[3] ?? '') && h < 12) h += 12;
      if (/^a/i.test(m[3] ?? '') && h === 12) h = 0;
      return `${String(h).padStart(2, '0')}:${m[2]}`;
    });
    return new Set(all).size === 1 ? all[0] : undefined; // two shifts on one card: let the student choose
  };
  out.gate = time('gate clos\\w*|closing (?:time )?of (?:the )?gate|entry clos\\w*|last entry|no entry after');
  out.report = time('reporting|entry time|report (?:at|by)');

  const lines = text.split('\n');
  let best = 0;
  lines.forEach((line, i) => {
    const strong = /date of (the )?(exam|test)|(exam\w*|test) ?(date|day)/i.test(line);
    const score = strong ? 3 : /birth|\bdob\b|download|issue|appl|correction|last date|generat|upload|print/i.test(line) ? 0 : /shift/i.test(line) ? 2 : /\bdate\b/i.test(line) ? 1 : 0;
    const date = score && (readDate(line) ?? readDate(lines[i + 1] ?? ''));
    if (date && score > best) { best = score; out.date = date; }
  });
  const centre = /^[ \t]*(?:(?:name|address) (?:and address )?of )?(?:the )?(?:(?:exam\w*|test) )?(?:centre|center|venue)(?: name)?(?: (?:and|&) address| address)?[ \t]*[:\-][ \t]*\n?([^\n]+(?:\n(?![^\n:]{2,30}:)[^\n]+){0,2})/gim;
  for (const m of text.matchAll(centre)) {
    if (new RegExp(`^\\s*${TIME}\\s*$`, 'i').test(m[1].split('\n')[0]) || !/[a-z]{3}/i.test(m[1])) continue;
    const keep = [];
    for (const line of m[1].split('\n').map((l) => l.trim()).filter(Boolean)) {
      if (/\d{10}|@|\b(candidate|name|roll|phone|mobile|father|mother|sign\w*|photo\w*)\b/i.test(line)) break;
      // Without a comma, a number or an address word, the next line may be somebody's name.
      if (keep.length && !keep.at(-1).endsWith(',') && !/[\d,]|road|street|marg|nagar|sector|colony|dist|near|opp|campus|city/i.test(line)) break;
      keep.push(line);
      if (pinOf(line)) break; // the PIN code ends an address
    }
    if (!keep.length) continue;
    out.centre = keep.join(', ').replace(/,\s*,/g, ',').replace(/,\s*$/, '');
    break;
  }
  return Object.fromEntries(Object.entries(out).filter(([, v]) => v));
}
