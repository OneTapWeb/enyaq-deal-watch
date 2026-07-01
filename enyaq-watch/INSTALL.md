# Enyaq Deal Watch — Home Assistant add-on

A daily watcher that scrapes your saved AutoTrader Enyaq search, rates any **new**
listings with the same engine as the local tool, writes the results to
`/share/enyaq`, and **emails you** a summary with the ranked `index.html` attached.

It runs entirely on the always-on mini PC (HAOS) — this Windows PC doesn't need
to be on. It bundles its own Chromium (via the Playwright base image), so there's
nothing else to install.

## Prerequisites

- Home Assistant OS with either the **Samba share** or **Advanced SSH & Web Terminal**
  add-on (so you can copy files into the add-ons folder).
- A **Gmail app password** for the sending account (see step 3).

## 1. Copy the add-on onto the mini PC

Copy this whole `enyaq-watch` folder into Home Assistant's local add-ons folder:

- **Samba:** open `\\homeassistant\addons\` and paste the `enyaq-watch` folder in, so you have `\\homeassistant\addons\enyaq-watch\`.
- **SSH:** copy it to `/addons/enyaq-watch/`.

The folder must contain `config.yaml`, `Dockerfile`, `run.js`, and the `app/` folder.

## 2. Install it

1. Home Assistant → **Settings → Add-ons → Add-on Store**.
2. Top-right **⋮ → Check for updates**, then refresh the page.
3. Under **Local add-ons** you'll see **Enyaq Deal Watch** → open it → **Install**
   (first build takes a few minutes — it downloads the Playwright/Chromium image).

## 3. Create a Gmail app password

1. The sending Google account needs **2-Step Verification** turned on.
2. Go to <https://myaccount.google.com/apppasswords>, create one named "Enyaq Watch".
3. Copy the 16-character password (no spaces).

> You can send from any Gmail account to `your-email@example.com`. Using a
> throwaway/secondary Google account as the *sender* is fine and keeps your main
> account's password out of it.

## 4. Configure

On the add-on's **Configuration** tab:

| Option | Value |
|---|---|
| `gmail_user` | the sending Gmail address |
| `gmail_app_password` | the 16-char app password from step 3 |
| `email_to` | `your-email@example.com` |
| `interval_hours` | how often to check, in hours (1–24). Default `4` |
| `search_url` | pre-filled with your AutoTrader search; change filters here if needed |

Save.

## 5. Start

**Info** tab → **Start**. Enable **Start on boot** and **Watchdog**.

- It runs **once immediately**, then every `interval_hours` (default every 4 hours). You're only emailed when a genuinely new listing appears.
- Watch the **Log** tab for the first run.
- Results appear at `\\homeassistant\share\enyaq\` — open `index.html` in a browser
  to see the ranked comparison. `listings.json` there is the live data (edit it to
  add SoH figures etc.; changes are picked up on the next run).
- You'll get an email only when genuinely new listings appear.

## Notes / limitations

- **SoH, heat pump and interior colour aren't on AutoTrader listing pages**, so new
  cars come in with those blank — the email flags this. Add SoH by editing
  `/share/enyaq/listings.json` and it'll re-score next run.
- Cross-site duplicates (a car also on Cazoo/Skoda) are skipped by a year+mileage+price match.
- Non-Enyaq promoted results and anything over £22k are skipped.
- If the first build fails on `arch`, confirm your mini PC is `amd64` or `aarch64`
  (both are supported). Keep the Playwright image tag in `Dockerfile` aligned with
  `playwright-core` in `app/package.json` if you upgrade.
