import { ITEM_LABEL, MIN, MODES, at, decide, duration, istDate, istTime, readAdmitCard, readDisruption, replan, runAgent, timeline } from './agent.js';
import { readWithModel, reviewPlan, tools } from './tools.js';

const $ = (id) => document.getElementById(id);
// Everything goes in as text nodes, so nothing from a map service or a model can inject HTML.
function h(tag, props = {}, ...kids) {
  const el = Object.assign(document.createElement(tag), props);
  el.append(...kids.flat().filter((k) => k != null && k !== false));
  return el;
}
const day = (t) => new Intl.DateTimeFormat('en-IN', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'Asia/Kolkata' }).format(t);
const show = (id, ...kids) => { $(id).replaceChildren(...kids.flat().filter(Boolean)); $(id).hidden = false; };
const omr = (on = true) => h('span', { className: `omr${on ? ' on' : ''}`, ariaHidden: 'true' });

let run = 0, state, plan, steps = [], map;

/* ---------- Form ---------- */

const inDays = (n) => istDate(Date.now() + n * 864e5);
const SAMPLES = {
  near: { start: 'Kurla West, Mumbai', centre: 'Veermata Jijabai Technological Institute, Matunga, Mumbai 400019', mode: 'public' },
  far: { start: 'Nashik Road, Nashik', centre: 'Veermata Jijabai Technological Institute, Matunga, Mumbai 400019', mode: 'public' },
  wrong: { start: 'Panaji, Goa', centre: "St Xavier's College, Mapusa, Goa 400001", mode: 'car' },
};
$('date').value = inDays(2);
$('date').min = inDays(0);

for (const b of document.querySelectorAll('[data-sample]')) {
  b.onclick = () => {
    const s = SAMPLES[b.dataset.sample];
    Object.assign($('start'), { value: s.start }); $('centre').value = s.centre; $('mode').value = s.mode;
    $('date').value = inDays(2); $('report').value = '07:30'; $('gate').value = '08:30'; $('known').value = '';
    start();
  };
}

$('read-card').onclick = () => {
  const found = readAdmitCard($('card').value);
  for (const [k, v] of Object.entries(found)) $(k).value = v;
  const missing = ['centre', 'date', 'gate'].filter((k) => !found[k]).map((k) => ({ centre: 'the centre address', date: 'the exam date', gate: 'the gate closing time' }[k]));
  $('card-msg').textContent = missing.length ? `Please fill in ${missing.join(' and ')} yourself. I could not find it.` : 'Filled. Please check each field against the card.';
};

$('form').onsubmit = (e) => { e.preventDefault(); start(); };

async function start(centreFixed) {
  const input = {
    start: $('start').value.trim(), centre: $('centre').value.trim(), date: $('date').value, gate: $('gate').value, report: $('report').value,
    mode: $('mode').value, exam: $('exam').value, travelMin: Number($('known').value) || null, centreFixed,
  };
  const problem = !input.centre || !input.start || !input.date || !input.gate ? 'Fill in the centre, starting place, date and gate closing time.'
    : at(input.date, input.gate) < Date.now() ? 'That gate closing time has already passed.'
      : input.report && input.report >= input.gate ? 'Reporting time should be before the gate closes.' : '';
  $('form-error').textContent = problem;
  if (problem) return;

  const mine = ++run;
  steps = []; plan = null;
  for (const id of ['board', 'pin', 'when', 'trouble', 'buffer', 'carry', 'take', 'empty']) $(id).hidden = true;
  $('log').hidden = false; $('steps').replaceChildren();
  $('go').disabled = true; $('go').textContent = 'Working on it';
  $('answer').scrollIntoView({ block: 'start', behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
  try {
    const result = await runAgent(input, tools, { onStep: (s) => mine === run && logStep(s) });
    if (mine !== run) return;
    ({ state, plan } = result);
    renderAll();
    if ($('ai').checked) review(mine);
  } catch (e) {
    if (mine === run) $('form-error').textContent = e.message;
  } finally {
    if (mine === run) { $('go').disabled = false; $('go').textContent = 'Plan my exam day'; }
  }
}

/* ---------- Agent log ---------- */

const TOOL = { geocode: 'Search the map', secondOpinion: 'Double-check the location', route: 'Measure the road', weather: 'Check the forecast', places: 'Look nearby', model: 'Ask the AI model' };
const CHECK_TEXT = {
  agree: 'Two map searches and the address agree.', switched: 'The first pin was wrong for this PIN code, so I moved to the second one.',
  refined: 'The first search only found the area. The second one found the building, so I am using that.', conflict: 'The sources disagree. I need you to check this.',
  pin: 'The pin is in the right PIN code area.', area: 'Nobody could find the building, only its area.', unchecked: 'I had nothing to compare it with.',
};
function found(s) {
  if (s.status === 'running') return 'Working…';
  if (s.status === 'failed') return `This service did not answer (${s.error}). ${s.tool === 'route' ? 'Using straight-line distance and a bigger buffer.' : 'Carrying on without it.'}`;
  if (s.status === 'empty') return s.tool === 'weather' ? 'No forecast for that morning yet.' : 'No match.';
  const r = s.result;
  if (s.text) return s.text;
  if (s.tool === 'geocode') return `Found ${r.name}.`;
  if (s.tool === 'secondOpinion') return [r.other && `Second search: ${r.other.name}.`, r.pin ? 'PIN code area found.' : 'No PIN code to compare.'].filter(Boolean).join(' ');
  if (s.tool === 'route') return `${r.km.toFixed(0)} km, ${duration(r.driveMin)} on empty roads.`;
  if (s.tool === 'weather') return [r.rainProb != null && `Rain chance ${r.rainProb}%`, r.minVisibility != null && `lowest visibility ${(r.minVisibility / 1000).toFixed(1)} km`, `${Math.round(r.minTemp)} to ${Math.round(r.maxTemp)} °C`].filter(Boolean).join(', ') + '.';
  if (s.tool === 'places') return r.length ? `Found ${r.length}: ${r.slice(0, 3).map((p) => `${p.name} (${p.metres} m)`).join(', ')}.` : 'Nothing on the map nearby.';
  return '';
}
function logStep(s) {
  const last = steps.at(-1);
  if (last?.status === 'running' && s.status !== 'running') Object.assign(last, s);
  else steps.push({ ...s });
  const cur = steps.at(-1);
  const detail = cur.args?.query ?? '';
  const li = h('li', { className: cur.status }, omr(cur.status === 'done'),
    h('div', {}, h('b', {}, `${TOOL[cur.tool]}${detail ? `: ${detail}` : ''}`), h('p', {}, cur.why), h('p', { className: 'found' }, found(cur))));
  const list = $('steps');
  if (list.children.length === steps.length) list.lastElementChild.replaceWith(li); else list.append(li);
}

/* ---------- Plan ---------- */

const STATUS = { ok: 'You have time in hand', tight: 'Tight: you would arrive after reporting time', miss: 'At this rate you would miss the gate' };

function renderAll() { renderBoard(); renderPin(); renderWhen(); renderTrouble(); renderBuffer(); renderCarry(); renderTake(); }

function renderBoard() {
  $('board').className = `board is-${plan.status}`;
  const now = plan.lateStart;
  show('board',
    h('p', { className: 'label' }, plan.mode === 'night_before' ? (now ? 'Leave now, the day before' : 'Leave the day before') : now ? 'Leave now' : 'Leave home at'),
    h('p', { className: 'time' }, istTime(plan.leave)),
    h('p', { className: 'status' }, `${day(plan.leave)}. ${STATUS[plan.status]}.`),
    h('p', { className: 'why' }, plan.reasons.join(' ')),
    plan.mode === 'same_day' && h('p', { className: 'why' }, plan.lastLeave > plan.leave
      ? `After ${istTime(plan.lastLeave)} you would probably not make it at all.` : 'Leave immediately and use the fastest transport you can get.'));
}

function renderPin() {
  const { check, centre } = state;
  const doubt = ['conflict', 'area', 'unchecked'].includes(check.status);
  const box = h('div', { className: doubt ? 'flag' : '' },
    h('h2', {}, check.status === 'chosen' ? 'Using the location you picked' : doubt ? 'Check this location before you trust the plan' : 'Location checked'),
    h('p', {}, check.status === 'conflict' && check.pinKm > 8
      ? `The address says one PIN code, but the place I found is about ${Math.round(check.pinKm)} km from it. One of the two is wrong. Compare with your admit card.`
      : CHECK_TEXT[check.status] ?? ''),
    h('p', { className: 'hint' }, centre.name));
  const others = check.candidates.filter((c) => c.lat !== centre.lat || c.lon !== centre.lon).filter((c) => c.km == null || c.km > 0.2);
  if (doubt && others.length) {
    box.append(h('div', { className: 'choices' }, others.map((c) => h('button', { type: 'button', onclick: () => start(c) }, `Use this one instead: ${c.name}`))));
  }
  const mapEl = h('div', { className: 'map' });
  show('pin', box, mapEl, h('p', { className: 'note' }, 'Both searches use OpenStreetMap data, so they can share a mistake. Call the centre or visit it once if you can.'));
  map?.remove();
  if (!window.L) { mapEl.remove(); return; }
  map = L.map(mapEl, { scrollWheelZoom: false });
  L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', { maxZoom: 19, attribution: '© OpenStreetMap' }).addTo(map);
  if (state.route.line) L.polyline(state.route.line, { color: '#c2255c', weight: 5 }).addTo(map);
  const dot = (p, label, fill) => L.circleMarker([p.lat, p.lon], { radius: 9, color: '#c2255c', weight: 3, fillColor: fill, fillOpacity: 1 }).bindTooltip(h('span', {}, label)).addTo(map);
  dot(state.start, 'Start', '#fff'); dot(centre, 'Exam centre', '#22252b');
  map.fitBounds(L.latLngBounds([[state.start.lat, state.start.lon], [centre.lat, centre.lon]]).pad(0.15));
}

function renderWhen() {
  let last = '';
  const items = timeline(state, plan).map((i) => {
    const d = day(i.t), li = h('li', { className: i.kind }, h('time', {}, istTime(i.t), d !== last && h('small', {}, d)), omr(i.kind !== ''), h('div', {}, h('b', {}, i.title), i.detail && h('p', {}, i.detail)));
    last = d;
    return li;
  });
  const near = plan.mode === 'night_before' ? state.lodging : state.station;
  const nearby = near?.length ? [
    h('h2', {}, plan.mode === 'night_before' ? 'Places to stay near the centre' : 'Stations near the centre'),
    h('ul', { className: 'list' }, near.map((p) => h('li', {}, `${p.name}, ${p.metres < 1000 ? `${p.metres} m` : `${(p.metres / 1000).toFixed(1)} km`}${p.phone ? `, ${p.phone}` : ''}`))),
    h('p', { className: 'note' }, plan.mode === 'night_before' ? 'From map data. I cannot see prices or vacancies, so call first.' : 'From map data. Check which one your train or bus actually serves.')]
    : plan.mode === 'night_before' ? [h('p', { className: 'note' }, 'I could not list places to stay just now. Look for one within 3 km of the centre.')] : [];
  show('when', h('h2', {}, 'Your timeline'), h('ol', { className: 'track' }, items), ...nearby);
}

function renderBuffer() {
  const SRC = { assumption: 'My assumption', data: 'From live data', AI: 'From the AI review' };
  const row = (a, b, src, m) => h('tr', {}, h('td', {}, a, h('small', {}, `${src}. ${b}`)), h('td', {}, duration(m)));
  show('buffer', h('h2', {}, 'Where the time goes'),
    h('table', {}, h('tbody', {},
      row(`Travel by ${MODES[state.input.mode].label.toLowerCase()}`, state.input.travelMin ? 'Entered in the form.' : `Empty-road time of ${duration(state.route.driveMin)}, stretched for real conditions.`, state.input.travelMin ? 'Your number' : 'Estimate', plan.travel),
      ...plan.buffers.map((b) => row(b.label, b.why, SRC[b.source], b.min)))),
    h('p', { className: 'note' }, 'I do not see live traffic or train running status.'));
}

// Only what an official 2026 document says. Other exams get the admit card reminder.
const EXAMS = {
  neet: { name: 'NEET UG', url: 'https://cdnbbsr.s3waas.gov.in/s37bc1ec1d9c3426357e69acd5bf320061/uploads/2026/05/20260502789743405.pdf',
    carry: ['Printed admit card', 'One original, valid photo ID', 'Two passport-size photographs'], leave: 'Phones, smart watches, Bluetooth devices, calculators, wallets, jewellery and food packets are not allowed in the hall.' },
  cuet: { name: 'CUET UG', url: 'https://cdnbbsr.s3waas.gov.in/s3d1a21da7bca4abff8b0b61b87597de73/uploads/2026/01/202601031633478370.pdf',
    carry: ['Printed admit card with the self-declaration filled in', 'One passport-size photograph, same as the one uploaded', 'One original, valid photo ID from the listed types', 'Simple transparent ball pen'], leave: 'Phones, watches, wallets, bags and food are barred, and centres have no place to keep them. Leave them with someone or at your stay.' },
};
function renderCarry() {
  const e = EXAMS[state.input.exam];
  show('carry', h('h2', {}, 'What to carry'), ...(e ? [
    h('ul', { className: 'list' }, e.carry.map((c) => h('li', {}, c))), h('p', { className: 'note' }, e.leave),
    h('p', { className: 'note' }, 'These are the 2026 rules from the ', h('a', { href: e.url, target: '_blank', rel: 'noopener' }, `${e.name} notice`), '. Your admit card has the final word.'),
  ] : [h('p', {}, 'Carry exactly what your admit card lists: usually the printed card, an original photo ID and photographs. Keep them in one folder and check it the night before.')]));
}

/* ---------- AI safety review: can only make the plan earlier ---------- */

async function review(mine) {
  logStep({ tool: 'model', why: 'A second look at the plan. It may add spare time, never remove it.', status: 'running' });
  const s = state, w = s.weather;
  try {
    const r = await reviewPlan({
      distance_km: Math.round(s.route.km), travel_minutes: plan.travel, transport: MODES[s.input.mode].label, plan: plan.mode,
      leave: istTime(plan.leave), arrive_by: istTime(plan.arriveBy), gate_closes: istTime(plan.gate), buffer_minutes: plan.buffer,
      rain_chance_percent: w?.rainProb ?? 'no forecast', lowest_visibility_m: w?.minVisibility ?? 'no forecast', location_check: s.check.status,
    });
    if (mine !== run) return;
    let applied = '';
    if (r.extra && !plan.replanned) {
      s.extra = r.extra; s.extraWhy = r.risk;
      plan = decide(s);
      renderBoard(); renderWhen(); renderBuffer();
      applied = `I added ${r.extra} minutes. `;
    }
    logStep({ tool: 'model', status: 'done', result: r, text: `${applied || (r.extra ? 'You had already started replanning, so I left the plan alone. ' : 'No extra time needed. ')}Main risk: ${r.risk} ${r.tip}` });
  } catch (e) {
    if (mine !== run) return;
    logStep({ tool: 'model', status: 'failed', error: e.status === 402 || e.status === 429 ? 'the free AI model allows one reply every 45 seconds' : 'no usable reply' });
  }
}

/* ---------- Something went wrong ---------- */

function renderTrouble() {
  const realDay = istDate(Date.now()) === istDate(plan.leave) && Date.now() >= plan.leave;
  const base = realDay ? Date.now() : plan.leave + Math.min(plan.travel / 2, 30) * MIN;
  const time = h('input', { type: 'time', id: 'now', value: istTime(base), required: true });
  const text = h('input', { id: 'problem', required: true, maxLength: 200, autocomplete: 'off', placeholder: 'e.g. bus kharab ho gayi' });
  const out = h('div', { id: 'outcome', ariaLive: 'polite' });
  const form = h('form', { onsubmit: (e) => { e.preventDefault(); handle(text.value, time.value, out); } },
    h('div', {}, h('label', { htmlFor: 'problem' }, 'What happened? English, Hindi or Hinglish'), text),
    h('div', {}, h('label', { htmlFor: 'now' }, realDay ? 'Time now' : 'Pretend it is'), time),
    h('button', {}, 'Replan'));
  const chip = (t) => h('button', { type: 'button', onclick: () => { text.value = t; form.requestSubmit(); } }, t);
  show('trouble', h('h2', {}, 'Something went wrong?'),
    h('p', {}, realDay ? 'Tell the agent and it will compare your options.' : 'Rehearse it now. Pick a problem and see what the agent would tell you on the day.'),
    h('div', { className: 'chips' }, chip('Stuck in traffic, 25 min late'), chip('Bus kharab ho gayi'), chip('Photo bhool gaya'), chip('Forgot my ID card')), form, out);
}

async function handle(text, clock, out) {
  const mine = run;
  // A night-before trip can run past midnight, so take the first match after departure.
  let now = at(istDate(plan.leave), clock);
  if (plan.mode === 'night_before' && now < plan.leave - 60 * MIN) now += 1440 * MIN;
  out.replaceChildren(h('p', { className: 'outcome' }, 'Comparing your options…'));
  let event = readDisruption(text);
  if (!event && $('ai').checked) {
    logStep({ tool: 'model', why: 'My own rules did not understand that message, so I am asking the AI model what it means.', status: 'running' });
    try {
      event = await readWithModel(text);
      logStep({ tool: 'model', status: 'done', result: event, text: event ? `It means: ${event.kind.replace('_', ' ')}${event.minutes ? `, ${event.minutes} minutes` : ''}${event.item ? `, ${ITEM_LABEL[event.item]}` : ''}.` : 'It does not look like a travel problem.' });
    } catch (e) { logStep({ tool: 'model', status: 'failed', error: 'busy or no usable reply' }); }
  }
  if (mine !== run) return;
  if (!event) {
    out.replaceChildren(h('p', { className: 'outcome' }, 'I did not understand that. Say what happened and how late you are, for example "train 40 min late" or "forgot my photo".'));
    return;
  }
  const before = plan;
  const r = await replan(state, plan, event, now, tools, logStep);
  if (mine !== run) return;
  plan = r.plan;
  const spare = Math.abs(r.spare);
  const head = r.overnight ? `${r.chosen.title}. Tomorrow's exam is not affected.`
    : plan.status === 'miss' ? 'You would probably not reach before the gate closes' : r.chosen.title;
  out.replaceChildren(h('div', { className: `outcome is-${plan.status}` },
    h('h3', {}, head),
    h('p', {}, r.overnight ? `You reach the area around ${istTime(r.chosen.eta)}. Tell your stay you will be late.`
      : `Arrive around ${istTime(r.chosen.eta)}, ${r.spare >= 0 ? `${duration(spare)} before` : `${duration(spare)} after`} the gate closes.`),
    plan.status === 'miss' && h('p', {}, `The quickest way left is: ${r.chosen.title.toLowerCase()}. Call the helpline number on your admit card now and keep going safely. Only the centre can decide, and I cannot promise they will let you in.`),
    h('table', {}, h('thead', {}, h('tr', {}, h('th', {}, 'Option'), h('th', {}, 'Arrive'))), h('tbody', {}, r.options.map((o) => h('tr', { className: o === r.chosen ? 'chosen' : '' },
      h('td', {}, o.title, h('small', {}, [o === r.chosen && 'My pick.', o.detail, o.needs && `${o.needs}.`].filter(Boolean).join(' '))), h('td', {}, istTime(o.eta)))))),
    h('p', { className: 'actions note' }, h('button', { type: 'button', onclick: () => { plan = before; out.replaceChildren(); renderBoardAfter(); } }, 'Undo this problem'))));
  renderBoardAfter();
}

function renderBoardAfter() {
  if (!plan.replanned) { renderBoard(); return; }
  $('board').className = `board is-${plan.status}`;
  show('board', h('p', { className: 'label' }, 'New arrival time'), h('p', { className: 'time' }, istTime(plan.eta)),
    h('p', { className: 'status' }, `${STATUS[plan.status]}.`), h('p', { className: 'why' }, `Gate closes at ${istTime(plan.gate)}. Each new problem you report adds to this one.`));
}

/* ---------- Take it with you ---------- */

const message = () => [
  `Exam: ${day(plan.gate)}`, `Centre: ${state.input.centre}`, ...timeline(state, plan).map((i) => `${day(i.t)} ${istTime(i.t)}  ${i.title}`),
  'Times are estimates. Check the admit card.'].join('\n');

const utc = (t) => new Date(t).toISOString().replace(/[-:]|\.\d{3}/g, '');
const esc = (t) => t.replace(/[\\;,]/g, '\\$&').replace(/\n/g, '\\n');
function calendar() {
  const events = timeline(state, plan).filter((i) => ['leave', 'gate'].includes(i.kind) || i.title === 'Wake up').map((i, n) => [
    'BEGIN:VEVENT', `UID:${i.t}-${n}@before-the-gate`, `DTSTAMP:${utc(Date.now())}`, `DTSTART:${utc(i.t)}`, `DTEND:${utc(i.t + 10 * MIN)}`,
    `SUMMARY:${esc(i.title)}`, `LOCATION:${esc(state.input.centre)}`, 'BEGIN:VALARM', 'ACTION:DISPLAY', `DESCRIPTION:${esc(i.title)}`, `TRIGGER:-PT${i.kind === 'leave' ? 20 : 0}M`, 'END:VALARM', 'END:VEVENT']);
  return ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Before the Gate//EN', ...events.flat(), 'END:VCALENDAR'].join('\r\n');
}
function renderTake() {
  const msg = h('p', { className: 'note', role: 'status' });
  show('take', h('h2', {}, 'Take it with you'), h('div', { className: 'actions' },
    h('button', { type: 'button', onclick: () => {
      const url = URL.createObjectURL(new Blob([calendar()], { type: 'text/calendar' }));
      h('a', { href: url, download: 'exam-day.ics' }).click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      msg.textContent = 'Calendar file saved. Open it to add the alarms.';
    } }, 'Save calendar alarms'),
    h('button', { type: 'button', onclick: async () => {
      try { await navigator.clipboard.writeText(message()); msg.textContent = 'Copied. Paste it to your family.'; } catch { msg.textContent = 'Your browser blocked copying.'; }
    } }, 'Copy plan for family'),
    h('button', { type: 'button', onclick: () => print() }, 'Print')), msg);
}
