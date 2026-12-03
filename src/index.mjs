// Every 10 minutes: read card expenses from Revolut and usage from OpenRouter, keep only
// AI-vendor spend (spend.mjs and openrouter.mjs do the filtering), and write the
// summary to the private R2 bucket `fleet-garden-spend`: latest.json, plus one copy per day
// under daily/. Fleet Garden reads it with a read-only token for that bucket. The Revolut and
// OpenRouter keys never leave this Worker.
import { fetchExpenses, fetchRates, summarize } from './spend.mjs';
import { fetchOpenRouter, summarizeOpenRouter } from './openrouter.mjs';
import { alert } from './alerts.mjs';
import { handleSlack, handleAdminDelete, handleAsk } from './slack.mjs';

const startOfLastMonth = now => new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1));
// HISTORY_FROM (YYYY-MM-DD) extends the daily and monthly history further back than last month.
const historyFrom = (env, now) => { const d = env.HISTORY_FROM ? new Date(`${env.HISTORY_FROM}T00:00:00Z`) : null; return d && d < startOfLastMonth(now) ? d : startOfLastMonth(now); };

export async function build(env, now = new Date(), fetchImpl = fetch, previous = null) {
  const sentAt = new Date().toISOString();
  let body;
  try {
    const budgets = env.SPEND_BUDGETS ? JSON.parse(env.SPEND_BUDGETS) : {};
    const [expenses, rates] = await Promise.all([
      fetchExpenses({ key: env.REVOLUT_EXPENSES_KEY, from: historyFrom(env, now), to: now, fetch: fetchImpl }),
      fetchRates({ fetch: fetchImpl }),
    ]);
    body = { sentAt, status: 'ok', updatedAt: sentAt, error: null, data: summarize(expenses, rates, now, budgets, historyFrom(env, now)) };
  } catch (error) {
    // Keep the last good figures, marked as failed, so the page says they are stale.
    body = { sentAt, status: 'error', updatedAt: previous?.updatedAt ?? null, data: previous?.data ?? null,
      error: error.upstream === 401 || error.upstream === 403 ? 'Revolut refused the API key' : String(error.message).slice(0, 200) };
  }
  if (env.OPENROUTER_MANAGEMENT_KEY) {
    try {
      const data = summarizeOpenRouter(await fetchOpenRouter({ key: env.OPENROUTER_MANAGEMENT_KEY, fetch: fetchImpl }), now);
      body.openrouter = { status: 'ok', updatedAt: sentAt, error: null, data };
    } catch (error) {
      body.openrouter = { status: 'error', updatedAt: previous?.openrouter?.updatedAt ?? null, data: previous?.openrouter?.data ?? null,
        error: error.upstream === 401 || error.upstream === 403 ? 'OpenRouter refused the management key' : String(error.message).slice(0, 200) };
    }
  }
  return body;
}

// Merge OpenRouter's daily rows into the kept history; newer figures for a day replace older ones.
export function mergeDays(history, days = []) {
  const byDate = new Map((history?.days ?? []).map(d => [d.date, d]));
  for (const d of days) { const date = String(d.date).slice(0, 10); byDate.set(date, { ...d, date }); }
  return { updatedAt: new Date().toISOString(), days: [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date)) };
}

// OpenRouter only reports usage per day, so the Worker keeps its own hourly record: the all-time
// total (and each API key's) at the first run of every UTC hour, kept 31 days, plus the latest
// reading for the hour in progress. The difference between two snapshots is that hour's usage.
export function addSnapshot(store, t, used, keys = []) {
  const reading = { t, used, keys: Object.fromEntries(keys.map(k => [k.name, k.total])) };
  const hour = new Date(t).toISOString().slice(0, 13);
  const snapshots = (store?.snapshots ?? []).filter(x => x.t > t - 31 * 86400000);
  if (!snapshots.length || new Date(snapshots.at(-1).t).toISOString().slice(0, 13) !== hour) snapshots.push(reading);
  return { snapshots, latest: reading };
}

export async function publish(env, now = new Date(), fetchImpl = fetch) {
  const previous = await env.SPEND_BUCKET.get('latest.json').then(o => o?.json()).catch(() => null);
  const body = await build(env, now, fetchImpl, previous);
  const text = JSON.stringify(body);
  const meta = { httpMetadata: { contentType: 'application/json' } };
  await env.SPEND_BUCKET.put('latest.json', text, meta);
  if (body.status === 'ok') await env.SPEND_BUCKET.put(`daily/${body.sentAt.slice(0, 10)}.json`, text, meta);
  // OpenRouter only returns the last 30 days, so keep every day we have seen in one file.
  if (body.openrouter?.status === 'ok') {
    try {
      const history = await env.SPEND_BUCKET.get('openrouter/days.json').then(o => o?.json()).catch(() => null);
      await env.SPEND_BUCKET.put('openrouter/days.json', JSON.stringify(mergeDays(history, body.openrouter.data.days)), meta);
    } catch (error) { console.error(`openrouter history failed: ${error.message}`); }
    try {
      const hourly = await env.SPEND_BUCKET.get('openrouter/hourly.json').then(o => o?.json()).catch(() => null);
      const or = body.openrouter.data;
      if (or.totalUsed != null) await env.SPEND_BUCKET.put('openrouter/hourly.json', JSON.stringify(addSnapshot(hourly, now.getTime(), or.totalUsed, or.keys)), meta);
    } catch (error) { console.error(`openrouter hourly failed: ${error.message}`); }
  }
  console.log(body.status === 'ok'
    ? `written: ${body.data.categories.map(c => `${c.id} $${Math.round(c.total)}`).join(', ')}; openrouter ${body.openrouter?.status ?? 'off'}${body.openrouter?.error ? ` (${body.openrouter.error})` : ''}`
    : `revolut failed: ${body.error}`);
  try { const sent = await alert(env, body, now, fetchImpl); if (sent.length) console.log(`slack: ${sent.length} sent`); }
  catch (error) { console.error(`alerts failed: ${error.message}`); }
  return body.status;
}

export default {
  async scheduled(_event, env, ctx) { ctx.waitUntil(publish(env)); },
  // Three routes: Slack's signed events for the AI spend bot, Stan's token-guarded /admin/delete, and stan-bot's token-guarded /ask (src/slack.mjs). Everything
  // else gets nothing.
  async fetch(request, env, ctx) {
    const { pathname } = new URL(request.url);
    if (request.method === 'POST' && pathname === '/slack/events') return handleSlack(request, env, ctx);
    if (request.method === 'POST' && pathname === '/admin/delete') return handleAdminDelete(request, env);
    if (request.method === 'POST' && pathname === '/ask') return handleAsk(request, env);
    return new Response('Not found', { status: 404 });
  },
};
