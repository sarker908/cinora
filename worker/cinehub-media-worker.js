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

const D1_USAGE_LIMIT = 3750000;
const D1_USAGE_ACCOUNT_ID = "81de37a2e696a70ddb3bb354134bd44a";
const D1_USAGE_DATABASE_ID = "69b78b8b-a60e-4882-a6df-bc8f166d6e72";
let d1UsageCache = null;

async function getPlaybackCache(env, key) {
  if (!env.CINORA_PLAYBACK) return null;
  try { return await env.CINORA_PLAYBACK.get(key, "json"); } catch { return null; }
}

async function putPlaybackCache(env, key, value, ttl = 86400) {
  if (!env.CINORA_PLAYBACK || !value) return;
  try { await env.CINORA_PLAYBACK.put(key, JSON.stringify(value), { expirationTtl: ttl }); } catch (error) {
    console.warn("Cinemate playback cache write failed:", error?.message || error);
  }
}

async function getCatalogCache(env, key) {
  return await getPlaybackCache(env, "catalog:v1:" + key);
}

async function putCatalogCache(env, key, value, ttl = 900) {
  await putPlaybackCache(env, "catalog:v1:" + key, value, ttl);
}

async function resolvePlaybackSource(env, mediaType, sourceId) {
  const key = "source:" + mediaType + ":" + sourceId;
  try {
    if (!env.CINORA_DB) throw new Error("D1 unavailable");
    const table = mediaType === "tv" ? "tv_sources" : "sources";
    const source = await env.CINORA_DB.prepare("SELECT url,file_name FROM " + table + " WHERE id=?").bind(Number(sourceId)).first();
    if (source?.url) {
      const parsed = new URL(source.url);
      const allowedRoot = mediaType === "tv" ? "/TV-Series/" : "/Movies/";
      if (parsed.protocol !== "https:" || parsed.hostname !== "fs.plus.net.bd" || !parsed.pathname.startsWith(allowedRoot)) return null;
      await putPlaybackCache(env, key, source);
      return source;
    }
  } catch (error) {
    console.warn("Cinemate D1 source lookup failed; trying playback cache:", error?.message || error);
  }
  return await getPlaybackCache(env, key);
}

async function getD1Usage(env) {
  if (!env.D1_USAGE_API_TOKEN) return { ok: false, error: "D1 usage monitor token is not configured." };
  if (d1UsageCache && d1UsageCache.expiresAt > Date.now()) return d1UsageCache.value;
  try {
    const now = new Date();
    const since = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate())).toISOString();
    const params = new URLSearchParams({
      order_by: "rows_read", database_name: "cinora_catalog", exact: "true",
      since, until: now.toISOString(), limit: "100"
    });
    const response = await fetch(
      "https://api.cloudflare.com/client/v4/accounts/" + D1_USAGE_ACCOUNT_ID + "/d1/insights/databases?" + params.toString(),
      { headers: { Authorization: "Bearer " + env.D1_USAGE_API_TOKEN, Accept: "application/json" } }
    );
    const data = await response.json().catch(() => ({}));
    if (!response.ok || !data.success) throw new Error("Cloudflare D1 usage check failed (HTTP " + response.status + ").");
    const database = (data.result || []).find(item => item.database_id === D1_USAGE_DATABASE_ID);
    const rowsRead = Math.max(0, Number(database?.rows_read) || 0);
    const value = {
      ok: true, database: "cinora_catalog", rowsRead, threshold: D1_USAGE_LIMIT,
      percentage: Number((rowsRead / D1_USAGE_LIMIT * 100).toFixed(1)),
      remainingUntilPause: Math.max(0, D1_USAGE_LIMIT - rowsRead),
      paused: rowsRead >= D1_USAGE_LIMIT, windowStart: since, checkedAt: now.toISOString()
    };
    d1UsageCache = { value, expiresAt: Date.now() + 30000 };
    return value;
  } catch (error) {
    return { ok: false, error: error?.message || "Unable to verify D1 usage." };
  }
}



async function driveAccessToken(env) {
  if (!env.GOOGLE_SERVICE_ACCOUNT_JSON) throw new Error("Google service account is not configured.");
  const credentials = JSON.parse(env.GOOGLE_SERVICE_ACCOUNT_JSON);
  if (!credentials.client_email || !credentials.private_key) throw new Error("Google service account key is incomplete.");
  const encode = value => {
    const bytes = value instanceof Uint8Array ? value : new TextEncoder().encode(typeof value === "string" ? value : JSON.stringify(value));
    let binary = "";
    for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
    return btoa(binary).split("+").join("-").split("/").join("_").replace(/=+$/g, "");
  };
  const now = Math.floor(Date.now() / 1000);
  const unsigned = encode({ alg: "RS256", typ: "JWT" }) + "." + encode({
    iss: credentials.client_email,
    scope: "https://www.googleapis.com/auth/drive.readonly",
    aud: "https://oauth2.googleapis.com/token",
    iat: now,
    exp: now + 3600
  });
  const pem = credentials.private_key.replaceAll("-----BEGIN PRIVATE KEY-----", "").replaceAll("-----END PRIVATE KEY-----", "").replaceAll("\n", "").replaceAll("\r", "").replaceAll(" ", "");
  const binary = atob(pem);
  const keyBytes = Uint8Array.from(binary, char => char.charCodeAt(0));
  const key = await crypto.subtle.importKey("pkcs8", keyBytes, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"]);
  const signature = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, new TextEncoder().encode(unsigned));
  const assertion = unsigned + "." + encode(new Uint8Array(signature));
  const tokenResponse = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion })
  });
  const tokenData = await tokenResponse.json().catch(() => ({}));
  if (!tokenResponse.ok || !tokenData.access_token) throw new Error("Google authentication failed (HTTP " + tokenResponse.status + ").");
  return tokenData.access_token;
}

async function secureDriveAdminMatch(provided, expected) {
  if (!provided || !expected) return false;
  const encoder = new TextEncoder();
  const [a, b] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(provided)),
    crypto.subtle.digest("SHA-256", encoder.encode(expected))
  ]);
  const left = new Uint8Array(a), right = new Uint8Array(b);
  let mismatch = 0;
  for (let i = 0; i < left.length; i++) mismatch |= left[i] ^ right[i];
  return mismatch === 0;
}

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
    // Keep ordinary catalogue reads read-only. Route responses are cached in KV.
    return { ...row, tmdb };
  } catch (error) {
    console.error("Cinemate TMDB match failed:", row.title, error?.message || error);
    return { ...row, tmdb: null };
  }
}

export default {
  async fetch(request, env, ctx) {
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
    if (!["GET", "HEAD", "POST"].includes(request.method)) return json({ ok: false, error: "Method not allowed" }, 405);

    const url = new URL(request.url);
    const path = url.pathname;

    try {


      if (path === "/api/drive/status") {
        if (request.method !== "GET") return json({ ok: false, error: "Use GET for Drive status." }, 405);
        const authorization = request.headers.get("Authorization") || "";
        const supplied = authorization.startsWith("Bearer ") ? authorization.slice(7) : "";
        if (!await secureDriveAdminMatch(supplied, env.DRIVE_SYNC_ADMIN_TOKEN)) return json({ ok: false, error: "Unauthorized." }, 401);
        let stage = "service_account_key";
        try {
          stage = "google_token_exchange";
          const accessToken = await driveAccessToken(env);
          stage = "folder_metadata";
          const folderId = "15E1WANoOjLcNNhHYACfE-VKjSrtWN5Vn";
          const folderResponse = await fetch("https://www.googleapis.com/drive/v3/files/" + encodeURIComponent(folderId) + "?fields=id,name,mimeType,driveId,shared,capabilities(canListChildren)", {
            headers: { Authorization: "Bearer " + accessToken }
          });
          const folder = await folderResponse.json().catch(() => ({}));
          if (!folderResponse.ok) return json({ ok: false, stage: "folder_lookup", googleStatus: folderResponse.status, error: "Google Drive could not open the shared folder." }, 502);
          if (folder.mimeType !== "application/vnd.google-apps.folder") return json({ ok: false, stage: "folder_lookup", error: "The supplied Drive item is not a folder." }, 400);
          stage = "folder_children";
          const query = new URLSearchParams({
            q: "'" + folderId + "' in parents and trashed = false",
            pageSize: "1",
            fields: "files(id,mimeType),nextPageToken"
          });
          const listResponse = await fetch("https://www.googleapis.com/drive/v3/files?" + query.toString(), {
            headers: { Authorization: "Bearer " + accessToken }
          });
          const listing = await listResponse.json().catch(() => ({}));
          if (!listResponse.ok) return json({ ok: false, stage: "list_children", googleStatus: listResponse.status, error: "Google Drive folder access was found, but its contents could not be listed." }, 502);
          return json({
            ok: true,
            authenticated: true,
            folder: { name: folder.name, mimeType: folder.mimeType, canListChildren: folder.capabilities?.canListChildren === true },
            childAccess: true,
            hasChildren: Array.isArray(listing.files) && listing.files.length > 0,
            hasMoreChildren: Boolean(listing.nextPageToken)
          });
        } catch (error) {
          console.error("Cinemate Drive access test failed at " + stage + ":", error?.message || error);
          return json({ ok: false, stage, diagnostic: String(error?.message || "Unknown error").slice(0, 180), error: "Google Drive access test failed." }, 502);
        }
      }

      if (path === "/api/drive/inspect") {
        if (request.method !== "GET") return json({ ok: false, error: "Use GET for Drive inspection." }, 405);
        const authorization = request.headers.get("Authorization") || "";
        const supplied = authorization.startsWith("Bearer ") ? authorization.slice(7) : "";
        if (!await secureDriveAdminMatch(supplied, env.DRIVE_SYNC_ADMIN_TOKEN)) return json({ ok: false, error: "Unauthorized." }, 401);
        const accessToken = await driveAccessToken(env);
        const rootFolderId = "15E1WANoOjLcNNhHYACfE-VKjSrtWN5Vn";
        const requestedPath = url.searchParams.get("path") || url.searchParams.get("folder") || "root";
        const segments = requestedPath === "root" ? [] : requestedPath.split("/").map(part => part.trim()).filter(Boolean);
        if (segments.length > 8 || segments.some(part => part === "." || part === ".." || /[\\\\]/.test(part) || part.length > 150)) {
          return json({ ok: false, error: "Invalid folder path. Use up to 8 normal folder names." }, 400);
        }
        let folderId = rootFolderId;
        let folderName = "FSPlus-Library";
        const escapeDriveQuery = value => value.replace(/\\\\/g, "\\\\\\\\").replace(/'/g, "\\\\'");
        for (const segment of segments) {
          const childQuery = new URLSearchParams({
            q: "'" + folderId + "' in parents and trashed = false and mimeType = 'application/vnd.google-apps.folder' and name = '" + escapeDriveQuery(segment) + "'",
            pageSize: "10",
            supportsAllDrives: "true",
            includeItemsFromAllDrives: "true",
            fields: "files(id,name,mimeType)"
          });
          const childResponse = await fetch("https://www.googleapis.com/drive/v3/files?" + childQuery.toString(), {
            headers: { Authorization: "Bearer " + accessToken }
          });
          const childListing = await childResponse.json().catch(() => ({}));
          if (!childResponse.ok) return json({ ok: false, error: "Google Drive could not resolve a folder path.", googleStatus: childResponse.status }, 502);
          const selected = (childListing.files || []).find(file => file.name === segment);
          if (!selected) return json({ ok: false, error: "Folder not found in the requested path.", missingFolder: segment, resolvedPath: folderName }, 404);
          folderId = selected.id;
          folderName = segments.slice(0, segments.indexOf(segment) + 1).join("/");
        }
        const query = new URLSearchParams({
          q: "'" + folderId + "' in parents and trashed = false",
          pageSize: "100",
          orderBy: "name",
          supportsAllDrives: "true",
          includeItemsFromAllDrives: "true",
          fields: "files(id,name,mimeType,parents,modifiedTime,size),nextPageToken,incompleteSearch"
        });
        const response = await fetch("https://www.googleapis.com/drive/v3/files?" + query.toString(), {
          headers: { Authorization: "Bearer " + accessToken }
        });
        const listing = await response.json().catch(() => ({}));
        if (!response.ok) return json({ ok: false, error: "Google Drive could not inspect the folder contents.", googleStatus: response.status }, 502);
        const files = Array.isArray(listing.files) ? listing.files : [];
        const folders = files.filter(file => file.mimeType === "application/vnd.google-apps.folder");
        const strmFiles = files.filter(file => file.mimeType !== "application/vnd.google-apps.folder" && /\.strm$/i.test(file.name || ""));
        const otherFiles = files.filter(file => file.mimeType !== "application/vnd.google-apps.folder" && !/\.strm$/i.test(file.name || ""));
        const describeFile = file => ({
          id: file.id,
          name: file.name,
          mimeType: file.mimeType || null,
          sizeBytes: file.size ? Number(file.size) : null,
          modifiedTime: file.modifiedTime || null
        });
        return json({
          ok: true,
          folder: folderName,
          inspectedChildren: files.length,
          foldersOnFirstPage: folders.length,
          strmFilesOnFirstPage: strmFiles.length,
          otherFilesOnFirstPage: otherFiles.length,
          hasMoreChildren: Boolean(listing.nextPageToken),
          incompleteSearch: listing.incompleteSearch === true,
          sampleFolders: folders.slice(0, 12).map(file => file.name),
          sampleStrmFiles: strmFiles.slice(0, 12).map(describeFile),
          sampleOtherFiles: otherFiles.slice(0, 20).map(describeFile)
        });
      }

      if (path === "/api/drive/import-test") {
        if (request.method !== "GET") return json({ ok: false, error: "Use GET for the Drive import test." }, 405);
        const authorization = request.headers.get("Authorization") || "";
        const supplied = authorization.startsWith("Bearer ") ? authorization.slice(7) : "";
        if (!await secureDriveAdminMatch(supplied, env.DRIVE_SYNC_ADMIN_TOKEN)) return json({ ok: false, error: "Unauthorized." }, 401);
        if (!env.CINORA_PLAYBACK) return json({ ok: false, error: "Cinemate KV binding is not connected." }, 503);

        // Deliberately restricted to one known sample folder and five records.
        // This verifies the storage path without starting a library-wide import.
        const samplePath = "TV Shows/English/1899 (2022) [tmdb-90669]/Specials";
        const accessToken = await driveAccessToken(env);
        const rootFolderId = "15E1WANoOjLcNNhHYACfE-VKjSrtWN5Vn";
        const segments = samplePath.split("/");
        const escapeDriveQuery = value => value.replace(/\\/g, "\\\\").replace(/'/g, "\\'");
        let folderId = rootFolderId;

        for (const segment of segments) {
          const childQuery = new URLSearchParams({
            q: "'" + folderId + "' in parents and trashed = false and mimeType = 'application/vnd.google-apps.folder' and name = '" + escapeDriveQuery(segment) + "'",
            pageSize: "10",
            supportsAllDrives: "true",
            includeItemsFromAllDrives: "true",
            fields: "files(id,name,mimeType)"
          });
          const childResponse = await fetch("https://www.googleapis.com/drive/v3/files?" + childQuery.toString(), {
            headers: { Authorization: "Bearer " + accessToken }
          });
          const childListing = await childResponse.json().catch(() => ({}));
          if (!childResponse.ok) return json({ ok: false, stage: "resolve_folder", googleStatus: childResponse.status }, 502);
          const selected = (childListing.files || []).find(file => file.name === segment);
          if (!selected) return json({ ok: false, error: "The fixed sample folder could not be found.", missingFolder: segment }, 404);
          folderId = selected.id;
        }

        const query = new URLSearchParams({
          q: "'" + folderId + "' in parents and trashed = false",
          pageSize: "100",
          orderBy: "name",
          supportsAllDrives: "true",
          includeItemsFromAllDrives: "true",
          fields: "files(id,name,mimeType,size,modifiedTime,parents),nextPageToken"
        });
        const listResponse = await fetch("https://www.googleapis.com/drive/v3/files?" + query.toString(), {
          headers: { Authorization: "Bearer " + accessToken }
        });
        const listing = await listResponse.json().catch(() => ({}));
        if (!listResponse.ok) return json({ ok: false, stage: "list_sample_folder", googleStatus: listResponse.status }, 502);

        const candidates = (listing.files || []).filter(file => /\.strm$/i.test(file.name || "")).slice(0, 5);

        // Build a URL set from the existing 15,019 source records before writing.
        // This preserves source:movie:* and source:tv:* and skips URL duplicates.
        const existingUrls = new Set();
        for (const prefix of ["source:movie:", "source:tv:"]) {
          let cursor;
          do {
            const page = await env.CINORA_PLAYBACK.list({ prefix, cursor, limit: 1000 });
            const keys = page.keys || [];
            for (let i = 0; i < keys.length; i += 40) {
              const batch = keys.slice(i, i + 40);
              const values = await Promise.all(batch.map(key => env.CINORA_PLAYBACK.get(key.name, "json")));
              for (const value of values) {
                if (value?.url) {
                  try { existingUrls.add(new URL(value.url).toString()); } catch {}
                }
              }
            }
            cursor = page.list_complete ? undefined : page.cursor;
          } while (cursor);
        }

        const stored = [];
        const skippedDuplicates = [];
        const rejected = [];
        for (const file of candidates) {
          try {
            const sizeBytes = Number(file.size) || 0;
            if (sizeBytes > 4096) { rejected.push({ name: file.name, reason: "File exceeds 4 KB." }); continue; }
            const contentResponse = await fetch("https://www.googleapis.com/drive/v3/files/" + encodeURIComponent(file.id) + "?alt=media&supportsAllDrives=true", {
              headers: { Authorization: "Bearer " + accessToken }
            });
            if (!contentResponse.ok) throw new Error("Google Drive content request returned HTTP " + contentResponse.status);
            const content = (await contentResponse.text()).trim();
            if (content.length > 4096) { rejected.push({ name: file.name, reason: "Content exceeds 4 KB." }); continue; }
            const mediaUrl = new URL(content);
            if (mediaUrl.protocol !== "https:" || mediaUrl.hostname !== "fs.plus.net.bd" ||
                !(mediaUrl.pathname.startsWith("/Movies/") || mediaUrl.pathname.startsWith("/TV-Series/"))) {
              rejected.push({ name: file.name, reason: "URL is outside the approved FSPlus media paths." });
              continue;
            }
            const normalizedUrl = mediaUrl.toString();
            if (existingUrls.has(normalizedUrl)) {
              skippedDuplicates.push({ id: file.id, name: file.name, reason: "URL already exists in Cinemate source records." });
              continue;
            }
            if (await env.CINORA_PLAYBACK.get("drive:strm:" + file.id)) {
              skippedDuplicates.push({ id: file.id, name: file.name, reason: "Google Drive file was already imported." });
              continue;
            }
            const record = {
              id: file.id,
              name: file.name,
              folderPath: samplePath,
              url: mediaUrl.toString(),
              modifiedTime: file.modifiedTime || null,
              sizeBytes
            };
            await env.CINORA_PLAYBACK.put("drive:strm:" + file.id, JSON.stringify(record));
            stored.push({ id: file.id, name: file.name });
          } catch (error) {
            rejected.push({ name: file.name, reason: String(error?.message || error).slice(0, 160) });
          }
        }
        return json({
          ok: true,
          mode: "restricted-test",
          folder: samplePath,
          foundStrmFilesOnFirstPage: (listing.files || []).filter(file => /\.strm$/i.test(file.name || "")).length,
          attempted: candidates.length,
          stored: stored.length,
          storedFiles: stored,
          skippedDuplicates,
          existingSourceUrlsChecked: existingUrls.size,
          rejected,
          hasMoreDrivePages: Boolean(listing.nextPageToken),
          note: "Only up to five sample records were written. No recursive or library-wide import was started."
        });
      }

      if (path === "/api/drive/read-strm") {
        if (request.method !== "GET") return json({ ok: false, error: "Use GET to read a STRM file." }, 405);
        const authorization = request.headers.get("Authorization") || "";
        const supplied = authorization.startsWith("Bearer ") ? authorization.slice(7) : "";
        if (!await secureDriveAdminMatch(supplied, env.DRIVE_SYNC_ADMIN_TOKEN)) return json({ ok: false, error: "Unauthorized." }, 401);
        const fileId = url.searchParams.get("id") || "";
        if (!/^[A-Za-z0-9_-]{10,100}$/.test(fileId)) return json({ ok: false, error: "A valid Google Drive file ID is required." }, 400);
        const accessToken = await driveAccessToken(env);
        const metadataResponse = await fetch("https://www.googleapis.com/drive/v3/files/" + encodeURIComponent(fileId) + "?fields=id,name,mimeType,size,parents&supportsAllDrives=true", {
          headers: { Authorization: "Bearer " + accessToken }
        });
        const metadata = await metadataResponse.json().catch(() => ({}));
        if (!metadataResponse.ok) return json({ ok: false, error: "Google Drive could not read the requested file metadata.", googleStatus: metadataResponse.status }, 502);
        if (!/\.strm$/i.test(metadata.name || "") || metadata.mimeType === "application/vnd.google-apps.folder") {
          return json({ ok: false, error: "Only .strm files can be read through this endpoint." }, 400);
        }
        const sizeBytes = Number(metadata.size) || 0;
        if (sizeBytes > 4096) return json({ ok: false, error: "The STRM file is larger than the 4 KB inspection limit." }, 413);
        const contentResponse = await fetch("https://www.googleapis.com/drive/v3/files/" + encodeURIComponent(fileId) + "?alt=media&supportsAllDrives=true", {
          headers: { Authorization: "Bearer " + accessToken }
        });
        if (!contentResponse.ok) return json({ ok: false, error: "Google Drive could not download the STRM file.", googleStatus: contentResponse.status }, 502);
        const content = await contentResponse.text();
        if (content.length > 4096) return json({ ok: false, error: "The STRM file content exceeded the inspection limit." }, 413);
        return json({ ok: true, file: { id: metadata.id, name: metadata.name, mimeType: metadata.mimeType || null, sizeBytes }, content: content.trim() });
      }

      if (path === "/api/d1/usage") {
        const usage = await getD1Usage(env);
        if (!usage.ok) return json({ ok: false, protection: "fail-closed", error: usage.error }, 503);
        return json({ ok: true, protection: "enabled", ...usage });
      }

      // D1 quota protection is applied to scanner endpoints only.
      // Catalog browsing and playback must remain available while quota remains.

      if (path === "/" || path === "/health") {
        return json({
          ok: true,
          service: "Cinemate catalog API"
        });
      }



      if (path === "/api/catalog/sync" || path === "/api/tv/sync") {
        const budget = await getD1Usage(env);
        if (!budget.ok) return json({ ok:false, protection:"fail-closed", error:"Scanner held because D1 usage could not be verified." },503);
        if (budget.paused) return json({ok:false,protection:"paused",error:"Automatic and manual scanning are paused at the 75% D1 safety threshold.",rowsRead:budget.rowsRead,threshold:budget.threshold,percentage:budget.percentage},429);
      }

      if (path === "/api/catalog/sync") {
        if (!["GET", "POST"].includes(request.method)) return json({ ok: false, error: "Use GET or POST for catalog sync." }, 405);
        const lastRun = await env.CINORA_DB.prepare("SELECT last_run FROM crawl_state WHERE id = 1").first();
        if (lastRun?.last_run && Date.now() - Number(lastRun.last_run) < 10000) return json({ ok: false, error: "Crawler is cooling down. Try again in a few seconds.", retry_after_seconds: Math.ceil((10000 - (Date.now() - Number(lastRun.last_run))) / 1000) }, 429);
        await env.CINORA_DB.prepare("INSERT INTO crawl_state (id, last_run) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET last_run = excluded.last_run").bind(String(Date.now())).run();
        if (!env.CINORA_DB) return json({ ok: false, error: "Cinemate D1 database is not connected." }, 503);
        await env.CINORA_DB.prepare("INSERT OR IGNORE INTO crawl_queue (url, parent_url, rel_path, status) VALUES (?, '', '', 'pending')")
          .bind("https://fs.plus.net.bd/Movies/").run();
        const batchLimit = 1;
        const category = ["English", "Hindi", "Foreign", "Indian-Bangla", "South-Indian", "Asian"].includes(url.searchParams.get("category")) ? url.searchParams.get("category") : "English";
        const queued = await env.CINORA_DB.prepare("SELECT url, rel_path FROM crawl_queue WHERE status = 'pending' AND (rel_path = ? OR rel_path LIKE ?) ORDER BY COALESCE(scanned_at, '1970-01-01') ASC, rel_path LIMIT 1").bind(category, category + "/%").all();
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
            const response = await fetch(folder.url, { headers: { "User-Agent": "CinemateCatalogCrawler/1.0" } });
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
        if (!env.CINORA_DB) return json({ ok:false, error:"Cinemate D1 database is not connected." },503);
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
            const response=await fetch(folder.url,{headers:{"User-Agent":"CinemateCatalogCrawler/1.0"}});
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
        const q=(url.searchParams.get("q")||"").trim().slice(0,100),page=Math.max(1,Number(url.searchParams.get("page"))||1),limit=Math.max(1,Math.min(48,Number(url.searchParams.get("limit"))||36));
        const cacheKey="tv-page:"+page+":"+limit+":"+normalizeTitle(q);
        const cached=await getCatalogCache(env,cacheKey);
        if(cached)return json(cached);
        if(!env.CINORA_DB)return json({ok:false,error:"Cinemate D1 database is not connected."},503);
        const where=q?" WHERE title LIKE ? OR CAST(first_air_year AS TEXT) LIKE ?":"",params=q?["%"+q+"%","%"+q+"%"]:[];
        const count=await env.CINORA_DB.prepare("SELECT COUNT(*) AS total FROM tv_series"+where).bind(...params).first();
        const rows=await env.CINORA_DB.prepare("SELECT id,title,first_air_year,source_count,tmdb_json FROM tv_series"+where+" ORDER BY title COLLATE NOCASE LIMIT ? OFFSET ?").bind(...params,limit,(page-1)*limit).all();
        const files=(rows.results||[]).map(row=>{let tmdb=null;try{tmdb=row.tmdb_json?JSON.parse(row.tmdb_json):null;}catch{}return{id:row.id,title:row.title,year:row.first_air_year,source_count:row.source_count,tmdb};});
        // Keep catalogue browsing read-only. Avoid per-title TMDB calls and D1 writes.
        const payload={ok:true,total:Number(count?.total)||0,page,limit,files};
        await putCatalogCache(env,cacheKey,payload,q?300:1800);
        return json(payload);
      }
      if(path.startsWith("/api/tv/source/")){
        const sourceId=path.slice("/api/tv/source/".length);if(!/^\d{1,12}$/.test(sourceId))return json({ok:false,error:"Invalid source ID."},400);
        const source=await resolvePlaybackSource(env,"tv",sourceId);
        if(!source?.url)return json({ok:false,error:"Episode source is not cached and D1 is unavailable."},503);
        const sourceUrl=new URL(source.url);if(sourceUrl.protocol!=="https:"||sourceUrl.hostname!=="fs.plus.net.bd"||!sourceUrl.pathname.startsWith("/TV-Series/"))return json({ok:false,error:"Unsupported TV source host."},403);
        const headersIn=new Headers({"User-Agent":"Mozilla/5.0 CinematePlayer/1.0"});const range=request.headers.get("Range");if(range)headersIn.set("Range",range);
        const upstream=await fetch(sourceUrl.toString(),{method:request.method==="HEAD"?"HEAD":"GET",headers:headersIn,redirect:"follow"});
        const headers=new Headers(cors);for(const name of ["Content-Type","Content-Length","Content-Range","Accept-Ranges","ETag","Last-Modified"]){const value=upstream.headers.get(name);if(value)headers.set(name,value);}if(!headers.has("Accept-Ranges"))headers.set("Accept-Ranges","bytes");headers.set("Cache-Control","no-store");
        if(!upstream.ok&&upstream.status!==206)return json({ok:false,error:"Episode source could not be streamed.",upstreamStatus:upstream.status},502);
        return new Response(request.method==="HEAD"?null:upstream.body,{status:upstream.status,statusText:upstream.statusText,headers});
      }
      if(path.startsWith("/api/tv/")&&path!=="/api/tv/sync"&&path!=="/api/tv/catalog"){
        const id=decodeURIComponent(path.slice("/api/tv/".length));
        const cachedSeries=await getPlaybackCache(env,"series:"+id);
        if(!env.CINORA_DB)return cachedSeries?json(cachedSeries):json({ok:false,error:"Series details are not cached and D1 is unavailable."},503);
        const series=await env.CINORA_DB.prepare("SELECT id,title,first_air_year,source_count,tmdb_json FROM tv_series WHERE id=?").bind(id).first();
        if(!series)return json({ok:false,error:"TV series not found."},404);
        let tmdb=null;try{tmdb=series.tmdb_json?JSON.parse(series.tmdb_json):null;}catch{}
        if(tmdb?.id&&env.TMDB_API_READ_ACCESS_TOKEN){
          try{const detail=await tmdbRequest("/tv/"+tmdb.id,env);tmdb={...tmdb,id:detail.id,media_type:"tv",name:detail.name,overview:detail.overview,poster_path:detail.poster_path,backdrop_path:detail.backdrop_path,first_air_date:detail.first_air_date,vote_average:detail.vote_average,genres:detail.genres||[],number_of_seasons:detail.number_of_seasons,number_of_episodes:detail.number_of_episodes,networks:(detail.networks||[]).map(network=>({id:network.id,name:network.name}))};await env.CINORA_DB.prepare("UPDATE tv_series SET tmdb_json=? WHERE id=?").bind(JSON.stringify(tmdb),id).run();}catch(error){console.warn("TV TMDB details unavailable:",error.message);}
        }
        const seasons=await env.CINORA_DB.prepare("SELECT id,season_number,name,episode_count FROM tv_seasons WHERE series_id=? ORDER BY season_number").bind(id).all();
        const episodes=await env.CINORA_DB.prepare("SELECT e.id,e.season_number,e.episode_number,e.title,e.source_count,s.id AS source_id,s.quality,s.file_name,s.url AS source_url FROM tv_episodes e LEFT JOIN tv_sources s ON s.episode_id=e.id WHERE e.series_id=? ORDER BY e.season_number,e.episode_number,s.id").bind(id).all();
        const payload={ok:true,series:{id:series.id,title:series.title,year:series.first_air_year,source_count:series.source_count,tmdb},seasons:seasons.results||[],episodes:(episodes.results||[]).map(episode=>({id:episode.id,season_number:episode.season_number,episode_number:episode.episode_number,title:episode.title,source_count:episode.source_count,source_id:episode.source_id,quality:episode.quality,file_name:episode.file_name,source_url:episode.source_url}))};
        await putPlaybackCache(env,"series:"+id,payload);
        for(const episode of (episodes.results||[])){if(episode.source_id&&episode.source_url)await putPlaybackCache(env,"source:tv:"+episode.source_id,{url:episode.source_url,file_name:episode.file_name});}
        return json(payload);
      }

      if (path === "/api/catalog/shelves") {
        const cached=await getCatalogCache(env,"movie-shelves");
        if(cached)return json(cached);
        if (!env.CINORA_DB) return json({ ok: false, error: "Cinemate D1 database is not connected." }, 503);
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
        const payload={ok:true,total:Number(totalRow?.total)||0,shelves};
        await putCatalogCache(env,"movie-shelves",payload,1800);
        return json(payload);
      }
      if (path === "/api/catalog") {
        const query = (url.searchParams.get("q") || "").trim().slice(0, 100);
        const page = Math.max(1, Math.min(500, Number(url.searchParams.get("page")) || 1));
        const limit = Math.max(1, Math.min(48, Number(url.searchParams.get("limit")) || 24));
        const cacheKey="movie-page:"+page+":"+limit+":"+normalizeTitle(query);
        const cached=await getCatalogCache(env,cacheKey);
        if(cached)return json(cached);
        if (!env.CINORA_DB) return json({ ok: false, error: "Cinemate D1 database is not connected." }, 503);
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
        const payload={
          ok:true,total:Number(countRow?.total)||0,page,limit,
          files:records.map(row=>({id:row.id,title:row.title,year:row.year,source_count:row.source_count,tmdb:row.tmdb||null}))
        };
        await putCatalogCache(env,cacheKey,payload,query?300:1800);
        return json(payload);
      }

      if (path === "/api/player/tracks" || path === "/api/player/subtitle") {
        const mediaType=url.searchParams.get("type")==="tv"?"tv":"movie";
        const sourceId=url.searchParams.get("id")||"";
        if(!/^\d{1,12}$/.test(sourceId))return json({ok:false,error:"Invalid source ID."},400);
        const source=await resolvePlaybackSource(env,mediaType,sourceId);
        if(!source?.url)return json({ok:false,error:"Media source is not cached and D1 is unavailable."},503);
        const sourceUrl=new URL(source.url);
        const allowedRoot=mediaType==="tv"?"/TV-Series/":"/Movies/";
        if(sourceUrl.protocol!=="https:"||sourceUrl.hostname!=="fs.plus.net.bd"||!sourceUrl.pathname.startsWith(allowedRoot))return json({ok:false,error:"Unsupported media source."},403);
        const folderUrl=new URL(".",sourceUrl);
        const listing=await fetch(folderUrl.toString(),{headers:{"User-Agent":"Mozilla/5.0 CinematePlayer/1.0"}});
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
        const response=await fetch(selected.url,{headers:{"User-Agent":"Mozilla/5.0 CinematePlayer/1.0"}});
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
        const sourceId = path.slice("/api/catalog/source/".length);
        if (!/^\d{1,12}$/.test(sourceId)) return json({ ok: false, error: "Invalid source ID." }, 400);
        const source = await resolvePlaybackSource(env,"movie",sourceId);
        if (!source?.url) return json({ ok: false, error: "Movie source is not cached and D1 is unavailable." }, 503);
        const sourceUrl = new URL(source.url);
        if (sourceUrl.protocol !== "https:" || sourceUrl.hostname !== "fs.plus.net.bd" || !sourceUrl.pathname.startsWith("/Movies/")) return json({ ok: false, error: "Unsupported movie source host." }, 403);
        const upstreamHeaders = new Headers({ "User-Agent": "Mozilla/5.0 CinematePlayer/1.0" });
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
        const id = decodeURIComponent(path.slice("/api/catalog/".length));
        const cachedMovie=await getPlaybackCache(env,"movie:"+id);
        if (!env.CINORA_DB) return cachedMovie?json(cachedMovie):json({ ok: false, error: "Movie details are not cached and D1 is unavailable." }, 503);
        const row = await env.CINORA_DB.prepare(
          "SELECT id, title, year, source_count, tmdb_json FROM movies WHERE id = ?"
        ).bind(id).first();
        if (!row) return json({ ok: false, error: "Title not found." }, 404);
        const movie = await enrichCatalogMovie(row, env);
        const sourceResult = await env.CINORA_DB.prepare(
          "SELECT id, quality, file_name, url FROM sources WHERE movie_id = ? ORDER BY CASE quality WHEN '2160p' THEN 1 WHEN '1080p' THEN 2 WHEN '720p' THEN 3 WHEN '480p' THEN 4 ELSE 5 END, file_name COLLATE NOCASE"
        ).bind(id).all();
        const payload={
          ok: true,
          movie: {
            id: movie.id, title: movie.title, year: movie.year,
            source_count: movie.source_count, tmdb: movie.tmdb || null
          },
          sources: (sourceResult.results || []).map(source=>({id:source.id,quality:source.quality,file_name:source.file_name,url:source.url}))
        };
        await putPlaybackCache(env,"movie:"+id,payload);
        for(const source of (sourceResult.results||[])){if(source.id&&source.url)await putPlaybackCache(env,"source:movie:"+source.id,{url:source.url,file_name:source.file_name});}
        return json(payload);
      }

      if (path === "/api/tmdb/match") {
        const mediaType = url.searchParams.get("media_type") === "tv" ? "tv" : "movie";
        const title = String(url.searchParams.get("title") || "").trim().slice(0, 140);
        const yearValue = String(url.searchParams.get("year") || "").trim();
        const year = /^(19|20)\d{2}$/.test(yearValue) ? yearValue : "";
        if (!title) return json({ ok: false, error: "A title is required." }, 400);
        if (!env.TMDB_API_READ_ACCESS_TOKEN) return json({ ok: false, error: "TMDB is not configured." }, 503);
        const matched = await matchTmdbFile({
          title: title + (year ? " " + year : ""),
          // Include the actual series name as the final folder component.
          // A generic "TV-Series" folder made the matcher search the wrong title.
          folder_path: mediaType === "tv" ? "TV-Series/" + title : ""
        }, env);
        return json({ ok: true, media_type: mediaType, tmdb: matched?.tmdb || null });
      }

      if (path === "/api/tmdb/ott") {
        const mediaType = url.searchParams.get("media_type") === "tv" ? "tv" : "movie";
        const tmdbId = url.searchParams.get("id") || "";
        if (!/^\d{1,12}$/.test(tmdbId)) return json({ ok: false, error: "A valid TMDB id is required." }, 400);
        if (!env.TMDB_API_READ_ACCESS_TOKEN) return json({ ok: false, error: "TMDB is not configured." }, 503);
        const cacheKey = "ott:" + mediaType + ":" + tmdbId;
        const cached = tmdbDetailCache.get(cacheKey);
        if (cached && cached.expiresAt > Date.now()) return json({ ok: true, media_type: mediaType, ott: cached.ott });
        const providerData = await tmdbRequest("/" + mediaType + "/" + tmdbId + "/watch/providers", env);
        const providerMap = new Map();
        for (const [country, availability] of Object.entries(providerData.results || {})) {
          const providers = [...(availability.flatrate || []), ...(availability.free || []), ...(availability.ads || [])];
          for (const provider of providers) {
            const key = String(provider.provider_id);
            if (!providerMap.has(key)) providerMap.set(key, { id: provider.provider_id, name: provider.provider_name, priority: Number(provider.display_priority) || 9999, countries: [] });
            providerMap.get(key).countries.push(country);
          }
        }
        let digitalReleaseDate = "";
        if (mediaType === "movie") {
          const releaseData = await tmdbRequest("/movie/" + tmdbId + "/release_dates", env);
          const dates = (releaseData.results || []).flatMap(country =>
            (country.release_dates || []).filter(item => item.type === 4 && item.release_date)
              .map(item => item.release_date.slice(0, 10))
          ).filter(date => date && Date.parse(date) <= Date.now()).sort();
          digitalReleaseDate = dates[0] || "";
        }
        const ott = {
          providers: [...providerMap.values()].map(provider => ({ ...provider, countries: [...new Set(provider.countries)] })).sort((a, b) => a.priority - b.priority || a.name.localeCompare(b.name)),
          digitalReleaseDate
        };
        tmdbDetailCache.set(cacheKey, { ott, expiresAt: Date.now() + 6 * 60 * 60 * 1000 });
        if (tmdbDetailCache.size > 500) tmdbDetailCache.delete(tmdbDetailCache.keys().next().value);
        return json({ ok: true, media_type: mediaType, ott });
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

      return json({ ok: false, error: "Not found" }, 404);
    } catch (error) {
      console.error(JSON.stringify({
        event: "media_api_error",
        path,
        message: error instanceof Error ? error.message : String(error)
      }));
      if (path.startsWith("/api/tv/") && path !== "/api/tv/sync" && path !== "/api/tv/catalog") {
        const cached = await getPlaybackCache(env, "series:" + decodeURIComponent(path.slice("/api/tv/".length)));
        if (cached) return json(cached);
      }
      if (path.startsWith("/api/catalog/") && !path.startsWith("/api/catalog/source/")) {
        const cached = await getPlaybackCache(env, "movie:" + decodeURIComponent(path.slice("/api/catalog/".length)));
        if (cached) return json(cached);
      }
      return json({ ok: false, error: error instanceof Error ? error.message : "Unexpected upstream error" }, 502);
    }
  },
  scheduled(controller, env, ctx) {
    ctx.waitUntil((async () => {
      const budget = await getD1Usage(env);
      if (!budget.ok) {
        console.error("Cinemate scheduled scan held: D1 usage could not be verified.", budget.error);
        return;
      }
      if (budget.paused) {
        console.log("Cinemate scheduled scan paused at D1 75% safety threshold.", JSON.stringify({ rowsRead: budget.rowsRead, threshold: budget.threshold, percentage: budget.percentage }));
        return;
      }
      const startedAt = Date.now();
      const workerUrl = "https://old-frog-7abbcinehub-streamtape.niloy-sarker78.workers.dev";
      // Ensure the initial movie-library scan is seeded once.
      await env.CINORA_DB.prepare("INSERT OR IGNORE INTO crawl_queue (url, parent_url, rel_path, status) VALUES ('https://fs.plus.net.bd/Movies/', '', '', 'pending')").run();

      // While any first-time folders remain pending, finish the full library.
      // Once the queue is complete, revisit only this calendar year's subtree.
      const initialQueueState = await env.CINORA_DB.prepare(
        "SELECT SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END) AS pending, SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS failed FROM crawl_queue"
      ).first();
      // Do not switch to current-year-only maintenance until every folder
      // from the initial full-library scan has completed successfully.
      if (Number(initialQueueState?.pending || 0) === 0 && Number(initialQueueState?.failed || 0) === 0) {
        const currentYear = String(new Date().getFullYear());
        const yearLike = currentYear + "/%";
        const refreshed = await env.CINORA_DB.prepare(
          "UPDATE crawl_queue SET status = 'pending', attempts = 0, error = NULL WHERE status = 'done' AND (rel_path = ? OR rel_path LIKE ?)"
        ).bind(currentYear, yearLike).run();
        console.log("Cinemate current-year movie folders queued", JSON.stringify({ currentYear, changes: refreshed.meta?.changes || 0 }));
      }

      const scheduledUtcHour = new Date(controller.scheduledTime).getUTCHours();
      const categoryByUtcHour = { 0: "English", 4: "Hindi", 8: "Foreign", 12: "Indian-Bangla", 16: "South-Indian", 20: "Asian" };
      const category = categoryByUtcHour[scheduledUtcHour];
      if (!category) {
        console.log("Cinemate scheduled scan skipped: no category assigned to UTC hour", scheduledUtcHour);
        return;
      }
      let batches = 0;
      while (batches < 1 && Date.now() - startedAt < 6 * 60 * 1000) {
        const response = await fetch(workerUrl + "/api/catalog/sync?limit=1&category=" + encodeURIComponent(category));
        const payload = await response.json().catch(() => ({}));
        if (response.status === 429) {
          await new Promise(resolve => setTimeout(resolve, Math.max(3, Number(payload.retry_after_seconds) || 10) * 1000));
          continue;
        }
        if (!response.ok || !payload.ok) throw new Error(payload.error || "Scheduled catalog sync failed");
        batches++;
        const pending = (payload.queue || []).filter(item => item.status === "pending").reduce((sum, item) => sum + Number(item.count || 0), 0);
        if (pending === 0) {
          console.log("Cinemate scheduled movie catalog rescan complete", JSON.stringify({ batches, totals: payload.totals }));
          break;
        }
        await new Promise(resolve => setTimeout(resolve, 11000));
      }
      console.log("Cinemate scheduled category scan finished",JSON.stringify({category,scheduledUtcHour,movieBatches:batches}));
    })().catch(error => console.error("Cinemate scheduled catalog rescan failed:", error)));
  }
};
