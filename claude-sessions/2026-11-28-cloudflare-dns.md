# 2026-11-28: Worker deployed, DNS move to Cloudflare in progress

Follows `2026-11-28-launch-prep.md`. Paused here; pick up at "Where we stopped".

## Done by the user (checked from the terminal)

- `wrangler login` done. The `818-chat` Worker was uploaded with `wrangler deploy`, then the three secrets were set: `GEMINI_API_KEY`, `MONGODB_URI` and `ADMIN_PASSWORD_HASH`. The current version is the one created by the last secret change. `wrangler secret list` shows all three.
- The dashboard shows "No URLs enabled": the Worker has no `workers.dev` address and no custom domain yet, so nothing can reach it (0 invocations). `wrangler.toml` does not turn `workers.dev` off; the account probably has not chosen a `workers.dev` subdomain. Enabling it (Settings, then Domains & Routes) is optional and only useful for testing.
- Workers Paid: not confirmed yet. Signup and login need it (about 35 ms of CPU against the free plan's 10 ms).

## DNS move to Cloudflare

- Why: a Worker custom domain (`api.818accountingserve.com`) only works on a zone that Cloudflare runs. GoDaddy cannot point a subdomain at a Worker, the partial (CNAME) setup needs the Business plan, and using the `workers.dev` address from the site would make the login cookie cross-site, which browsers block.
- The domain stays registered at GoDaddy. Only the nameservers move. Not a transfer.
- Records at GoDaddy before the move: 4 apex `A` records for GitHub Pages, `www` CNAME to the GitHub Pages host, SPF TXT, `_dmarc` TXT, plus two CNAMEs the quick scan found: `_domainconnect` (a GoDaddy default) and `_acme-challenge` (delegated to Cloudflare certificate validation, kept). DNSSEC is off. There are no MX records, so the domain cannot receive email before or after the move.
- In Cloudflare: added the site with "Connect a domain" and the Free plan, imported records with Quick scan, and left the AI and bot settings at their defaults. All 9 records were set to DNS only (grey cloud), so GitHub Pages keeps serving the site and renewing its own certificate. Ignored the "not fully protected" and "only allow Cloudflare IPs at your origin" notices, since they apply to proxied traffic. The API record will be proxied automatically when the custom domain is added.
- Cloudflare assigned two nameservers (shown on the zone's Overview page).

## Where we stopped

When this log was written, the public nameservers were still GoDaddy's: either not yet saved at GoDaddy or not yet spread. Next:

1. At GoDaddy: My Products, then the domain's DNS, then Nameservers, Change, "I'll use my own nameservers". Replace both GoDaddy nameservers with the two Cloudflare ones and save.
2. Wait for Cloudflare to show the domain as Active (usually minutes to a few hours, at most about a day). Check with `dig +short NS 818accountingserve.com`.
3. Worker `818-chat`, Domains, Add custom domain: `api.818accountingserve.com`.
4. Test `https://api.818accountingserve.com/auth/me` (it should answer "Please log in"), then the chat, signup and Garo's login against the live API.
5. Only then push `full` and merge into `main`. `main` has a newer commit on GitHub (a Pages workflow), so merge that into `full` first. Merging before step 4 breaks the live chat and portal, because the site already calls the API address.

## Still open from launch prep

- Workers Paid upgrade.
- Email: set up a mailbox and add its MX records in Cloudflare (DNS now lives there).
- Copy `~/818-private-backup` off this machine, then remove `Admin_Pass` from `.env`.
- Content placeholders (social links, third testimonial, Garo's credentials), password reset, Turnstile, a US West Atlas cluster.
