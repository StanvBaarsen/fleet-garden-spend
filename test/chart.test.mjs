import test from 'node:test';
import assert from 'node:assert/strict';
import { chartSvg, validateChart } from '../src/chart.mjs';
import { answer, postCharts } from '../src/slack.mjs';

const spec = { type: 'line', title: 'OpenRouter usage doubled', labels: ['1 Nov', '2 Nov', '3 Nov'], series: [{ name: 'OpenRouter', values: [10, null, 20] }, { name: 'OpenAI', values: [1, 2, 3] }], unit: 'usd', note: 'Source' };

test('charts draw every type, use vendor colours and reject bad data', () => {
  assert.match(chartSvg(spec), /#6366F1/);
  for (const type of ['bar', 'stacked_bar']) assert.match(chartSvg({ ...spec, type, series: spec.series.map(s => ({ ...s, values: s.values.map(v => v ?? 0) })) }), /<rect/);
  assert.match(chartSvg({ ...spec, type: 'hbar', series: [spec.series[1]] }), /\$3/);
  assert.match(chartSvg({ ...spec, title: 'A <b> & c' }), /A &lt;b&gt; &amp; c/);
  assert.throws(() => validateChart({ ...spec, series: [{ name: 'x', values: [1] }] }), /one value per label/);
  assert.throws(() => validateChart({ ...spec, type: 'pie' }), /type must be/);
});

test('the bot collects charts the model draws, and posts them with the answer', async () => {
  let round = 0;
  const fakeFetch = async (url, init) => {
    if (url.includes('openai')) return { ok: true, json: async () => ({ output: round++ === 0
      ? [{ type: 'function_call', name: 'make_chart', call_id: 'c1', arguments: JSON.stringify(spec) }]
      : [{ type: 'message', content: [{ type: 'output_text', text: '*$20* yesterday.' }] }] }) };
    throw new Error(url);
  };
  const env = { OPENAI_API_KEY: 'k', SPEND_BUCKET: { get: async () => null } };
  const stats = {};
  assert.equal(await answer(env, 'chart it', [], null, fakeFetch, null, 'U1', [], null, stats), '*$20* yesterday.');
  assert.equal(stats.charts.length, 1);

  const calls = [];
  const slackFetch = async (url, init) => {
    calls.push(url);
    if (url.endsWith('files.getUploadURLExternal')) return { json: async () => ({ ok: true, upload_url: 'https://files.slack.com/up', file_id: 'F1' }) };
    if (url === 'https://files.slack.com/up') return { ok: true };
    if (url.endsWith('files.completeUploadExternal')) {
      const p = new URLSearchParams(String(init.body));
      assert.equal(p.get('initial_comment'), '*$20* yesterday.'); assert.equal(p.get('thread_ts'), '9'); assert.equal(JSON.parse(p.get('files'))[0].id, 'F1');
      return { json: async () => ({ ok: true }) };
    }
    throw new Error(url);
  };
  await postCharts({ SLACK_BOT_TOKEN: 't' }, 'C1', '9', '*$20* yesterday.', stats.charts, slackFetch, async () => new Uint8Array([1, 2, 3]));
  assert.equal(calls.length, 3);
});

test('projections draw the realised part solid and the rest dotted', () => {
  const s = { type: 'stacked_bar', title: 't', labels: ['a', 'b'], series: [{ name: 'OpenAI', values: [10, 20] }], unit: 'usd', projected: [null, 60], note: null };
  const svg = chartSvg(s);
  assert.match(svg, /url\(#hatch\)/); assert.match(svg, />Projected</); assert.match(svg, />~\$60</); assert.match(svg, />\$20 so far</);
  assert.match(chartSvg({ ...s, type: 'line' }), /stroke-dasharray="5 4"/);
  assert.throws(() => validateChart({ ...s, projected: [1] }), /one entry per label/);
  assert.throws(() => validateChart({ ...s, type: 'hbar' }), /projected works for/);
});

test('partial periods count elapsed time to the hour, today included as a fraction', async () => {
  const { partialPeriods } = await import('../src/slack.mjs');
  const latest = { data: { categories: [{ id: 'openai', name: 'OpenAI' }], days: [
    { date: '2026-11-29', byCategory: { openai: 999 } }, { date: '2026-11-30', byCategory: { openai: 100 } },
    { date: '2026-12-02', byCategory: { openai: 100 } }, { date: '2026-12-03', byCategory: { openai: 146 } }] } };
  const p = partialPeriods(latest, null, new Date('2026-12-03T11:00:00Z'));
  assert.equal(p.thisWeek.start, '2026-11-30');
  assert.equal(p.thisWeek.elapsedDays, 3.46);
  assert.equal(p.thisWeek.cardRealisedUsd, 346);
  assert.equal(p.thisWeek.cardProjectedUsd, 700);
  assert.equal(p.thisMonth.start, '2026-12-01'); assert.equal(p.thisMonth.lengthDays, 31);
});
