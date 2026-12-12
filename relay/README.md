# NEHub Discogs relay

A tiny Cloudflare Worker that keeps a Discogs token secret and returns the vinyl versions of an album for the NEHub prototype.

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/boblewis75-boop/Nehub-prototype/tree/main/relay)

During setup Cloudflare asks for `DISCOGS_TOKEN`: paste a Discogs personal access token (Discogs › Settings › Developers › Generate new token).

`GET /variants?artist=...&title=...` returns `{ master, versions: [{ id, title, format, label, catno, country, year, thumb }] }`.

`GET /health` reports whether the token is set and whether Discogs accepts it (it never shows the token). `GET /master?artist=...&title=...` returns just the Discogs master id, so the app can read versions straight from Discogs.
