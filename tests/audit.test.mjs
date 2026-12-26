// Every case here was found by an independent audit. Each one used to give a plan that was too hopeful.
import test from 'node:test';
import assert from 'node:assert/strict';
import { MIN, at, decide, estimateTravel, istTime, newState, readAdmitCard, readDisruption, readMinutes, replan, sameName, timeline, withExtra } from '../js/agent.js';
import { guardEvent, summariseWeather } from '../js/tools.js';

const D = '2027-01-22', P = '2027-01-21';
const spot = { lat: 19.07, lon: 72.99, name: 'x', precision: 'exact' };
const tools = { places: async () => [{ name: 'Shop', metres: 300 }] };
function make({ now = at('2027-01-20', '10:00'), route = { km: 60, driveMin: 60 }, weather = null, ...input } = {}) {
  const s = newState({ date: D, gate: '08:30', report: '07:30', start: 'A', centre: 'B', mode: 'car', ...input }, now);
  Object.assign(s, { start: spot, centre: spot, check: { status: 'agree' }, route, weather });
  return { s, plan: decide(s) };
}
const say = (s, plan, text, t, tl = tools) => replan(s, plan, typeof text === 'string' ? readDisruption(text) : text, t, tl);
const mins = (r) => (r.chosen.eta - at(D, '00:00')) / MIN;

test('B1: a night trip that arrives at gate closing is not called safe', async () => {
  const { s, plan } = make({ travelMin: 375 });
  assert.equal(plan.mode, 'night_before');
  const r = await say(s, plan, 'stuck, 15 hours late', plan.leave + 60 * MIN);
  assert.equal(r.overnight, true);
  assert.notEqual(r.plan.status, 'ok');
});

test('B2: exam morning uses the short leg, one hour before an afternoon gate', async () => {
  const { s, plan } = make({ travelMin: 375, gate: '13:30', report: '11:00' });
  const r = await say(s, plan, 'bus kharab ho gayi', at(D, '12:30'));
  assert.equal(r.overnight, false);
  assert.ok(r.chosen.eta >= at(D, '12:30'));
});

test('B3: a trip through midnight keeps its progress', async () => {
  const { s, plan } = make({ now: at(P, '22:00'), travelMin: 540 });
  assert.equal(istTime(plan.leave), '22:00');
  const r = await say(s, plan, 'breakdown', at(D, '02:00'));
  // 240 of 540 minutes done, so 300 left, plus 15 to find a cab
  assert.equal(istTime(r.chosen.eta), '07:15');
});

test('B4: a second problem never erases the first', async () => {
  const { s, plan } = make({ travelMin: 60 });
  const one = await say(s, plan, { kind: 'delay', minutes: 60, road: true }, plan.leave - 45 * MIN);
  const two = await say(s, one.plan, { kind: 'delay', minutes: 10, road: true }, plan.leave - 40 * MIN);
  assert.equal(mins(two) - mins(one), 10);
  const three = await say(s, one.plan, 'forgot photo', plan.leave - 40 * MIN);
  assert.equal(three.chosen.eta, one.chosen.eta);
  const road = make({ travelMin: 30 });
  const big = await say(road.s, road.plan, '120 min late', road.plan.leave + 10 * MIN);
  const more = await say(road.s, big.plan, '5 min late', road.plan.leave + 11 * MIN);
  assert.equal(mins(more) - mins(big), 5);
});

test('B4: an evening delay does not make the next morning quicker', async () => {
  const { s, plan } = make({ travelMin: 375 });
  const eve = await say(s, plan, '30 min late', plan.leave + 60 * MIN);
  const t = plan.localLeave + 10 * MIN;
  const a = await say(s, eve.plan, 'breakdown', t), b = await say(s, plan, 'breakdown', t);
  assert.equal(a.chosen.eta, b.chosen.eta);
});

test('B5: going back takes as long after a delay as before it', async () => {
  const { s, plan } = make({ travelMin: 60 });
  const t = plan.leave + 30 * MIN;
  const late = await say(s, plan, '40 min late', t);
  const back = (await say(s, late.plan, 'forgot my id', t)).options.find((o) => o.id === 'back');
  assert.match(back.detail, /30 min back/);
  assert.ok(back.eta >= t + 90 * MIN);
});

test('B6: a helper who would arrive after the gate is not a solution', async () => {
  const { s, plan } = make({ travelMin: 120 });
  const r = await say(s, plan, 'forgot my id', plan.leave + 100 * MIN);
  const bring = r.options.find((o) => o.id === 'bring');
  assert.ok(bring.eta >= plan.leave + (100 + 120) * MIN);
  assert.equal(r.plan.status, 'miss');
  // and the wait for the item survives the next problem
  const next = await say(s, { ...r.plan, trip: bring.trip, itemEta: bring.itemEta }, '5 min late', plan.leave + 101 * MIN);
  assert.ok(next.chosen.eta >= bring.itemEta);
});

test('B7: a cab does not escape the jam, or beat its own road time', async () => {
  const { s, plan } = make({ mode: 'public', travelMin: 125 });
  const jam = await say(s, plan, 'Stuck in traffic, 60 min late', plan.leave + 10 * MIN);
  const cab = jam.options.find((o) => o.id === 'switch');
  assert.ok(cab.eta >= plan.leave + (10 + 15 + 60) * MIN);
  const train = make({ mode: 'public', travelMin: 120, route: { km: 200, driveMin: 200 } });
  const cancelled = await say(train.s, train.plan, 'train cancel ho gayi', train.plan.leave);
  assert.equal(cancelled.options[0].eta - train.plan.leave, (255 + 15) * MIN);
  const inCab = await say(s, plan, 'train 90 min late', plan.leave + 10 * MIN);
  assert.equal(inCab.chosen.id, 'switch');
  const again = await say(s, inCab.plan, 'stuck in traffic 60 min', plan.leave + 11 * MIN);
  assert.equal((again.chosen.eta - inCab.chosen.eta) / MIN, 60);
  assert.ok(!again.options.some((o) => o.id === 'switch'));
});

test('S1: spelled-out delays are read, and the longest one counts', () => {
  const cases = { 'one hour late': 60, 'ek ghanta late': 60, 'do ghante late hai': 120, 'dedh ghanta late': 90, 'half hour late': 30, 'half an hour late': 30, '1h30 late': 90, '३० मिनट लेट': 30, '2 घण्टे की देरी': 120, 'train 2:30 hours late': 150, 'bus 5 min me aayegi, late 45 minutes': 45, '1.5 hours late': 90, '1 hour 10 min late': 70, 'आधा घंटा लेट': 30, 'an hour and a half late': 90, late: null };
  for (const [t, m] of Object.entries(cases)) assert.equal(readMinutes(t), m, t);
});

test('S2: very long delays are kept, not dropped', () => {
  assert.equal(guardEvent({ kind: 'missed', minutes: 720 }).minutes, 720);
});

test('S3: common messages are understood', () => {
  const cases = {
    'missed my train': 'missed', 'train chhoot gayi': 'missed', 'ट्रेन छूट गई': 'missed', 'reached wrong centre': 'lost', 'I am lost, cannot find the centre': 'lost',
    'id ghar pe reh gaya': 'forgot', 'admit card nahi mil raha': 'forgot', 'आधार घर पर रह गया': 'forgot', 'bus is not late': 'fine', 'no traffic, all good': 'fine', 'I did not forget anything': 'fine',
  };
  for (const [t, k] of Object.entries(cases)) assert.equal(readDisruption(t)?.kind, k, t);
  assert.equal(readDisruption('I want chocolate'), null);
});

test('S3: a combined message uses both facts', async () => {
  const { s, plan } = make({ travelMin: 60 });
  const t = plan.leave + 10 * MIN;
  const plain = await say(s, plan, 'forgot photo', t), both = await say(s, plan, 'forgot photo and bus is 40 min late', t);
  const eta = (r) => r.options.find((o) => o.id === 'replace').eta;
  assert.equal((eta(both) - eta(plain)) / MIN, 40);
});

test('S4: the admit card reader does not guess', () => {
  const c = readAdmitCard('Date of download: 20/04/2027\nDate/Shift: 03-05-2027 Shift 2\nReporting/Entry Time at Centre: 11:00 AM\nGate Closing Time: 1:30 PM\nName and address of Exam Centre:\nABC School, MG Road\nPune 411001');
  assert.deepEqual(c, { gate: '13:30', report: '11:00', date: '2027-05-03', centre: 'ABC School, MG Road, Pune 411001' });
  assert.equal(readAdmitCard('Application Date: 02/01/2027\nTest Day: 03/05/2027').date, '2027-05-03');
  assert.equal(readAdmitCard('Admit card printed for exam date 03/05/2027\nLast date of correction: 01/03/2027').date, '2027-05-03');
  assert.equal(readAdmitCard('Gate closes at 01:30').gate, undefined);
  assert.equal(readAdmitCard('Exam date: 31/02/2027').date, undefined);
  assert.equal(readAdmitCard('Gate closing 9:00 AM\nGate closing 2:00 PM').gate, undefined);
  for (const d of ['3rd May 2027', 'May 3, 2027', '2027-05-03', '3 May 2027']) assert.equal(readAdmitCard(`Exam date: ${d}`).date, '2027-05-03', d);
});

test('S5: similar school names are different schools', () => {
  assert.ok(!sameName('Kendriya Vidyalaya No 2, Colaba, Mumbai', 'Kendriya Vidyalaya No 1, Colaba, Mumbai'));
  assert.ok(!sameName('Government Polytechnic, Nashik', 'Government Polytechnic, Pune, Maharashtra'));
  assert.ok(!sameName('Delhi Public School Sector 45, Gurugram', 'Delhi Public School, Sector 24, Gurugram'));
  assert.ok(sameName('Kendriya Vidyalaya No 2, Colaba, Mumbai', 'Kendriya Vidyalaya No. 2, Colaba, Mumbai'));
});

test('S6: no spare time left is not "time in hand"', () => {
  assert.equal(make({ now: at(D, '06:30'), travelMin: 60 }).plan.status, 'tight');
});

test('S7: with no shop on the map, a new photo is not called safe', async () => {
  const { s, plan } = make({ travelMin: 60 });
  const r = await say(s, plan, 'forgot photo', plan.leave + 10 * MIN, { places: async () => [] });
  assert.notEqual(r.options.find((o) => o.id === 'replace').status, 'ok');
});

test('S8: still on the long road after 03:00 is still the long trip', async () => {
  const { s, plan } = make({ now: at(P, '23:00'), gate: '13:30', report: '11:00', travelMin: 360 });
  const r = await say(s, plan, 'breakdown', plan.leave + 120 * MIN);
  assert.ok(r.chosen.eta >= plan.leave + (120 + 240 + 15) * MIN);
});

test('S9: a stay is never planned after the exam starts, and fog counts in the morning', () => {
  for (let h = 0; h < 48; h += 3) {
    const { s, plan } = make({ now: at('2027-01-20', '00:00') + h * 60 * MIN, travelMin: 900 });
    if (plan.mode === 'night_before') assert.ok(plan.reachStay <= plan.localLeave - 360 * MIN);
    assert.equal(timeline(s, plan).at(-1).kind === 'gate' || plan.status === 'miss', true);
  }
  const clear = make({ travelMin: 375 }).plan, fog = make({ travelMin: 375, weather: { rainProb: 0, minVisibility: 100 } }).plan;
  assert.ok(fog.localLeave < clear.localLeave);
});

test('S10: longer roads are never quicker, and early fog is seen', () => {
  for (const mode of ['car', 'bike', 'public']) {
    let last = 0;
    for (let km = 1; km < 300; km++) { const t = estimateTravel({ km, driveMin: km * 1.5 }, mode); assert.ok(t >= last, `${mode} ${km}`); last = t; }
  }
  const time = Array.from({ length: 24 }, (_, h) => `${D}T${String(h).padStart(2, '0')}:00`);
  assert.equal(summariseWeather({ time, visibility: time.map((_, h) => (h < 8 ? 50 : 9000)), temperature_2m: time.map(() => 9) }, D, '13:30').minVisibility, 50);
});

/* ---------- Second audit ---------- */

test('R1: a breakdown on the way home does not skip the way home', async () => {
  const { s, plan } = make({ travelMin: 60 });
  const t = plan.leave + 40 * MIN;
  const back = await say(s, plan, 'forgot my id', t);
  const trip = back.options.find((o) => o.id === 'back').trip;
  const r = await say(s, { ...back.plan, trip, itemEta: 0 }, 'bus kharab ho gayi', t + 2 * MIN);
  assert.equal(r.options[0].id, 'switch');
  assert.equal((r.options[0].eta - t) / MIN, 2 + 15 + 38 + 60);
});

test('R2: good news in one half never hides bad news in the other', () => {
  assert.equal(readDisruption('bus broke down, will not reach on time').kind, 'breakdown');
  assert.equal(readDisruption('will not reach on time').kind, 'delay');
  const r = readDisruption("didn't forget ID but bus is 40 min late");
  assert.deepEqual([r.kind, r.minutes], ['delay', 40]);
  assert.equal(readDisruption('train is on time').kind, 'fine');
});

test('R3: numbers in words', () => {
  const cases = { 'five hours late': 300, 'paanch ghante late': 300, 'forty minutes late': 40, 'forty five minutes late': 45, 'two and a half hours late': 150, 'saadhe teen ghante late': 210, 'पांच घंटे लेट': 300, 'ten minutes late': 10, 'couple of hours late': 120 };
  for (const [t, m] of Object.entries(cases)) assert.equal(readMinutes(t), m, t);
});

test('R5: AI minutes never make departure later', () => {
  for (let h = 0; h < 60; h++) for (const travelMin of [60, 130, 200, 260, 420, 700]) for (const extra of [5, 25, 45]) {
    const { s, plan } = make({ now: at('2027-01-19', '20:30') + h * 60 * MIN, travelMin });
    const next = withExtra(s, plan, extra, 'x');
    assert.ok(!next || next.leave < plan.leave);
    if (!next) assert.equal(s.extra, 0);
  }
});

test('R6, R7: no auto is a delay, and a train is not rain', () => {
  assert.equal(readDisruption('auto nahi mil raha').kind, 'delay');
  assert.equal(readDisruption('admit card nahi mil raha').kind, 'forgot');
  assert.equal(readDisruption('train 40 min late').road, false);
  assert.equal(readDisruption('heavy rain, 40 min late').road, true);
});

test('R8: a name or phone number below the centre is left out', () => {
  assert.equal(readAdmitCard('Exam Centre: ABC School, MG Road\nPune 411001\nRavi Kumar\n9876543210').centre, 'ABC School, MG Road, Pune 411001');
  assert.equal(readAdmitCard('Exam Centre: ABC School, Pune\n9876543210').centre, 'ABC School, Pune');
});

test('R9, R10: arriving on the dot is tight, and a zone number is not a school number', async () => {
  const { s, plan } = make({ travelMin: 60 });
  const r = await say(s, plan, { kind: 'delay', minutes: plan.buffer, road: true }, plan.leave + MIN);
  assert.equal(r.chosen.eta, plan.arriveBy);
  assert.equal(r.plan.status, 'tight');
  assert.ok(!sameName('Kendriya Vidyalaya No 1, Mumbai', 'Kendriya Vidyalaya No 3, Mumbai Zone 1, Mumbai'));
});

test('random chains: more delay never means earlier, and nothing arrives in the past', async () => {
  let seed = 7;
  const rnd = (n) => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed % n; };
  for (let i = 0; i < 1500; i++) {
    const { s, plan } = make({ mode: ['car', 'bike', 'public'][rnd(3)], travelMin: 20 + rnd(500), gate: ['08:30', '13:30'][rnd(2)] });
    let cur = plan, t = plan.leave - 60 * MIN + rnd(300) * MIN;
    for (let k = 0; k < 3 && t < plan.gate; k++) {
      const e = [{ kind: 'delay', minutes: 5 + rnd(120), road: rnd(2) === 0 }, { kind: 'forgot', item: ['id', 'photo'][rnd(2)] }, { kind: 'breakdown' }, { kind: 'missed' }, { kind: 'not_left' }, { kind: 'lost' }][rnd(6)];
      const r = await say(s, cur, e, t);
      assert.ok(r.chosen.eta >= t && Number.isFinite(r.chosen.eta), JSON.stringify([i, e]));
      if (e.kind === 'delay') {
        const more = await say(s, cur, { ...e, minutes: e.minutes + 30 }, t);
        assert.ok(more.chosen.eta >= Math.min(r.chosen.eta, ...r.options.map((o) => o.eta)));
      }
      if (r.chosen.eta > plan.gate) assert.equal(r.plan.status, 'miss');
      cur = r.plan; t += (1 + rnd(90)) * MIN;
    }
  }
});

/* ---------- Final audit ---------- */

test('F1: despair about being on time is not good news', () => {
  for (const m of ['impossible to reach on time', 'how will I reach on time', 'I wont reach on time', 'doubt we get there on time']) assert.equal(readDisruption(m).kind, 'delay', m);
  assert.equal(readDisruption('bus is on time').kind, 'fine');
});

test('F2: an amount is read correctly or asked for, never guessed', () => {
  const read = { 'seventy five minutes late': 75, 'eighty minutes late': 80, 'train 40 late': 40, 'late by 35': 35, 'sade teen ghante late': 210, 'two and half hours late': 150, 'ninety nine minutes late': 99 };
  for (const [m, n] of Object.entries(read)) assert.equal(readMinutes(m), n, m);
  for (const m of ['sawa ghanta late', 'pachhattar minute late', 'one hundred and five minutes late', 'train hours late', 'some minutes late']) assert.equal(readDisruption(m).unclear, true, m);
  for (const m of ['stuck in traffic', 'bus kharab ho gayi', 'Stuck in traffic, 25 min late', 'photo bhool gaya', 'bus no 45 broke down']) assert.equal(readDisruption(m).unclear, false, m);
});

test('F5: a forgotten ID is not dropped when the train is missing too', () => {
  const r = readDisruption('forgot ID, train nahi aayi');
  assert.deepEqual([r.kind, r.item, r.also], ['forgot', 'id', true]);
});

test('F6: the missing photo shop is remembered', async () => {
  const { s, plan } = make({ travelMin: 60 });
  const t = plan.leave + MIN;
  const one = await say(s, plan, 'forgot photo', t, { places: async () => [] });
  const gamble = one.options.find((o) => o.id === 'replace');
  const two = await say(s, { ...one.plan, trip: gamble.trip }, '1 min late', t + MIN);
  assert.equal(two.plan.status, 'tight');
});

test('F7: a name under a venue without a PIN code is left out', () => {
  assert.equal(readAdmitCard('Venue: ABC School, Pune\nRavi Kumar').centre, 'ABC School, Pune');
  assert.equal(readAdmitCard('Venue: ABC School,\nMG Road, Pune').centre, 'ABC School, MG Road, Pune');
});

test('C1: good news plus something unknown is not "nothing changes"', () => {
  for (const m of ['no traffic but petrol khatam', 'no traffic but car is not starting', 'not late but took the wrong bus', "I don't think the train is on time", 'hope the bus is on time']) assert.notEqual(readDisruption(m)?.kind, 'fine', m);
  for (const m of ['bus is on time', 'no traffic, all good', 'I am not late', 'Everything is on time so far.']) assert.equal(readDisruption(m)?.kind, 'fine', m);
  assert.equal(readMinutes('an hour or two late'), 120);
});
