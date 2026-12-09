const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, HEAD, POST, OPTIONS",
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
  if (cached && cached.expiresAt > Date.now() && (cached.match === null || (Array.isArray(cached.match.production_companies) && Array.isArray(cached.match.keywords) && (cached.match.media_type !== "tv" || Array.isArray(cached.match.networks))))) return { ...file, ...parsed, tmdb: cached.match };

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
      if (parsed.media_type === "tv") {
        result.networks = (metadata.networks || []).map(network => ({ id: network.id, name: network.name })).filter(network => network.name);
        result.networks_checked = true;
      }
    } catch {
      result.production_companies = [];
      result.keywords = [];
      if (parsed.media_type === "tv") { result.networks = []; result.networks_checked = true; }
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

async function enrichCatalogMovie(row, env) {
  if (row.tmdb_json) {
    try { return { ...row, tmdb: JSON.parse(row.tmdb_json) }; } catch {}
  }
  if (!env.TMDB_API_READ_ACCESS_TOKEN) return { ...row, tmdb: null };
  try {
    const matched = await matchTmdbFile({
      title: String(row.title || "") + (row.year ? " " + row.year : ""),
      folder_path: ""
    }, env);
    const tmdb = matched?.tmdb || null;
    if (tmdb?.id) {
      await env.CINORA_DB.prepare("UPDATE movies SET tmdb_json = ? WHERE id = ?")
        .bind(JSON.stringify(tmdb), row.id).run();
    }
    return { ...row, tmdb };
  } catch (error) {
    console.error("Cinora TMDB match failed:", row.title, error?.message || error);
    return { ...row, tmdb: null };
  }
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
  let response, data;
  for (let attempt = 0; attempt < 4; attempt++) {
    response = await fetch(url);
    data = await response.json().catch(() => ({}));
    const rateLimited = response.status === 429 || Number(data.status) === 429 ||
      /rate.?limit|too many requests/i.test(String(data.msg || ""));
    if (!rateLimited || attempt === 3) break;
    await new Promise(resolve => setTimeout(resolve, 1500 * (attempt + 1)));
  }
  if (!response.ok || data.status !== 200) {
    return { ok: false, status: data.status || response.status, message: data.msg || "Streamtape API request failed" };
  }
  return { ok: true, result: data.result };
}

async function streamtapeLibrary(env) {
  const cached = await env.CINORA_METADATA.get("streamtape:library");
  if (cached) { try { const library = JSON.parse(cached); if (Array.isArray(library.files)) return library; } catch {} }
  const queue = [{ id: "", path: "" }];
  const visited = new Set(), seenFiles = new Set(), files = [];
  const scan = { foldersScanned: 0, apiFileRecords: 0, duplicateRecords: 0, folderNames: [] };
  const pause = () => new Promise(resolve => setTimeout(resolve, 400));
  while (queue.length) {
    const folder = queue.shift(), key = folder.id || "root";
    if (visited.has(key)) continue;
    visited.add(key);
    if (visited.size > 1000) throw new Error("Streamtape folder tree is larger than the current scan limit");
    scan.foldersScanned++;
    const response = await streamtape("/file/listfolder", { folder: folder.id }, env);
    if (!response.ok) throw new Error(response.message);
    const content = response.result || {};
    for (const item of (Array.isArray(content.files) ? content.files : [])) {
      scan.apiFileRecords++;
      const id = String(item.linkid || item.file || (item.link || "").split("/v/")[1]?.split("/")[0] || "");
      if (!validFileId(id)) continue;
      if (seenFiles.has(id)) { scan.duplicateRecords++; continue; }
      seenFiles.add(id);
      files.push({
        title: item.name || "Untitled video", file_code: id,
        canplay: item.convert === "converted" ? 1 : 0,
        length: item.length || "", uploaded: item.created_at || "",
        views: item.downloads || "0", public: "", fld_id: folder.id || "0",
        folder_path: folder.path, single_img: ""
      });
    }
    for (const child of (Array.isArray(content.folders) ? content.folders : [])) {
      if (!child?.id) continue;
      const name = child.name || "Folder";
      const path = folder.path ? folder.path + " / " + name : name;
      scan.folderNames.push(path);
      queue.push({ id: String(child.id), path });
    }
    if (queue.length) await pause();
  }
  scan.uniqueFiles = files.length;
  const library = { files, scan };
  await env.CINORA_METADATA.put("streamtape:library", JSON.stringify(library), { expirationTtl: 900 });
  return library;
}

async function loadStreamtapeMetadata(env) {
  const cached = await env.CINORA_METADATA.get("streamtape:metadata");
  if (cached) { try { return new Map(Object.entries(JSON.parse(cached))); } catch {} }
  return new Map();
}

async function saveStreamtapeMetadata(env, records) {
  await env.CINORA_METADATA.put("streamtape:metadata", JSON.stringify(Object.fromEntries(records)), { expirationTtl: 60 * 60 * 24 * 365 });
}

async function enrichStreamtapeLibrary(sourceFiles, env) {
  const enriched = new Array(sourceFiles.length);
  let cursor = 0;
  const workers = Array.from({ length: 4 }, async () => {
    while (cursor < sourceFiles.length) {
      const index = cursor++;
      try { enriched[index] = await matchTmdbFile(sourceFiles[index], env); }
      catch (error) {
        enriched[index] = { ...sourceFiles[index], ...parseMediaFilename(sourceFiles[index]), tmdb: null, match_error: error instanceof Error ? error.message : String(error) };
      }
    }
  });
  await Promise.all(workers);
  return enriched;
}

async function resolveMedia(id, env) {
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
  return result;
}

function streamtapeConfigured(env) {
  return Boolean(env.STREAMTAPE_LOGIN && env.STREAMTAPE_KEY);
}

export default {
  async fetch(request, env, ctx) {
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
    if (!["GET", "HEAD", "POST"].includes(request.method)) return json({ ok: false, error: "Method not allowed" }, 405);

    const url = new URL(request.url);
    const path = url.pathname;

    try {
      if (path === "/" || path === "/health") {
        return json({
          ok: true,
          service: "Cinora Streamtape media API",
          streamtapeConfigured: streamtapeConfigured(env)
        });
      }



      if (path === "/api/catalog/sync") {
        if (!["GET", "POST"].includes(request.method)) return json({ ok: false, error: "Use GET or POST for catalog sync." }, 405);
        const lastRun = await env.CINORA_DB.prepare("SELECT last_run FROM crawl_state WHERE id = 1").first();
        if (lastRun?.last_run && Date.now() - Number(lastRun.last_run) < 10000) return json({ ok: false, error: "Crawler is cooling down. Try again in a few seconds.", retry_after_seconds: Math.ceil((10000 - (Date.now() - Number(lastRun.last_run))) / 1000) }, 429);
        await env.CINORA_DB.prepare("INSERT INTO crawl_state (id, last_run) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET last_run = excluded.last_run").bind(String(Date.now())).run();
        if (!env.CINORA_DB) return json({ ok: false, error: "Cinora D1 database is not connected." }, 503);
        await env.CINORA_DB.prepare("INSERT OR IGNORE INTO crawl_queue (url, parent_url, rel_path, status) VALUES (?, '', '', 'pending')")
          .bind("https://fs.plus.net.bd/Movies/").run();
        const batchLimit = Math.max(1, Math.min(12, Number(url.searchParams.get("limit")) || 8));
        const queued = await env.CINORA_DB.prepare("SELECT url, rel_path FROM crawl_queue WHERE status = 'pending' ORDER BY CASE WHEN rel_path = '2026' OR rel_path LIKE '%/2026' THEN 0 WHEN rel_path = '' THEN 1 ELSE 2 END, COALESCE(scanned_at, '1970-01-01') ASC, CASE WHEN rel_path = 'Hindi' OR rel_path LIKE 'Hindi/%' THEN 0 WHEN rel_path = 'Indian-Bangla' OR rel_path LIKE 'Indian-Bangla/%' THEN 1 ELSE 2 END, rel_path LIMIT ?").bind(batchLimit).all();
        let foldersScanned = 0, newSources = 0, existingSources = 0, failedFolders = 0, newMovies = 0;
        const southIndianPicks = new Set([
          "baahubali the beginning", "baahubali 2 the conclusion",
          "bahubali the beginning", "bahubali 2 the conclusion",
          "rrr", "kgf chapter 1", "kgf chapter 2", "kantara",
          "kantara a legend chapter 1", "pushpa the rise", "pushpa the rule part 2",
          "salaar part 1 ceasefire", "kalki 2898 ad", "2 0", "enthiran", "robo",
          "jailer", "jailer 2", "drishyam 3", "leo", "vikram", "master", "mersal", "bigil",
          "ponniyin selvan part i", "ponniyin selvan part ii", "magadheera", "eega",
          "arundhati", "drishyam", "drishyam 2", "sita ramam", "hanuman",
          "rangasthalam", "ala vaikunthapurramuloo", "sarileru neekevvaru",
          "sarrainodu", "maharshi", "janatha garage", "temper", "vedalam",
          "asuran", "soorarai pottru", "jai bhim", "kaithi", "vikram vedha",
          "96", "super deluxe", "karnan", "vada chennai", "thuppakki",
          "thani oruvan", "premam", "manjummel boys", "aavesham", "bramayugam",
          "maharaja", "lucky baskhar", "marco", "devara part 1", "2018",
          "premalu", "thudarum", "lokah chapter 1", "dasara", "virupaksha",
          "por thozhil", "waltair veerayya", "bhagavanth kesari", "captain miller",
          "coolie", "court state vs a nobody", "daaku maharaaj", "mark antony",
          "the goat life", "bison kaalamaadan", "alappuzha gymkhana",
          "retro", "good bad ugly", "tourist family"
        ].map(normalizeTitle));
        const isSouthIndianPick = relPath => {
          const parts = String(relPath || "").split("/").filter(Boolean);
          if (parts[0] !== "South-Indian" || parts.length < 2) return true;
          if (parts.length === 2) return parts[1] === "2000-2010" || /^20(0[0-9]|1[0-9]|2[0-6])$/.test(parts[1]);
          const folderName = parts[2].replace(/\s*\(\d{4}\)\s*$/, "").replace(/\s*\[\d{4}\]\s*$/, "");
          return southIndianPicks.has(normalizeTitle(folderName));
        };
        const videoExt = /\.(mp4|mkv|avi|mov|m4v|webm|mpg|mpeg|ts)$/i;
        const decode = value => { try { return decodeURIComponent(value.replace(/\+/g, " ")); } catch { return value; } };
        const qualityOf = name => {
          const m = name.match(/2160p|4k|1080p|720p|480p|360p/i);
          return m ? (m[0].toLowerCase() === "4k" ? "2160p" : m[0].toLowerCase()) : "Unknown";
        };
        const titleFrom = (fileName, relPath) => {
          const parent = decode((relPath.split("/").filter(Boolean).pop() || ""));
          const folderMatch = parent.match(/^(.+?) \((19[0-9]{2}|20[0-9]{2})\)$/);
          const raw = decode(fileName).replace(/\.[a-z0-9]{2,5}$/i, "");
          const parsed = parseMediaFilename({ title: raw, folder_path: "" });
          const yearMatch = raw.match(/\b(19\d{2}|20\d{2})\b/);
          const title = folderMatch ? folderMatch[1].trim() : parsed.query;
          const year = folderMatch ? Number(folderMatch[2]) : (yearMatch ? Number(yearMatch[1]) : parsed.year);
          return { title: title || raw, year: year || null };
        };
        for (const folder of (queued.results || []).filter(folder => isSouthIndianPick(folder.rel_path))) {
          try {
            const response = await fetch(folder.url, { headers: { "User-Agent": "CinoraCatalogCrawler/1.0" } });
            if (!response.ok) throw new Error("Directory returned HTTP " + response.status);
            const html = await response.text();
            if (html.length > 5_000_000) throw new Error("Directory page exceeded the scan size limit");
            const anchors = [...html.matchAll(/<a\b[^>]*href\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi)];
            const statements = [];
            for (const match of anchors) {
              const href = match[1].replace(/&amp;/g, "&").trim();
              if (!href || href.startsWith("#") || href.startsWith("?") || /^(?:https?:)?\/\//i.test(href)) continue;
              let child;
              try { child = new URL(href, folder.url); } catch { continue; }
              if (child.hostname !== "fs.plus.net.bd" || !child.pathname.startsWith("/Movies/")) continue;
              if (child.pathname === folder.url.replace("https://fs.plus.net.bd", "")) continue;
              if (child.pathname.includes("/../") || child.pathname.includes("/./")) continue;
              const pathName = child.pathname;
              const relative = decode(pathName.slice("/Movies/".length).replace(/\/$/, ""));
              if (pathName.endsWith("/")) {
                if (folder.rel_path === "South-Indian" && !isSouthIndianPick(relative)) continue;
                statements.push(env.CINORA_DB.prepare("INSERT OR IGNORE INTO crawl_queue (url, parent_url, rel_path, status) VALUES (?, ?, ?, 'pending')")
                  .bind(child.href, folder.url, relative));
                continue;
              }
              const fileName = decode(pathName.split("/").pop() || "");
              if (!videoExt.test(fileName)) continue;
              const info = titleFrom(fileName, folder.rel_path);
              const id = normalizeTitle(info.title) + "|" + (info.year || "unknown");
              const existing = await env.CINORA_DB.prepare("SELECT 1 AS found FROM sources WHERE url = ?").bind(child.href).first();
              if (existing) { existingSources++; continue; }
              statements.push(env.CINORA_DB.prepare("INSERT OR IGNORE INTO movies (id, title, year, source_count) VALUES (?, ?, ?, 0)")
                .bind(id, info.title, info.year));
              statements.push(env.CINORA_DB.prepare("INSERT OR IGNORE INTO sources (movie_id, quality, url, file_name, folder) VALUES (?, ?, ?, ?, ?)")
                .bind(id, qualityOf(fileName), child.href, fileName, relative));
              statements.push(env.CINORA_DB.prepare("UPDATE movies SET source_count = (SELECT COUNT(*) FROM sources WHERE movie_id = ?) WHERE id = ?")
                .bind(id, id));
              newSources++;
            }
            for (let i = 0; i < statements.length; i += 50) await env.CINORA_DB.batch(statements.slice(i, i + 50));
            await env.CINORA_DB.prepare("UPDATE crawl_queue SET status = 'done', scanned_at = CURRENT_TIMESTAMP, error = NULL WHERE url = ?").bind(folder.url).run();
            foldersScanned++;
          } catch (error) {
            failedFolders++;
            await env.CINORA_DB.prepare("UPDATE crawl_queue SET attempts = attempts + 1, error = ?, status = CASE WHEN attempts >= 4 THEN 'failed' ELSE 'pending' END WHERE url = ?")
              .bind(String(error?.message || error).slice(0, 500), folder.url).run();
          }
        }
        const stats = await env.CINORA_DB.prepare("SELECT status, COUNT(*) AS count FROM crawl_queue GROUP BY status").all();
        const totals = await env.CINORA_DB.prepare("SELECT COUNT(*) AS movies, (SELECT COUNT(*) FROM sources) AS sources FROM movies").first();
        return json({ ok: true, foldersScanned, newSources, existingSources, newMovies, failedFolders, queue: stats.results || [], totals });
      }


      if (path === "/api/tv/sync") {
        if (!env.CINORA_DB) return json({ ok:false, error:"Cinora D1 database is not connected." },503);
        const last = await env.CINORA_DB.prepare("SELECT last_run FROM tv_crawl_state WHERE id = 1").first();
        if (last?.last_run && Date.now()-Number(last.last_run)<10000) return json({ok:false,error:"TV crawler is cooling down.",retry_after_seconds:Math.ceil((10000-(Date.now()-Number(last.last_run)))/1000)},429);
        await env.CINORA_DB.prepare("INSERT INTO tv_crawl_state (id,last_run) VALUES (1,?) ON CONFLICT(id) DO UPDATE SET last_run=excluded.last_run").bind(String(Date.now())).run();
        const root="https://fs.plus.net.bd/TV-Series/";
        await env.CINORA_DB.prepare("INSERT OR IGNORE INTO tv_crawl_queue (url,parent_url,rel_path,status) VALUES (?,'','', 'pending')").bind(root).run();
        const limit=Math.max(1,Math.min(12,Number(url.searchParams.get("limit"))||8));
        const queued=await env.CINORA_DB.prepare("SELECT url,rel_path FROM tv_crawl_queue WHERE status='pending' ORDER BY COALESCE(scanned_at,'1970-01-01') ASC,rel_path LIMIT ?").bind(limit).all();
        let foldersScanned=0,newSources=0,existingSources=0,failedFolders=0;
        const videoExt=/\.(mp4|mkv|avi|mov|m4v|webm|mpg|mpeg|ts)$/i;
        const decode=value=>{try{return decodeURIComponent(value.replace(/\+/g," "));}catch{return value;}};
        const qualityOf=name=>{const m=name.match(/2160p|4k|1080p|720p|480p|360p/i);return m?(m[0].toLowerCase()==="4k"?"2160p":m[0].toLowerCase()):"Unknown";};
        for(const folder of (queued.results||[])){
          try{
            const response=await fetch(folder.url,{headers:{"User-Agent":"CinoraCatalogCrawler/1.0"}});
            if(!response.ok)throw new Error("Directory returned HTTP "+response.status);
            const html=await response.text(); if(html.length>5000000)throw new Error("Directory page exceeded scan size limit");
            const anchors=[...html.matchAll(/<a\b[^>]*href\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi)];
            const statements=[];
            const enrichedSeries=new Set();
            for(const match of anchors){
              const href=match[1].replace(/&amp;/g,"&").trim();
              if(!href||href.startsWith("#")||href.startsWith("?"))continue;
              let child;try{child=new URL(href,folder.url);}catch{continue;}
              if(child.hostname!=="fs.plus.net.bd"||!child.pathname.startsWith("/TV-Series/"))continue;
              if(child.pathname===new URL(folder.url).pathname||child.pathname.includes("/../")||child.pathname.includes("/./"))continue;
              const relative=decode(child.pathname.slice("/TV-Series/".length).replace(/\/$/,""));
              if(child.pathname.endsWith("/")){
                statements.push(env.CINORA_DB.prepare("INSERT OR IGNORE INTO tv_crawl_queue (url,parent_url,rel_path,status) VALUES (?,?,?,'pending')").bind(child.href,folder.url,relative));
                continue;
              }
              const fileName=decode(child.pathname.split("/").pop()||"");
              if(!videoExt.test(fileName))continue;
              const parts=relative.split("/").filter(Boolean);
              const seriesPart=parts.find(part=>/\[tmdb-\d+\]/i.test(part))||parts[1]||parts[0]||"";
              const tmdbId=seriesPart.match(/\[tmdb-(\d+)\]/i)?.[1]||"";
              const titleMatch=seriesPart.match(/^(.+?)\s*\((19\d{2}|20\d{2})\)/);
              const seriesTitle=decode(titleMatch?.[1]||seriesPart.replace(/\s*\[tmdb-\d+\]/i,"").trim());
              const year=titleMatch?Number(titleMatch[2]):null;
              const seasonPart=parts.find(part=>/^(?:season\s*0*\d+|s\d{1,2})$/i.test(part));
              const seasonMatch=seasonPart?.match(/(?:season\s*0*|s)(\d{1,2})/i);
              const episodeMatch=fileName.match(/\bS(\d{1,2})\s*E(\d{1,3})\b|\b(\d{1,2})x(\d{1,3})\b/i);
              if(!seriesTitle||!seasonMatch||!episodeMatch)continue;
              const season=Number(episodeMatch[1]||episodeMatch[3]||seasonMatch[1]);
              const episode=Number(episodeMatch[2]||episodeMatch[4]);
              const seriesId=tmdbId?"tmdb-"+tmdbId:normalizeTitle(seriesTitle).replace(/\s+/g,"-")+"|"+(year||"unknown");
              const seasonId=seriesId+"|S"+String(season).padStart(2,"0");
              const episodeId=seasonId+"E"+String(episode).padStart(2,"0");
              const raw=fileName.replace(/\.[a-z0-9]{2,5}$/i,"");
              const epTitle=raw.replace(/^.*?\bS\d{1,2}\s*E\d{1,3}\b\s*[-_. ]*/i,"").replace(/[-_.]+/g," ").trim()||"Episode "+episode;
              let tmdbStub=null;
              if(tmdbId){
                let metadata={id:Number(tmdbId),media_type:"tv",name:seriesTitle,first_air_date:year?String(year):"",poster_path:"",backdrop_path:"",overview:"",vote_average:0};
                if(!enrichedSeries.has(seriesId)&&env.TMDB_API_READ_ACCESS_TOKEN){
                  enrichedSeries.add(seriesId);
                  try{const detail=await tmdbRequest("/tv/"+tmdbId,env);metadata={...metadata,name:detail.name||seriesTitle,first_air_date:detail.first_air_date||metadata.first_air_date,poster_path:detail.poster_path||"",backdrop_path:detail.backdrop_path||"",overview:detail.overview||"",vote_average:Number(detail.vote_average)||0};}
                  catch(error){console.warn("TV TMDB metadata lookup failed:",seriesTitle,error.message);}
                }
                tmdbStub=JSON.stringify(metadata);
              }
              const found=await env.CINORA_DB.prepare("SELECT 1 AS found FROM tv_sources WHERE url=?").bind(child.href).first();
              if(found){existingSources++;continue;}
              statements.push(env.CINORA_DB.prepare("INSERT OR IGNORE INTO tv_series (id,title,first_air_year,source_count,tmdb_json) VALUES (?,?,?,0,?)").bind(seriesId,seriesTitle,year,tmdbStub));
              if(tmdbStub)statements.push(env.CINORA_DB.prepare("UPDATE tv_series SET tmdb_json=? WHERE id=? AND (tmdb_json IS NULL OR tmdb_json LIKE '%poster_path%')").bind(tmdbStub,seriesId));
              statements.push(env.CINORA_DB.prepare("INSERT OR IGNORE INTO tv_seasons (id,series_id,season_number,name,episode_count) VALUES (?,?,?, ?,0)").bind(seasonId,seriesId,season,"Season "+String(season).padStart(2,"0")));
              statements.push(env.CINORA_DB.prepare("INSERT OR IGNORE INTO tv_episodes (id,series_id,season_number,episode_number,title,source_count) VALUES (?,?,?,?,?,0)").bind(episodeId,seriesId,season,episode,epTitle));
              statements.push(env.CINORA_DB.prepare("INSERT OR IGNORE INTO tv_sources (episode_id,quality,url,file_name,folder) VALUES (?,?,?,?,?)").bind(episodeId,qualityOf(fileName),child.href,fileName,relative));
              statements.push(env.CINORA_DB.prepare("UPDATE tv_episodes SET source_count=(SELECT COUNT(*) FROM tv_sources WHERE episode_id=?) WHERE id=?").bind(episodeId,episodeId));
              statements.push(env.CINORA_DB.prepare("UPDATE tv_seasons SET episode_count=(SELECT COUNT(*) FROM tv_episodes WHERE series_id=? AND season_number=?) WHERE id=?").bind(seriesId,season,seasonId));
              statements.push(env.CINORA_DB.prepare("UPDATE tv_series SET source_count=(SELECT COUNT(*) FROM tv_sources ts JOIN tv_episodes te ON te.id=ts.episode_id WHERE te.series_id=?) WHERE id=?").bind(seriesId,seriesId));
              newSources++;
            }
            for(let i=0;i<statements.length;i+=50)await env.CINORA_DB.batch(statements.slice(i,i+50));
            await env.CINORA_DB.prepare("UPDATE tv_crawl_queue SET status='done',scanned_at=CURRENT_TIMESTAMP,error=NULL WHERE url=?").bind(folder.url).run();foldersScanned++;
          }catch(error){failedFolders++;await env.CINORA_DB.prepare("UPDATE tv_crawl_queue SET attempts=attempts+1,error=?,status=CASE WHEN attempts>=4 THEN 'failed' ELSE 'pending' END WHERE url=?").bind(String(error?.message||error).slice(0,500),folder.url).run();}
        }
        const queue=await env.CINORA_DB.prepare("SELECT status,COUNT(*) AS count FROM tv_crawl_queue GROUP BY status").all();
        const totals=await env.CINORA_DB.prepare("SELECT COUNT(*) AS series,(SELECT COUNT(*) FROM tv_episodes) AS episodes,(SELECT COUNT(*) FROM tv_sources) AS sources FROM tv_series").first();
        return json({ok:true,foldersScanned,newSources,existingSources,failedFolders,queue:queue.results||[],totals});
      }
      if(path==="/api/tv/catalog"){
        if(!env.CINORA_DB)return json({ok:false,error:"Cinora D1 database is not connected."},503);
        const q=(url.searchParams.get("q")||"").trim().slice(0,100),page=Math.max(1,Number(url.searchParams.get("page"))||1),limit=Math.max(1,Math.min(48,Number(url.searchParams.get("limit"))||36));
        const where=q?" WHERE title LIKE ? OR CAST(first_air_year AS TEXT) LIKE ?":"",params=q?["%"+q+"%","%"+q+"%"]:[];
        const count=await env.CINORA_DB.prepare("SELECT COUNT(*) AS total FROM tv_series"+where).bind(...params).first();
        const rows=await env.CINORA_DB.prepare("SELECT id,title,first_air_year,source_count,tmdb_json FROM tv_series"+where+" ORDER BY title COLLATE NOCASE LIMIT ? OFFSET ?").bind(...params,limit,(page-1)*limit).all();
        const files=(rows.results||[]).map(row=>{let tmdb=null;try{tmdb=row.tmdb_json?JSON.parse(row.tmdb_json):null;}catch{}return{id:row.id,title:row.title,year:row.first_air_year,source_count:row.source_count,tmdb};});
        // Backfill network metadata for existing TV records, then persist it.
        if(env.TMDB_API_READ_ACCESS_TOKEN){
          const pending=files.filter(item=>item.tmdb?.id&&!Array.isArray(item.tmdb.networks));
          for(let offset=0;offset<pending.length;offset+=5){
            await Promise.all(pending.slice(offset,offset+5).map(async item=>{
              try{
                const detail=await tmdbRequest("/tv/"+item.tmdb.id,env);
                item.tmdb.networks=(detail.networks||[]).map(network=>({id:network.id,name:network.name})).filter(network=>network.name);
                item.tmdb.networks_checked=true;
                await env.CINORA_DB.prepare("UPDATE tv_series SET tmdb_json=? WHERE id=?").bind(JSON.stringify(item.tmdb),item.id).run();
              }catch(error){console.warn("TV platform lookup failed:",item.title,error?.message||error);}
            }));
          }
        }
        return json({ok:true,total:Number(count?.total)||0,page,limit,files});
      }
      if(path.startsWith("/api/tv/source/")){
        if(!env.CINORA_DB)return json({ok:false,error:"Cinora D1 database is not connected."},503);
        const sourceId=path.slice("/api/tv/source/".length);if(!/^\d{1,12}$/.test(sourceId))return json({ok:false,error:"Invalid source ID."},400);
        const source=await env.CINORA_DB.prepare("SELECT url,file_name FROM tv_sources WHERE id=?").bind(Number(sourceId)).first();
        if(!source?.url)return json({ok:false,error:"Episode source not found."},404);
        const sourceUrl=new URL(source.url);if(sourceUrl.protocol!=="https:"||sourceUrl.hostname!=="fs.plus.net.bd"||!sourceUrl.pathname.startsWith("/TV-Series/"))return json({ok:false,error:"Unsupported TV source host."},403);
        const headersIn=new Headers({"User-Agent":"Mozilla/5.0 CinoraPlayer/1.0"});const range=request.headers.get("Range");if(range)headersIn.set("Range",range);
        const upstream=await fetch(sourceUrl.toString(),{method:request.method==="HEAD"?"HEAD":"GET",headers:headersIn,redirect:"follow"});
        const headers=new Headers(cors);for(const name of ["Content-Type","Content-Length","Content-Range","Accept-Ranges","ETag","Last-Modified"]){const value=upstream.headers.get(name);if(value)headers.set(name,value);}if(!headers.has("Accept-Ranges"))headers.set("Accept-Ranges","bytes");headers.set("Cache-Control","no-store");
        if(!upstream.ok&&upstream.status!==206)return json({ok:false,error:"Episode source could not be streamed.",upstreamStatus:upstream.status},502);
        return new Response(request.method==="HEAD"?null:upstream.body,{status:upstream.status,statusText:upstream.statusText,headers});
      }
      if(path.startsWith("/api/tv/")&&path!=="/api/tv/sync"&&path!=="/api/tv/catalog"){
        if(!env.CINORA_DB)return json({ok:false,error:"Cinora D1 database is not connected."},503);
        const id=decodeURIComponent(path.slice("/api/tv/".length));
        const series=await env.CINORA_DB.prepare("SELECT id,title,first_air_year,source_count,tmdb_json FROM tv_series WHERE id=?").bind(id).first();
        if(!series)return json({ok:false,error:"TV series not found."},404);
        let tmdb=null;try{tmdb=series.tmdb_json?JSON.parse(series.tmdb_json):null;}catch{}
        if(tmdb?.id&&env.TMDB_API_READ_ACCESS_TOKEN){
          try{const detail=await tmdbRequest("/tv/"+tmdb.id,env);tmdb={...tmdb,id:detail.id,media_type:"tv",name:detail.name,overview:detail.overview,poster_path:detail.poster_path,backdrop_path:detail.backdrop_path,first_air_date:detail.first_air_date,vote_average:detail.vote_average,genres:detail.genres||[],number_of_seasons:detail.number_of_seasons,number_of_episodes:detail.number_of_episodes,networks:(detail.networks||[]).map(network=>({id:network.id,name:network.name}))};await env.CINORA_DB.prepare("UPDATE tv_series SET tmdb_json=? WHERE id=?").bind(JSON.stringify(tmdb),id).run();}catch(error){console.warn("TV TMDB details unavailable:",error.message);}
        }
        const seasons=await env.CINORA_DB.prepare("SELECT id,season_number,name,episode_count FROM tv_seasons WHERE series_id=? ORDER BY season_number").bind(id).all();
        const episodes=await env.CINORA_DB.prepare("SELECT e.id,e.season_number,e.episode_number,e.title,e.source_count,s.id AS source_id,s.quality,s.file_name FROM tv_episodes e LEFT JOIN tv_sources s ON s.episode_id=e.id WHERE e.series_id=? ORDER BY e.season_number,e.episode_number,s.id").bind(id).all();
        return json({ok:true,series:{id:series.id,title:series.title,year:series.first_air_year,source_count:series.source_count,tmdb},seasons:seasons.results||[],episodes:episodes.results||[]});
      }

      if (path === "/api/catalog/shelves") {
        if (!env.CINORA_DB) return json({ ok: false, error: "Cinora D1 database is not connected." }, 503);
        const totalRow = await env.CINORA_DB.prepare("SELECT COUNT(*) AS total FROM movies").first();
        const definitions = [
          { id: "recent", title: "Recently Added", sql: "SELECT m.id, m.title, m.year, m.source_count, m.tmdb_json FROM movies m LEFT JOIN sources s ON s.movie_id = m.id GROUP BY m.id ORDER BY MAX(s.id) DESC LIMIT 16" },
          { id: "2026", title: "2026 Movies", sql: "SELECT id, title, year, source_count, tmdb_json FROM movies WHERE year = 2026 ORDER BY title COLLATE NOCASE LIMIT 16" },
          { id: "2025", title: "2025 Movies", sql: "SELECT id, title, year, source_count, tmdb_json FROM movies WHERE year = 2025 ORDER BY title COLLATE NOCASE LIMIT 16" },
          { id: "2024", title: "2024 Movies", sql: "SELECT id, title, year, source_count, tmdb_json FROM movies WHERE year = 2024 ORDER BY title COLLATE NOCASE LIMIT 16" },
          { id: "2023", title: "2023 Movies", sql: "SELECT id, title, year, source_count, tmdb_json FROM movies WHERE year = 2023 ORDER BY title COLLATE NOCASE LIMIT 16" },
          { id: "2022", title: "2022 Movies", sql: "SELECT id, title, year, source_count, tmdb_json FROM movies WHERE year = 2022 ORDER BY title COLLATE NOCASE LIMIT 16" },
          { id: "2010s", title: "2010s Movies", sql: "SELECT id, title, year, source_count, tmdb_json FROM movies WHERE year BETWEEN 2010 AND 2019 ORDER BY year DESC, title COLLATE NOCASE LIMIT 16" },
          { id: "2000s", title: "2000s Movies", sql: "SELECT id, title, year, source_count, tmdb_json FROM movies WHERE year BETWEEN 2000 AND 2009 ORDER BY year DESC, title COLLATE NOCASE LIMIT 16" },
          { id: "1990s", title: "1990s Movies", sql: "SELECT id, title, year, source_count, tmdb_json FROM movies WHERE year BETWEEN 1990 AND 1999 ORDER BY year DESC, title COLLATE NOCASE LIMIT 16" },
          { id: "1980s", title: "1980s Movies", sql: "SELECT id, title, year, source_count, tmdb_json FROM movies WHERE year BETWEEN 1980 AND 1989 ORDER BY year DESC, title COLLATE NOCASE LIMIT 16" }
        ];
        const categories = await env.CINORA_DB.prepare("SELECT substr(s.folder, 1, instr(s.folder, '/') - 1) AS category, COUNT(DISTINCT m.id) AS total FROM sources s JOIN movies m ON m.id = s.movie_id WHERE instr(s.folder, '/') > 0 GROUP BY category HAVING total >= 4 ORDER BY total DESC LIMIT 8").all();
        for (const item of (categories.results || [])) { const category = String(item.category || "").trim(); if (category) definitions.push({ id: "category-" + normalizeTitle(category).replace(/ /g, "-"), title: category.replace(/-/g, " ") + " Movies", sql: "SELECT m.id, m.title, m.year, m.source_count, m.tmdb_json FROM movies m JOIN sources s ON s.movie_id = m.id WHERE s.folder LIKE ? GROUP BY m.id ORDER BY m.title COLLATE NOCASE LIMIT 16", params: [category + "/%"] }); }
        const shelves = [];
        for (const definition of definitions) { const result = await env.CINORA_DB.prepare(definition.sql).bind(...(definition.params || [])).all(); const rows = result.results || []; if (!rows.length) continue; shelves.push({ id: definition.id, title: definition.title, files: rows.map(row => { let tmdb = null; try { tmdb = row.tmdb_json ? JSON.parse(row.tmdb_json) : null; } catch {} return { id: row.id, title: row.title, year: row.year, source_count: row.source_count, tmdb }; }) }); }
        return json({ ok: true, total: Number(totalRow?.total) || 0, shelves });
      }
      if (path === "/api/catalog") {
        if (!env.CINORA_DB) return json({ ok: false, error: "Cinora D1 database is not connected." }, 503);
        const query = (url.searchParams.get("q") || "").trim().slice(0, 100);
        const page = Math.max(1, Math.min(500, Number(url.searchParams.get("page")) || 1));
        const limit = Math.max(1, Math.min(48, Number(url.searchParams.get("limit")) || 24));
        const where = query ? " WHERE title LIKE ? OR CAST(year AS TEXT) LIKE ?" : "";
        const params = query ? ["%" + query + "%", "%" + query + "%"] : [];
        const countRow = await env.CINORA_DB.prepare("SELECT COUNT(*) AS total FROM movies" + where).bind(...params).first();
        const result = await env.CINORA_DB.prepare(
          "SELECT id, title, year, source_count, tmdb_json FROM movies" + where +
          " ORDER BY title COLLATE NOCASE LIMIT ? OFFSET ?"
        ).bind(...params, limit, (page - 1) * limit).all();
        const records = result.results || [];
        let cursor = 0;
        const workers = Array.from({ length: 4 }, async () => {
          while (cursor < records.length) {
            const index = cursor++;
            records[index] = await enrichCatalogMovie(records[index], env);
          }
        });
        await Promise.all(workers);
        return json({
          ok: true,
          total: Number(countRow?.total) || 0,
          page,
          limit,
          files: records.map(row => ({
            id: row.id, title: row.title, year: row.year,
            source_count: row.source_count, tmdb: row.tmdb || null
          }))
        });
      }

      if (path === "/api/player/tracks" || path === "/api/player/subtitle") {
        if (!env.CINORA_DB) return json({ok:false,error:"Cinora D1 database is not connected."},503);
        const mediaType=url.searchParams.get("type")==="tv"?"tv":"movie";
        const sourceId=url.searchParams.get("id")||"";
        if(!/^\d{1,12}$/.test(sourceId))return json({ok:false,error:"Invalid source ID."},400);
        const table=mediaType==="tv"?"tv_sources":"sources";
        const source=await env.CINORA_DB.prepare("SELECT url,file_name FROM "+table+" WHERE id=?").bind(Number(sourceId)).first();
        if(!source?.url)return json({ok:false,error:"Media source not found."},404);
        const sourceUrl=new URL(source.url);
        const allowedRoot=mediaType==="tv"?"/TV-Series/":"/Movies/";
        if(sourceUrl.protocol!=="https:"||sourceUrl.hostname!=="fs.plus.net.bd"||!sourceUrl.pathname.startsWith(allowedRoot))return json({ok:false,error:"Unsupported media source."},403);
        const folderUrl=new URL(".",sourceUrl);
        const listing=await fetch(folderUrl.toString(),{headers:{"User-Agent":"Mozilla/5.0 CinoraPlayer/1.0"}});
        if(!listing.ok)return json({ok:false,error:"Could not inspect the media folder.",upstreamStatus:listing.status},502);
        const html=await listing.text();
        if(html.length>5000000)return json({ok:false,error:"Media folder listing is too large."},502);
        const anchors=[...html.matchAll(/<a\b[^>]*href\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi)];
        const files=[];
        for(const match of anchors){
          const href=match[1].replace(/&amp;/g,"&").trim();
          if(!href||href.startsWith("#")||href.startsWith("?")||/^(?:https?:)?\/\//i.test(href))continue;
          let candidate;try{candidate=new URL(href,folderUrl);}catch{continue;}
          if(candidate.hostname!==sourceUrl.hostname||candidate.pathname.slice(0,candidate.pathname.lastIndexOf("/")+1)!==folderUrl.pathname)continue;
          const name=decodeURIComponent(candidate.pathname.split("/").pop()||"");
          if(!/\.(srt|vtt)$/i.test(name))continue;
          files.push({name,url:candidate.toString()});
        }
        const stem=value=>normalizeTitle(String(value||"").replace(/\.(srt|vtt|mp4|mkv|avi|mov|m4v|webm|mpg|mpeg|ts)$/i,"").replace(/\b(2160p|1080p|720p|480p|4k|bluray|webrip|web.?dl|h264|h265|x264|x265|hevc|proper|repack)\b.*$/i,""));
        const sourceStem=stem(source.file_name);
        const matching=files.filter(item=>{const subStem=stem(item.name);return subStem===sourceStem||subStem.startsWith(sourceStem+" ")||sourceStem.startsWith(subStem+" ");});
        if(path==="/api/player/tracks"){
          const tracks=matching.map(item=>{const ext=item.name.split(".").pop().toLowerCase();const langMatch=item.name.match(/\b(eng|en|english|hin|hi|hindi|ben|bn|bengali|spa|es|fre|fr|ara|ar|jpn|ja|kor|ko)\b/i);const langs={eng:"English",en:"English",english:"English",hin:"Hindi",hi:"Hindi",hindi:"Hindi",ben:"Bengali",bn:"Bengali",bengali:"Bengali",spa:"Spanish",es:"Spanish",fre:"French",fr:"French",ara:"Arabic",ar:"Arabic",jpn:"Japanese",ja:"Japanese",kor:"Korean",ko:"Korean"};const code=langMatch?langMatch[1].toLowerCase():"";return{name:item.name,label:langs[code]||item.name,lang:code.slice(0,2)||"und",format:ext};});
          return json({ok:true,tracks});
        }
        const requested=url.searchParams.get("file")||"";
        const selected=matching.find(item=>item.name===requested);
        if(!selected)return json({ok:false,error:"Subtitle not found for this video."},404);
        const response=await fetch(selected.url,{headers:{"User-Agent":"Mozilla/5.0 CinoraPlayer/1.0"}});
        if(!response.ok)return json({ok:false,error:"Subtitle file could not be fetched.",upstreamStatus:response.status},502);
        let body=await response.text();
        if(body.length>2000000)return json({ok:false,error:"Subtitle file is too large."},502);
        if(selected.name.toLowerCase().endsWith(".srt")){
          body=body.replace(/^\uFEFF/,"").replace(/\r\n?/g,"\n").replace(/^(\d+)\s*\n(?=\d{2}:\d{2}:\d{2},\d{3}\s*-->)/gm,"").replace(/(\d{2}:\d{2}:\d{2}),(\d{3})/g,"$1.$2");
          body="WEBVTT\n\n"+body;
        }
        const headers=new Headers(cors);headers.set("Content-Type","text/vtt; charset=utf-8");headers.set("Cache-Control","public, max-age=300");
        return new Response(body,{status:200,headers});
      }

      if (path.startsWith("/api/catalog/source/")) {
        if (!env.CINORA_DB) return json({ ok: false, error: "Cinora D1 database is not connected." }, 503);
        const sourceId = path.slice("/api/catalog/source/".length);
        if (!/^\d{1,12}$/.test(sourceId)) return json({ ok: false, error: "Invalid source ID." }, 400);
        const source = await env.CINORA_DB.prepare("SELECT url, file_name FROM sources WHERE id = ?").bind(Number(sourceId)).first();
        if (!source?.url) return json({ ok: false, error: "Movie source not found." }, 404);
        const sourceUrl = new URL(source.url);
        if (sourceUrl.protocol !== "https:" || sourceUrl.hostname !== "fs.plus.net.bd" || !sourceUrl.pathname.startsWith("/Movies/")) return json({ ok: false, error: "Unsupported movie source host." }, 403);
        const upstreamHeaders = new Headers({ "User-Agent": "Mozilla/5.0 CinoraPlayer/1.0" });
        const range = request.headers.get("Range");
        if (range) upstreamHeaders.set("Range", range);
        const upstream = await fetch(sourceUrl.toString(), { method: request.method === "HEAD" ? "HEAD" : "GET", headers: upstreamHeaders, redirect: "follow" });
        const headers = new Headers(cors);
        for (const name of ["Content-Type", "Content-Length", "Content-Range", "Accept-Ranges", "ETag", "Last-Modified"]) { const value = upstream.headers.get(name); if (value) headers.set(name, value); }
        if (!headers.has("Accept-Ranges")) headers.set("Accept-Ranges", "bytes");
        headers.set("Cache-Control", "no-store");
        if (!upstream.ok && upstream.status !== 206) return json({ ok: false, error: "The movie source could not be streamed.", upstreamStatus: upstream.status }, 502);
        return new Response(request.method === "HEAD" ? null : upstream.body, { status: upstream.status, statusText: upstream.statusText, headers });
      }
      if (path.startsWith("/api/catalog/")) {
        if (!env.CINORA_DB) return json({ ok: false, error: "Cinora D1 database is not connected." }, 503);
        const id = decodeURIComponent(path.slice("/api/catalog/".length));
        const row = await env.CINORA_DB.prepare(
          "SELECT id, title, year, source_count, tmdb_json FROM movies WHERE id = ?"
        ).bind(id).first();
        if (!row) return json({ ok: false, error: "Title not found." }, 404);
        const movie = await enrichCatalogMovie(row, env);
        const sourceResult = await env.CINORA_DB.prepare(
          "SELECT id, quality, file_name FROM sources WHERE movie_id = ? ORDER BY CASE quality WHEN '2160p' THEN 1 WHEN '1080p' THEN 2 WHEN '720p' THEN 3 WHEN '480p' THEN 4 ELSE 5 END, file_name COLLATE NOCASE"
        ).bind(id).all();
        return json({
          ok: true,
          movie: {
            id: movie.id, title: movie.title, year: movie.year,
            source_count: movie.source_count, tmdb: movie.tmdb || null
          },
          sources: sourceResult.results || []
        });
      }

      if (path === "/api/tmdb/special-categories") {
        if (!streamtapeConfigured(env)) return json({ ok: false, error: "Streamtape credentials are not configured" }, 503);
        if (!env.TMDB_API_READ_ACCESS_TOKEN) return json({ ok: false, error: "TMDB API token is not configured" }, 503);
        if (specialCategoryCache.data && specialCategoryCache.expiresAt > Date.now()) {
          return json({ ok: true, ...specialCategoryCache.data, cached: true });
        }
        // Use the freshly scanned full catalog when available. If this request
        // lands in another Worker isolate, scan and enrich the entire library here.
        if (!catalogCache.files || catalogCache.expiresAt <= Date.now()) {
          const library = await streamtapeLibrary(env);
          const records = await loadStreamtapeMetadata(env);
          const files = library.files.map(file => {
            const saved = records.get(file.file_code);
            return saved?.matchVersion === 5 && saved?.tmdb?.id ? { ...file, ...saved.parsed, tmdb: saved.tmdb } : null;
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

      if (path === "/api/streamtape/catalog") {
        if (!streamtapeConfigured(env)) return json({ ok: false, error: "Add STREAMTAPE_LOGIN as a Worker variable and STREAMTAPE_KEY as a secret." }, 503);
        if (!env.TMDB_API_READ_ACCESS_TOKEN) return json({ ok: false, error: "TMDB API token is not configured" }, 503);
        if (!env.CINORA_METADATA) return json({ ok: false, error: "Persistent metadata storage is not connected." }, 503);
        const library = await streamtapeLibrary(env);
        const metadata = await loadStreamtapeMetadata(env);
        const missing = library.files.filter(file => {
          const saved = metadata.get(file.file_code);
          return !saved || saved.matchVersion !== 5 || (saved.error && Number(saved.retryAt) <= Date.now());
        }).slice(0, 24);
        const files = library.files.map(file => {
          const saved = metadata.get(file.file_code);
          return { ...file, ...(saved?.parsed || parseMediaFilename(file)), tmdb: saved?.tmdb || null };
        });
        const current = [...metadata.values()].filter(record => record?.matchVersion === 5);
        const progress = {
          total: library.files.length, processed: current.length,
          matched: current.filter(record => record?.tmdb?.id).length,
          unmatched: current.filter(record => !record?.tmdb?.id).length,
          remaining: Math.max(0, library.files.length - current.length), batchProcessed: 0
        };
        catalogCache = { files, scan: library.scan, metadataProgress: progress, expiresAt: Date.now() + 60000 };
        specialCategoryCache = { expiresAt: 0, data: null };
        if (missing.length && !catalogEnrichmentTask) {
          catalogEnrichmentTask = (async () => {
            const batch = await enrichStreamtapeLibrary(missing, env);
            for (const file of batch) metadata.set(file.file_code, {
              matchVersion: 5, tmdb: file.tmdb || null,
              error: file.match_error || null,
              retryAt: file.match_error ? Date.now() + 15 * 60 * 1000 : null,
              parsed: { query: file.query, year: file.year, media_type: file.media_type, season_number: file.season_number, episode_number: file.episode_number },
              checkedAt: new Date().toISOString()
            });
            await saveStreamtapeMetadata(env, metadata);
            const refreshed = library.files.map(file => {
              const saved = metadata.get(file.file_code);
              return { ...file, ...(saved?.parsed || parseMediaFilename(file)), tmdb: saved?.tmdb || null };
            });
            const records = [...metadata.values()].filter(record => record?.matchVersion === 5);
            const updated = {
              total: library.files.length, processed: records.length,
              matched: records.filter(record => record?.tmdb?.id).length,
              unmatched: records.filter(record => !record?.tmdb?.id).length,
              remaining: Math.max(0, library.files.length - records.length), batchProcessed: batch.length
            };
            catalogCache = { files: refreshed, scan: library.scan, metadataProgress: updated, expiresAt: Date.now() + 60000 };
            specialCategoryCache = { expiresAt: 0, data: null };
          })().finally(() => { catalogEnrichmentTask = null; });
          if (ctx?.waitUntil) ctx.waitUntil(catalogEnrichmentTask); else await catalogEnrichmentTask;
        }
        return json({ ok: true, provider: "Streamtape + TMDB", totalFiles: files.length, scan: library.scan, metadataProgress: progress, files });
      }

      const isStreamtapeRoute =
        path === "/api/account" || path === "/api/files" || path === "/api/streamtape/catalog" ||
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
        if (url.searchParams.get("download") === "1") {
          return new Response(null, {
            status: 302,
            headers: {
              ...cors,
              "Location": media.url,
              "Cache-Control": "no-store"
            }
          });
        }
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
        const requestedDownload = url.searchParams.get("download") === "1";
        const safeFilename = String(media.name || `${id}.mp4`).replace(/[^A-Za-z0-9._ ()-]/g, "_").replace(/["\\\\]/g, "_");
        outputHeaders.set("Content-Disposition", `${requestedDownload ? "attachment" : "inline"}; filename="${safeFilename}"`);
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
  },
  scheduled(controller, env, ctx) {
    ctx.waitUntil((async () => {
      const startedAt = Date.now();
      const workerUrl = "https://old-frog-7abbcinehub-streamtape.niloy-sarker78.workers.dev";
      await env.CINORA_DB.prepare("UPDATE crawl_queue SET status = 'pending', attempts = 0, error = NULL WHERE status = 'done'").run();
      await env.CINORA_DB.prepare("INSERT INTO crawl_queue (url, parent_url, rel_path, status) VALUES ('https://fs.plus.net.bd/Movies/', '', '', 'pending') ON CONFLICT(url) DO UPDATE SET status = 'pending', attempts = 0, error = NULL").run();
      let batches = 0;
      while (batches < 30 && Date.now() - startedAt < 6 * 60 * 1000) {
        const response = await fetch(workerUrl + "/api/catalog/sync?limit=12");
        const payload = await response.json().catch(() => ({}));
        if (response.status === 429) {
          await new Promise(resolve => setTimeout(resolve, Math.max(3, Number(payload.retry_after_seconds) || 10) * 1000));
          continue;
        }
        if (!response.ok || !payload.ok) throw new Error(payload.error || "Scheduled catalog sync failed");
        batches++;
        const pending = (payload.queue || []).filter(item => item.status === "pending").reduce((sum, item) => sum + Number(item.count || 0), 0);
        if (pending === 0) {
          console.log("Cinora scheduled movie catalog rescan complete", JSON.stringify({ batches, totals: payload.totals }));
          break;
        }
        await new Promise(resolve => setTimeout(resolve, 11000));
      }
      await env.CINORA_DB.prepare("UPDATE tv_crawl_queue SET status='pending',attempts=0,error=NULL WHERE status='done'").run();
      await env.CINORA_DB.prepare("INSERT INTO tv_crawl_queue (url,parent_url,rel_path,status) VALUES ('https://fs.plus.net.bd/TV-Series/','','','pending') ON CONFLICT(url) DO UPDATE SET status='pending',attempts=0,error=NULL").run();
      let tvBatches=0;
      while(tvBatches<30 && Date.now()-startedAt<12*60*1000){
        const response=await fetch(workerUrl+"/api/tv/sync?limit=12");
        const payload=await response.json().catch(()=>({}));
        if(response.status===429){await new Promise(resolve=>setTimeout(resolve,Math.max(3,Number(payload.retry_after_seconds)||10)*1000));continue;}
        if(!response.ok||!payload.ok)throw new Error(payload.error||"Scheduled TV catalog sync failed");
        tvBatches++;
        const pending=(payload.queue||[]).filter(item=>item.status==="pending").reduce((sum,item)=>sum+Number(item.count||0),0);
        if(pending===0){console.log("Cinora scheduled TV catalog rescan complete",JSON.stringify({batches:tvBatches,totals:payload.totals}));break;}
        await new Promise(resolve=>setTimeout(resolve,11000));
      }
      console.log("Cinora scheduled catalog rescan finished",JSON.stringify({movieBatches:batches,tvBatches}));
    })().catch(error => console.error("Cinora scheduled catalog rescan failed:", error)));
  }
};
