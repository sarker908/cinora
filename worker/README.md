# Cinora API Worker

This is the private-backend foundation for the Cinora frontend.

## Current endpoints

- `GET /api/health`: reports which backend bindings are configured.
- `GET /api/catalog?type=movie|tv|all`: reads published titles from D1.
- `GET /api/search?q=...`: searches the published local catalog.
- `GET /api/tmdb/search?q=...&type=movie|tv|multi`: securely proxies TMDB search.

## Before deploying

1. Create a dedicated D1 database named `cinora-db`.
2. Replace the placeholder `database_id` in `wrangler.jsonc` with the new database ID.
3. Apply `schema.sql` to that database.
4. Set secrets with Wrangler. Never put keys in this repository:
   - `TMDB_API_READ_ACCESS_TOKEN`
   - `DOODSTREAM_API_KEY`
5. Deploy this Worker only after checking the bindings and secrets.

The existing CineHub Worker is separate and must not be modified for Cinora.

## D1 schema

The schema supports both movies and TV series. Video records can be linked to a movie or to a TV title, with season and episode numbers available for future episode grouping.

## Not implemented yet

The DoodStream folder scanner, safe TMDB matching, scheduled synchronization, title detail endpoint, and playback endpoint will be added after the API behavior and folder structure are confirmed.