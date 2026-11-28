# SocialFlow Bot (Option B: Telegram + Supabase + GitHub Actions)

Zero-cost (**₱0/month**), phone-first social media monitoring & queue manager. No VPS, no PC left on, and no manual scheduling per video.

## What it does
- **Same-platform sequential rotation** (e.g. 2 Facebook accounts): checks **FB 1** first; when a service hits cooldown or daily limit, automatically rotates to **FB 2**.
- **Per-service cooldowns**: tracks `followers` (24-hour cooldown) separately from `views`, `reactions`, and `shares` so other services keep rotating cleanly.
- **Per-video rotation**: if an account has 5 TikTok videos, checks Video #1 → records cooldown → next run automatically picks Video #2, and so on.
- **Auto-detect new videos**: automatically discovers new public videos from tracked accounts (via YouTube RSS / public profile links) and saves them into Supabase.
- **Safe & compliant**: stops immediately on CAPTCHA / access restrictions and notifies you on Telegram for manual review.

---

## One-Time Setup (~10 minutes)

### 1. Create your Telegram Bot
1. Message **@BotFather** → `/newbot` → save your `TELEGRAM_BOT_TOKEN`.
2. Message **@userinfobot** → save your numeric `TELEGRAM_ALLOWED_USER_ID`.

### 2. Setup Supabase (Free Tier)
1. Create a free project at [supabase.com](https://supabase.com).
2. Open **SQL Editor** and run [`supabase/schema.sql`](supabase/schema.sql).
3. Copy your **Project URL** (`SUPABASE_URL`) and **service_role key** (`SUPABASE_SERVICE_ROLE_KEY`) from *Project Settings → API*.
4. Deploy the 24/7 Telegram webhook Edge Function:
   ```bash
   npx supabase login
   npx supabase link --project-ref YOUR_PROJECT_REF
   npx supabase secrets set \
     TELEGRAM_BOT_TOKEN=your-bot-token \
     TELEGRAM_ALLOWED_USER_ID=your-user-id \
     TELEGRAM_WEBHOOK_SECRET=any-random-secret \
     GITHUB_TOKEN=your-github-pat \
     GITHUB_REPO=your-username/your-repo
   npx supabase functions deploy telegram-webhook --no-verify-jwt
   ```
5. Register the webhook with Telegram (run once in browser or curl):
   ```text
   https://api.telegram.org/bot<TELEGRAM_BOT_TOKEN>/setWebhook?url=https://<YOUR_PROJECT_REF>.supabase.co/functions/v1/telegram-webhook&secret_token=<TELEGRAM_WEBHOOK_SECRET>
   ```

### 3. Push to GitHub & Set Secrets
1. Push this repository to GitHub (**Public repo = unlimited free Actions minutes**; all keys stay private in GitHub Secrets).
2. Go to *Settings → Secrets and variables → Actions → Secrets* and add:
   - `SUPABASE_URL`
   - `SUPABASE_SERVICE_ROLE_KEY`
   - `TELEGRAM_BOT_TOKEN`
   - `TELEGRAM_ALLOWED_USER_ID`
   - `MONITOR_TARGET_URL` (optional; leave empty to test in `DRY_RUN` mode first)
3. Done! GitHub Actions will now auto-check every 2 hours.

---

## Daily Usage (in Telegram)
- Add your 4 accounts once:
  ```text
  /addaccount youtube YT1 https://www.youtube.com/@yourchannel
  /addaccount facebook FB1 https://www.facebook.com/yourpage1
  /addaccount facebook FB2 https://www.facebook.com/yourpage2
  /addaccount tiktok TT1 https://www.tiktok.com/@yourhandle
  ```
- Paste any video link directly in chat to add it (or let auto-discovery pick up new videos automatically).
- `/list` — view accounts, videos, and active cooldowns.
- `/check` — trigger an immediate check right now.
- `/pause` / `/resume` — toggle background auto-checks.

---

## Local Development & Tests
```bash
npm install
npm test
npm run typecheck
```

## VPS health and diagnostics

Run `npm run health` on the worker host. Live GitHub Actions runs also execute this check. To run it by itself in GitHub, select **Check the runner without running the worker** when dispatching the workflow. It launches the same Playwright Chromium
used by the worker, verifies that a test page renders, reports the Chromium
and Playwright versions, checks whether Telegram credentials are configured,
and queries clock synchronization through `timedatectl` or `chronyc` on Linux.
It exits nonzero when a Linux health check fails or cannot verify clock sync.
It makes no browser requests to the monitored provider.

Install the matching browser and Linux dependencies with
`npx playwright install --with-deps chromium`. Set the variables from
`.env.example` through the service environment or an ignored, private
`.env` file. Use a persistent writable `MONITOR_DATA_DIR` on the VPS.
Use one scheduler for the worker to keep attempts serialized.

The worker writes timestamped JSON lines to `events.jsonl` in that directory.
The `screenshots/` directory contains error screens when the browser is still
available. Keep these files private and apply a retention policy on the VPS.
The `notifications/` directory keeps delivery markers so restarting the
worker does not resend an ambiguous Telegram notification. Keep it between runs. Hold alerts also claim a Supabase row before sending so separate GitHub runners cannot alert twice for the same hold.
Telegram messages use the Bot API independently of Playwright. GitHub Actions sends available error screenshots privately as part of the Telegram notification. For local runs this is enabled with `MONITOR_TELEGRAM_SCREENSHOTS=true`. For a restriction
or unconfirmed submission, use `/holds` and confirm only after an actual
provider Success. Availability checks and completed countdowns do not confirm
orders.
