import test from 'node:test';
import assert from 'node:assert/strict';
import { publish } from '../src/index.mjs';
import { categorize } from '../src/spend.mjs';

const fakeBucket = () => { const m = new Map(); return { m, get: async k => m.has(k) ? { json: async () => JSON.parse(m.get(k)) } : null, put: async (k, v) => { m.set(k, v); } }; };
const fakeFetch = ok => async url => {
  if (url.includes('b2b.revolut.com')) return ok ? { ok: true, json: async () => [
    { id: 'a', expense_date: new Date().toISOString(), merchant: 'Openrouter', payer: 'CURSIVE AI LTD', transaction_type: 'card_payment', state: 'missing_info', spent_amount: { amount: 6330, currency: 'USD' } },
    { id: 'b', expense_date: new Date().toISOString(), merchant: 'Pret A Manger', payer: 'Someone Person', transaction_type: 'card_payment', state: 'missing_info', spent_amount: { amount: 9, currency: 'GBP' } }] } : { ok: false, status: 403 };
  if (url.includes('frankfurter')) return { ok: true, json: async () => ({ date: '2026-12-01', rates: { USD: 1.3, EUR: 1.18 } }) };
  throw new Error(`unexpected ${url}`);
};

test('vendors are categorised and compute is left out', () => {
  assert.equal(categorize('Onelink Openrouter I'), 'openrouter');
  assert.equal(categorize('Claude'), 'anthropic');
  assert.equal(categorize('Google Cloud'), null);
});

test('writes only AI spend, with no names, and keeps the last figures on failure', async () => {
  const bucket = fakeBucket();
  assert.equal(await publish({ REVOLUT_EXPENSES_KEY: 'k', SPEND_BUCKET: bucket }, new Date(), fakeFetch(true)), 'ok');
  const latest = bucket.m.get('latest.json');
  assert.ok(!latest.includes('Pret') && !latest.includes('Person') && !latest.includes('CURSIVE AI LTD'));
  assert.ok([...bucket.m.keys()].some(k => k.startsWith('daily/')));
  assert.equal(await publish({ REVOLUT_EXPENSES_KEY: 'k', SPEND_BUCKET: bucket }, new Date(), fakeFetch(false)), 'error');
  const after = JSON.parse(bucket.m.get('latest.json'));
  assert.equal(after.error, 'Revolut refused the API key');
  assert.equal(after.data.categories.find(c => c.id === 'openrouter').total, 6330);
});

test('hourly OpenRouter snapshots: one per UTC hour, kept 31 days, turned into hourly usage', async () => {
  const { addSnapshot } = await import('../src/index.mjs');
  const { hourlyUsage } = await import('../src/slack.mjs');
  const T = Date.UTC(2026, 11, 3, 10, 5);
  let s = addSnapshot(null, T - 40 * 86400000, 1, []);
  s = addSnapshot(s, T, 100, [{ name: 'Lovable collab', total: 50 }, { name: 'eval', total: 10 }]);
  s = addSnapshot(s, T + 30 * 60000, 120, [{ name: 'Lovable collab', total: 65 }, { name: 'eval', total: 10 }]);
  s = addSnapshot(s, T + 60 * 60000, 160, [{ name: 'Lovable collab', total: 95 }, { name: 'eval', total: 15 }]);
  s = addSnapshot(s, T + 90 * 60000, 170, [{ name: 'Lovable collab', total: 100 }, { name: 'eval', total: 15 }]);
  assert.equal(s.snapshots.length, 2); // the 40-day-old one is dropped; 10:05 and 11:05
  const h = hourlyUsage(s, new Date(T + 90 * 60000));
  assert.deepEqual(h.hours.map(x => [x.hourUtc, x.usd, !!x.partial]), [['2026-12-03T10:00Z', 60, false], ['2026-12-03T11:00Z', 10, true]]);
  assert.deepEqual(h.hours[0].topKeys, { 'Lovable collab': 45, eval: 5 });
});
