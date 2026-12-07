const API_BASE = "https://old-frog-7abbcinehub-streamtape.niloy-sarker78.workers.dev";
const movieGrid = document.querySelector("#movieGrid");
const searchPanel = document.querySelector("#searchPanel");
const searchInput = document.querySelector("#searchInput");
const searchResults = document.querySelector("#searchResults");
const playerModal = document.querySelector("#playerModal");
const playerFrame = document.querySelector("#playerFrame");
const playerTitle = document.querySelector("#playerTitle");
const playerDownload = document.querySelector("#playerDownload");
let doodFiles = [];
const TMDB_IMAGE = "https://image.tmdb.org/t/p/";
const TMDB_GENRES = { movie: { 28:"Action",12:"Adventure",16:"Animation",35:"Comedy",80:"Crime",99:"Documentary",18:"Drama",10751:"Family",14:"Fantasy",36:"History",27:"Horror",10402:"Music",9648:"Mystery",10749:"Romance",878:"Science Fiction",10770:"TV Movie",53:"Thriller",10752:"War",37:"Western" }, tv: { 10759:"Action & Adventure",16:"Animation",35:"Comedy",80:"Crime",99:"Documentary",18:"Drama",10751:"Family",10762:"Kids",9648:"Mystery",10763:"News",10764:"Reality",10765:"Sci-Fi & Fantasy",10766:"Soap",10767:"Talk",10768:"War & Politics",37:"Western" } };
let activeFilter = "all";
let searchTerm = "";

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

function filteredFiles() {
  return doodFiles.filter(file => {
    const matchesFilter = activeFilter === "all" || (activeFilter === "series" ? file.media_type === "tv" : file.media_type !== "tv");
    const searchable = `${file.title} ${file.tmdb?.title || ""} ${file.tmdb?.overview || ""}`.toLowerCase();
    const matchesSearch = !searchTerm || searchable.includes(searchTerm);
    return matchesFilter && matchesSearch;
  });
}

function renderTitles() {
  if (!movieGrid) return;
  const files = filteredFiles();
  if (!files.length) {
    movieGrid.innerHTML = doodFiles.length
      ? '<p class="empty-state">No movies match your search.</p>'
      : '<p class="empty-state">No DoodStream movies were found in your account yet.</p>';
    return;
  }

  movieGrid.innerHTML = files.map(file => {
    const poster = file.tmdb?.poster_path ? `${TMDB_IMAGE}w500${file.tmdb.poster_path}` : (file.single_img && /^https:\/\//i.test(file.single_img) ? file.single_img : "");
    const title = file.tmdb?.title || file.title;
    const year = (file.tmdb?.release_date || "").slice(0, 4);
    const rating = file.tmdb?.vote_average ? `★ ${file.tmdb.vote_average.toFixed(1)}` : "▶ Play";
    const genres = (file.tmdb?.genre_ids || []).slice(0, 2).map(id => TMDB_GENRES[file.media_type]?.[id]).filter(Boolean).join(" · ");
    const duration = formatDuration(file.length);
    return `
      <article class="movie-card dood-card" data-file-code="${escapeHtml(file.file_code)}" tabindex="0" role="button" aria-label="Play ${escapeHtml(file.title)}">
        <div class="poster-wrap">
          ${poster ? `<img src="${escapeHtml(poster)}" alt="${escapeHtml(file.title)} thumbnail" loading="lazy" onerror="this.style.display='none'">` : '<div class="dood-poster-fallback">CINORA</div>'}
          <span class="card-type">${file.media_type === "tv" ? "SERIES" : "MOVIE"}</span>
          <div class="poster-overlay"><span class="quick-view">▶ Watch now</span></div>
        </div>
        <div class="card-info">
          <h3 class="card-title" title="${escapeHtml(title)}">${escapeHtml(title)}</h3>
          <div class="card-sub"><span>${[year, genres || duration].filter(Boolean).join(" · ") || "DoodStream"}</span><span class="card-rating">${rating}</span></div>
        </div>
      </article>`;
  }).join("");
}

async function loadDoodStreamMovies() {
  if (!movieGrid) return;
  movieGrid.innerHTML = '<p class="empty-state">Connecting to your Cinora library…</p>';
  try {
    const response = await fetch(`${API_BASE}/api/doodstream/catalog?limit=48`);
    const payload = await response.json();
    if (!response.ok || !payload.ok) throw new Error(payload.error || "Could not load your DoodStream library.");
    doodFiles = (payload.files || []).filter(file => file.file_code);
    renderTitles();
    const spotlight = doodFiles.find(file => file.tmdb?.backdrop_path) || doodFiles.find(file => file.tmdb?.poster_path);
    if (spotlight?.tmdb) {
      const heroImage = document.querySelector("#heroImage");
      const heroTitle = document.querySelector("#heroTitle");
      const heroDescription = document.querySelector("#heroDescription");
      const heroKicker = document.querySelector("#heroKicker");
      if (heroImage && spotlight.tmdb.backdrop_path) heroImage.style.backgroundImage = `url("${TMDB_IMAGE}original${spotlight.tmdb.backdrop_path}")`;
      if (heroTitle) heroTitle.textContent = spotlight.tmdb.title;
      if (heroDescription) heroDescription.textContent = spotlight.tmdb.overview || "Discover this title in the Cinora collection.";
      if (heroKicker) heroKicker.textContent = `CINORA SPOTLIGHT · ${(spotlight.tmdb.release_date || "").slice(0,4)}`;
    }
  } catch (error) {
    console.error("Cinora DoodStream catalog error:", error);
    movieGrid.innerHTML = '<p class="empty-state">Your DoodStream library could not be loaded. Please refresh and try again.</p>';
  }
}

async function openPlayer(fileCode) {
  if (!playerModal || !playerFrame) return;
  playerModal.hidden = false;
  playerModal.setAttribute("aria-hidden", "false");
  document.body.classList.add("player-open");
  playerTitle.textContent = "Loading movie…";
  playerFrame.src = "about:blank";
  playerDownload.hidden = true;

  try {
    const response = await fetch(`${API_BASE}/api/doodstream/file?file_code=${encodeURIComponent(fileCode)}`);
    const payload = await response.json();
    if (!response.ok || !payload.ok || !payload.file) throw new Error(payload.error || "Unable to load this movie.");
    const file = payload.file;
    if (!file.embed_url) throw new Error("DoodStream did not return an embed URL for this video.");
    playerTitle.textContent = file.title || "Now playing";
    playerFrame.src = file.embed_url;
    if (file.download_url) {
      playerDownload.href = file.download_url;
      playerDownload.hidden = false;
    }
  } catch (error) {
    playerTitle.textContent = error.message || "Playback unavailable";
  }
}

function closePlayer() {
  if (!playerModal) return;
  playerFrame.src = "about:blank";
  playerModal.hidden = true;
  playerModal.setAttribute("aria-hidden", "true");
  document.body.classList.remove("player-open");
}

movieGrid?.addEventListener("click", event => {
  const card = event.target.closest("[data-file-code]");
  if (card) openPlayer(card.dataset.fileCode);
});
movieGrid?.addEventListener("keydown", event => {
  if (event.key !== "Enter" && event.key !== " ") return;
  const card = event.target.closest("[data-file-code]");
  if (card) {
    event.preventDefault();
    openPlayer(card.dataset.fileCode);
  }
});

document.querySelector("#closePlayer")?.addEventListener("click", closePlayer);
playerModal?.addEventListener("click", event => {
  if (event.target === playerModal) closePlayer();
});
document.addEventListener("keydown", event => {
  if (event.key === "Escape") {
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
  const matches = doodFiles.filter(file => `${file.title} ${file.tmdb?.title || ""}`.toLowerCase().includes(searchTerm)).slice(0, 8);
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
  openPlayer(result.dataset.searchCode);
});
document.querySelector("#menuToggle")?.addEventListener("click", () => {
  document.querySelector(".main-nav")?.classList.toggle("open");
});
document.querySelectorAll(".main-nav a").forEach(link => link.addEventListener("click", () => {
  document.querySelector(".main-nav")?.classList.remove("open");
}));
const year = document.querySelector("#year");
if (year) year.textContent = new Date().getFullYear();

loadDoodStreamMovies();
