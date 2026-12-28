# Cinemate

Cinemate is a static movie and TV discovery website. **CTG Fun is the only media inventory and playback source.** The website reads the published catalogue from Cloudflare R2 and uses TMDB for titles, genres, posters, ratings and release information.

## CTG Fun catalogue

- Movie inventory: `scripts/scan_ctgfun.py`
- Series inventory: `scripts/scan_ctgfun.py --series-only`
- Movie and series merge: `scripts/merge_ctgfun_series.py`
- Catalogue chunking and validation: `scripts/prepare_ctgfun.py`
- Movie TMDB enrichment: `scripts/enrich_movies_tmdb.py`
- TV TMDB enrichment: `scripts/enrich_tv_tmdb.py`
- Publish workflow: `.github/workflows/ctgfun-publish.yml`
- Independent inventory workflows: `.github/workflows/ctgfun-inventory.yml` and `.github/workflows/ctgfun-series-inventory.yml`

The movie and series scanners use separate checkpoints and inventories. Each scan resumes from its own checkpoint. Partial scans preserve previously published source rows. Movie and episode files are grouped by title, year, show, season and episode; duplicate source files are retained as alternate sources.

The publisher downloads the previously published CTG Fun manifest, movie chunks, TV index and episode chunks from R2 as its only TMDB metadata cache. It validates every required cache object before enrichment. A failed or incomplete cache download stops the publish. First-seen history is preserved and updated; existing R2 objects are not deleted.

## TMDB metadata

The publisher stores TMDB IDs, genres, posters, ratings and release/first-air dates in the catalogue. It caches matches and misses using the previously published CTG Fun chunks. Release, language, quality and audio labels are cleaned from TMDB search queries only; original source titles and playback URLs remain unchanged.

Set the repository Actions secret `TMDB_API_READ_ACCESS_TOKEN` to enable TMDB enrichment. Optional exact-title corrections are in `scripts/tmdb_movie_overrides.json` and `scripts/tmdb_tv_overrides.json`.

## Website behavior

- Movie genre shelves show up to 10 titles and provide See all.
- Unmatched movies remain under Other Movies.
- TV genre shelves show up to 10 shows and provide See all.
- Unmatched shows remain under Other Shows.
- Episode chunks are loaded only when a show is opened.
- Playback URLs are accepted only from the five CTG Fun hosts configured in `assets/js/app.js`.

## Validation

Run all pipeline self-tests:

```bash
python scripts/scan_ctgfun.py --self-test
python scripts/prepare_ctgfun.py --self-test
python scripts/enrich_movies_tmdb.py --self-test
python scripts/enrich_tv_tmdb.py --self-test
python scripts/merge_ctgfun_series.py --self-test
python scripts/generate_seo_pages.py --self-test
node scripts/test_tmdb_worker.mjs
```

## Hosting

The static website is deployed with GitHub Pages. The custom domain is configured through `CNAME`. The small Cloudflare Worker in `worker/` is used only for TMDB fallback lookups; it is not a media source or catalogue backend.
