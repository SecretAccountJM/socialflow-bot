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
