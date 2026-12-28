const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
  "Access-Control-Max-Age": "86400"
};

const tmdbSearchCache = new Map();
const tmdbDetailCache = new Map();

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", ...cors }
  });
}

function normalizeTitle(value) {
  return String(value || "").toLowerCase()
    .normalize("NFKD").replace(/[\u0300-\u036f]/g, "")
    .replace(/&/g, " and ").replace(/[^a-z0-9]+/g, " ")
    .trim().replace(/\s+/g, " ");
}

function titleSimilarity(a, b) {
  const left = normalizeTitle(a);
  const right = normalizeTitle(b);
  if (!left || !right) return 0;
  if (left === right) return 1;
  if (right.startsWith(left + " ")) return 0.9;
  if (left.endsWith(" " + right) && right.split(" ").length >= 2) return 0.9;
  const aTokens = new Set(left.split(" "));
  const bTokens = new Set(right.split(" "));
  const intersection = [...aTokens].filter(token => bTokens.has(token)).length;
  const overlap = intersection / Math.max(aTokens.size, bTokens.size);
  const rows = Array.from({ length: left.length + 1 }, (_, i) => i);
  let previous = rows;
  for (let i = 1; i <= right.length; i++) {
    const current = [i];
    for (let j = 1; j <= left.length; j++) {
      current[j] = Math.min(
        current[j - 1] + 1,
        previous[j] + 1,
        previous[j - 1] + (right[i - 1] === left[j - 1] ? 0 : 1)
      );
    }
    previous = current;
  }
  const edit = 1 - previous[left.length] / Math.max(left.length, right.length);
  return Math.max(overlap * 0.92, edit);
}

async function tmdbRequest(path, env) {
  if (!env.TMDB_API_READ_ACCESS_TOKEN) {
    const error = new Error("TMDB API Read Access Token is not configured.");
    error.status = 503;
    throw error;
  }
  const response = await fetch("https://api.themoviedb.org/3" + path, {
    headers: {
      Authorization: "Bearer " + env.TMDB_API_READ_ACCESS_TOKEN,
      Accept: "application/json"
    }
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(data.status_message || "TMDB request failed.");
    error.status = response.status;
    throw error;
  }
  return data;
}

async function matchTmdbTitle(title, mediaType, year, env) {
  const normalized = normalizeTitle(title);
  const cacheKey = mediaType + "|" + normalized + "|" + year;
  const cached = tmdbSearchCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) return cached.match;

  const searchPath = "/search/" + mediaType;
  const makeQuery = includeYear => {
    const params = new URLSearchParams({
      query: title,
      include_adult: "false",
      language: "en-US"
    });
    if (includeYear && year) {
      params.set(mediaType === "movie" ? "year" : "first_air_date_year", year);
    }
    return "?" + params.toString();
  };
  const search = await tmdbRequest(searchPath + makeQuery(true), env);
  const candidates = Array.isArray(search.results) ? search.results : [];
  const sourceTokens = normalized.split(" ").filter(Boolean);
  const rankCandidates = items => items.map(candidate => {
    const candidateTitle = mediaType === "movie" ? candidate.title : candidate.name;
    const originalTitle = mediaType === "movie" ? candidate.original_title : candidate.original_name;
    const candidateDate = mediaType === "movie" ? candidate.release_date : candidate.first_air_date;
    const candidateYear = candidateDate ? Number(candidateDate.slice(0, 4)) : null;
    const titleScore = Math.max(
      titleSimilarity(title, candidateTitle || ""),
      titleSimilarity(title, originalTitle || "")
    );
    const exactTitle = [candidateTitle, originalTitle].some(value => normalizeTitle(value) === normalized);
    return {
      candidate, candidateTitle, candidateDate, candidateYear, titleScore, exactTitle,
      yearMatches: !year || candidateYear === Number(year)
    };
  });
  const threshold = sourceTokens.length === 1 ? 0.94 : 0.78;
  let ranked = rankCandidates(candidates)
    .filter(item => item.yearMatches && item.titleScore >= threshold)
    .sort((a, b) => Number(b.exactTitle) - Number(a.exactTitle) || b.titleScore - a.titleScore);

  if (!ranked.length && year) {
    const fallback = await tmdbRequest(searchPath + makeQuery(false), env);
    ranked = rankCandidates(Array.isArray(fallback.results) ? fallback.results : [])
      .filter(item => item.yearMatches && item.titleScore >= threshold)
      .sort((a, b) => Number(b.exactTitle) - Number(a.exactTitle) || b.titleScore - a.titleScore);
  }

  let result = null;
  const best = ranked[0];
  const second = ranked[1];
  const unambiguous = !second || best?.exactTitle || best?.titleScore - second?.titleScore >= 0.06;
  if (best && unambiguous) {
    const item = best.candidate;
    result = {
      id: item.id,
      media_type: mediaType,
      title: best.candidateTitle || title,
      original_title: mediaType === "movie" ? (item.original_title || "") : (item.original_name || ""),
      original_name: mediaType === "tv" ? (item.original_name || "") : "",
      name: mediaType === "tv" ? (best.candidateTitle || title) : "",
      overview: item.overview || "",
      poster_path: item.poster_path || "",
      backdrop_path: item.backdrop_path || "",
      release_date: mediaType === "movie" ? (best.candidateDate || "") : "",
      first_air_date: mediaType === "tv" ? (best.candidateDate || "") : "",
      vote_average: Number(item.vote_average) || 0,
      genre_ids: Array.isArray(item.genre_ids) ? item.genre_ids : [],
      confidence: Number(best.titleScore.toFixed(3))
    };
    try {
      const metadata = await tmdbRequest("/" + mediaType + "/" + result.id + "?append_to_response=keywords", env);
      result.production_companies = (metadata.production_companies || []).map(company => ({
        id: company.id,
        name: company.name,
        origin_country: company.origin_country || ""
      }));
      result.keywords = (metadata.keywords?.keywords || metadata.keywords?.results || [])
        .map(item => item.name).filter(Boolean);
      if (mediaType === "tv") {
        result.networks = (metadata.networks || [])
          .map(network => ({ id: network.id, name: network.name })).filter(network => network.name);
        result.networks_checked = true;
      }
    } catch {
      result.production_companies = [];
      result.keywords = [];
      if (mediaType === "tv") {
        result.networks = [];
        result.networks_checked = true;
      }
    }
  }

  tmdbSearchCache.set(cacheKey, { match: result, expiresAt: Date.now() + 6 * 60 * 60 * 1000 });
  if (tmdbSearchCache.size > 1500) tmdbSearchCache.delete(tmdbSearchCache.keys().next().value);
  return result;
}

async function getTmdbDetails(mediaType, tmdbId, env) {
  const cacheKey = "details:" + mediaType + ":" + tmdbId;
  const cached = tmdbDetailCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) return cached.value;
  const append = mediaType === "movie"
    ? "credits,recommendations"
    : "credits,aggregate_credits,recommendations";
  const value = await tmdbRequest(
    "/" + mediaType + "/" + tmdbId + "?append_to_response=" + append + "&language=en-US",
    env
  );
  tmdbDetailCache.set(cacheKey, { value, expiresAt: Date.now() + 60 * 60 * 1000 });
  if (tmdbDetailCache.size > 300) tmdbDetailCache.delete(tmdbDetailCache.keys().next().value);
  return value;
}

async function getTmdbOtt(mediaType, tmdbId, env) {
  const cacheKey = "ott:" + mediaType + ":" + tmdbId;
  const cached = tmdbDetailCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) return cached.value;
  const providerData = await tmdbRequest("/" + mediaType + "/" + tmdbId + "/watch/providers", env);
  const providerMap = new Map();
  for (const [country, availability] of Object.entries(providerData.results || {})) {
    const providers = [
      ...(availability.flatrate || []),
      ...(availability.free || []),
      ...(availability.ads || [])
    ];
    for (const provider of providers) {
      const key = String(provider.provider_id);
      if (!providerMap.has(key)) {
        providerMap.set(key, {
          id: provider.provider_id,
          name: provider.provider_name,
          priority: Number(provider.display_priority) || 9999,
          countries: []
        });
      }
      providerMap.get(key).countries.push(country);
    }
  }
  let digitalReleaseDate = "";
  if (mediaType === "movie") {
    const releaseData = await tmdbRequest("/movie/" + tmdbId + "/release_dates", env);
    const dates = (releaseData.results || []).flatMap(country =>
      (country.release_dates || [])
        .filter(item => item.type === 4 && item.release_date)
        .map(item => item.release_date.slice(0, 10))
    ).filter(date => date && Date.parse(date) <= Date.now()).sort();
    digitalReleaseDate = dates[0] || "";
  }
  const value = {
    providers: [...providerMap.values()]
      .map(provider => ({ ...provider, countries: [...new Set(provider.countries)] }))
      .sort((a, b) => a.priority - b.priority || a.name.localeCompare(b.name)),
    digitalReleaseDate
  };
  tmdbDetailCache.set(cacheKey, { value, expiresAt: Date.now() + 6 * 60 * 60 * 1000 });
  if (tmdbDetailCache.size > 500) tmdbDetailCache.delete(tmdbDetailCache.keys().next().value);
  return value;
}

export default {
  async fetch(request, env) {
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
    if (request.method !== "GET") return json({ ok: false, error: "Method not allowed." }, 405);

    const url = new URL(request.url);
    try {
      if (url.pathname === "/api/tmdb/match") {
        const mediaType = url.searchParams.get("media_type") === "tv" ? "tv" : "movie";
        const title = String(url.searchParams.get("title") || "").trim().slice(0, 140);
        const yearValue = String(url.searchParams.get("year") || "").trim();
        const year = /^(19|20)\d{2}$/.test(yearValue) ? yearValue : "";
        if (!title) return json({ ok: false, error: "A title is required." }, 400);
        const tmdb = await matchTmdbTitle(title, mediaType, year, env);
        return json({ ok: true, media_type: mediaType, tmdb });
      }

      if (url.pathname === "/api/tmdb/ott") {
        const mediaType = url.searchParams.get("media_type") === "tv" ? "tv" : "movie";
        const tmdbId = url.searchParams.get("id") || "";
        if (!/^\d{1,12}$/.test(tmdbId)) return json({ ok: false, error: "A valid TMDB id is required." }, 400);
        const ott = await getTmdbOtt(mediaType, tmdbId, env);
        return json({ ok: true, media_type: mediaType, ott });
      }

      if (url.pathname === "/api/tmdb/details") {
        const mediaType = url.searchParams.get("media_type") || "";
        const tmdbId = url.searchParams.get("id") || "";
        if (!["movie", "tv"].includes(mediaType) || !/^\d{1,12}$/.test(tmdbId)) {
          return json({ ok: false, error: "A valid media_type and TMDB id are required." }, 400);
        }
        const details = await getTmdbDetails(mediaType, tmdbId, env);
        return json({ ok: true, media_type: mediaType, details });
      }

      return json({ ok: false, error: "Not found." }, 404);
    } catch (error) {
      const status = Number(error?.status) || 502;
      console.error(JSON.stringify({
        event: "tmdb_api_error",
        path: url.pathname,
        status,
        message: error instanceof Error ? error.message : String(error)
      }));
      return json({ ok: false, error: error?.message || "TMDB request failed." }, status);
    }
  }
};
