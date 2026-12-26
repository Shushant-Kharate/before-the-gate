import test from 'node:test';
import assert from 'node:assert/strict';
import { addressQueries, at, decide, istTime, newState, readAdmitCard, readDisruption, replan, runAgent, sameName, MIN } from '../js/agent.js';
import { guardEvent, guardReview, scrub, summariseWeather } from '../js/tools.js';

const input = { date: '2027-01-22', gate: '08:30', report: '07:30', start: 'Chembur, Mumbai', centre: 'ABC College, Sector 9, Vashi, Navi Mumbai 400703', mode: 'car' };
const now = at('2027-01-20', '10:00');
const spot = { lat: 19.07, lon: 72.99, name: 'ABC College, Vashi', precision: 'exact' };
const fake = (over = {}) => {
  const calls = [];
  const base = {
    geocode: async () => spot, secondOpinion: async () => ({ other: spot, pin: spot }), route: async () => ({ km: 15, driveMin: 25 }),
    weather: async () => ({ rainProb: 5, minVisibility: 9000, minTemp: 18, maxTemp: 24 }),
    places: async () => [{ name: 'Shop', metres: 300 }], ...over,
  };
  return { calls, tools: Object.fromEntries(Object.entries(base).map(([k, f]) => [k, async (a) => { calls.push([k, a]); return f(a); }])) };
};
const names = (c) => c.map(([k, a]) => (k === 'places' ? `places:${a.kind}` : k));

test('short trip: same day, no lodging lookup', async () => {
  const f = fake();
  const { plan } = await runAgent(input, f.tools, { now });
  assert.equal(plan.mode, 'same_day');
  assert.deepEqual(names(f.calls), ['geocode', 'geocode', 'secondOpinion', 'route', 'weather']);
  // 25*1.6+5=45 travel, buffers 15+10
  assert.equal(istTime(plan.leave), '06:20');
  assert.equal(plan.status, 'ok');
});

test('long trip: travels the day before and looks for lodging', async () => {
  const f = fake({ route: async () => ({ km: 150, driveMin: 190 }) });
  const { plan } = await runAgent(input, f.tools, { now });
  assert.equal(plan.mode, 'night_before');
  assert.equal(names(f.calls).at(-1), 'places:lodging');
  assert.ok(plan.reachStay <= at('2027-01-21', '19:00'));
});

test('fog alone can flip the decision', async () => {
  const route = async () => ({ km: 85, driveMin: 92 });
  const clear = await runAgent(input, fake({ route }).tools, { now });
  const fog = await runAgent(input, fake({ route, weather: async () => ({ rainProb: 0, minVisibility: 200, minTemp: 6, maxTemp: 9 }) }).tools, { now });
  assert.equal(clear.plan.mode, 'same_day');
  assert.equal(fog.plan.mode, 'night_before');
});

test('forecast is skipped when the exam is too far off', async () => {
  const f = fake();
  await runAgent({ ...input, date: '2027-04-04' }, f.tools, { now });
  assert.ok(!names(f.calls).includes('weather'));
});

test('area-only match makes the agent retry, then adds a buffer', async () => {
  const vague = { ...spot, precision: 'area' };
  const f = fake({ geocode: async () => vague, secondOpinion: async () => ({ other: vague, pin: spot }) });
  const { plan } = await runAgent(input, f.tools, { now });
  assert.ok(names(f.calls).filter((n) => n === 'geocode').length >= 3);
  assert.ok(plan.buffers.some((b) => b.label === 'Centre not pinpointed'));
});

test('router and weather failing still gives a plan', async () => {
  const bad = async () => { throw new Error('down'); };
  const f = fake({ route: bad, weather: bad, geocode: async ({ query }) => (query.startsWith('Chembur') ? { ...spot, lat: 19.05, lon: 72.9 } : spot) });
  const { plan } = await runAgent(input, f.tools, { now });
  assert.ok(plan.travel > 0);
  assert.ok(plan.buffers.some((b) => b.label === 'Route service was down'));
});

test('unknown place gives a helpful error', async () => {
  await assert.rejects(runAgent(input, fake({ geocode: async () => null }).tools, { now }), /starting place/);
});

test('late start is reported honestly', async () => {
  const tight = await runAgent(input, fake().tools, { now: at('2027-01-22', '07:00') });
  assert.equal(tight.plan.status, 'tight');
  const miss = await runAgent(input, fake().tools, { now: at('2027-01-22', '08:00') });
  assert.equal(miss.plan.status, 'miss');
});

test('replan: small delay stays the course, big one on a bus changes vehicle', async () => {
  const f = fake();
  const { state, plan } = await runAgent({ ...input, mode: 'public' }, f.tools, { now });
  const mid = plan.leave + 20 * MIN;
  const small = await replan(state, plan, { kind: 'delay', minutes: 10 }, mid, f.tools);
  assert.equal(small.chosen.id, 'continue');
  const big = await replan(state, plan, { kind: 'delay', minutes: 70 }, mid, f.tools);
  assert.equal(big.chosen.id, 'switch');
  assert.ok(big.chosen.eta < big.options.find((o) => o.id === 'continue').eta);
});

test('replan: forgotten photo uses the shop tool, forgotten ID goes back when there is time', async () => {
  const f = fake();
  const { state, plan } = await runAgent(input, f.tools, { now });
  const mid = plan.leave + 10 * MIN;
  const photo = await replan(state, plan, { kind: 'forgot', item: 'photo' }, plan.leave + 20 * MIN, f.tools);
  assert.equal(photo.chosen.id, 'replace');
  assert.equal(names(f.calls).at(-1), 'places:stationery');
  const id = await replan(state, plan, { kind: 'forgot', item: 'id' }, mid, f.tools);
  assert.equal(id.chosen.id, 'back');
  const late = await replan(state, plan, { kind: 'forgot', item: 'id' }, plan.leave + 40 * MIN, f.tools);
  const slack = await replan(state, plan, { kind: 'forgot', item: 'id' }, plan.leave + 25 * MIN, f.tools);
  assert.equal(slack.chosen.id, 'back'); // after reporting time, but 40 minutes before the gate
  assert.equal(late.options.find((o) => o.id === 'back').status, 'tight');
  assert.equal(late.chosen.id, 'bring'); // going back would leave 5 minutes
  const veryLate = await replan(state, { ...plan, eta: at('2027-01-22', '08:10') }, { kind: 'forgot', item: 'id' }, at('2027-01-22', '08:00'), f.tools);
  assert.equal(veryLate.chosen.id, 'bring');
});

test('replan: second problem builds on the first', async () => {
  const f = fake();
  const { state, plan } = await runAgent(input, f.tools, { now });
  const t = plan.leave + 10 * MIN;
  const one = await replan(state, plan, { kind: 'delay', minutes: 15 }, t, f.tools);
  const two = await replan(state, one.plan, { kind: 'delay', minutes: 15 }, t, f.tools);
  assert.equal((two.chosen.eta - plan.eta) / MIN, 30);
});

test('replan: hopeless case is called a miss', async () => {
  const f = fake();
  const { state, plan } = await runAgent(input, f.tools, { now });
  const r = await replan(state, plan, { kind: 'delay', minutes: 180 }, plan.leave + 5 * MIN, f.tools);
  assert.equal(r.plan.status, 'miss');
});

test('reads disruptions in English, Hinglish and Hindi', () => {
  const cases = [
    ['stuck in traffic, 25 min late', 'delay', 25], ['bus kharab ho gayi', 'breakdown', null], ['my train is cancelled', 'breakdown', null],
    ['train 1 hour 10 min late hai', 'delay', 70], ['photo bhool gaya', 'forgot', null], ['ट्रैफिक जाम में 30 मिनट देर', 'delay', 30],
    ['I overslept', 'not_left', null], ['आधार कार्ड भूल गया', 'forgot', null],
  ];
  for (const [t, kind, min] of cases) { const r = readDisruption(t); assert.equal(r?.kind, kind, t); assert.equal(r.minutes, min, t); }
  assert.equal(readDisruption('आधार कार्ड भूल गया').item, 'id');
  assert.equal(readDisruption('forgot my admit card').item, 'printout');
  assert.equal(readDisruption('what is the capital of France'), null);
});

test('reads an admit card', () => {
  const r = readAdmitCard('Name: A B\nRoll No: 123456\nDate of Birth: 01/02/2008\nDate of Examination: 22/01/2027\nReporting Time: 07:30 AM\nGate Closing Time: 08:30 AM\nTest Centre: ABC College,\nSector 9, Vashi, Navi Mumbai 400703\nSignature: x');
  assert.deepEqual(r, { gate: '08:30', report: '07:30', date: '2027-01-22', centre: 'ABC College, Sector 9, Vashi, Navi Mumbai 400703' });
  assert.equal(readAdmitCard('Gate Closing Time: 1:30 PM').gate, '13:30');
});

test('address queries go from exact to vague', () => {
  const q = addressQueries(input.centre);
  assert.equal(q[0], 'ABC College, Sector 9, Vashi, Navi Mumbai');
  assert.equal(q.at(-1), '400703');
});

test('model output is clamped: never later, never more than 45 minutes', () => {
  assert.equal(guardReview({ extra_minutes: -30 }).extra, 0);
  assert.equal(guardReview({ extra_minutes: 500 }).extra, 45);
  assert.equal(guardReview({ extra_minutes: 'lots' }).extra, 0);
  assert.equal(guardEvent({ kind: 'delete everything' }), null);
  assert.equal(guardEvent({ kind: 'delay', minutes: 99999 }).minutes, 2880);
});

test('personal numbers are removed before text goes to the model', () => {
  assert.equal(/\d{5}/.test(scrub('call 98765 43210 aadhaar 1234-5678-9012 a@b.com')), false);
  assert.ok(scrub('25 min late').includes('25 min'));
});

test('weather only looks at the hours before the gate closes', () => {
  const time = Array.from({ length: 24 }, (_, h) => `2027-01-22T${String(h).padStart(2, '0')}:00`);
  const w = summariseWeather({ time, precipitation_probability: time.map((_, h) => (h === 15 ? 90 : 10)), visibility: time.map((_, h) => (h === 6 ? 300 : 8000)), temperature_2m: time.map(() => 15) }, '2027-01-22', '08:30');
  assert.deepEqual(w, { rainProb: 10, minVisibility: 300, minTemp: 15, maxTemp: 15 });
});

test('AI extra time moves departure earlier', () => {
  const s = newState(input, now);
  Object.assign(s, { start: spot, centre: spot, route: { km: 15, driveMin: 25 } });
  const before = decide(s).leave;
  s.extra = 15;
  assert.equal((before - decide(s).leave) / MIN, 15);
});

const far = { ...spot, lat: 19.5 }; // about 48 km north
const checked = async (geo, second) => (await runAgent(input, fake({ geocode: async ({ query }) => (query.startsWith('Chembur') ? spot : geo), secondOpinion: async () => second }).tools, { now }));

test('pin check: agrees, switches to the pin the PIN code supports, or flags doubt', async () => {
  assert.equal((await checked(spot, { other: spot, pin: spot })).state.check.status, 'agree');
  const sw = await checked(far, { other: spot, pin: spot });
  assert.equal(sw.state.check.status, 'switched');
  assert.equal(sw.state.centre.lat, spot.lat);
  const doubt = await checked(far, { other: null, pin: spot });
  assert.equal(doubt.state.check.status, 'conflict');
  assert.ok(doubt.plan.buffers.some((b) => b.label === 'Location in doubt'));
  assert.equal((await checked(spot, { other: far, pin: null })).state.check.status, 'conflict');
  assert.equal((await checked(spot, { other: null, pin: null })).state.check.status, 'unchecked');
});

test('a station near the college is never mistaken for the college', async () => {
  const station = { ...spot, name: 'Vashi, Station Road, Navi Mumbai' };
  const college = { ...spot, lat: 19.078 };
  const fixed = await checked(station, { other: college, pin: spot });
  assert.equal(fixed.state.check.status, 'refined');
  assert.equal(fixed.state.centre.lat, college.lat);
  const area = await checked(station, { other: station, pin: spot });
  assert.equal(area.state.check.status, 'area');
  assert.ok(area.plan.buffers.some((b) => b.label === 'Centre not pinpointed'));
  assert.ok(sameName('Veermata Jijabai Technological Institute, Matunga, Mumbai', 'Veermata Jijabhai Technological Institute (VJTI), Mumbai'));
  assert.ok(!sameName('ABC College, Vashi', 'XYZ College, Vashi'));
});

test('a pin the student picked is used as it is', async () => {
  const f = fake();
  const { state } = await runAgent({ ...input, centreFixed: far }, f.tools, { now });
  assert.equal(state.centre.lat, far.lat);
  assert.ok(!names(f.calls).includes('secondOpinion'));
});
