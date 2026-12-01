# Fleet Garden spend

A Cloudflare Worker that publishes Cursive's AI spend for the Spend page of
Fleet Garden (`/spend`). It holds the only credentials that can read the raw
data, so it lives in its own repository, where only Stan can push or merge.

Every 10 minutes it reads:

- card expenses from Revolut Business (an `expenses:read` key), keeping only
  charges from OpenRouter, OpenAI, Anthropic and Cursor; compute is paid on
  contracts, not cards, so it is left out;
- usage from OpenRouter (a read-only management key), by API key, model and day.

It writes the summary (no cardholder names, no other expenses, no keys) to the
private R2 bucket `fleet-garden-spend`: `latest.json`, plus `daily/<date>.json`.
Fleet Garden reads that bucket with a read-only token scoped to it.

## Secrets (Cloudflare, never in this repository)

| Secret | What |
|---|---|
| `REVOLUT_EXPENSES_KEY` | Revolut Business API key, Expenses read only |
| `OPENROUTER_MANAGEMENT_KEY` | OpenRouter management key, read only, for the whole organisation |
| `SPEND_BUDGETS` (optional) | JSON of monthly USD budgets by category id, e.g. `{"openrouter":250000}` |

## Deploying

Pushes to `main` run the tests and deploy with GitHub Actions (`.github/workflows/deploy.yml`), using a Cloudflare token that can deploy only this Worker (`CLOUDFLARE_API_TOKEN`). By hand:
`npm run deploy` with a wrangler login for the account that owns the Worker.

## Keep in step with Fleet Garden

Fleet Garden validates what it reads. If a vendor category is added or renamed
in `src/spend.mjs`, make the same change in Fleet Garden's `server/spend.mjs`
(in `cursive-labs/platforms-team`), or it will reject the summary.

`npm test` runs the tests.
