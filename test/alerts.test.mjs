import test from 'node:test';
import assert from 'node:assert/strict';
import { decide, slackPayload } from '../src/alerts.mjs';

const now = new Date('2026-12-02T09:05:00Z');
const charge = (usd, at = '2026-12-02T08:00:00Z') => ({ at, category: 'openrouter', vendor: 'Openrouter', amount: usd, currency: 'USD', usd });
const body = (charges, or) => ({ status: 'ok', data: { charges, categories: [{ id: 'openrouter', name: 'OpenRouter', total: 9000, projected: 120000 }], days: [{ date: '2026-12-01', byCategory: { openrouter: 6330 } }] }, openrouter: or ? { status: 'ok', data: or } : undefined });

test('a large charge is posted once, and not on the first run', () => {
  const first = decide({ body: body([charge(16330)]), state: { summaryDate: '2026-12-02' }, now });
  assert.equal(first.messages.length, 0);
  const second = decide({ body: body([charge(16330), charge(16330, '2026-12-02T09:00:00Z'), charge(50, '2026-12-02T09:01:00Z')]), state: first.state, now });
  assert.equal(second.messages.length, 1);
  assert.match(second.messages[0], /OpenRouter card charge of \$16,330/);
  assert.equal(decide({ body: body([charge(16330), charge(16330, '2026-12-02T09:00:00Z')]), state: second.state, now }).messages.length, 0);
});

test('daily summary goes out once after 08:00 UTC', () => {
  const r = decide({ body: body([]), state: { seenCharges: [] }, now });
  assert.equal(r.messages.length, 1);
  assert.match(r.messages[0], /Tuesday 1 December\*\n\n\*Cards: \$6,330\*/);
  assert.equal(decide({ body: body([]), state: r.state, now }).messages.length, 0);
  assert.equal(decide({ body: body([]), state: { seenCharges: [] }, now: new Date('2026-12-02T07:50:00Z') }).messages.length, 0);
});

test('low balance repeats every run', () => {
  const env = { BALANCE_ACCOUNT: 'Tech/Software Expenditure', LOW_BALANCE: '5000' };
  const state = { seenCharges: [], summaryDate: '2026-12-02' };
  const low = { name: 'Tech/Software Expenditure', balance: 1200, currency: 'USD' };
  const a = decide({ body: body([]), accounts: low, state, env, now });
  assert.match(a.messages[0], /low: US\$1,200/);
  assert.equal(decide({ body: body([]), accounts: low, state: a.state, env, now }).messages.length, 1);
  assert.equal(decide({ body: body([]), accounts: { ...low, balance: 9000 }, state, env, now }).messages.length, 0);
  assert.match(decide({ body: body([]), accounts: new Error('no active Revolut account called "x"'), state, env, now }).messages[0], /Could not read the Revolut balance/);
});

test('OpenRouter spike against the 30-day hourly average', () => {
  const or = used => ({ totalUsed: used, balance: 10000, days: Array.from({ length: 30 }, (_, i) => ({ date: `2026-11-${String(i + 1).padStart(2, '0')}`, total: 2400, byModel: {} })) });
  const state = { seenCharges: [], summaryDate: '2026-12-02', orSamples: [{ t: now.getTime() - 3600000, used: 1000 }] };
  assert.equal(decide({ body: body([], or(1200)), state, now }).messages.length, 0);
  const r = decide({ body: body([], or(1500)), state, now });
  assert.match(r.messages[0], /spike:\* \$500 in the last hour, against \$100/);
  assert.equal(decide({ body: body([], or(1600)), state: { ...r.state, orSamples: state.orSamples }, now }).messages.length, 0);
});

test('the daily summary puts the month under a Slack divider', () => {
  const text = decide({ body: body([]), state: { seenCharges: [] }, now }).messages[0];
  assert.match(text, /\n<divider>\n\*December so far \(\$[\d,]+\):\*\n• /);
  const p = slackPayload(text);
  assert.deepEqual(p.blocks.map(b => b.type), ['section', 'divider', 'section']);
  assert.doesNotMatch(p.text, /<divider>/);
  assert.deepEqual(slackPayload('plain'), { text: 'plain' });
});
