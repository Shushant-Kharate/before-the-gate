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
  return round5(route.driveMin * (route.km < 40 ? m.city : m.far) + m.fixed);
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
    tried: {}, notes: [], extra: 0,
    queries: { start: addressQueries(input.start), centre: input.centreFixed ? [] : addressQueries(input.centre) },
    ...(input.centreFixed && { centre: { ...input.centreFixed, precision: 'exact' }, check: { status: 'chosen', candidates: [] } }),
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
  const want = words(address.split(',')[0]), have = words(found);
  if (!want.length) return false;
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
  else if (pin) status = 'pin';
  else status = other?.precision === 'exact' ? 'conflict' : 'unchecked';
  s.check = { status, candidates, pinKm };
}

export function distanceKm(a, b) {
  const r = Math.PI / 180;
  const h = Math.sin((b.lat - a.lat) * r / 2) ** 2
    + Math.cos(a.lat * r) * Math.cos(b.lat * r) * Math.sin((b.lon - a.lon) * r / 2) ** 2;
  return 12742 * Math.asin(Math.sqrt(h));
}

export async function runAgent(input, tools, { now = Date.now(), onStep = () => {} } = {}) {
  const s = newState(input, now);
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
  if (!s.start || !s.centre) {
    const which = s.start ? 'exam centre' : 'starting place';
    throw new Error(`I could not find your ${which} on the map. Try a nearby landmark, area or PIN code.`);
  }
  return { state: s, plan: decide(s) };
}

export function buffersFor(s, travel) {
  const list = [
    { label: 'Everyday delays', min: Math.max(15, round5(travel * 0.2)), why: 'One fifth of the trip, never under 15 minutes.', source: 'assumption' },
    { label: 'Finding the gate', min: 10, why: 'Walking from the drop point and joining the queue.', source: 'assumption' },
  ];
  const w = s.weather;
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

export function decide(s) {
  const travel = s.input.travelMin || estimateTravel(s.route, s.input.mode);
  const carTravel = Math.min(travel, estimateTravel(s.route, 'car'));
  const buffers = buffersFor(s, travel);
  const buffer = buffers.reduce((a, b) => a + b.min, 0);
  const arriveBy = Math.min(s.report ?? s.gate - 60 * MIN, s.gate - 30 * MIN);
  const morningLeave = arriveBy - (travel + buffer) * MIN;

  const reasons = [];
  if (istDate(morningLeave) < s.input.date || istMinutes(morningLeave) < EARLIEST_LEAVE) reasons.push(`You would have to leave at ${istTime(morningLeave)}${istDate(morningLeave) < s.input.date ? ' the day before' : ''}.`);
  if (travel > LONGEST_MORNING) reasons.push(`The trip takes about ${duration(travel)}, too long for one morning with no second chance.`);
  const base = { travel, carTravel, buffers, buffer, arriveBy, gate: s.gate, morningLeave, lastLeave: s.gate - (travel + 10) * MIN };

  const settle = arriveBy - (1440 - 60) * MIN; // be there about a day before, less an hour
  const eveningTarget = Math.min(at(istDate(s.gate - DAY), '19:00'), settle + 12 * 60 * MIN);
  if (reasons.length && s.now + travel * MIN < s.gate - 8 * 60 * MIN) {
    const ideal = eveningTarget - (travel + buffer) * MIN;
    const leave = Math.max(ideal, s.now);
    return {
      ...base, mode: 'night_before', leave, eta: leave + travel * MIN, reachStay: leave + (travel + buffer) * MIN,
      localLeave: arriveBy - 45 * MIN, status: 'ok', reasons, lateStart: ideal < s.now,
    };
  }
  const leave = Math.max(morningLeave, s.now);
  const eta = leave + travel * MIN;
  return {
    ...base, mode: 'same_day', leave, eta, status: verdict(eta, arriveBy, s.gate), lateStart: morningLeave < s.now,
    reasons: reasons.length ? ['There is no longer time to travel the day before.']
      : [`The trip and its buffers fit into the morning: about ${duration(travel)} on the road plus ${duration(buffer)} spare.`],
  };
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
    add(plan.localLeave, 'Leave your stay', 'Book a stay within 3 km so this leg is short', 'leave');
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

const KIND = [
  ['forgot', /forg[eo]t|forgotten|\blost\b|bhool|bhul|kho g|left (my|the) .*(home|behind)|भूल|खो ग|विसर/i],
  ['not_left', /overslept|woke up|not left|haven'?t left|still (at )?home|abhi ghar|der se utha|घर पर|नींद/i],
  ['breakdown', /br(oke|eak|eaking|oken) ?-?down|broke|puncture|flat tyre|kharab|accident|cancel|खराब|पंचर|रद्द|दुर्घटना/i],
  ['delay', /late|delay|stuck|jam\b|traffic|slow|der ho|lag (raha|rahe|jayega)|लेट|देर|जाम|ट्रैफिक/i],
];
const ITEM = [
  ['id', /aadha?ar|\bid\b|id card|id proof|\bpan\b|passport|licen[cs]e|आधार|पहचान/i],
  ['photo', /photo|फोटो/i],
  ['printout', /admit|hall ticket|print|undertaking|declaration|प्रवेश|एडमिट/i],
  ['pen', /\bpen\b|pencil|पेन/i],
];

export function readDisruption(text) {
  const kind = KIND.find(([, re]) => re.test(text))?.[0];
  if (!kind) return null;
  const n = text.match(/(\d+(?:\.\d+)?)\s*(h(?:ou)?rs?\b|h\b|ghant|घंट)/i);
  const m = text.match(/(\d+)\s*(m(?:in(?:ute)?s?)?\b|मिनट|मिनिट)/i);
  const minutes = Math.round((n ? Number(n[1]) * 60 : 0) + (m ? Number(m[1]) : 0)) || (/half an hour|aadha ghant|आधा घंट/i.test(text) ? 30 : null);
  return { kind, minutes, item: kind === 'forgot' ? ITEM.find(([, re]) => re.test(text))?.[0] ?? 'item' : null };
}

export const ITEM_LABEL = { id: 'original photo ID', photo: 'photograph', printout: 'printout', pen: 'pen', item: 'item' };
const REPLACEABLE = ['photo', 'printout', 'pen'];

// Compare the ways out, pick one, and explain it. `event` comes from readDisruption or the AI reader.
export async function replan(s, plan, event, now, tools, onStep = () => {}) {
  const overnight = plan.mode === 'night_before' && now < at(s.input.date, '03:00');
  const local = plan.mode === 'night_before' && !overnight;
  const travel = local ? 30 : plan.travel;
  const carTravel = local ? 20 : plan.carTravel;
  const legStart = local ? plan.localLeave : plan.leave;
  const legEta = local && !plan.replanned ? plan.localLeave + travel * MIN : plan.eta;
  const left = now >= legStart && event.kind !== 'not_left';
  const remaining = left ? Math.min(travel * 2, Math.max(0, (legEta - now) / MIN)) : travel;
  const carLeft = Math.min(remaining, carTravel * Math.min(1, remaining / travel));
  const behind = left ? Math.max(0, travel - remaining) : 0;
  const depart = left ? now : event.kind === 'not_left' ? now + 10 * MIN : Math.max(now, legStart);
  const options = [];
  const opt = (id, title, minutes, detail, needs = '') => options.push({ id, title, eta: depart + minutes * MIN, detail, needs });
  let assumed = '';

  if (event.kind === 'forgot') {
    const name = ITEM_LABEL[event.item] ?? 'item';
    if (!left) opt('pack', `Pack the ${name} before you leave`, travel, 'You are still at your starting place.');
    else {
      if (REPLACEABLE.includes(event.item)) {
        const action = { tool: 'places', args: { place: s.centre, kind: 'stationery' }, why: `A ${name} can be replaced, so I am looking for shops near the centre.` };
        onStep({ ...action, status: 'running' });
        let shops = null;
        try { shops = await tools.places(action.args); onStep({ ...action, status: 'done', result: shops }); }
        catch (e) { onStep({ ...action, status: 'failed', error: e.message }); }
        const first = shops?.[0];
        opt('replace', `Carry on and get a new ${name} near the centre`, remaining + 20,
          first ? `Closest on the map: ${first.name}, ${first.metres} m from the centre. Opening hours are not checked.` : 'I found no shop on the map there. Ask at any shop you pass on the way.');
      }
      opt('back', 'Go back for it', behind + travel, `About ${duration(behind)} back, then the whole trip again.`);
      opt('bring', 'Keep going and have someone bring it', remaining, `Call home now. They need to reach the gate before ${istTime(s.gate)}.`, 'Depends on another person');
    }
  } else if (event.kind === 'breakdown') {
    opt('switch', 'Leave the vehicle and take a cab or auto', carLeft + 15, 'Allows 15 minutes to find one.');
    opt('wait', 'Wait for it to be fixed or replaced', remaining + (event.minutes ?? 45), event.minutes ? '' : 'Assumes 45 minutes, which is a guess.');
  } else {
    const delay = event.kind === 'not_left' ? 0 : event.minutes ?? 20;
    if (event.kind === 'delay' && event.minutes == null) assumed = 'You gave no number, so I assumed 20 minutes.';
    opt('continue', event.kind === 'not_left' ? 'Leave within 10 minutes, same way as planned' : 'Stay on your current route', remaining + delay, assumed || 'No change needed on your side.');
    if (s.input.mode === 'public') opt('switch', 'Change to a cab or auto', carLeft + 15, 'Allows 15 minutes to find one.');
  }

  const deadline = overnight ? at(s.input.date, '03:00') : s.gate;
  const target = overnight ? plan.reachStay + 180 * MIN : plan.arriveBy;
  for (const o of options) o.status = verdict(o.eta, target, deadline);
  // First option that still makes it comfortably (they are listed by least effort). Otherwise the earliest arrival.
  const order = event.kind === 'forgot' && event.item === 'id' ? ['pack', 'back', 'bring'] : options.map((o) => o.id);
  const ranked = order.map((id) => options.find((o) => o.id === id)).filter(Boolean);
  // An original ID is worth going back for while that still leaves half an hour: it does not depend on anyone else.
  const fetchId = event.item === 'id' && ranked.find((o) => o.id === 'back' && o.eta <= s.gate - 30 * MIN);
  const chosen = fetchId || ranked.find((o) => o.status === 'ok')
    || (event.kind === 'forgot' && ranked.find((o) => o.status === 'tight'))
    || [...ranked].sort((a, b) => a.eta - b.eta)[0];
  const next = { ...plan, eta: chosen.eta, leave: left ? plan.leave : depart, status: chosen.status, replanned: true };
  if (local && !left) next.localLeave = depart;
  return { event, options: ranked, chosen, plan: next, overnight, spare: Math.round((s.gate - chosen.eta) / MIN) };
}

/* ---------- Admit card text, read on the device ---------- */

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const TIME = String.raw`(\d{1,2})[:.](\d{2})\s*(a\.?m\.?|p\.?m\.?)?`;

export function readAdmitCard(text) {
  const out = {};
  const time = (label) => {
    const m = text.match(new RegExp(`(?:${label})[^\\d\\n]{0,40}${TIME}`, 'i'));
    if (!m) return undefined;
    let h = Number(m[1]) % 24;
    if (/^p/i.test(m[3] ?? '') && h < 12) h += 12;
    if (/^a/i.test(m[3] ?? '') && h === 12) h = 0;
    return `${String(h).padStart(2, '0')}:${m[2]}`;
  };
  out.gate = time('gate clos\\w*|closing (?:time )?of (?:the )?gate|entry clos\\w*|last entry|no entry after');
  out.report = time('reporting|entry time|report (?:at|by)');
  const lines = text.split('\n').filter((l) => !/birth|\bdob\b|issue|print/i.test(l));
  const near = lines.find((l) => /date of (the )?exam|exam\w*\s*(day|date)/i.test(l)) ?? lines.find((l) => /date/i.test(l)) ?? lines.join('\n');
  const d = near.match(/\b(\d{1,2})[-/. ](\d{1,2}|[a-z]{3,9})[-/., ]+(\d{4})\b/i);
  if (d) {
    const month = /\d/.test(d[2]) ? Number(d[2]) : MONTHS.indexOf(d[2].slice(0, 3).toLowerCase()) + 1;
    if (month >= 1 && month <= 12) out.date = `${d[3]}-${String(month).padStart(2, '0')}-${d[1].padStart(2, '0')}`;
  }
  const c = text.match(/(?:(?:exam\w*|test) )?(?:centre|center|venue)(?: name)?(?: (?:and|&) address| address)?\s*[:\-]\s*([^\n]+(?:\n(?![^\n:]{2,30}:)[^\n]+){0,2})/i);
  if (c) out.centre = c[1].replace(/\s*\n\s*/g, ', ').replace(/,\s*,/g, ',').trim();
  return Object.fromEntries(Object.entries(out).filter(([, v]) => v));
}
