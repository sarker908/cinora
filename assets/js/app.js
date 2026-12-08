const API_BASE = "https://old-frog-7abbcinehub-streamtape.niloy-sarker78.workers.dev";
const movieGrid = document.querySelector("#movieGrid");
const searchPanel = document.querySelector("#searchPanel");
const searchInput = document.querySelector("#searchInput");
const searchResults = document.querySelector("#searchResults");
const detailsModal = document.querySelector("#detailsModal");
const detailsBackdrop = document.querySelector("#detailsBackdrop");
const detailsTitle = document.querySelector("#detailsTitle");
const detailsMeta = document.querySelector("#detailsMeta");
const detailsOverview = document.querySelector("#detailsOverview");
const detailsDownload = document.querySelector("#detailsDownload");
const detailsPlay = document.querySelector("#detailsPlay");
const playerModal = document.querySelector("#playerModal");
const playerVideo = document.querySelector("#playerVideo");
const playerTitle = document.querySelector("#playerTitle");
const playerDownload = document.querySelector("#playerDownload");
const playerClose = document.querySelector("#playerClose");
const detailsLower = document.querySelector("#detailsLower");
let activeDetailFile = null;
let mediaFiles = [];
const TMDB_IMAGE = "https://image.tmdb.org/t/p/";
const TMDB_GENRES = { movie: { 28:"Action",12:"Adventure",16:"Animation",35:"Comedy",80:"Crime",99:"Documentary",18:"Drama",10751:"Family",14:"Fantasy",36:"History",27:"Horror",10402:"Music",9648:"Mystery",10749:"Romance",878:"Science Fiction",10770:"TV Movie",53:"Thriller",10752:"War",37:"Western" }, tv: { 10759:"Action & Adventure",16:"Animation",35:"Comedy",80:"Crime",99:"Documentary",18:"Drama",10751:"Family",10762:"Kids",9648:"Mystery",10763:"News",10764:"Reality",10765:"Sci-Fi & Fantasy",10766:"Soap",10767:"Talk",10768:"War & Politics",37:"Western" } };
let activeFilter = "all";
let searchTerm = "";
let specialCategories = null;
let specialCategoriesLoading = false;

function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, character => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
  })[character]);
}

function formatDuration(value) {
  const seconds = Number(value);
  if (!Number.isFinite(seconds) || seconds <= 0) return "";
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  return hours ? `${hours}h ${minutes}m` : `${minutes}m`;
}

function releaseDateFor(file) {
  return file.tmdb?.release_date || file.tmdb?.first_air_date || "";
}

function mediaIdentity(file) {
  const type = file.media_type === "tv" ? "tv" : "movie";
  if (file.tmdb?.id) return `${type}:tmdb:${file.tmdb.id}`;
  const rawTitle = file.query || file.title || "";
  const normalized = String(rawTitle)
    .toLowerCase()
    .replace(/\.[a-z0-9]{2,5}$/i, "")
    .replace(/\b(480p|720p|1080p|2160p|4k|8k|bluray|blu.?ray|web.?dl|webrip|hdtv|hdrip|dvdrip|x264|x265|h264|h265|hevc|aac|dts|proper|repack|extended|unrated|directors.?cut)\b/gi, " ")
    .replace(/\b(e-?box|yify|yts|rarbg|mkv|mp4)\b/gi, " ")
    .replace(/[._()\[\]{}-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  const year = file.year || "";
  if (!normalized) return `${type}:file:${file.file_code}`;
  return `${type}:title:${normalized}:${year}`;
}

function uniqueCatalogFiles(files) {
  const unique = new Map();
  for (const file of files) {
    const key = mediaIdentity(file);
    const current = unique.get(key);
    if (!current) {
      unique.set(key, file);
      continue;
    }
    const score = item => (item.tmdb?.id ? 4 : 0) + (item.tmdb?.poster_path ? 2 : 0) + (item.single_img ? 1 : 0);
    if (score(file) > score(current)) unique.set(key, file);
  }
  return [...unique.values()];
}

function sortNewestFirst(files) {
  return [...files].sort((a, b) => {
    const dateA = releaseDateFor(a) || (a.year ? String(a.year) : "");
    const dateB = releaseDateFor(b) || (b.year ? String(b.year) : "");
    if (!dateA && !dateB) return 0;
    if (!dateA) return 1;
    if (!dateB) return -1;
    return dateB.localeCompare(dateA);
  });
}

function filteredFiles() {
  return sortNewestFirst(mediaFiles.filter(file => {
    const matchesFilter = activeFilter === "all" || (activeFilter === "series" ? file.media_type === "tv" : file.media_type !== "tv");
    const searchable = `${file.title} ${file.tmdb?.title || ""} ${file.tmdb?.overview || ""}`.toLowerCase();
    const matchesSearch = !searchTerm || searchable.includes(searchTerm);
    return matchesFilter && matchesSearch;
  }));
}

function renderTitles() {
  const count = document.querySelector("#libraryCount");
  if (count) count.textContent = `${uniqueCatalogFiles(mediaFiles).length} titles`;
  if (!movieGrid) return;
  const files = sortNewestFirst(uniqueCatalogFiles(filteredFiles()));
  if (!files.length) {
    movieGrid.innerHTML = mediaFiles.length
      ? '<p class="empty-state">No movies match your search.</p>'
      : '<p class="empty-state">No Streamtape movies were found in your account yet.</p>';
    return;
  }

  movieGrid.innerHTML = files.map(file => {
    const poster = file.tmdb?.poster_path ? `${TMDB_IMAGE}w500${file.tmdb.poster_path}` : (file.single_img && /^https:\/\//i.test(file.single_img) ? file.single_img : "");
    const title = file.tmdb?.title || file.title;
    const year = releaseDateFor(file).slice(0, 4) || (file.year ? String(file.year) : "");
    const rating = file.tmdb?.vote_average ? `★ ${file.tmdb.vote_average.toFixed(1)}` : "↓ Download";
    const genres = (file.tmdb?.genre_ids || []).slice(0, 2).map(id => TMDB_GENRES[file.media_type]?.[id]).filter(Boolean).join(" · ");
    const duration = formatDuration(file.length);
    return `
      <article class="movie-card streamtape-card" data-file-code="${escapeHtml(file.file_code)}" tabindex="0" role="button" aria-label="View details for ${escapeHtml(title)}">
        <div class="poster-wrap">
          ${poster ? `<img src="${escapeHtml(poster)}" alt="${escapeHtml(file.title)} thumbnail" loading="lazy" onerror="this.style.display='none'">` : '<div class="streamtape-poster-fallback">CINORA</div>'}
          <span class="card-type">${file.media_type === "tv" ? "SERIES" : "MOVIE"}</span>
          <div class="poster-overlay"><span class="quick-view">＋ More info</span></div>
        </div>
        <div class="card-info">
          <h3 class="card-title" title="${escapeHtml(title)}">${escapeHtml(title)}</h3>
          <div class="card-sub"><span>${[year, genres || duration].filter(Boolean).join(" · ") || "Streamtape"}</span><span class="card-rating">${rating}</span></div>
        </div>
      </article>`;
  }).join("");
}


function renderShelf(title, files, note = "No matching titles are available in your Streamtape library yet.") {
  const cards = uniqueCatalogFiles(files).map(file => {
    const poster = file.tmdb?.poster_path ? `${TMDB_IMAGE}w500${file.tmdb.poster_path}` : (file.single_img && /^https:\/\//i.test(file.single_img) ? file.single_img : "");
    const name = file.tmdb?.title || file.title;
    const year = releaseDateFor(file).slice(0,4) || (file.year ? String(file.year) : "");
    const rating = file.tmdb?.vote_average ? `★ ${Number(file.tmdb.vote_average).toFixed(1)}` : "";
    return `<article class="movie-card streamtape-card shelf-card" data-file-code="${escapeHtml(file.file_code)}" tabindex="0" role="button" aria-label="View details for ${escapeHtml(name)}">
      <div class="poster-wrap">${poster ? `<img src="${escapeHtml(poster)}" alt="${escapeHtml(name)} poster" loading="lazy" onerror="this.style.display='none'">` : '<div class="streamtape-poster-fallback">CINORA</div>'}
      <span class="card-type">MOVIE</span><div class="poster-overlay"><span class="quick-view">＋ More info</span></div></div>
      <div class="card-info"><h3 class="card-title">${escapeHtml(name)}</h3><div class="card-sub"><span>${year}</span><span class="card-rating">${rating}</span></div></div>
    </article>`;
  }).join("");
  return `<div class="genre-shelf"><div class="shelf-heading"><h3>${escapeHtml(title)}</h3><span>${files.length} titles</span></div>
    ${cards ? `<div class="shelf-track">${cards}</div>` : `<p class="shelf-empty">${escapeHtml(note)}</p>`}</div>`;
}

function renderGenreShelves() {
  const target = document.querySelector("#genreShelves");
  if (target) {
    const genres = new Map();
    for (const file of uniqueCatalogFiles(mediaFiles)) {
      const names = TMDB_GENRES[file.media_type] || {};
      for (const id of file.tmdb?.genre_ids || []) {
        const name = names[id];
        if (!name) continue;
        if (!genres.has(name)) genres.set(name, []);
        genres.get(name).push(file);
      }
    }
    const ordered = [...genres.entries()].sort((a,b) => b[1].length - a[1].length);
    target.innerHTML = ordered.length ? ordered.map(([name, files]) => renderShelf(name, sortNewestFirst(files))).join("") : '<p class="shelf-empty">Genre shelves are being populated as TMDB matching progresses.</p>';
  }
  const yearsTarget = document.querySelector("#yearShelves");
  if (yearsTarget) {
    const years = new Map();
    for (const file of uniqueCatalogFiles(mediaFiles)) {
      const year = releaseDateFor(file).slice(0,4) || (file.year ? String(file.year) : "");
      if (!/^\\d{4}$/.test(year)) continue;
      if (!years.has(year)) years.set(year, []);
      years.get(year).push(file);
    }
    const sortedYears = [...years.entries()].sort((a,b) => Number(b[0])-Number(a[0]));
    yearsTarget.innerHTML = sortedYears.length ? sortedYears.map(([year, files]) => renderShelf(year, sortNewestFirst(files))).join("") : '<p class="shelf-empty">Year shelves are being populated as metadata is matched.</p>';
  }
}

async function loadSpecialCategories() {
  const target = document.querySelector("#specialShelves");
  if (!target || specialCategoriesLoading || specialCategories) return;
  specialCategoriesLoading = true;
  try {
    const response = await fetch(`${API_BASE}/api/tmdb/special-categories`);
    const payload = await response.json();
    if (!response.ok || !payload.ok) throw new Error(payload.error || "Could not load special categories.");
    specialCategories = payload;
    const shelves = [
      ["IMDb Top 250 Movies", payload.imdbTop250 || []],
      ["Oscar Winning Movies", payload.oscarWinners || []],
      ["DC Movies", payload.dcMovies || []],
      ["Marvel Movies", payload.marvelMovies || []],
      ["Superhero Movies", payload.superheroMovies || []]
    ];
    target.innerHTML = shelves.map(([name, files]) => renderShelf(name, files,
      name === "IMDb Top 250 Movies" ? "No IMDb Top 250 titles from this list are currently in your Streamtape library." : undefined
    )).join("");
    if (payload.sourceErrors?.length) console.warn("Cinora special category sources:", payload.sourceErrors);
  } catch (error) {
    console.error("Cinora special categories error:", error);
    target.innerHTML = '<p class="shelf-empty">Special categories could not be loaded. Your movie library is still available above.</p>';
  } finally {
    specialCategoriesLoading = false;
  }
}

let heroSlides = [];
let heroSlideIndex = 0;
let heroTimer = null;

function showHeroSlide(index) {
  if (!heroSlides.length) return;
  const file = heroSlides[index];
  const image = document.querySelector("#heroImage");
  const title = document.querySelector("#heroTitle");
  const description = document.querySelector("#heroDescription");
  const kicker = document.querySelector("#heroKicker");
  const current = document.querySelector(".hero-index span:first-child");
  const total = document.querySelector(".hero-index span:last-child");
  if (!image || !file?.tmdb) return;

  const backdrop = file.tmdb.backdrop_path || file.tmdb.poster_path;
  const imageSize = file.tmdb.backdrop_path ? "original" : "w1280";
  image.classList.add("is-changing");
  window.setTimeout(() => {
    image.style.backgroundImage = `url("${TMDB_IMAGE}${imageSize}${backdrop}")`;
    if (title) title.textContent = file.tmdb.title || file.title;
    if (description) description.textContent = file.tmdb.overview || "Discover this title in the Cinora collection.";
    if (kicker) kicker.textContent = `CINORA SPOTLIGHT · ${releaseDateFor(file).slice(0,4) || "FEATURED"}`;
    if (current) current.textContent = String(index + 1).padStart(2, "0");
    if (total) total.textContent = String(heroSlides.length).padStart(2, "0");
    image.classList.remove("is-changing");
  }, 380);
}

function startHeroSlideshow() {
  heroSlides = sortNewestFirst(mediaFiles.filter(file => file.tmdb && (file.tmdb.backdrop_path || file.tmdb.poster_path))).slice(0, 8);
  if (!heroSlides.length) return;
  heroSlideIndex = 0;
  showHeroSlide(heroSlideIndex);
  if (heroTimer) window.clearInterval(heroTimer);
  if (heroSlides.length > 1 && !window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
    heroTimer = window.setInterval(() => {
      heroSlideIndex = (heroSlideIndex + 1) % heroSlides.length;
      showHeroSlide(heroSlideIndex);
    }, 7000);
  }
}

let catalogLoading = false;
let metadataRemaining = 0;
let lastCatalogRefresh = 0;
async function loadStreamtapeMovies() {
  if (catalogLoading) return;
  catalogLoading = true;
  if (movieGrid && !mediaFiles.length) movieGrid.innerHTML = '<p class="empty-state">Connecting to your Cinora library…</p>';
  try {
    const response = await fetch(`${API_BASE}/api/streamtape/catalog`);
    lastCatalogRefresh = Date.now();
    const payload = await response.json();
    if (!response.ok || !payload.ok) throw new Error(payload.error || "Could not load your Streamtape library.");
    mediaFiles = (payload.files || []).filter(file => file.file_code);
    metadataRemaining = Number(payload.metadataProgress?.remaining) || 0;
    const count = document.querySelector("#libraryCount");
    if (count) count.textContent = metadataRemaining
      ? `${uniqueCatalogFiles(mediaFiles).length} titles · checked ${payload.metadataProgress.processed} / ${payload.metadataProgress.total} files · matched ${payload.metadataProgress.matched}`
      : `${uniqueCatalogFiles(mediaFiles).length} titles · ${payload.metadataProgress?.matched ?? mediaFiles.filter(file => file.tmdb?.id).length} files matched`;
    renderTitles();
    renderGenreShelves();
    if (!specialCategories || metadataRemaining === 0) loadSpecialCategories();
    startHeroSlideshow();
  } catch (error) {
    console.error("Cinora Streamtape catalog error:", error);
    if (movieGrid && !mediaFiles.length) {
      const message = error instanceof Error ? error.message : String(error);
      movieGrid.innerHTML = '<p class="empty-state catalog-error"></p>';
      const errorNode = movieGrid.querySelector(".catalog-error");
      if (errorNode) errorNode.textContent = "Your library could not be loaded: " + message;
    }
  } finally { catalogLoading = false; }
}

function displayDate(value) {
  if (!value) return "";
  const date = new Date(value + "T00:00:00");
  return Number.isNaN(date.getTime()) ? "" : date.toLocaleDateString("en-US", { year:"numeric", month:"short", day:"numeric" });
}

function formatRuntime(minutes) {
  const value = Number(minutes);
  if (!value) return "";
  return value >= 60 ? `${Math.floor(value / 60)}h ${value % 60}m` : `${value}m`;
}

function closeDetails() {
  if (!detailsModal) return;
  detailsModal.hidden = true;
  detailsModal.setAttribute("aria-hidden", "true");
  document.body.classList.remove("details-open");
  activeDetailFile = null;
}

async function openDetails(fileCode) {
  const file = mediaFiles.find(item => item.file_code === fileCode);
  if (!file || !detailsModal) return;
  activeDetailFile = file;
  detailsModal.hidden = false;
  detailsModal.setAttribute("aria-hidden", "false");
  document.body.classList.add("details-open");
  detailsTitle.textContent = file.tmdb?.title || file.title;
  detailsMeta.textContent = "Loading details…";
  detailsOverview.textContent = file.tmdb?.overview || "No synopsis is available for this title yet.";
  detailsLower.innerHTML = '<p class="details-loading">Loading cast and title information…</p>';
  if (detailsPlay) detailsPlay.hidden = true;
  if (detailsDownload) {
    detailsDownload.hidden = true;
    detailsDownload.removeAttribute("href");
    fetch(`${API_BASE}/api/stream/${encodeURIComponent(file.file_code)}`)
      .then(response => response.json())
      .then(payload => {
        if (activeDetailFile?.file_code === fileCode && payload.ok && payload.url) {
          detailsDownload.href = payload.url;
          detailsDownload.hidden = false;
          if (detailsPlay) detailsPlay.hidden = false;
        }
      }).catch(() => {});
  }
  detailsBackdrop.style.backgroundImage = file.tmdb?.backdrop_path
    ? `url("${TMDB_IMAGE}original${file.tmdb.backdrop_path}")`
    : (file.tmdb?.poster_path ? `url("${TMDB_IMAGE}w1280${file.tmdb.poster_path}")` : "none");
  try {
    if (!file.tmdb?.id || !file.media_type) throw new Error("TMDB match unavailable");
    const response = await fetch(`${API_BASE}/api/tmdb/details?media_type=${encodeURIComponent(file.media_type)}&id=${encodeURIComponent(file.tmdb.id)}`);
    const payload = await response.json();
    if (!response.ok || !payload.ok || !payload.details) throw new Error(payload.error || "Could not load title details.");
    if (activeDetailFile?.file_code !== fileCode) return;
    const details = payload.details;
    const isTv = file.media_type === "tv";
    const title = details.title || details.name || file.tmdb.title || file.title;
    const date = details.release_date || details.first_air_date || "";
    const genres = (details.genres || []).map(item => item.name).join(" · ");
    const runtime = isTv
      ? (details.episode_run_time?.[0] ? formatRuntime(details.episode_run_time[0]) + " per episode" : "")
      : formatRuntime(details.runtime);
    const meta = [
      date ? date.slice(0,4) : "",
      details.status || "",
      details.vote_average ? `★ ${Number(details.vote_average).toFixed(1)} / 10` : "",
      runtime,
      isTv ? `${details.number_of_seasons || 0} seasons` : ""
    ].filter(Boolean);
    detailsTitle.textContent = title;
    detailsMeta.textContent = meta.join("  ·  ");
    detailsOverview.textContent = details.overview || "No synopsis is available for this title.";
    if (details.backdrop_path) detailsBackdrop.style.backgroundImage = `url("${TMDB_IMAGE}original${details.backdrop_path}")`;
    const cast = (details.credits?.cast || details.aggregate_credits?.cast || []).slice(0, 8);
    const castMarkup = cast.length ? `
      <div class="details-block">
        <h3>Cast</h3>
        <div class="cast-row">${cast.map(person => `
          <div class="cast-person">
            ${person.profile_path ? `<img src="${TMDB_IMAGE}w185${escapeHtml(person.profile_path)}" alt="" loading="lazy">` : '<div class="cast-placeholder">C</div>'}
            <strong>${escapeHtml(person.name)}</strong>
            <span>${escapeHtml(person.character || person.roles?.[0]?.character || "")}</span>
          </div>`).join("")}
        </div>
      </div>` : "";
    const genreMarkup = genres ? `<div class="details-genres">${(details.genres || []).map(genre => `<span>${escapeHtml(genre.name)}</span>`).join("")}</div>` : "";
    const studioList = details.production_companies?.length ? details.production_companies : (file.tmdb?.production_companies || []);
    const studioNames = [...new Set(studioList.map(company => company.name).filter(Boolean))];
    const studioMarkup = studioNames.length ? `<div class="details-block"><h3>Production studios</h3><div class="details-genres">${studioNames.map(name => `<span>${escapeHtml(name)}</span>`).join("")}</div></div>` : "";
    let episodesMarkup = "";
    if (isTv) {
      const episodes = mediaFiles.filter(item => item.media_type === "tv" && String(item.tmdb?.id) === String(file.tmdb.id));
      const seasons = [...new Set(episodes.map(item => item.season_number).filter(value => value !== null && value !== undefined))].sort((a,b)=>a-b);
      episodesMarkup = episodes.length ? `
        <div class="details-block">
          <h3>Available episodes</h3>
          <div class="episode-list">${episodes.sort((a,b)=>(a.season_number-b.season_number)||(a.episode_number-b.episode_number)).map(item => `
            <button class="episode-item" type="button" data-episode-code="${escapeHtml(item.file_code)}">
              <span class="episode-number">S${String(item.season_number || 1).padStart(2,"0")} · E${String(item.episode_number || 0).padStart(2,"0")}</span>
              <span class="episode-name">${escapeHtml(item.title)}</span>
              <span class="episode-play">▶ Play</span>
            </button>`).join("")}</div>
        </div>` : '<p class="details-note">No episodes from this series have been matched yet.</p>';
    }
    const related = mediaFiles.filter(item => mediaIdentity(item) === mediaIdentity(file) && item.file_code !== file.file_code);
    const versionsMarkup = !isTv && related.length ? `
      <div class="details-block">
        <h3>Available versions</h3>
        <div class="version-list">${[file,...related].map(item => `<button class="version-button" type="button" data-version-code="${escapeHtml(item.file_code)}">${escapeHtml(item.title)}</button>`).join("")}</div>
      </div>` : "";
    detailsLower.innerHTML = `${genreMarkup}${studioMarkup}${castMarkup}${episodesMarkup}${versionsMarkup}`;
  } catch (error) {
    detailsMeta.textContent = file.tmdb?.release_date ? file.tmdb.release_date.slice(0,4) : (file.media_type === "tv" ? "TV Series" : "Movie");
    detailsLower.innerHTML = '<p class="details-note">Additional TMDB details are temporarily unavailable. You can still play or download this title.</p>';
  }
}

async function resolveStreamtapeFile(fileCode) {
  const response = await fetch(`${API_BASE}/api/stream/${encodeURIComponent(fileCode)}`);
  const payload = await response.json();
  if (!response.ok || !payload.ok || !payload.url) throw new Error(payload.error || "Streamtape could not prepare this video.");
  return payload;
}

async function playFile(fileCode) {
  const file = mediaFiles.find(item => item.file_code === fileCode);
  if (!file || !playerModal || !playerVideo) return;
  try {
    playerTitle.textContent = file.tmdb?.title || file.title || "Now playing";
    playerModal.hidden = false;
    document.body.classList.add("player-open");
    playerVideo.pause();
    playerVideo.removeAttribute("src");
    playerVideo.load();
    if (playerDownload) playerDownload.hidden = true;
    const payload = await resolveStreamtapeFile(fileCode);
    if (!playerModal.hidden) {
      playerVideo.src = payload.url;
      if (playerDownload) { playerDownload.href = payload.url; playerDownload.hidden = false; }
      await playerVideo.play().catch(() => {});
    }
  } catch (error) {
    console.error("Cinora Streamtape playback failed:", error);
    closePlayer();
    alert(error.message || "Unable to play this title. Please try again.");
  }
}

function closePlayer() {
  if (playerVideo) {
    playerVideo.pause();
    playerVideo.removeAttribute("src");
    playerVideo.load();
  }
  if (playerModal) playerModal.hidden = true;
  document.body.classList.remove("player-open");
}

async function downloadFile(fileCode) {
  try {
    const payload = await resolveStreamtapeFile(fileCode);
    window.location.href = payload.url;
  } catch (error) {
    console.error("Cinora download failed:", error);
    alert(error.message || "Unable to prepare this download. Please try again.");
  }
}

document.addEventListener("click", event => {
  const card = event.target.closest("[data-file-code]");
  if (card) openDetails(card.dataset.fileCode);
});
document.addEventListener("keydown", event => {
  if (event.key !== "Enter" && event.key !== " ") return;
  const card = event.target.closest("[data-file-code]");
  if (card && card.getAttribute("role") === "button") {
    event.preventDefault();
    openDetails(card.dataset.fileCode);
  }
});

document.querySelector("#closeDetails")?.addEventListener("click", closeDetails);
detailsPlay?.addEventListener("click", () => { if (activeDetailFile) playFile(activeDetailFile.file_code); });
playerClose?.addEventListener("click", closePlayer);
playerModal?.addEventListener("click", event => { if (event.target === playerModal) closePlayer(); });
detailsModal?.addEventListener("click", event => { if (event.target === detailsModal) closeDetails(); });
detailsLower?.addEventListener("click", event => {
  const episode = event.target.closest("[data-episode-code]");
  const version = event.target.closest("[data-version-code]");
  const code = episode?.dataset.episodeCode || version?.dataset.versionCode;
  if (code) playFile(code);
});
document.addEventListener("keydown", event => {
  if (event.key === "Escape") {
    closeDetails();
    closePlayer();
    document.querySelector(".main-nav")?.classList.remove("open");
  }
});

document.querySelectorAll("[data-filter]").forEach(button => {
  button.addEventListener("click", () => {
    document.querySelectorAll("[data-filter]").forEach(item => item.classList.remove("selected"));
    button.classList.add("selected");
    activeFilter = button.dataset.filter;
    renderTitles();
  });
});

function openSearch() {
  searchPanel.hidden = false;
  searchInput.focus();
}
document.querySelector("#searchToggle")?.addEventListener("click", openSearch);
document.querySelector("#closeSearch")?.addEventListener("click", () => {
  searchPanel.hidden = true;
  searchInput.value = "";
  searchTerm = "";
  searchResults.innerHTML = '<span class="search-hint">Start typing to explore your library.</span>';
  renderTitles();
});
searchInput?.addEventListener("input", () => {
  searchTerm = searchInput.value.trim().toLowerCase();
  const matches = sortNewestFirst(uniqueCatalogFiles(mediaFiles).filter(file => `${file.title} ${file.tmdb?.title || ""}`.toLowerCase().includes(searchTerm))).slice(0, 8);
  searchResults.innerHTML = !searchTerm
    ? '<span class="search-hint">Start typing to explore your library.</span>'
    : matches.length
      ? matches.map(file => `<button class="search-result" type="button" data-search-code="${escapeHtml(file.file_code)}">${escapeHtml(file.title)}</button>`).join("")
      : '<span class="search-hint">No matching movies found.</span>';
  renderTitles();
});
searchResults?.addEventListener("click", event => {
  const result = event.target.closest("[data-search-code]");
  if (!result) return;
  searchPanel.hidden = true;
  openDetails(result.dataset.searchCode);
});
document.querySelector("#menuToggle")?.addEventListener("click", () => {
  document.querySelector(".main-nav")?.classList.toggle("open");
});
document.querySelectorAll(".main-nav a").forEach(link => link.addEventListener("click", () => {
  document.querySelector(".main-nav")?.classList.remove("open");
}));
const year = document.querySelector("#year");
if (year) year.textContent = new Date().getFullYear();

loadStreamtapeMovies();

// Check for newly uploaded Streamtape files while the site is open.
// The Worker reuses cached TMDB matches, so only new/uncached titles need matching.
window.setInterval(() => {
  if (document.visibilityState !== "visible") return;
  if (metadataRemaining > 0 || Date.now() - lastCatalogRefresh >= 60 * 1000) loadStreamtapeMovies();
}, 15000);
