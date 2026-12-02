// Alert settings people can change from Slack by asking the bot. Stored in R2
// (alerts/settings.json); a value there overrides the Worker variable of the same name,
// which overrides the default here. Every change is kept in alerts/settings-log.json.

export const SETTINGS = {
  SPIKE_MIN_USD: { default: 100, min: 0, max: 1e6, about: 'OpenRouter spike alert: the last hour must have used at least this many dollars' },
  SPIKE_FACTOR: { default: 3, min: 0, max: 100, about: 'OpenRouter spike alert: the last hour must also be at least this many times the 30-day hourly average (0 turns this condition off, so only SPIKE_MIN_USD counts)' },
  LARGE_CHARGE_USD: { default: 10000, min: 0, max: 1e7, about: 'Post any single AI card charge of at least this many dollars' },
  LOW_BALANCE: { default: null, min: 0, max: 1e7, about: 'Alert every 10 minutes while the Tech/Software Expenditure account is below this (USD)' },
  OPENROUTER_LOW_CREDIT_USD: { default: null, min: 0, max: 1e7, about: 'Alert (at most every 3 hours) while OpenRouter credit is below this many dollars; unset means off' },
  DAILY_SUMMARY_HOUR: { default: 8, min: 0, max: 23, about: 'UTC hour after which the daily summary is posted' },
};

const KEY = 'alerts/settings.json', LOG = 'alerts/settings-log.json';

export async function loadSettings(env) {
  const stored = await env.SPEND_BUCKET.get(KEY).then(o => o?.json()).catch(() => null) ?? {};
  const out = {};
  for (const [name, spec] of Object.entries(SETTINGS)) {
    const v = stored[name] ?? env[name];
    out[name] = v === undefined || v === null || v === '' ? spec.default : Number(v);
  }
  return out;
}

export async function setSetting(env, name, value, who, now = new Date()) {
  const spec = SETTINGS[name];
  if (!spec) throw new Error(`unknown setting ${name}`);
  const v = Number(value);
  if (!Number.isFinite(v) || v < spec.min || v > spec.max) throw new Error(`${name} must be a number from ${spec.min} to ${spec.max}`);
  const before = (await loadSettings(env))[name];
  const stored = await env.SPEND_BUCKET.get(KEY).then(o => o?.json()).catch(() => null) ?? {};
  stored[name] = v;
  const meta = { httpMetadata: { contentType: 'application/json' } };
  await env.SPEND_BUCKET.put(KEY, JSON.stringify(stored), meta);
  const log = await env.SPEND_BUCKET.get(LOG).then(o => o?.json()).catch(() => null) ?? [];
  log.push({ at: now.toISOString(), setting: name, from: before, to: v, by: who });
  await env.SPEND_BUCKET.put(LOG, JSON.stringify(log.slice(-500)), meta);
  return { setting: name, from: before, to: v };
}
