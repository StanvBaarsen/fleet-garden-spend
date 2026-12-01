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
