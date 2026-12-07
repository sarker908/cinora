const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Range",
  "Access-Control-Expose-Headers": "Accept-Ranges, Content-Length, Content-Range, Content-Type, ETag, Last-Modified",
  "Access-Control-Max-Age": "86400"
};

const mediaCache = new Map();

const tmdbSearchCache = new Map();
const tmdbDetailCache = new Map();
let specialCategoryCache = { expiresAt: 0, data: null };
let catalogCache = { expiresAt: 0, files: null };
let catalogEnrichmentTask = null;

function normalizeTitle(value) {
  return String(value || "").toLowerCase()
    .normalize("NFKD").replace(/[\u0300-\u036f]/g, "")
    .replace(/&/g, " and ").replace(/[^a-z0-9]+/g, " ")
    .trim().replace(/\s+/g, " ");
}

function parseMediaFilename(file) {
  const raw = String(file.title || "").replace(/\.[a-z0-9]{2,5}$/i, "");
  const folder = String(file.folder_path || "");
  const episode = raw.match(/\bS(\d{1,2})\s*E(\d{1,3})\b|\b(\d{1,2})x(\d{1,3})\b/i);
  const isTv = Boolean(episode) || /\b(tv|series|season)\b/i.test(folder);
  const folderParts = folder.split(/\s*\/\s*/).filter(Boolean);
  // Only use a year explicitly present in the filename. Parent folders are
  // organizational labels, not reliable movie release dates.
  const filenameYearMatch = raw.match(/\b(19\d{2}|20\d{2})\b/);
  const year = filenameYearMatch ? Number(filenameYearMatch[1]) : null;
  let title = raw
    .replace(/\[[^\]]*\]|\([^)]*(?:1080p|720p|2160p|web.?dl|bluray|x264|x265|hevc)[^)]*\)/gi, " ")
    .replace(/\bS\d{1,2}\s*E\d{1,3}\b|\b\d{1,2}x\d{1,3}\b/i, " ")
    .replace(/\b(19\d{2}|20\d{2})\b/g, " ")
    .replace(/\b(2160p|1080p|720p|480p|4k|uhd|hdr10?|bluray|blu ray|brrip|bdrip|webrip|web dl|webdl|hdtv|dvdrip|x264|x265|h264|h265|hevc|aac|dts|ac3|proper|repack|limited|extended|remux)\b.*$/i, " ")
    .replace(/[-_.]+/g, " ").replace(/\[[^\]]*\]/g, " ")
    .replace(/\b(rarbg|yts|yify|evo|ettv|eac|pahe|tgx|amzn|nf|dsnp|hmax)\b/gi, " ")
    .replace(/\s+/g, " ").trim();
  if (isTv && folderParts.length) {
    const ignored = /^(tv|tv series|series|shows|show|movies|movie|english|hindi|bangla|bengali|season\s*\d+|s\d{1,2})$/i;
    const seriesFolder = [...folderParts].reverse().find(part => !ignored.test(part.trim()));
    if (seriesFolder) title = seriesFolder.replace(/\s*\(?(19\d{2}|20\d{2})\)?\s*$/, "").trim();
  }
  return {
    query: title || raw,
    year,
    media_type: isTv ? "tv" : "movie",
    season_number: episode ? Number(episode[1] || episode[3]) : null,
    episode_number: episode ? Number(episode[2] || episode[4]) : null
  };
}

function titleSimilarity(a, b) {
  const left = normalizeTitle(a);
  const right = normalizeTitle(b);
  if (!left || !right) return 0;
  if (left === right) return 1;
  // Accept a filename's full leading title when TMDB includes a subtitle.
  // Example: "Captain America" -> "Captain America: The First Avenger".
  if (right.startsWith(left + " ")) return 0.9;
  // Allow a leading franchise label in filenames, e.g. "Batman The Dark Knight" -> "The Dark Knight".
  // This is directional: it does not let extra trailing words match a shorter TMDB title.
  if (left.endsWith(" " + right) && right.split(" ").length >= 2) return 0.9;
  const aTokens = new Set(left.split(" "));
  const bTokens = new Set(right.split(" "));
  const intersection = [...aTokens].filter(token => bTokens.has(token)).length;
  const overlap = intersection / Math.max(aTokens.size, bTokens.size);
  const rows = Array.from({length: left.length + 1}, (_, i) => i);
  let previous = rows;
  for (let i = 1; i <= right.length; i++) {
    const current = [i];
    for (let j = 1; j <= left.length; j++) {
      current[j] = Math.min(current[j - 1] + 1, previous[j] + 1, previous[j - 1] + (right[i - 1] === left[j - 1] ? 0 : 1));
    }
    previous = current;
  }
  const edit = 1 - previous[left.length] / Math.max(left.length, right.length);
  return Math.max(overlap * 0.92, edit);
}

async function tmdbRequest(path, env) {
  if (!env.TMDB_API_READ_ACCESS_TOKEN) throw new Error("TMDB API Read Access Token is not configured");
  const response = await fetch("https://api.themoviedb.org/3" + path, {
    headers: { Authorization: "Bearer " + env.TMDB_API_READ_ACCESS_TOKEN, Accept: "application/json" }
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(data.status_message || "TMDB request failed");
    error.status = response.status;
    throw error;
  }
  return data;
}

async function matchTmdbFile(file, env) {
  const parsed = parseMediaFilename(file);
  const cacheKey = parsed.media_type + "|" + normalizeTitle(parsed.query) + "|" + (parsed.year || "");
  const cached = tmdbSearchCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now() && (cached.match === null || (Array.isArray(cached.match.production_companies) && Array.isArray(cached.match.keywords)))) return { ...file, ...parsed, tmdb: cached.match };

  const query = new URLSearchParams({ query: parsed.query, include_adult: "false", language: "en-US" });
  if (parsed.year) query.set(parsed.media_type === "movie" ? "year" : "first_air_date_year", String(parsed.year));
  const search = await tmdbRequest("/search/" + parsed.media_type + "?" + query.toString(), env);
  const candidates = Array.isArray(search.results) ? search.results : [];
  const sourceTitle = normalizeTitle(parsed.query);
  const sourceTokens = sourceTitle.split(" ").filter(Boolean);

  const rankCandidates = items => items.map(candidate => {
    const candidateTitle = parsed.media_type === "movie" ? candidate.title : candidate.name;
    const originalTitle = parsed.media_type === "movie" ? candidate.original_title : candidate.original_name;
    const candidateDate = parsed.media_type === "movie" ? candidate.release_date : candidate.first_air_date;
    const candidateYear = candidateDate ? Number(candidateDate.slice(0, 4)) : null;
    const titleScore = Math.max(titleSimilarity(parsed.query, candidateTitle || ""), titleSimilarity(parsed.query, originalTitle || ""));
    const exactTitle = [candidateTitle, originalTitle].some(title => normalizeTitle(title) === sourceTitle);
    return { candidate, candidateTitle, candidateDate, candidateYear, titleScore, exactTitle, yearMatches: !parsed.year || candidateYear === parsed.year };
  });
  let ranked = rankCandidates(candidates).filter(item => item.yearMatches && item.titleScore >= (sourceTokens.length === 1 ? 0.94 : 0.78))
    .sort((a,b) => Number(b.exactTitle)-Number(a.exactTitle) || b.titleScore-a.titleScore);
  // Retry without the year filter if needed, but never accept a different
  // release year when the uploaded filename explicitly includes one.
  if (!ranked.length && parsed.year) {
    const retry = new URLSearchParams({ query: parsed.query, include_adult: "false", language: "en-US" });
    const fallback = await tmdbRequest("/search/" + parsed.media_type + "?" + retry.toString(), env);
    ranked = rankCandidates(Array.isArray(fallback.results) ? fallback.results : [])
      .filter(item => item.yearMatches && item.titleScore >= (sourceTokens.length === 1 ? 0.94 : 0.78))
      .sort((a,b) => Number(b.exactTitle)-Number(a.exactTitle) || b.titleScore-a.titleScore);
  }

  let result = null;
  const best = ranked[0];
  const second = ranked[1];
  const unambiguous = !second || best.exactTitle || best.titleScore - second.titleScore >= 0.06;
  if (best && unambiguous) {
    const item = best.candidate;
    result = {
      id: item.id,
      media_type: parsed.media_type,
      title: best.candidateTitle || parsed.query,
      overview: item.overview || "",
      poster_path: item.poster_path || "",
      backdrop_path: item.backdrop_path || "",
      release_date: best.candidateDate || "",
      vote_average: Number(item.vote_average) || 0,
      genre_ids: Array.isArray(item.genre_ids) ? item.genre_ids : [],
      confidence: Number(best.titleScore.toFixed(3))
    };
  }
  if (result) {
    try {
      const metadata = await tmdbRequest("/" + parsed.media_type + "/" + result.id + "?append_to_response=keywords", env);
      result.production_companies = (metadata.production_companies || []).map(company => ({
        id: company.id,
        name: company.name,
        origin_country: company.origin_country || ""
      }));
      result.keywords = (metadata.keywords?.keywords || metadata.keywords?.results || []).map(item => item.name).filter(Boolean);
    } catch {
      result.production_companies = [];
      result.keywords = [];
    }
  }
  tmdbSearchCache.set(cacheKey, { match: result, expiresAt: Date.now() + 6 * 60 * 60 * 1000 });
  if (tmdbSearchCache.size > 1500) tmdbSearchCache.delete(tmdbSearchCache.keys().next().value);
  return { ...file, ...parsed, tmdb: result };
}


function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", ...cors }
  });
}

function validFileId(id) {
  return /^[A-Za-z0-9_-]{5,80}$/.test(id || "");
}

async function streamtape(path, params, env, credentials = true) {
  const url = new URL("https://api.streamtape.com" + path);
  if (credentials) {
    url.searchParams.set("login", env.STREAMTAPE_LOGIN);
    url.searchParams.set("key", env.STREAMTAPE_KEY);
  }
  for (const [key, value] of Object.entries(params || {})) {
    if (value !== undefined && value !== null && value !== "") url.searchParams.set(key, String(value));
  }
  const response = await fetch(url);
  const data = await response.json();
  if (!response.ok || data.status !== 200) {
    return { ok: false, status: data.status || response.status, message: data.msg || "Streamtape API request failed" };
  }
  return { ok: true, result: data.result };
}

async function doodstream(path, params, env) {
  if (!env.DOODSTREAM_API_KEY) throw new Error("DoodStream API key is not configured");
  const url = new URL("https://doodapi.co/api/" + path);
  url.searchParams.set("key", env.DOODSTREAM_API_KEY);
  for (const [key, value] of Object.entries(params || {})) {
    if (value !== undefined && value !== null && value !== "") url.searchParams.set(key, String(value));
  }
  const response = await fetch(url, { headers: { Accept: "application/json" } });
  let data;
  try {
    data = await response.json();
  } catch {
    throw new Error("DoodStream returned an invalid response");
  }
  if (!response.ok || data.status !== 200 || data.msg !== "OK") {
    const error = new Error(data.msg || "DoodStream API request failed");
    error.status = data.status || response.status;
    throw error;
  }
  return data.result;
}


async function doodstreamLibrary(env) {
  const queue = [{ id: "0", path: "" }];
  const visited = new Set();
  const seenFiles = new Set();
  const files = [];
  const scan = { foldersScanned: 0, pagesRequested: 0, apiFileRecords: 0, duplicateRecords: 0, folderNames: [] };
  const pause = () => new Promise(resolve => setTimeout(resolve, 125));

  while (queue.length) {
    const folder = queue.shift();
    if (visited.has(folder.id)) continue;
    visited.add(folder.id);
    if (visited.size > 1000) throw new Error("DoodStream folder tree is larger than the current scan limit");
    scan.foldersScanned++;

    // folder/list is the source for child-folder discovery and may also include files.
    const folderResult = await doodstream("folder/list", { fld_id: folder.id }, env);
    const folderFiles = Array.isArray(folderResult?.files) ? folderResult.files : [];
    const subfolders = Array.isArray(folderResult?.folders) ? folderResult.folders : [];

    // file/list is the authoritative paginated file source. Do not trust total_pages
    // alone: some responses can report a stale or incomplete page count. Read pages
    // until the API returns an empty page, with a hard safety ceiling.
    const pagedFiles = [];
    const pageCodes = new Set();
    for (let page = 1; page <= 1000; page++) {
      if (page > 1) await pause();
      const result = await doodstream("file/list", {
        fld_id: folder.id,
        page,
        per_page: 200
      }, env);
      scan.pagesRequested++;
      const pageFiles = Array.isArray(result?.files) ? result.files : [];
      if (!pageFiles.length) break;

      let newCodes = 0;
      for (const file of pageFiles) {
        const code = file.file_code || file.filecode || "";
        if (validFileId(code) && !pageCodes.has(code)) {
          pageCodes.add(code);
          newCodes++;
        }
      }
      pagedFiles.push(...pageFiles);
      if (newCodes === 0) break;
      // A short page is not assumed to be the last page. The next request confirms it.
    }

    for (const file of [...folderFiles, ...pagedFiles]) {
      scan.apiFileRecords++;
      const fileCode = file.file_code || file.filecode || "";
      if (!validFileId(fileCode)) continue;
      if (seenFiles.has(fileCode)) {
        scan.duplicateRecords++;
        continue;
      }
      seenFiles.add(fileCode);
      files.push({
        title: file.title || "Untitled video",
        file_code: fileCode,
        canplay: Number(file.canplay) || 0,
        length: file.length || "",
        uploaded: file.uploaded || "",
        views: file.views || "0",
        public: file.public || "",
        fld_id: file.fld_id || folder.id,
        folder_path: folder.path,
        single_img: file.single_img || ""
      });
    }

    for (const child of subfolders) {
      if (!child.fld_id) continue;
      const childName = child.name || "Folder";
      scan.folderNames.push(folder.path ? folder.path + " / " + childName : childName);
      queue.push({
        id: String(child.fld_id),
        path: folder.path ? folder.path + " / " + childName : childName
      });
    }
    if (queue.length) await pause();
  }
  scan.uniqueFiles = files.length;
  return { files, scan };
}

async function loadCatalogLibrary(env) {
  const cached = await env.CINORA_METADATA.get("catalog:library");
  if (cached) {
    try {
      const library = JSON.parse(cached);
      if (Array.isArray(library.files)) return library;
    } catch {}
  }
  const library = await doodstreamLibrary(env);
  await env.CINORA_METADATA.put("catalog:library", JSON.stringify(library), { expirationTtl: 60 });
  return library;
}

async function loadCatalogMetadata(env, knownLibrary = null) {
  const cached = await env.CINORA_METADATA.get("catalog:metadata");
  if (cached) {
    try { return new Map(Object.entries(JSON.parse(cached))); } catch {}
  }
  // One-time migration from the previous 50-file chunk format.
  const chunkSize = 50;
  const library = knownLibrary || await doodstreamLibrary(env);
  const chunkCount = Math.ceil(library.files.length / chunkSize);
  const chunks = await Promise.all(Array.from({ length: chunkCount }, (_, index) => env.CINORA_METADATA.get("catalog:" + index)));
  const records = new Map();
  for (const value of chunks) {
    if (!value) continue;
    try { for (const [fileCode, record] of Object.entries(JSON.parse(value))) records.set(fileCode, record); } catch {}
  }
  if (records.size) {
    await env.CINORA_METADATA.put("catalog:metadata", JSON.stringify(Object.fromEntries(records)), { expirationTtl: 60 * 60 * 24 * 365 });
  }
  return records;
}

async function saveCatalogMetadata(env, records) {
  await env.CINORA_METADATA.put("catalog:metadata", JSON.stringify(Object.fromEntries(records)), { expirationTtl: 60 * 60 * 24 * 365 });
}

async function enrichDoodStreamLibrary(sourceFiles, env) {
  const enriched = new Array(sourceFiles.length);
  let cursor = 0;
  const workers = Array.from({ length: 4 }, async () => {
    while (cursor < sourceFiles.length) {
      const index = cursor++;
      try {
        enriched[index] = await matchTmdbFile(sourceFiles[index], env);
      } catch (error) {
        enriched[index] = {
          ...sourceFiles[index],
          ...parseMediaFilename(sourceFiles[index]),
          tmdb: null,
          match_error: error instanceof Error ? error.message : String(error)
        };
      }
    }
  });
  await Promise.all(workers);
  return enriched;
}

async function resolveMedia(id, env) {
  const cached = mediaCache.get(id);
  if (cached && cached.expiresAt > Date.now()) return cached;
  const ticket = await streamtape("/file/dlticket", { file: id }, env);
  if (!ticket.ok) throw new Error(ticket.message);
  const ticketCode = ticket.result?.ticket;
  if (!ticketCode) throw new Error("Streamtape did not return a download ticket");
  const wait = Math.max(0, Math.min(Number(ticket.result?.wait_time) || 0, 20));
  if (wait) await new Promise(resolve => setTimeout(resolve, wait * 1000));
  const download = await streamtape("/file/dl", { file: id, ticket: ticketCode }, env, false);
  if (!download.ok) throw new Error(download.message);
  const mediaUrl = download.result?.url;
  if (!mediaUrl) throw new Error("Streamtape did not return a media URL");
  const media = new URL(mediaUrl);
  const allowedHosts = [
    "tapecontent.net", "streamtape.com", "streamtape.cc", "streamtape.net",
    "streamtape.to", "strtape.tech", "strcloud.in", "strcloud.club",
    "strcloud.link", "shavetape.cash", "streamta.pe", "strtpe.link",
    "streamadblocker.xyz", "strtape.cloud", "tapeadvertisement.com",
    "streamta.site", "streamtape.xyz", "watchadsontape.com"
  ];
  if (media.protocol !== "https:" || !allowedHosts.some(domain => media.hostname === domain || media.hostname.endsWith("." + domain))) {
    throw new Error("Streamtape returned an unsupported media host");
  }
  const result = {
    url: mediaUrl,
    name: download.result?.name || "",
    size: download.result?.size || null,
    expiresAt: Date.now() + 8 * 60 * 1000
  };
  mediaCache.set(id, result);
  if (mediaCache.size > 100) mediaCache.delete(mediaCache.keys().next().value);
  return result;
}

function streamtapeConfigured(env) {
  return Boolean(env.STREAMTAPE_LOGIN && env.STREAMTAPE_KEY);
}

export default {
  async fetch(request, env, ctx) {
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
    if (!["GET", "HEAD"].includes(request.method)) return json({ ok: false, error: "Method not allowed" }, 405);

    const url = new URL(request.url);
    const path = url.pathname;

    try {
      if (path === "/" || path === "/health") {
        return json({
          ok: true,
          service: "CineHub media API",
          doodstreamConfigured: Boolean(env.DOODSTREAM_API_KEY),
          streamtapeConfigured: streamtapeConfigured(env)
        });
      }


      if (path === "/api/tmdb/special-categories") {
        if (!env.TMDB_API_READ_ACCESS_TOKEN) return json({ ok: false, error: "TMDB API token is not configured" }, 503);
        if (specialCategoryCache.data && specialCategoryCache.expiresAt > Date.now()) {
          return json({ ok: true, ...specialCategoryCache.data, cached: true });
        }
        // Use the freshly scanned full catalog when available. If this request
        // lands in another Worker isolate, scan and enrich the entire library here.
        if (!catalogCache.files || catalogCache.expiresAt <= Date.now()) {
          const library = await doodstreamLibrary(env);
          const records = await loadCatalogMetadata(env, library);
          const files = library.files.map(file => {
            const saved = records.get(file.file_code);
            return saved?.matchVersion === 4 && saved?.tmdb?.id ? { ...file, ...saved.parsed, tmdb: saved.tmdb } : null;
          }).filter(Boolean);
          catalogCache = { files, scan: library.scan, expiresAt: Date.now() + 60 * 1000 };
        }
        const files = (catalogCache.files || []).filter(file => file.file_code && file.tmdb?.id && file.media_type === "movie");
        const normalized = value => normalizeTitle(value).replace(/\b(the|a|an)\b/g, "").trim();
        let imdbItems = [], oscarIds = [];
        const sourceErrors = [];
        try {
          const response = await fetch("https://imdb-top250.mmdju.workers.dev/top250");
          if (!response.ok) throw new Error("IMDb chart source returned " + response.status);
          const payload = await response.json();
          imdbItems = Array.isArray(payload.data) ? payload.data : Array.isArray(payload.results) ? payload.results : [];
        } catch (error) { sourceErrors.push("IMDb Top 250: " + error.message); }
        try {
          const response = await fetch("https://raw.githubusercontent.com/holmesredding/movieawardsdata/main/oscar-nominations.json");
          if (!response.ok) throw new Error("Oscar data source returned " + response.status);
          const awards = await response.json();
          const ids = new Set();
          for (const award of awards) {
            if (!award?.won || !Array.isArray(award.movies)) continue;
            for (const movie of award.movies) if (movie?.tmdb_id) ids.add(String(movie.tmdb_id));
          }
          oscarIds = [...ids];
        } catch (error) { sourceErrors.push("Oscar winners: " + error.message); }
        const imdbRank = new Map();
        for (const item of imdbItems) {
          const title = normalized(item.title || "");
          const year = Number(item.year) || null;
          if (!title) continue;
          const file = files.find(candidate => normalized(candidate.tmdb?.title || candidate.title) === title &&
            (!year || !candidate.tmdb?.release_date || Number(candidate.tmdb.release_date.slice(0,4)) === year));
          if (file) imdbRank.set(file.file_code, Number(item.rank) || 999);
        }
        const oscarSet = new Set(oscarIds);
        // Resolve studio IDs from TMDB itself, then use TMDB Discover.
        // No title/keyword guessing is used for the DC and Marvel shelves.
        const resolveCompanyIds = async (queries, accept) => {
          const ids = new Set();
          for (const queryText of queries) {
            try {
              const params = new URLSearchParams({ query: queryText, page: "1" });
              const payload = await tmdbRequest("/search/company?" + params.toString(), env);
              for (const company of (payload.results || [])) {
                const name = normalizeTitle(company.name || "");
                if (company.id && accept(name)) ids.add(Number(company.id));
              }
            } catch (error) {
              sourceErrors.push("TMDB company search (" + queryText + "): " + error.message);
            }
          }
          return [...ids];
        };
        const [dcCompanyIds, marvelCompanyIds] = await Promise.all([
          resolveCompanyIds(["DC Studios"], name =>
            name === "dc studios"
          ),
          resolveCompanyIds(["Marvel Studios", "Marvel Entertainment"], name =>
            name === "marvel studios" || name === "marvel entertainment"
          )
        ]);
        const discoverCompanyIds = async (companyIds, keywordId = null) => {
          const ids = new Set();
          if (!companyIds.length) return ids;
          const params = new URLSearchParams({
            with_companies: companyIds.join("|"),
            include_adult: "false",
            language: "en-US",
            sort_by: "popularity.desc"
          });
          // TMDB combines company and keyword filters with AND semantics.
          // Marvel titles must belong to one of the two selected companies
          // AND carry TMDB's official MCU keyword (180547).
          if (keywordId) params.set("with_keywords", String(keywordId));
          let page = 1;
          let totalPages = 1;
          while (page <= totalPages && page <= 500) {
            const pageParams = new URLSearchParams(params);
            pageParams.set("page", String(page));
            const payload = await tmdbRequest("/discover/movie?" + pageParams.toString(), env);
            totalPages = Math.min(Number(payload.total_pages) || 1, 500);
            for (const item of (payload.results || [])) if (item.id) ids.add(String(item.id));
            page++;
          }
          return ids;
        };
        let dcIds = new Set(), marvelIds = new Set();
        try {
          [dcIds, marvelIds] = await Promise.all([
            // DC shelf: only movies credited to the exact DC Studios company.
            discoverCompanyIds(dcCompanyIds),
            // Marvel shelf: Marvel Studios OR Marvel Entertainment,
            // and the official Marvel Cinematic Universe (MCU) keyword.
            discoverCompanyIds(marvelCompanyIds, 180547)
          ]);
        } catch (error) {
          sourceErrors.push("TMDB Discover company movies: " + error.message);
        }
        const dc = files.filter(file => dcIds.has(String(file.tmdb.id)));
        const marvel = files.filter(file => marvelIds.has(String(file.tmdb.id)));
        const superhero = [...new Map([...dc, ...marvel].map(file => [file.file_code, file])).values()];
        const byRank = (a,b) => Number(a.tmdb?.vote_average || 0) < Number(b.tmdb?.vote_average || 0) ? 1 : -1;
        const data = {
          imdbTop250: files.filter(file => imdbRank.has(file.file_code)).sort((a,b) => imdbRank.get(a.file_code)-imdbRank.get(b.file_code)),
          oscarWinners: files.filter(file => oscarSet.has(String(file.tmdb.id))).sort(byRank),
          dcMovies: dc.sort(byRank),
          marvelMovies: marvel.sort(byRank),
          superheroMovies: superhero.sort(byRank),
          sourceErrors
        };
        specialCategoryCache = { data, expiresAt: Date.now() + 60 * 1000 };
        return json({ ok: true, ...data, cached: false });
      }

      if (path === "/api/tmdb/details") {
        const mediaType = url.searchParams.get("media_type") || "";
        const tmdbId = url.searchParams.get("id") || "";
        if (!["movie", "tv"].includes(mediaType) || !/^\d{1,12}$/.test(tmdbId)) {
          return json({ ok: false, error: "A valid media_type and TMDB id are required" }, 400);
        }
        const cacheKey = mediaType + ":" + tmdbId;
        const cached = tmdbDetailCache.get(cacheKey);
        if (cached && cached.expiresAt > Date.now()) {
          return json({ ok: true, media_type: mediaType, details: cached.details });
        }
        const append = mediaType === "movie" ? "credits,recommendations" : "credits,aggregate_credits,recommendations";
        const details = await tmdbRequest("/" + mediaType + "/" + tmdbId + "?append_to_response=" + append + "&language=en-US", env);
        tmdbDetailCache.set(cacheKey, { details, expiresAt: Date.now() + 60 * 60 * 1000 });
        if (tmdbDetailCache.size > 300) tmdbDetailCache.delete(tmdbDetailCache.keys().next().value);
        return json({ ok: true, media_type: mediaType, details });
      }

      if (path === "/api/tmdb/status") {
        if (!env.TMDB_API_READ_ACCESS_TOKEN) return json({ ok: false, configured: false }, 503);
        await tmdbRequest("/configuration", env);
        return json({ ok: true, provider: "TMDB", configured: true, authenticated: true });
      }

      if (path === "/api/doodstream/catalog") {
        if (!env.TMDB_API_READ_ACCESS_TOKEN) return json({ ok: false, error: "TMDB API token is not configured" }, 503);
        if (!env.CINORA_METADATA) return json({ ok: false, error: "Persistent metadata storage is not connected." }, 503);
        // Serve the raw library immediately. TMDB matching runs after the response
        // in the Worker background, so slow metadata calls never hold the page open.
        const library = await loadCatalogLibrary(env);
        const metadata = await loadCatalogMetadata(env, library);
        const missing = library.files.filter(file => {
          const saved = metadata.get(file.file_code);
          return !saved || saved.matchVersion !== 4 || (saved.error && Number(saved.retryAt) <= Date.now());
        }).slice(0, 24);
        const files = library.files.map(file => {
          const saved = metadata.get(file.file_code);
          const parsed = saved?.parsed || parseMediaFilename(file);
          return { ...file, ...parsed, tmdb: saved?.tmdb || null };
        });
        const currentVersionRecords = [...metadata.values()].filter(record => record?.matchVersion === 4);
        const matchedCount = currentVersionRecords.filter(record => record?.tmdb?.id).length;
        const processedCount = currentVersionRecords.length;
        const progress = { total: library.files.length, processed: processedCount, matched: matchedCount, unmatched: Math.max(0, processedCount - matchedCount), remaining: Math.max(0, library.files.length - processedCount), batchProcessed: 0 };
        catalogCache = { files, scan: library.scan, metadataProgress: progress, expiresAt: Date.now() + 60 * 1000 };
        specialCategoryCache = { expiresAt: 0, data: null };

        if (missing.length && !catalogEnrichmentTask) {
          catalogEnrichmentTask = (async () => {
            const enrichedBatch = await enrichDoodStreamLibrary(missing, env);
            for (const file of enrichedBatch) {
              const record = { matchVersion: 4, tmdb: file.tmdb || null, error: file.match_error || null, retryAt: file.match_error ? Date.now() + 15 * 60 * 1000 : null, parsed: { query: file.query, year: file.year, media_type: file.media_type, season_number: file.season_number, episode_number: file.episode_number }, checkedAt: new Date().toISOString() };
              metadata.set(file.file_code, record);
            }
            await saveCatalogMetadata(env, metadata);
            const updatedFiles = library.files.map(file => {
              const saved = metadata.get(file.file_code);
              return { ...file, ...(saved?.parsed || parseMediaFilename(file)), tmdb: saved?.tmdb || null };
            });
            const updatedRecords = [...metadata.values()].filter(record => record?.matchVersion === 4);
            const updatedProgress = {
              total: library.files.length,
              processed: updatedRecords.length,
              matched: updatedRecords.filter(record => record?.tmdb?.id).length,
              unmatched: updatedRecords.filter(record => !record?.tmdb?.id).length,
              remaining: Math.max(0, library.files.length - updatedRecords.length),
              batchProcessed: enrichedBatch.length
            };
            catalogCache = { files: updatedFiles, scan: library.scan, metadataProgress: updatedProgress, expiresAt: Date.now() + 60 * 1000 };
            specialCategoryCache = { expiresAt: 0, data: null };
          })().finally(() => { catalogEnrichmentTask = null; });
          if (ctx?.waitUntil) ctx.waitUntil(catalogEnrichmentTask);
          else await catalogEnrichmentTask;
        }

        return json({ ok: true, provider: "DoodStream + TMDB", totalFiles: files.length, scan: library.scan, metadataProgress: progress, files });
      }

      if (path === "/api/doodstream/account") {
        await doodstream("account/info", {}, env);
        return json({ ok: true, provider: "DoodStream", authenticated: true });
      }

      if (path === "/api/doodstream/library") {
        const library = await doodstreamLibrary(env);
        return json({
          ok: true,
          provider: "DoodStream",
          totalFiles: library.files.length,
          scan: library.scan,
          files: library.files
        });
      }

      if (path === "/api/doodstream/files") {
        const page = Number(url.searchParams.get("page") || "1");
        const perPage = Number(url.searchParams.get("per_page") || "200");
        if (!Number.isInteger(page) || page < 1 || !Number.isInteger(perPage) || perPage < 1 || perPage > 200) {
          return json({ ok: false, error: "page must be positive and per_page must be between 1 and 200" }, 400);
        }
        const result = await doodstream("file/list", {
          page,
          per_page: perPage,
          fld_id: url.searchParams.get("fld_id")
        }, env);
        const files = Array.isArray(result?.files) ? result.files : [];
        return json({
          ok: true,
          provider: "DoodStream",
          page,
          totalPages: Number(result?.total_pages) || 1,
          totalFiles: Number(result?.results_total) || files.length,
          files: files.map(file => ({
            title: file.title || "Untitled video",
            file_code: file.file_code || "",
            canplay: Number(file.canplay) || 0,
            length: file.length || "",
            uploaded: file.uploaded || "",
            views: file.views || "0",
            public: file.public || "",
            fld_id: file.fld_id || "0",
            single_img: file.single_img || ""
          })).filter(file => validFileId(file.file_code))
        });
      }

      if (path === "/api/doodstream/file") {
        const fileCode = url.searchParams.get("file_code") || "";
        if (!validFileId(fileCode)) return json({ ok: false, error: "A valid file_code is required" }, 400);
        const result = await doodstream("file/info", { file_code: fileCode }, env);
        const file = Array.isArray(result) ? result[0] : result;
        if (!file) return json({ ok: false, error: "File not found" }, 404);
        const embedPath = file.protected_embed || "";
        const downloadPath = file.protected_dl || "";
        const makeLink = value => {
          if (!value) return "";
          try { return new URL(value, "https://dood.so").toString(); } catch { return ""; }
        };
        return json({
          ok: true,
          provider: "DoodStream",
          file: {
            file_code: file.filecode || fileCode,
            title: file.title || "",
            canplay: Number(file.canplay) || 0,
            embed_url: makeLink(embedPath),
            download_url: makeLink(downloadPath),
            single_img: file.single_img || "",
            splash_img: file.splash_img || "",
            length: file.length || "",
            size: file.size || ""
          }
        });
      }

      const isStreamtapeRoute =
        path === "/api/account" || path === "/api/files" ||
        path.startsWith("/api/stream/") || path.startsWith("/api/proxy/") ||
        path.startsWith("/api/file/") || path.startsWith("/api/thumbnail/");
      if (isStreamtapeRoute && !streamtapeConfigured(env)) {
        return json({ ok: false, error: "Streamtape credentials are not configured" }, 500);
      }

      if (path === "/api/account") {
        const result = await streamtape("/account/info", {}, env);
        return result.ok ? json({ ok: true, account: result.result }) : json({ ok: false, error: result.message }, 502);
      }

      if (path === "/api/files") {
        const result = await streamtape("/file/listfolder", { folder: url.searchParams.get("folder") }, env);
        return result.ok ? json({ ok: true, ...result.result }) : json({ ok: false, error: result.message }, 502);
      }

      if (path.startsWith("/api/stream/") || path.startsWith("/api/proxy/")) {
        const proxy = path.startsWith("/api/proxy/");
        const id = decodeURIComponent(path.slice(proxy ? 11 : 12));
        if (!validFileId(id)) return json({ ok: false, error: "Invalid file ID" }, 400);
        const media = await resolveMedia(id, env);
        if (!proxy) return json({ ok: true, url: media.url, name: media.name, size: media.size });
        const headers = new Headers();
        const range = request.headers.get("Range");
        if (range) headers.set("Range", range);
        headers.set("Referer", "https://streamtape.com/");
        headers.set("Origin", "https://streamtape.com");
        headers.set("User-Agent", "Mozilla/5.0");
        const upstream = await fetch(media.url, { method: request.method, headers, redirect: "follow" });
        const outputHeaders = new Headers(cors);
        for (const name of ["Accept-Ranges", "Content-Length", "Content-Range", "Content-Type", "ETag", "Last-Modified"]) {
          const value = upstream.headers.get(name);
          if (value) outputHeaders.set(name, value);
        }
        outputHeaders.set("Cache-Control", "no-store");
        if (!upstream.ok && upstream.status !== 206) {
          return json({ ok: false, error: "The Streamtape media host rejected the media request", upstreamStatus: upstream.status }, 502);
        }
        return new Response(request.method === "HEAD" ? null : upstream.body, {
          status: upstream.status,
          statusText: upstream.statusText,
          headers: outputHeaders
        });
      }

      if (path.startsWith("/api/file/")) {
        const id = decodeURIComponent(path.slice(10));
        if (!validFileId(id)) return json({ ok: false, error: "Invalid file ID" }, 400);
        const result = await streamtape("/file/info", { file: id }, env);
        return result.ok ? json({ ok: true, files: result.result }) : json({ ok: false, error: result.message }, 502);
      }

      if (path.startsWith("/api/thumbnail/")) {
        const id = decodeURIComponent(path.slice(15));
        if (!validFileId(id)) return json({ ok: false, error: "Invalid file ID" }, 400);
        const result = await streamtape("/file/getsplash", { file: id }, env);
        return result.ok ? json({ ok: true, thumbnail: result.result }) : json({ ok: false, error: result.message }, 502);
      }

      return json({ ok: false, error: "Not found" }, 404);
    } catch (error) {
      console.error(JSON.stringify({
        event: "media_api_error",
        path,
        message: error instanceof Error ? error.message : String(error)
      }));
      return json({ ok: false, error: error instanceof Error ? error.message : "Unexpected upstream error" }, 502);
    }
  }
};