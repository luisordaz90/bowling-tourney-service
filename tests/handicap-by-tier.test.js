// tests/handicap-by-tier.test.js
// KAN-56 (part 2): handicap by tier (category cap) and origin (new / carried_over),
// using open/solo tournaments so each entrant's handicap is easy to follow.
const request = require('supertest');
const { randomUUID } = require('crypto');
const app = require('../server');
const { query, closePool } = require('../config/database');

afterAll(async () => {
  await closePool();
});

const unique = prefix => `${prefix} ${randomUUID().slice(0, 8)}`;

// base 210, 90% => handicap = floor((210 - average) * 0.9), clamped to the tier cap.
async function tournament(handicap = {}) {
  const leagueId = (await request(app).post('/api/leagues').send({ name: unique('HdcpT League') })).body.id;
  const res = await request(app).post('/api/tournaments').send({
    name: unique('HdcpT Cup'), startDate: '2026-03-01', endDate: '2026-09-01', leagueId,
    entryType: 'solo', scheduleType: 'open', rankingMethod: 'pins',
    config: {
      sessions: { total: 10, frequency: 'weekly' },
      registration: { maxTeams: 16 },
      handicap: { baseScore: 210, percentage: 90, floor: 0, ...handicap },
    },
  });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  for (let n = 1; n <= 4; n++) {
    await request(app).post('/api/sessions').send({ tournamentId: res.body.id, sessionNumber: n, sessionDate: `2026-03-0${n}` });
  }
  return res.body.id;
}
async function entrant(tournamentId, tier = {}) {
  const playerId = (await request(app).post('/api/players').send({ name: unique('Bowler'), email: `${randomUUID()}@h.test` })).body.id;
  const teamId = (await request(app).post('/api/registrations/solo').send({ tournamentId, playerId })).body.teamId;
  if (Object.keys(tier).length) {
    const res = await request(app).put('/api/registrations/tournament-players').send({ tournamentId, playerId, ...tier });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
  }
  return { playerId, teamId };
}
async function submit(tournamentId, { playerId, teamId }, sessionNumber, scores) {
  const res = await request(app).post('/api/scores').send({ tournamentId, sessionNumber, playerId, teamId, scores });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body;
}
const currentHandicap = async (tournamentId, playerId) =>
  (await query('SELECT current_handicap FROM player_statistics WHERE tournament_id = $1 AND player_id = $2', [tournamentId, playerId])).rows[0]?.current_handicap;
const sessionHandicap = async (tournamentId, playerId, sessionNumber) =>
  (await query(
    `SELECT MAX(s.handicap_applied) AS h FROM scores s
     JOIN tournament_sessions ts ON ts.id = s.session_id
     WHERE s.tournament_id = $1 AND s.player_id = $2 AND ts.session_number = $3`,
    [tournamentId, playerId, sessionNumber]
  )).rows[0].h;

describe("origin 'new'", () => {
  it("handicaps the first series from that same series, then recalculates", async () => {
    const t = await tournament();
    const e = await entrant(t, { handicapOrigin: 'new' });
    const s1 = await submit(t, e, 1, [150, 150, 150]); // avg 150 => (210-150)*0.9 = 54
    expect(s1.handicapApplied).toBe(54);
    expect(await sessionHandicap(t, e.playerId, 1)).toBe(54);
    expect(await currentHandicap(t, e.playerId)).toBe(54);

    await submit(t, e, 2, [180, 180, 180]); // cumulative avg 165 => (210-165)*0.9 = 40.5 -> 40
    expect(await currentHandicap(t, e.playerId)).toBe(40);
  });

  it("clamps the first series to the player's tier cap", async () => {
    const t = await tournament({ caps: { oro: 15, plata: 30 } });
    const e = await entrant(t, { handicapOrigin: 'new', category: 'oro' });
    const s1 = await submit(t, e, 1, [150, 150, 150]); // 54 -> capped to 15
    expect(s1.handicapApplied).toBe(15);
    expect(await currentHandicap(t, e.playerId)).toBe(15);
  });
});

describe("origin 'carried_over'", () => {
  it('keeps the starting handicap until min_games, then recalculates', async () => {
    const t = await tournament({ minGames: 9 }); // 3 games per session => crosses at session 3
    const e = await entrant(t, { handicapOrigin: 'carried_over', startingHandicap: 20 });

    const s1 = await submit(t, e, 1, [120, 120, 120]);
    expect(s1.handicapApplied).toBe(20);
    expect(await currentHandicap(t, e.playerId)).toBe(20); // 3 games < 9

    const s2 = await submit(t, e, 2, [120, 120, 120]);
    expect(s2.handicapApplied).toBe(20); // read before this series: still 20
    expect(await currentHandicap(t, e.playerId)).toBe(20); // 6 games < 9

    const s3 = await submit(t, e, 3, [120, 120, 120]);
    expect(s3.handicapApplied).toBe(20); // still applied at the carried-over value
    // 9 games >= 9 => recalculated: avg 120 => (210-120)*0.9 = 81
    expect(await currentHandicap(t, e.playerId)).toBe(81);

    const s4 = await submit(t, e, 4, [120, 120, 120]);
    expect(s4.handicapApplied).toBe(81); // now uses the recalculated handicap
  });
});

describe('no origin set', () => {
  it('leaves the first series at scratch, then handicaps from the average (unchanged)', async () => {
    const t = await tournament();
    const e = await entrant(t); // category/origin null
    const s1 = await submit(t, e, 1, [150, 150, 150]);
    expect(s1.handicapApplied).toBe(0);
    expect(await currentHandicap(t, e.playerId)).toBe(54); // recalculated after the session

    const s2 = await submit(t, e, 2, [150, 150, 150]);
    expect(s2.handicapApplied).toBe(54);
  });

  it('still applies a tier cap once a category is assigned', async () => {
    const t = await tournament({ caps: { plata: 30 } });
    const e = await entrant(t, { category: 'plata' });
    await submit(t, e, 1, [150, 150, 150]); // (210-150)*0.9 = 54 -> capped to 30
    expect(await currentHandicap(t, e.playerId)).toBe(30);
  });
});

describe('global cap vs tier cap', () => {
  it('a tier cap overrides the global cap', async () => {
    const t = await tournament({ cap: 45, caps: { oro: 15 } });
    const oro = await entrant(t, { handicapOrigin: 'new', category: 'oro' });
    const plain = await entrant(t, { handicapOrigin: 'new' }); // no category -> global cap
    expect((await submit(t, oro, 1, [150, 150, 150])).handicapApplied).toBe(15);
    expect((await submit(t, plain, 1, [150, 150, 150])).handicapApplied).toBe(45); // 54 -> global cap 45
  });
});
