# Cinora

Cinora is a static movie and TV discovery website. The media catalogue and playback links are built from the FS Plus directory index.

## FS Plus media index

- Scanner: `scripts/sync_fsplus.py`
- Generated index: `data/fsplus.json`
- Automation: `.github/workflows/fsplus-sync.yml`
- Runs on GitHub-hosted runners every 12 hours and can also be started manually from **Actions → FS Plus media index → Run workflow**.
- Uses Python's standard library. It reads directory listings only and never downloads video files.
- The scanner publishes a validated partial index after each 50-directory checkpoint, then publishes a final complete index after the full scan succeeds. Existing non-South-Indian entries and curated South Indian hits are retained during a partial rescan, and a failed scan leaves the last published checkpoint available.
- The website checks for index updates every 45 seconds, so new movies and episodes appear while scanning continues. The library count shows a scanning indicator until the scan is complete.
- The scanner aborts on directory errors, empty results, safety limits, invalid output, or an unexpectedly large reduction. It writes through a temporary file and only replaces the previous index after validation.
- The frontend reads the static JSON index. Movie matching uses normalized title and year; TV matching uses show, season, and episode.
- Playback uses the existing HTML5 player and direct FS Plus URLs. Browser support depends on the video container and codec.

## Local scanner checks

```bash
python scripts/sync_fsplus.py --self-test
python scripts/sync_fsplus.py
```

The scan requires network access to `https://fs.plus.net.bd/`. The scanner's output is committed by GitHub Actions only when the generated JSON changes.

## Hosting and legacy backend

The website remains static and can continue to be hosted with GitHub Pages. The existing `worker/` directory and Cloudflare resources are retained for now; they are not used by the new FS Plus scanning or direct-playback path. Do not delete legacy database or Worker resources until any remaining consumers have been checked.

## TV genres at scan time

`scripts/enrich_tv_tmdb.py` runs after the catalogue is split and adds a small `tmdb` object
(name, poster, rating, genres) to every show in `data/fsplus-tv-shows.json`. The website groups the TV
page by genre from that data, so visitors do not trigger a TMDB lookup per show.

1. In the repository go to **Settings → Secrets and variables → Actions → New repository secret**.
2. Name it `TMDB_API_READ_ACCESS_TOKEN` and paste the *API Read Access Token* from your TMDB account
   (Settings → API). A v3 key can be used instead, as `TMDB_API_KEY`.
3. Run the **FS Plus media index** workflow once. The first run looks up every show (about two minutes);
   later scans reuse the previous index for 30 days and only look up new shows.

Without the secret the step is skipped and the site falls back to on-demand lookups. A TMDB outage or
bad token never blocks publishing and never removes existing metadata. Shows TMDB cannot identify appear
under "Other Shows"; fix them by adding `"<show id or exact title>": <TMDB TV id>` to
`scripts/tmdb_tv_overrides.json`.
