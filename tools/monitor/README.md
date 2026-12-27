# Uptime monitor

A Cloudflare Worker that asks `/api/health/ready` every five minutes and sends email through Brevo. It runs outside Azure and Supabase, so it still works when they do not.

| Email | When | To |
|---|---|---|
| A problem, or another problem instead of it | Two failed checks in a row | `ALERT_TO` |
| The problem is over | Two good checks in a row | `ALERT_TO` |
| Daily update | The first check from 08:00, Israel time | `DAILY_TO` |

**A day without the daily update means that the monitor itself stopped.** Nothing else reports that. An outage of Brevo stops all the emails too.

## Setup
Do it after the site answers `ready` ([`go-live.md`](../../docs/runbooks/go-live.md), step 11). Run the commands from the main folder of the repository, on a clean checkout, with Node 22.19 or newer.

1. In Brevo, create an API key for the monitor only. **Why:** it can be replaced without touching the system. If Brevo limits keys to known IP addresses, that limit blocks the monitor: Cloudflare has no fixed address.
2. Sign in to Cloudflare: `npx wrangler@4 login`
3. Deploy. It also creates the storage of the state: `npx wrangler@4 deploy --config tools/monitor/wrangler.toml`
   Wrangler may write the id of the storage into `wrangler.toml`. It is not a secret; commit it.
4. Save each setting as a secret: `npx wrangler@4 secret put READY_URL --config tools/monitor/wrangler.toml`, and the same for the others. The command asks for the value, so it stays out of the command history. Until all are saved, a run stops and its log names the missing ones.

| Secret | Value |
|---|---|
| `READY_URL` | The full address of `/api/health/ready` on the site |
| `BREVO_API_KEY` | The key from step 1 |
| `SENDER_EMAIL` | A sender that Brevo has verified |
| `DAILY_TO` | Who gets the daily update |
| `ALERT_TO` | Who gets a problem and its end. Several addresses: separated by commas |

**Why secrets:** this repository is public, so no address is written in it.

5. Within five minutes after 08:00 the first daily update arrives. If it does not: `npx wrangler@4 tail reinex-monitor --config tools/monitor/wrangler.toml` shows the error of the next run.
6. Test the alert: save `READY_URL` with a wrong address. Within about ten minutes an alert reaches every address. Save the right one again, and the end of the problem arrives.

What to do when an alert arrives: [`outage.md`](../../docs/runbooks/outage.md). Before a planned go-live, expect an alert while the database and the deployed version differ.
