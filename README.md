# Enyaq Deal Watch — Home Assistant add-on repository

A Home Assistant add-on that watches an AutoTrader search for used Skoda Enyaq
listings, rates each new one against a set of buying criteria, writes a ranked
`index.html` to `/share/enyaq`, and emails a summary (Gmail) when new cars appear.

## Install (from this repository)

1. Home Assistant → **Settings → Add-ons → Add-on Store**.
2. Top-right **⋮ → Repositories**, paste this repo's URL, **Add**, then close.
3. Refresh; under a new **Enyaq Deal Watch Add-ons** section, open **Enyaq Deal Watch** → **Install** (first build downloads the Playwright/Chromium image — a few minutes).
4. **Configuration** tab — set:
   - `gmail_user` — sending Gmail address
   - `gmail_app_password` — 16-char Gmail app password (myaccount.google.com/apppasswords; 2FA required)
   - `email_to` — where alerts go
   - `interval_hours` — how often to check (default 4)
   - `search_url` — your AutoTrader search (pre-filled)
5. **Info** tab → enable **Start on boot** + **Watchdog** → **Start**.

Results appear in `/share/enyaq/` (`index.html` = ranked comparison, `listings.json` = live data you can edit). You're emailed only when a genuinely new listing appears.

See [`enyaq-watch/INSTALL.md`](enyaq-watch/INSTALL.md) for full detail and notes.
