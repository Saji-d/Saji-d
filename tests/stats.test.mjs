import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dayOf, dedupe, aggregate, streaks, client } from '../scripts/stats.mjs';

const c = (sha, at, headline, extra = {}) => ({ sha, at, headline, isPrivate: true, onDefault: false, ...extra });

test('a commit on several branches, repositories or a merged main counts once', () => {
  const r = dedupe([c('a', '2026-12-01T10:00:00Z', 'x'), c('a', '2026-12-01T10:00:00Z', 'x', { onDefault: true }), c('a', '2026-12-01T10:00:00Z', 'x', { isPrivate: false })]);
  assert.equal(r.commits.length, 1);
  assert.equal(r.commits[0].onDefault, true);
  assert.equal(r.commits[0].isPrivate, false);
});

test('rebased and cherry-picked copies count once, whatever offset they are written in', () => {
  const r = dedupe([c('a', '2026-12-01T16:00:00+06:00', 'x'), c('b', '2026-12-01T10:00:00Z', 'x'), c('d', '2026-12-01T10:00:01Z', 'x')]);
  assert.equal(r.commits.length, 2);
  assert.equal(r.audit.rewrittenCopies, 1);
});

test('a squash commit is dropped in favour of the commits it repeats', () => {
  const r = dedupe([c('one', '2026-12-01T10:00:00Z', 'a'), c('two', '2026-12-01T11:00:00Z', 'b'), c('sq', '2026-12-02T10:00:00Z', 'PR (#1)')], new Set(['sq']));
  assert.deepEqual(r.commits.map((x) => x.sha), ['one', 'two']);
  assert.equal(r.audit.squashDropped, 1);
});

test('days are Dhaka days', () => {
  assert.equal(dayOf('2026-12-01T18:30:00Z'), '2026-12-02');
  assert.equal(dayOf('2026-12-01T23:30:00+11:00'), '2026-12-01');
});

test('every total is the sum of its parts', () => {
  const d = aggregate({ commits: [c('a', '2026-12-01T10:00:00Z', 'x'), c('b', '2025-01-01T10:00:00Z', 'y', { isPrivate: false })], pullRequests: ['2026-12-01T10:00:00Z'], issues: [], reviews: ['2026-12-02T10:00:00Z'] }, new Date('2026-12-02T12:00:00Z'));
  assert.equal(d.totals.total, 3);
  assert.equal(d.totals.total, d.days.reduce((s, x) => s + x.total, 0));
  assert.equal(d.totals.total, Object.values(d.months).reduce((s, x) => s + x.total, 0));
  assert.equal(d.allTime.total, Object.values(d.years).reduce((s, x) => s + x.total, 0));
  assert.equal(d.years[2025].publicCommits, 1);
  assert.equal(d.currentStreak, 2);
  assert.equal(new Date(d.days[0].date).getUTCDay(), 0);
});

test('an empty today does not end the streak, an empty yesterday does', () => {
  const of = (...n) => streaks(n.map((total) => ({ total })));
  assert.deepEqual(of(1, 1, 0), { current: 2, longest: 2 });
  assert.deepEqual(of(1, 0, 0), { current: 0, longest: 1 });
});

test('failures are retried, then thrown; blocked organisations are counted', async () => {
  const reply = (status, body) => ({ ok: status < 300, status, headers: new Headers(), json: async () => body });
  let n = 0;
  const flaky = client('t', { wait: async () => {}, fetchImpl: async () => (++n < 3 ? reply(502, {}) : reply(200, { data: { ok: 1 }, errors: [{ type: 'FORBIDDEN' }] })) });
  assert.deepEqual(await flaky.ask('q'), { ok: 1 });
  assert.equal(flaky.stats.blocked, 1);
  await assert.rejects(client('t', { wait: async () => {}, fetchImpl: async () => reply(200, { errors: [{ type: 'RATE_LIMITED' }] }) }).ask('q'));
  await assert.rejects(client('t', { fetchImpl: async () => reply(401, {}) }).ask('q'), /token/);
});
