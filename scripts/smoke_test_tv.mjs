import { chromium } from "playwright";
import assert from "node:assert/strict";

const SITE = process.env.CINEMATE_URL || "https://cinemate.fun";
const ALLOWED_HOSTS = new Set([
  "dl.ctgfun.com",
  "movie.ctgfun.com",
  "data.ctgfun.com",
  "ftp.ctgfun.com",
  "media.ctgfun.com",
]);

async function tryBrowserPlayback(page, buttons, label) {
  const candidates = await buttons.evaluateAll(items =>
    items.map((button, index) => ({ index, fileName: button.dataset.fileName || "" }))
      .filter(item => /\.(mp4|m4v|webm)$/i.test(item.fileName))
      .slice(0, 3)
  );
  if (!candidates.length) {
    return { tested: false, playing: false, reason: "No MP4/M4V/WebM source was listed" };
  }
  const failures = [];
  for (const candidate of candidates) {
    await buttons.nth(candidate.index).click();
    await page.locator("#playerModal").waitFor({ state: "visible", timeout: 30000 });
    const video = page.locator("#moviePlayer");
    const currentSrc = await video.evaluate(element => element.currentSrc || element.src);
    assert(currentSrc, label + " player did not receive a media URL");
    const host = new URL(currentSrc).hostname;
    assert(ALLOWED_HOSTS.has(host), label + " playback URL is not on an approved CTG Fun host: " + host);
    try {
      await page.waitForFunction(() => {
        const element = document.querySelector("#moviePlayer");
        return element && (element.readyState >= 2 || element.error);
      }, undefined, { timeout: 15000 });
    } catch {}
    const state = await video.evaluate(element => ({
      readyState: element.readyState,
      paused: element.paused,
      errorCode: element.error?.code || null
    }));
    if (state.readyState >= 2 && !state.errorCode && !state.paused) {
      await page.locator("#closePlayer").click();
      return { tested: true, playing: true, host, readyState: state.readyState, fileName: candidate.fileName };
    }
    failures.push({ fileName: candidate.fileName, readyState: state.readyState, errorCode: state.errorCode, paused: state.paused });
    await page.locator("#closePlayer").click();
  }
  return { tested: true, playing: false, attempted: candidates.length, failures };
}

const browser = await chromium.launch({ headless: true });
const context = await browser.newContext({
  viewport: { width: 1440, height: 1000 },
  ignoreHTTPSErrors: true,
});
await context.route("https://directyp.org/**", route => route.abort());
const page = await context.newPage();
const pageErrors = [];
const episodeChunkRequests = [];
const tvIndexRequests = [];
const startupR2Requests = [];
const startupBodyTasks = [];
let startupBytes = 0;
let startupLoadMs = 0;
let startupComplete = false;
const navigationStartedAt = Date.now();
page.on("pageerror", error => pageErrors.push(error.message));
page.on("request", request => {
  if (/ctgfun-episodes-[a-f0-9]{16}\.json/i.test(request.url())) episodeChunkRequests.push(request.url());
  if (/ctgfun-tvshows-[a-f0-9]{16}\.json/i.test(request.url())) tvIndexRequests.push(request.url());
  if (!startupComplete && /r2\.dev\//i.test(request.url())) startupR2Requests.push(request.url());
});
page.on("response", response => {
  if (!startupComplete && /r2\.dev\//i.test(response.url())) {
    startupBodyTasks.push(response.body().then(body => { startupBytes += body.byteLength; }).catch(() => {}));
  }
});

try {
  await page.goto(SITE, { waitUntil: "domcontentloaded", timeout: 90000 });
  await page.waitForFunction(() => {
    const shelves = document.querySelector("#shelvesContainer");
    return shelves && !shelves.hidden && shelves.querySelectorAll(".genre-movie-shelf").length > 0;
  }, undefined, { timeout: 120000 });
  await Promise.all(startupBodyTasks);
  startupComplete = true;
  startupLoadMs = Date.now() - navigationStartedAt;
  assert(startupR2Requests.length === 3, "Home startup should request only the manifest and two compact home indexes; got " + startupR2Requests.length);
  assert(!startupR2Requests.some(url => /ctgfun-movies-[a-f0-9]{16}\.json|ctgfun-tvshows-[a-f0-9]{16}\.json|ctgfun-tvshows\.json/i.test(url)),
    "The full catalogue was downloaded during home startup");

  const movieShelfReport = await page.locator("#shelvesContainer .genre-movie-shelf").evaluateAll(shelves =>
    shelves.map(shelf => ({
      name: shelf.querySelector(".shelf-heading h3")?.textContent?.trim() || "",
      cards: shelf.querySelectorAll(".shelf-track .movie-card[data-movie-id]").length,
      seeAll: Boolean(shelf.querySelector(".shelf-see-all"))
    }))
  );
  assert(movieShelfReport.length > 0, "Movie genre shelves were not rendered");
  assert(movieShelfReport.every(shelf => shelf.cards <= 10), "A movie shelf contains more than 10 cards");
  assert(movieShelfReport.every(shelf => shelf.seeAll), "A movie shelf is missing its See all action");
  assert(movieShelfReport.some(shelf => shelf.name === "Other Movies"), "Other Movies shelf was not rendered");

  const firstMovieCard = page.locator("#shelvesContainer .genre-movie-shelf .movie-card[data-movie-id]").first();
  await firstMovieCard.waitFor({ state: "visible", timeout: 30000 });
  const movieTitle = (await firstMovieCard.locator(".card-title").textContent() || "").trim();
  assert(movieTitle, "Could not read a movie title from a genre shelf");
  await page.locator('#shelvesContainer .genre-movie-shelf button[data-genre-name]').first().click();
  await page.locator("#genreModal").waitFor({ state: "visible", timeout: 30000 });
  await page.locator("#genreModalGrid .movie-card[data-movie-id]").first().waitFor({ state: "visible", timeout: 120000 });
  const firstGenreBatch = await page.locator("#genreModalGrid .movie-card[data-movie-id]").count();
  assert(firstGenreBatch > 0 && firstGenreBatch <= 40, "Movie See all did not render the first 40-item batch");
  const genreLoadMore = page.locator("#genreModalGrid [data-genre-load-more]");
  if (await genreLoadMore.count()) {
    await genreLoadMore.click();
    const secondGenreBatch = await page.locator("#genreModalGrid .movie-card[data-movie-id]").count();
    assert(secondGenreBatch > firstGenreBatch && secondGenreBatch <= 80, "Movie See all did not append the next 40-item batch");
  }
  await page.locator("#closeGenreModal").click();

  await firstMovieCard.click();
  if (await page.locator("#sponsorGate").isVisible().catch(() => false)) {
    await page.locator("#sponsorWatchAd").click();
  }
  await page.locator("#detailsModal").waitFor({ state: "visible", timeout: 60000 });
  const movieSourceButtons = page.locator("#detailsLower .source-button");
  await movieSourceButtons.first().waitFor({ state: "attached", timeout: 60000 });
  const movieSourceCount = await movieSourceButtons.count();
  const movieSearchTitle = (await movieSourceButtons.first().getAttribute("data-movie-title") || movieTitle).trim();
  assert(movieSearchTitle, "Could not read the original movie title for search testing");
  const moviePlayback = await tryBrowserPlayback(page, movieSourceButtons, "Movie");
  await page.locator("#closeDetails").click();

  await page.locator("#searchToggle").click();
  await page.locator("#searchInput").fill(movieSearchTitle);
  await page.waitForFunction(() => document.querySelectorAll("#searchResults .search-result").length > 0,
    undefined, { timeout: 30000 });
  const movieSearchResults = await page.locator("#searchResults .search-result").count();
  assert(movieSearchResults > 0, "Movie title search returned no results for " + movieSearchTitle);
  await page.locator("#closeSearch").click();

  await page.locator('[data-mode="tv"]').click();
  await page.waitForFunction(() => {
    const shelves = document.querySelector("#shelvesContainer");
    return shelves && !shelves.hidden && shelves.querySelectorAll(".tv-genre-shelf").length > 0;
  }, undefined, { timeout: 120000 });

  const shelfReport = await page.locator("#shelvesContainer .tv-genre-shelf").evaluateAll(shelves =>
    shelves.map(shelf => ({
      name: shelf.querySelector(".shelf-heading h3")?.textContent?.trim() || "",
      cards: shelf.querySelectorAll(".shelf-track .movie-card[data-tv-id]").length,
      seeAll: Boolean(shelf.querySelector(".shelf-see-all")),
      className: shelf.className,
    }))
  );
  assert(tvIndexRequests.length > 0, "Manifest-listed TV index shards were not downloaded");
  assert(shelfReport.length > 0, "TV shelves were not rendered");
  assert(shelfReport.some(shelf => !shelf.className.includes("tv-ott-shelf") && !shelf.className.includes("tv-pending-shelf")),
    "No TMDB genre shelves were rendered");
  assert(shelfReport.every(shelf => shelf.cards <= 10), "A TV shelf contains more than 10 cards");
  assert(shelfReport.every(shelf => shelf.seeAll), "A TV shelf is missing its See all action");
  const seeAllButton = page.locator('#shelvesContainer .tv-genre-shelf [data-tv-genre-name]').first();
  await seeAllButton.click();
  await page.locator("#genreModal").waitFor({ state: "visible", timeout: 30000 });
  await page.locator("#genreModalGrid .movie-card[data-tv-id]").first().waitFor({ state: "visible", timeout: 120000 });
  const firstTVBatch = await page.locator("#genreModalGrid .movie-card[data-tv-id]").count();
  assert(firstTVBatch > 0 && firstTVBatch <= 40, "TV See all did not render the first 40-item batch");
  const tvLoadMore = page.locator("#genreModalGrid [data-genre-load-more]");
  if (await tvLoadMore.count()) {
    await tvLoadMore.click();
    const secondTVBatch = await page.locator("#genreModalGrid .movie-card[data-tv-id]").count();
    assert(secondTVBatch > firstTVBatch && secondTVBatch <= 80, "TV See all did not append the next 40-item batch");
  }
  await page.locator("#closeGenreModal").click();
  const pendingShelf = shelfReport.find(shelf => shelf.className.includes("tv-pending-shelf"));
  if (pendingShelf) assert(["Other Shows", "All Shows"].includes(pendingShelf.name), "Unmatched shows are not in the Other Shows shelf");
  assert(episodeChunkRequests.length === 0, "Episode chunks were fetched before a show was opened");

  const firstCard = page.locator("#shelvesContainer .tv-genre-shelf .movie-card[data-tv-id]").first();
  await firstCard.waitFor({ state: "visible", timeout: 30000 });
  const showId = await firstCard.getAttribute("data-tv-id");
  await firstCard.click();

  if (await page.locator("#sponsorGate").isVisible().catch(() => false)) {
    await page.locator("#sponsorWatchAd").click();
  }
  await page.locator("#detailsModal").waitFor({ state: "visible", timeout: 60000 });
  await page.locator("#tvSeasonSelect option").first().waitFor({ state: "attached", timeout: 60000 });
  await page.waitForFunction(() =>
    document.querySelectorAll("#tvEpisodeList .netflix-episode-play").length > 0,
  undefined, { timeout: 60000 });

  const seasonValues = await page.locator("#tvSeasonSelect option").evaluateAll(options =>
    options.map(option => option.value).filter(Boolean)
  );
  const seasonCount = seasonValues.length;
  const episodeButtons = page.locator("#tvEpisodeList .netflix-episode-play");
  assert(seasonCount > 0, "No seasons were loaded when the TV show was opened");
  if (seasonValues.length > 1) {
    await page.locator("#tvSeasonSelect").selectOption(seasonValues[1]);
  }
  await page.waitForFunction(() => document.querySelectorAll("#tvEpisodeList .netflix-episode-play").length > 0,
    undefined, { timeout: 60000 });
  const episodeCount = await episodeButtons.count();
  assert(episodeCount > 0, "No episode files were loaded when the TV show was opened");
  assert(episodeChunkRequests.length > 0, "Episode files were not lazy-loaded when the show was opened");

  const firstEpisodeTitle = await episodeButtons.first().getAttribute("data-tv-title");
  const searchTitle = String(firstEpisodeTitle || "").split(" · S")[0].trim();
  assert(searchTitle, "Could not read the original show title for search testing");

  const playback = await tryBrowserPlayback(page, episodeButtons, "TV");

  await page.locator("#closeDetails").click();
  await page.locator("#searchToggle").click();
  await page.locator("#searchInput").fill(searchTitle);
  await page.waitForFunction(() => document.querySelectorAll("#searchResults .search-result").length > 0,
    undefined, { timeout: 30000 });
  const searchResults = await page.locator("#searchResults .search-result").count();
  assert(searchResults > 0, "TV title search returned no results for " + searchTitle);

  assert(pageErrors.length === 0, "Browser JavaScript errors: " + pageErrors.join(" | "));
  console.log(JSON.stringify({
    site: SITE,
    startupRequests: startupR2Requests.length,
    startupDownloadedBytes: startupBytes,
    startupLoadMs,
    startupRequestUrls: startupR2Requests,
    movieShelves: movieShelfReport.length,
    movieGenreShelves: movieShelfReport.filter(shelf => shelf.name !== "Other Movies").length,
    otherMoviesShelf: movieShelfReport.some(shelf => shelf.name === "Other Movies"),
    movieSearchTitle,
    movieSearchResults,
    movieSourceCount,
    moviePlayback,
    tvIndexShardRequests: tvIndexRequests.length,
    tvShelves: shelfReport.length,
    genreShelves: shelfReport.filter(shelf => !shelf.className.includes("tv-ott-shelf") && !shelf.className.includes("tv-pending-shelf")).length,
    otherShowsShelf: shelfReport.some(shelf => shelf.name === "Other Shows"),
    firstShowId: showId,
    seasons: seasonCount,
    loadedEpisodes: episodeCount,
    searchTitle,
    searchResults,
    playback,
    pageErrors,
  }, null, 2));
} finally {
  await browser.close();
}
