// Runs the agent against the real services. Not part of `npm test`: node tests/live.mjs
import { runAgent, istDate, istTime, duration, replan, readDisruption, MIN } from '../js/agent.js';
import { tools } from '../js/tools.js';

// Nominatim asks every app to identify itself; browsers do this through the Referer header.
const plainFetch = globalThis.fetch;
globalThis.fetch = (u, o = {}) => plainFetch(u, { ...o, headers: { ...o.headers, 'user-agent': 'before-the-gate/1.0 (hackathon prototype test)' } });

const date = istDate(Date.now() + 2 * 864e5);
const cases = [
  ['Kurla West, Mumbai', 'Veermata Jijabai Technological Institute, Matunga, Mumbai 400019', 'public'],
  ['Nashik Road, Nashik', 'Veermata Jijabai Technological Institute, Matunga, Mumbai 400019', 'public'],
  ['Vidisha, Madhya Pradesh', 'Maulana Azad National Institute of Technology, Link Road 3, Bhopal 462003', 'bike'],
  ['Aliganj, Lucknow', 'Kendriya Vidyalaya, Gomti Nagar, Lucknow 226010', 'car'],
  ['Dadar, Mumbai', "St Xavier's College, Mapusa, Goa 400001", 'car'],
];
await Promise.all(cases.map(async ([start, centre, mode]) => {
  const lines = [];
  const log = (...a) => lines.push(a.join(' '));
  log(`\n# ${start} -> ${centre} (${mode})`);
  try {
    const { state: s, plan } = await runAgent({ date, gate: '08:30', report: '07:30', start, centre, mode }, tools, {
      onStep: (e) => e.status !== 'running' && log(`  ${e.n} ${e.tool}/${e.as} ${e.status} ${e.args.query ?? ''} ${e.error ?? ''} ${e.result?.precision ?? ''} ${(e.result?.name ?? '').slice(0, 80)}`),
    });
    log('  check', s.check.status, 'pinKm', s.check.pinKm?.toFixed(1), s.check.candidates.map((c) => `${c.name.slice(0, 50)} ${c.km?.toFixed(1) ?? ''}`));
    log('  weather', JSON.stringify(s.weather), 'km', s.route.km.toFixed(0), 'travel', duration(plan.travel), 'buffer', duration(plan.buffer));
    log('  ', plan.mode, istDate(plan.leave), istTime(plan.leave), plan.status, plan.reasons.join(' '), 'lodging', s.lodging?.length, 'station', s.station?.map((x) => x.name).slice(0, 2));
    if (plan.mode === 'same_day') {
      const r = await replan(s, plan, readDisruption('photo bhool gaya'), plan.leave + 15 * MIN, tools);
      log('   forgot photo ->', r.chosen.title, istTime(r.chosen.eta), r.chosen.status, r.chosen.detail);
    }
  } catch (e) { console.log('  ERROR', e.message); }
  console.log(lines.join('\n'));
}));
