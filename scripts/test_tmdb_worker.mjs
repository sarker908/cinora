import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const source = await readFile(new URL("../worker/cinehub-media-worker.js", import.meta.url), "utf8");
assert.doesNotMatch(source, /fsplus|fs\.plus\.net\.bd|FS Plus/i, "Worker must not retain the legacy media source");
const worker = (await import("data:text/javascript;base64," + Buffer.from(source).toString("base64"))).default;

const originalFetch = globalThis.fetch;
const calls = [];
globalThis.fetch = async input => {
  const url = new URL(String(input));
  calls.push(url.pathname + url.search);
  if (url.pathname === "/3/search/movie") {
    return Response.json({
      results: [{
        id: 555,
        title: "Worker Test Film",
        original_title: "Worker Test Film",
        release_date: "2020-05-01",
        poster_path: "/poster.jpg",
        backdrop_path: "/backdrop.jpg",
        vote_average: 7.5,
        genre_ids: [18],
        overview: "A test film."
      }]
    });
  }
  if (url.pathname === "/3/movie/555") {
    if (url.search.includes("keywords")) {
      return Response.json({
        production_companies: [{ id: 1, name: "Test Studio" }],
        keywords: { keywords: [{ name: "test" }] }
      });
    }
    return Response.json({ id: 555, title: "Worker Test Film", credits: { cast: [] } });
  }
  if (url.pathname === "/3/tv/789/watch/providers") {
    return Response.json({ results: { US: { flatrate: [{ provider_id: 8, provider_name: "Test Stream", display_priority: 1 }] } } });
  }
  throw new Error("Unexpected TMDB request: " + url.href);
};

try {
  const env = { TMDB_API_READ_ACCESS_TOKEN: "test-token" };
  const matchResponse = await worker.fetch(
    new Request("https://worker.test/api/tmdb/match?media_type=movie&title=Worker%20Test%20Film&year=2020"),
    env
  );
  assert.equal(matchResponse.status, 200);
  const match = await matchResponse.json();
  assert.equal(match.tmdb.id, 555);
  assert.deepEqual(match.tmdb.genre_ids, [18]);
  assert.equal(match.tmdb.production_companies[0].name, "Test Studio");

  const detailsResponse = await worker.fetch(
    new Request("https://worker.test/api/tmdb/details?media_type=movie&id=555"),
    env
  );
  assert.equal(detailsResponse.status, 200);
  assert.equal((await detailsResponse.json()).details.id, 555);

  const ottResponse = await worker.fetch(
    new Request("https://worker.test/api/tmdb/ott?media_type=tv&id=789"),
    env
  );
  assert.equal(ottResponse.status, 200);
  const ott = await ottResponse.json();
  assert.equal(ott.ott.providers[0].name, "Test Stream");

  for (const path of [
    "/api/catalog",
    "/api/catalog/sync",
    "/api/catalog/source/1",
    "/api/tv/sync",
    "/api/tv/catalog",
    "/api/tv/source/1",
    "/api/player/tracks",
    "/api/drive/inspect",
    "/api/d1/usage"
  ]) {
    const response = await worker.fetch(new Request("https://worker.test" + path), env);
    assert.equal(response.status, 404, "Legacy route should be removed: " + path);
  }

  const options = await worker.fetch(new Request("https://worker.test/api/tmdb/match", { method: "OPTIONS" }), env);
  assert.equal(options.status, 204);
  assert.equal(options.headers.get("access-control-allow-origin"), "*");
  assert(calls.some(path => path.startsWith("/3/search/movie")));
  console.log("TMDB-only Worker tests passed");
} finally {
  globalThis.fetch = originalFetch;
}
