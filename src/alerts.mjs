// Slack alerts for #ai-spend, posted through an incoming webhook (SLACK_WEBHOOK_URL).
// Runs after each publish, from the summary the Worker just built, and keeps its own small
// state in R2 (alerts/state.json) so each alert goes out once, or on its own repeat schedule.
//
// What it posts:
// - a daily summary, on the first run after DAILY_SUMMARY_HOUR (UTC, default 8);
// - any new AI card charge of LARGE_CHARGE_USD or more (default 2000);
// - an OpenRouter spike: the last hour's usage at SPIKE_FACTOR (default 3) times the
//   30-day hourly average and at least SPIKE_MIN_USD (default 100); at most every 3 hours;
// - OpenRouter credit below OPENROUTER_LOW_CREDIT_USD (if set), at most every 3 hours;
// - the Revolut account named BALANCE_ACCOUNT below LOW_BALANCE, on every run (10 minutes)
//   until it is topped up. Needs REVOLUT_ACCOUNTS_KEY, a key that can read account balances.

const REVOLUT = 'https://b2b.revolut.com/api/1.0';
const HOUR = 3600000;
const num = (v, d) => (v === undefined || v === '' || !Number.isFinite(Number(v)) ? d : Number(v));
const usd = v => `$${Math.round(v).toLocaleString('en-US')}`;
const money = (v, cur) => `${new Intl.NumberFormat('en-GB', { style: 'currency', currency: cur, maximumFractionDigits: 0 }).format(v)}`;

export async function postSlack(webhook, text, fetchImpl = fetch) {
  const response = await fetchImpl(webhook, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text }), signal: AbortSignal.timeout(10000) });
  if (!response.ok) throw new Error(`Slack webhook returned ${response.status}`);
}

export async function fetchAccounts({ key, fetch: fetchImpl = fetch }) {
  const response = await fetchImpl(`${REVOLUT}/accounts`, { headers: { Authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(20000) });
  if (!response.ok) throw Object.assign(new Error(`Revolut /accounts returned ${response.status}`), { upstream: response.status });
  const rows = await response.json();
  if (!Array.isArray(rows)) throw new Error('Revolut /accounts returned an unexpected response');
  return rows.filter(a => a.state !== 'inactive').map(a => ({ name: String(a.name ?? ''), balance: Number(a.balance), currency: a.currency }));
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
    const large = num(env.LARGE_CHARGE_USD, 2000);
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
    const want = (env.BALANCE_ACCOUNT ?? '').trim().toLowerCase();
    const account = accounts.find(a => a.name.trim().toLowerCase() === want);
    const low = num(env.LOW_BALANCE, null);
    if (!account) {
      if (!(state.balanceErrorAt > t - 6 * HOUR)) { out.push(`:x: No Revolut account called "${env.BALANCE_ACCOUNT}". Accounts the key sees: ${accounts.map(a => a.name).join(', ') || 'none'}.`); next.balanceErrorAt = t; }
    } else if (low != null && account.balance < low) {
      out.push(`:rotating_light: *${account.name} is low: ${money(account.balance, account.currency)}* (alert below ${money(low, account.currency)}). Top it up; this repeats every 10 minutes until then.`);
    }
  }

  // Daily summary, once a day after the set hour.
  if (data && now.getUTCHours() >= num(env.DAILY_SUMMARY_HOUR, 8) && state.summaryDate !== today) {
    const yesterday = new Date(t - 24 * HOUR).toISOString().slice(0, 10);
    const y = data.days.find(d => d.date === yesterday)?.byCategory ?? {};
    const lines = data.categories.map(c => `• ${c.name}: ${usd(y[c.id] ?? 0)} yesterday, ${usd(c.total)} this month${c.projected != null && data.month?.elapsedDays >= 7 ? ` (on track for ${usd(c.projected)})` : ''}`);
    const orDay = or?.days?.find(d => d.date === yesterday);
    if (orDay) {
      const top = Object.entries(orDay.byModel).filter(([, v]) => v > 0).sort((a, b) => b[1] - a[1]).slice(0, 3).map(([m, v]) => `${m.replace(/^[^/]+\//, '')} ${usd(v)}`);
      lines.push(`• OpenRouter usage yesterday: ${usd(orDay.total)}${top.length ? `, mostly ${top.join(', ')}` : ''}${or.balance != null ? `. Credit left: ${usd(or.balance)}` : ''}`);
    }
    const cardTotal = data.categories.reduce((a, c) => a + (y[c.id] ?? 0), 0);
    out.push(`*AI spend for ${new Date(`${yesterday}T12:00:00Z`).toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long' })}: ${usd(cardTotal)} on cards*\n${lines.join('\n')}`);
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
    try { accounts = await fetchAccounts({ key: env.REVOLUT_ACCOUNTS_KEY, fetch: fetchImpl }); }
    catch (error) { accounts = new Error(error.upstream === 401 || error.upstream === 403 ? 'Revolut refused the accounts key' : error.message); }
  }
  const { messages, state: next } = decide({ body, accounts, state, env, now });
  const sent = [];
  for (const text of messages) {
    try { await postSlack(env.SLACK_WEBHOOK_URL, text, fetchImpl); sent.push(text); }
    catch (error) { console.error(`slack post failed: ${error.message}`); }
  }
  // Only save state if every message went out, so a failed post is retried next run.
  if (sent.length === messages.length) await env.SPEND_BUCKET.put('alerts/state.json', JSON.stringify(next), { httpMetadata: { contentType: 'application/json' } });
  return sent;
}
