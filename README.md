# Fleet Garden spend

A Cloudflare Worker that publishes Cursive's AI spend for the Spend page of
Fleet Garden (`/spend`). It holds the only credentials that can read the raw
data, so it lives in its own repository, where only Stan can push or merge.

Every 10 minutes it reads:

- card expenses from Revolut Business (an `expenses:read` key), keeping only
  charges from OpenRouter, OpenAI, Anthropic and Cursor; compute is paid on
  contracts, not cards, so it is left out;
- usage from OpenRouter (a read-only management key), by API key, model and day.

It also keeps its own hourly OpenRouter record, `openrouter/hourly.json` (since 3 December 2026): OpenRouter only reports usage per day, so the Worker stores the all-time total and each API key's total at the first run of every UTC hour, for 31 days. The bot turns that into usage per hour and per key for the last 7 days.

It writes the summary (no cardholder names, no other expenses, no keys) to the
private R2 bucket `fleet-garden-spend`: `latest.json`, plus `daily/<date>.json`.
Fleet Garden reads that bucket with a read-only token scoped to it.

## Secrets (Cloudflare, never in this repository)

| Secret | What |
|---|---|
| `REVOLUT_EXPENSES_KEY` | Revolut Business API key, Expenses read only |
| `OPENROUTER_MANAGEMENT_KEY` | OpenRouter management key, read only, for the whole organisation |
| `SLACK_WEBHOOK_URL` (optional) | Incoming webhook for the private #ai-spend channel; turns alerts on |
| `REVOLUT_ACCOUNTS_KEY` (optional) | Revolut key that can read account balances, for the low-balance alert |
| `SLACK_BOT_TOKEN`, `SLACK_SIGNING_SECRET` (optional) | The AI spend bot in Slack (app A0CNLFSLHC5) |
| `OPENAI_API_KEY` (optional) | OpenAI key the bot uses to call gpt-6.2-sol |
| `SPEND_BUDGETS` (optional) | JSON of monthly USD budgets by category id, e.g. `{"openrouter":250000}` |

## Slack alerts

`src/alerts.mjs` posts to #ai-spend after each run: a daily summary (first run after 08:00 UTC), any new AI card charge of $10,000 or more, an OpenRouter spend spike, low OpenRouter credit, and, every 10 minutes while it lasts, a low balance on the Revolut account named in `BALANCE_ACCOUNT` (threshold `LOW_BALANCE`, in that account's currency). Thresholds are Worker variables; the defaults are in the file.

## Asking the bot

Post anything in #ai-spend (it answers every message, in its thread), or message it directly. Slack sends the event to `POST /slack/events` on the Worker's workers.dev address (requests without a valid Slack signature get a 401). Only members of #ai-spend get answers. The bot answers with OpenAI's gpt-6.2-sol, from the latest summary in R2, and reads earlier messages in the thread for follow-ups. It can also change the alert settings when asked ("raise the OpenRouter hourly alert to $2,500"): those live in R2 (`alerts/settings.json`, overriding the Worker variables), and every change is logged with who asked in `alerts/settings-log.json`. The allowed settings and ranges are in `src/settings.mjs`.

## Deploying

Pushes to `main` run the tests and deploy with GitHub Actions (`.github/workflows/deploy.yml`), using a Cloudflare token that can deploy only this Worker (`CLOUDFLARE_API_TOKEN`). By hand:
`npm run deploy` with a wrangler login for the account that owns the Worker.

## Keep in step with Fleet Garden

Fleet Garden validates what it reads. If a vendor category is added or renamed
in `src/spend.mjs`, make the same change in Fleet Garden's `server/spend.mjs`
(in `cursive-labs/platforms-team`), or it will reject the summary.

`npm test` runs the tests.

## Deleting a bot message remotely

`scripts/delete-message.sh <permalink or ts>` deletes one of the bot's own messages in #ai-spend. It calls `POST /admin/delete` on the Worker with the token in `~/.config/fleet-garden-spend/admin_token` (work laptop only). The same token is the GitHub secret `ADMIN_TOKEN`, which the deploy workflow sets as the Worker secret on every deploy; to rotate it, write a new token to that file and run `gh secret set ADMIN_TOKEN < ~/.config/fleet-garden-spend/admin_token`, then redeploy.

## stan-bot asks here too

stan-bot (Stan's own Slack assistant, a separate app in `~/Desktop/cursive/ops/stan-bot`) hands spend questions from his DMs to `POST /ask`, with `Authorization: Bearer <ASK_TOKEN>` and JSON `{ question, history, who, deletable }`. The Worker answers exactly as the AI spend bot would (same model, data, charts and alert settings, changes logged under `who`) and returns `{ text, charts: [{ title, png }], deleted, quiet }`; stan-bot posts the text, uploads the PNGs and deletes its own messages listed in `deleted`. The token is in `~/.config/fleet-garden-spend/ask_token` (work laptop), the GitHub secret `ASK_TOKEN` (set as the Worker secret on every deploy) and stan-bot's Worker secret `SPEND_ASK_TOKEN`. To rotate it, change all three and redeploy both Workers.
