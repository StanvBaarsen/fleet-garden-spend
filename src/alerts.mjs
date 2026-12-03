// Slack alerts for #ai-spend, posted through an incoming webhook (SLACK_WEBHOOK_URL).
// Runs after each publish, from the summary the Worker just built, and keeps its own small
// state in R2 (alerts/state.json) so each alert goes out once, or on its own repeat schedule.
//
// What it posts:
// - a daily summary, on the first run after DAILY_SUMMARY_HOUR (UTC, default 8);
// - any new AI card charge of LARGE_CHARGE_USD or more (default 10000; routine $6k OpenRouter top-ups stay quiet);
// - an OpenRouter spike: the last hour's usage at SPIKE_FACTOR (default 3) times the
//   30-day hourly average and at least SPIKE_MIN_USD (default 100); at most every 3 hours;
// - OpenRouter credit below OPENROUTER_LOW_CREDIT_USD (if set), at most every 3 hours;
// - the Revolut account named BALANCE_ACCOUNT below LOW_BALANCE, on every run (10 minutes)
//   until it is topped up. Needs REVOLUT_ACCOUNTS_KEY (reads balances) and, since that key has
//   signing keys, REVOLUT_ACCOUNTS_SIGNING_KEY (the Ed25519 private key, PEM).

import { loadSettings } from './settings.mjs';

const REVOLUT = 'https://b2b.revolut.com/api/1.0';
const HOUR = 3600000;
const num = (v, d) => (v === undefined || v === '' || !Number.isFinite(Number(v)) ? d : Number(v));
const usd = v => `$${Math.round(v).toLocaleString('en-US')}`;
const money = (v, cur) => `${new Intl.NumberFormat('en-GB', { style: 'currency', currency: cur, maximumFractionDigits: 0 }).format(v)}`;

// A line holding only DIVIDER becomes a Slack divider (a horizontal rule); mrkdwn has none.
export const DIVIDER = '<divider>';
export function slackPayload(text) {
  const parts = text.split(`\n${DIVIDER}\n`);
  if (parts.length === 1) return { text };
  return {
    text: parts.join('\n\n'),
    blocks: parts.flatMap((part, i) => [...(i ? [{ type: 'divider' }] : []), { type: 'section', text: { type: 'mrkdwn', text: part } }]),
  };
}

export async function postSlack(webhook, text, fetchImpl = fetch) {
  const response = await fetchImpl(webhook, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(slackPayload(text)), signal: AbortSignal.timeout(10000) });
  if (!response.ok) throw new Error(`Slack webhook returned ${response.status}`);
}

// Revolut keys with signing keys need every request signed: Ed25519 over
// timestamp + METHOD + path + query + body, base64, in Revolut-Api-Signature
// (developer.revolut.com/docs/guides/api-console/make-a-request, read 2 Dec 2026).
async function signedHeaders(pem, method, path, query = '', body = '') {
  const der = Uint8Array.from(atob(pem.replace(/-----[^-]+-----|\s/g, '')), ch => ch.charCodeAt(0));
  const key = await crypto.subtle.importKey('pkcs8', der, { name: 'Ed25519' }, false, ['sign']);
  const ts = String(Date.now());
  const sig = new Uint8Array(await crypto.subtle.sign({ name: 'Ed25519' }, key, new TextEncoder().encode(ts + method + path + query + body)));
  return { 'Revolut-Api-Timestamp': ts, 'Revolut-Api-Signature': btoa(String.fromCharCode(...sig)) };
}

// Returns only the named account: the key can see every balance, and nothing else leaves here.
export async function fetchAccount({ key, signingKey, name, fetch: fetchImpl = fetch }) {
  const path = '/api/1.0/accounts';
  const headers = { Authorization: `Bearer ${key}`, ...(signingKey ? await signedHeaders(signingKey, 'GET', path) : {}) };
  const response = await fetchImpl(`https://b2b.revolut.com${path}`, { headers, signal: AbortSignal.timeout(20000) });
  if (!response.ok) throw Object.assign(new Error(`Revolut /accounts returned ${response.status}`), { upstream: response.status });
  const rows = await response.json();
  if (!Array.isArray(rows)) throw new Error('Revolut /accounts returned an unexpected response');
  const want = String(name).trim().toLowerCase();
  const a = rows.find(r => r.state !== 'inactive' && String(r.name ?? '').trim().toLowerCase() === want);
  if (!a) throw new Error(`no active Revolut account called "${name}"`);
  return { name: a.name, balance: Number(a.balance), currency: a.currency };
}

const chargeKey = c => `${c.at}|${c.category}|${c.amount}|${c.currency}`;

// Pure: given the fresh summary, the previous alert state and the time, which messages to send
// and the next state. `accounts` is null when the balance check is off, or an Error if it failed.
export function decide({ body, accounts, state = {}, env = {}, now = new Date() }) {
  const out = [], next = { ...state };
  const t = now.getTime(), today = now.toISOString().slice(0, 10);
  const data = body?.status === 'ok' ? body.data : null;
  const or = body?.openrouter?.status === 'ok' ? body.openrouter.data : null;

  // Large card charges: remember what has been seen; on the very first run, only remember.
  if (data) {
    const large = num(env.LARGE_CHARGE_USD, 10000);
    const keys = data.charges.map(chargeKey);
    if (Array.isArray(state.seenCharges)) {
      const seen = new Set(state.seenCharges);
      for (const c of data.charges) if (!seen.has(chargeKey(c)) && c.usd >= large) {
        const name = data.categories.find(x => x.id === c.category)?.name ?? c.vendor;
        out.push(`:credit_card: *${name} card charge of ${c.currency === 'USD' ? usd(c.amount) : `${money(c.amount, c.currency)} (${usd(c.usd)})`}* on ${c.at.slice(0, 10)}.`);
      }
    }
    next.seenCharges = keys.slice(0, 3000);
  }

  // OpenRouter: hourly usage from the all-time total, sampled every run.
  if (or && or.totalUsed != null) {
    const samples = (state.orSamples ?? []).filter(s => s.t > t - 3 * HOUR);
    samples.push({ t, used: or.totalUsed });
    next.orSamples = samples;
    const hourAgo = samples.find(s => s.t <= t - 50 * 60000 && s.t >= t - 70 * 60000);
    const days = or.days ?? [];
    const avgHour = days.length ? days.reduce((a, d) => a + d.total, 0) / days.length / 24 : null;
    if (hourAgo && avgHour) {
      const lastHour = (or.totalUsed - hourAgo.used) * HOUR / (t - hourAgo.t);
      if (lastHour >= num(env.SPIKE_FACTOR, 3) * avgHour && lastHour >= num(env.SPIKE_MIN_USD, 100) && !(state.spikeAt > t - 3 * HOUR)) {
        out.push(`:chart_with_upwards_trend: *OpenRouter spend spike:* ${usd(lastHour)} in the last hour, against ${usd(avgHour)} an hour on average over the last ${days.length} days.`);
        next.spikeAt = t;
      }
    }
    // The all-time total at the first run of each day: the difference between two days is a
    // day's usage, accurate to one run (10 minutes).
    if (state.orDayStart?.date !== today) { next.orDayStart = { date: today, used: or.totalUsed }; next.orPrevDayStart = state.orDayStart ?? null; }
    const low = num(env.OPENROUTER_LOW_CREDIT_USD, null);
    if (low != null && or.balance != null && or.balance < low && !(state.orLowAt > t - 3 * HOUR)) {
      out.push(`:warning: *OpenRouter credit is low:* ${usd(or.balance)} left (alert below ${usd(low)}).`);
      next.orLowAt = t;
    }
  }

  // Revolut account balance: repeat every run while it is low.
  if (accounts instanceof Error) {
    if (!(state.balanceErrorAt > t - 6 * HOUR)) { out.push(`:x: Could not read the Revolut balance: ${accounts.message}.`); next.balanceErrorAt = t; }
  } else if (accounts) {
    const account = accounts;
    const low = num(env.LOW_BALANCE, null);
    if (low != null && account.balance < low) {
      out.push(`:rotating_light: *${account.name} is low: ${money(account.balance, account.currency)}* (alert below ${money(low, account.currency)}). Top it up in <https://business.revolut.com|Revolut Business> (Move money between your accounts); this repeats every 10 minutes until then.`);
    }
  }

  // Daily summary, once a day after the set hour. Only vendors with spend are listed.
  if (data && now.getUTCHours() >= num(env.DAILY_SUMMARY_HOUR, 8) && state.summaryDate !== today) {
    const dayStr = k => new Date(t - k * 24 * HOUR).toISOString().slice(0, 10);
    const yesterday = dayStr(1), week = [1, 2, 3, 4, 5, 6, 7].map(dayStr);
    const y = data.days.find(d => d.date === yesterday)?.byCategory ?? {};
    const dayTotal = date => Object.values(data.days.find(d => d.date === date)?.byCategory ?? {}).reduce((a, b) => a + b, 0);
    const cardTotal = dayTotal(yesterday), cardAvg = week.reduce((a, d) => a + dayTotal(d), 0) / 7;
    const lines = [`*Cards: ${usd(cardTotal)}* (7-day average ${usd(cardAvg)} a day)`];
    for (const c of data.categories) {
      if (!(y[c.id] > 0)) continue;
      let note = '';
      if (c.id === 'openrouter') {
        const topUps = data.charges.filter(x => x.category === 'openrouter' && x.at.slice(0, 10) === yesterday);
        const same = topUps.length > 1 && topUps.every(x => x.amount === topUps[0].amount && x.currency === topUps[0].currency);
        if (topUps.length) note = ` (${topUps.length} credit top-up${topUps.length > 1 ? 's' : ''}${same ? ` of ${usd(topUps[0].usd)}` : ''})`;
      }
      lines.push(`• ${c.name}: ${usd(y[c.id])}${note}`);
    }

    if (or) {
      // OpenRouter's dates can carry a time ("2026-12-01 00:00:00").
      const orDays = (or.days ?? []).map(d => ({ ...d, date: String(d.date).slice(0, 10) }));
      const orDay = orDays.find(d => d.date === yesterday);
      const fromSamples = next.orPrevDayStart?.date === yesterday && next.orDayStart?.date === today ? next.orDayStart.used - next.orPrevDayStart.used
        : state.orPrevDayStart?.date === yesterday && state.orDayStart?.date === today ? state.orDayStart.used - state.orPrevDayStart.used : null;
      const used = orDay?.total ?? fromSamples;
      const recent = orDays.filter(d => week.includes(d.date));
      const avg = recent.length ? recent.reduce((a, d) => a + d.total, 0) / recent.length : null;
      const top5 = days => {
        const m = new Map();
        for (const d of days) for (const [k, v] of Object.entries(d.byModel)) m.set(k, (m.get(k) ?? 0) + v);
        return [...m].filter(([, v]) => v >= 1).sort((a, b) => b[1] - a[1]).slice(0, 5).map(([k, v]) => `• ${k.replace(/^[^/]+\//, '')}: ${usd(v)}`);
      };
      if (used != null) {
        lines.push('', `*Of which OpenRouter usage: ${usd(used)}*${avg != null ? ` (7-day average ${usd(avg)} a day)` : ''}`, ...(orDay ? top5([orDay]) : []));
      } else if (recent.length) {
        lines.push('', `*Of which OpenRouter usage, last ${recent.length} days: ${usd(recent.reduce((a, d) => a + d.total, 0))}* (${usd(avg)} a day)`, ...top5(recent));
      }
    }

    const spent = data.categories.filter(c => c.total > 0);
    if (spent.length) {
      const total = spent.reduce((a, c) => a + c.total, 0);
      lines.push(DIVIDER, `*${new Date(t).toLocaleDateString('en-GB', { month: 'long' })} so far (${usd(total)}):*`,
        ...spent.map(c => `• ${c.name}: ${usd(c.total)}${c.projected != null && data.month?.elapsedDays >= 7 ? ` (on track for ${usd(c.projected)})` : ''}`));
    }
    out.push(`*AI spend, ${new Date(`${yesterday}T12:00:00Z`).toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long' })}*\n\n${lines.join('\n')}`);
    next.summaryDate = today;
  }

  if (body?.status === 'error' && !(state.revolutErrorAt > t - 6 * HOUR)) { out.push(`:x: The spend Worker could not read Revolut expenses: ${body.error}.`); next.revolutErrorAt = t; }
  return { messages: out, state: next };
}

export async function alert(env, body, now = new Date(), fetchImpl = fetch) {
  if (!env.SLACK_WEBHOOK_URL) return [];
  const state = await env.SPEND_BUCKET.get('alerts/state.json').then(o => o?.json()).catch(() => null) ?? {};
  let accounts = null;
  if (env.REVOLUT_ACCOUNTS_KEY && env.BALANCE_ACCOUNT) {
    try { accounts = await fetchAccount({ key: env.REVOLUT_ACCOUNTS_KEY, signingKey: env.REVOLUT_ACCOUNTS_SIGNING_KEY, name: env.BALANCE_ACCOUNT, fetch: fetchImpl }); }
    catch (error) { accounts = new Error(error.upstream === 401 || error.upstream === 403 ? 'Revolut refused the accounts key' : error.message); }
  }
  // Settings changed from Slack (src/settings.mjs) override the Worker variables.
  const { messages, state: next } = decide({ body, accounts, state, env: { ...env, ...(await loadSettings(env)) }, now });
  const sent = [];
  for (const text of messages) {
    try { await postSlack(env.SLACK_WEBHOOK_URL, text, fetchImpl); sent.push(text); }
    catch (error) { console.error(`slack post failed: ${error.message}`); }
  }
  // Only save state if every message went out, so a failed post is retried next run.
  if (sent.length === messages.length) await env.SPEND_BUCKET.put('alerts/state.json', JSON.stringify(next), { httpMetadata: { contentType: 'application/json' } });
  return sent;
}
