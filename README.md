# Before the Gate

An AI agent that gets students to their exam before the gate closes.

**Live:** https://shushant-kharate.github.io/before-the-gate/

**Demo video (2 minutes):** https://shushant-kharate.github.io/before-the-gate/demo/

Built for AI Agent Hackathon 2026 (Cosmicraft Labs), open innovation track.

## The problem

Entrance exam gates in India close at a fixed minute. For NEET UG 2026 the National Testing Agency said nobody would be let in after 13:30 for any reason, and warned that map apps may show wrong pins for some centres ([press release, 2 May 2026](https://cdnbbsr.s3waas.gov.in/s37bc1ec1d9c3426357e69acd5bf320061/uploads/2026/05/20260502789743405.pdf)). [Medical Dialogues reported](https://medicaldialogues.in/amp/state-news/delhi/neet-2026-retest-marred-by-frisking-row-late-entry-denials-dress-code-disputes-across-exam-centres-173509) a candidate refused at 13:32 after a trip of about 70 km, and others who were sent to the wrong place by a map app.

Map apps answer "how do I get there?". They don't know that this trip has one deadline that can't move. They don't question the pin, decide whether to go the night before, or compare your options when the bus breaks down.

## What it does

1. **Checks the location first.** It searches two services, compares both with the PIN code area, and then confirms the pin, moves it, or asks you.
2. **Plans backwards** from gate closing and shows every buffer, marked as live data, an assumption or the AI review.
3. **Decides** between the same morning and the day before, and says why.
4. **Replans.** Type "bus kharab ho gayi" or "forgot my ID card". It compares your options, picks one, and says so plainly if you would miss the gate.
5. **Goes with you:** calendar alarms, a message for family, print.

## Why it is an agent

There is no fixed script. After every tool result, `nextAction()` in [`js/agent.js`](js/agent.js) asks what is still unknown that could change the plan, and picks the next tool. The page shows each step with its reason. For example:

- The address isn't found, so it rewrites the query and tries again.
- The first search returns a railway station instead of the college. The name doesn't match, so it doesn't trust it and takes the building found by the second search.
- Fog in the forecast pushes departure before 04:30, so it switches to the day before and looks for places to stay.
- You forgot a photo, which can be replaced, so it looks for shops near the centre. An ID can't be replaced, so it compares going back with having it brought to you, and checks that the helper would also arrive in time.

| Tool | Service |
|---|---|
| `geocode` | Nominatim, with Photon if it is down |
| `secondOpinion` | Photon, plus the PIN code area from Nominatim |
| `route` | OSRM |
| `weather` | Open-Meteo |
| `places` | OpenStreetMap through Overpass |
| AI model | Pollinations, free tier |

### Where the language model fits, and where it doesn't

Planning, tool choice and time arithmetic are ordinary tested code, because a made-up number here could cost someone a year. The language model has two jobs:

- **Safety review.** It reads the finished plan and may add up to 45 minutes. Code clamps its answer, so it can never make you leave later.
- **Reading messages** that the built-in English, Hindi and Hinglish rules don't understand.

The free tier allows one reply every 45 seconds per network. If it is busy, the plan still works and the log says the review was skipped.

## Privacy

There is no server, account or tracking. Admit card text is read in the browser and is not sent anywhere. The place names you type go to the map search services. The AI review gets only times, distance, transport and weather. If a problem message has to go to the model, long numbers and email addresses are removed first. You can switch the AI off.

## Limits

- The day-before plan assumes a stay within 3 km of the centre and a 30 minute morning trip.
- No live traffic and no train or bus status. Travel time is the empty-road time multiplied by an assumed factor, and those factors are my judgement, not measured data. If you know the real time, enter it.
- Both map searches use OpenStreetMap data, so they can share a mistake.
- Exam rules are included only for NEET UG and CUET UG, from 2026 documents. Your admit card has the final word.
- It can't guarantee that you arrive on time or are let in.

## Run it

No build step and no dependencies to install.

```
python -m http.server 8000
npm test            # unit tests, no network
node tests/live.mjs # the agent against the real services
```

## Credits

[Leaflet](https://leafletjs.com/) (BSD-2-Clause, bundled in `vendor/`). Map data © OpenStreetMap contributors. Built by Shushant Kharate with AI coding assistance (Claude).
