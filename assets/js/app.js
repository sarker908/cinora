const API_BASE = "https://old-frog-7abbcinehub-streamtape.niloy-sarker78.workers.dev";
const TMDB_IMAGE = "https://image.tmdb.org/t/p/";
const CATALOG_CACHE_PREFIX="cinora:catalog-cache:";
async function fetchJsonWithCache(url,key){
  try{
    const response=await fetch(url);const payload=await response.json();
    if(!response.ok||!payload.ok)throw new Error(payload.error||"Request failed ("+response.status+").");
    try{localStorage.setItem(CATALOG_CACHE_PREFIX+key,JSON.stringify({savedAt:Date.now(),payload}));}catch{}
    return payload;
  }catch(error){
    try{const saved=JSON.parse(localStorage.getItem(CATALOG_CACHE_PREFIX+key)||"null");if(saved?.payload?.ok){saved.payload._offlineCache=true;return saved.payload;}}catch{}
    throw error;
  }
}
function directMediaUrl(value,type){
  try{const u=new URL(value);const pathOK=type==="tv"?u.pathname.startsWith("/TV-Series/"):u.pathname.startsWith("/Movies/");return u.protocol==="https:"&&u.hostname==="fs.plus.net.bd"&&pathOK?u.href:"";}catch{return "";}
}

const movieGrid = document.querySelector("#movieGrid");
const libraryCount = document.querySelector("#libraryCount");
const loadMoreButton = document.querySelector("#loadMore");
const searchPanel = document.querySelector("#searchPanel");
const searchInput = document.querySelector("#searchInput");
const searchResults = document.querySelector("#searchResults");
const detailsModal = document.querySelector("#detailsModal");
const detailsBackdrop = document.querySelector("#detailsBackdrop");
const detailsTitle = document.querySelector("#detailsTitle");
const detailsMeta = document.querySelector("#detailsMeta");
const detailsOverview = document.querySelector("#detailsOverview");
const detailsDownload = document.querySelector("#detailsDownload");
const detailsLower = document.querySelector("#detailsLower");
const playerModal = document.querySelector("#playerModal");
const moviePlayer = document.querySelector("#moviePlayer");
const playerTitle = document.querySelector("#playerTitle");
const audioSelect = document.querySelector("#audioSelect");
const audioControl = document.querySelector("#audioControl");
const subtitleSelect = document.querySelector("#subtitleSelect");
const subtitleControl = document.querySelector("#subtitleControl");
let activePlayerSource = null;
let audioTrackListener = null;
let movies = [];
let searchMovies = [];
let page = 1;
let total = 0;
const limit = 36;
let query = "";
let activeMovieId = null;
let searchTimer = null;
let loading = false;
let activeMode = "movie";
let activeTvId = null;
let tvShows = [];
let tvSyncRunning = false;
let movieSyncRunning = false;

function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
}
function movieName(movie) { return movie.tmdb?.title || movie.title || "Untitled"; }
function movieYear(movie) { return movie.tmdb?.release_date?.slice(0,4) || movie.year || ""; }
function posterUrl(movie) { return movie.tmdb?.poster_path ? TMDB_IMAGE + "w500" + movie.tmdb.poster_path : ""; }

function movieCardMarkup(movie) {
  const poster = posterUrl(movie), title = movieName(movie), year = movieYear(movie);
  const rating = movie.tmdb?.vote_average ? '★ ' + Number(movie.tmdb.vote_average).toFixed(1) : (movie.source_count || 0) + ' sources';
  return `<article class="movie-card" data-movie-id="${escapeHtml(movie.id)}" tabindex="0" role="button" aria-label="View details for ${escapeHtml(title)}"><div class="poster-wrap">${poster ? `<img src="${escapeHtml(poster)}" alt="${escapeHtml(title)} poster" loading="lazy">` : '<div class="poster-fallback">CINORA</div>'}<span class="card-type">MOVIE</span><div class="poster-overlay"><span class="quick-view">＋ More info</span></div></div><div class="card-info"><h3 class="card-title">${escapeHtml(title)}</h3><div class="card-sub"><span>${escapeHtml(year)}</span><span class="card-rating">${escapeHtml(rating)}</span></div></div></article>`;
}
function tvCardMarkup(show) {
  const poster=show.tmdb?.poster_path ? TMDB_IMAGE+"w500"+show.tmdb.poster_path : "";
  const title=show.tmdb?.name || show.title || "Untitled series";
  const year=show.tmdb?.first_air_date?.slice(0,4) || show.year || "";
  const rating=show.tmdb?.vote_average ? "★ "+Number(show.tmdb.vote_average).toFixed(1) : (show.source_count||0)+" sources";
  return `<article class="movie-card" data-tv-id="${escapeHtml(show.id)}" tabindex="0" role="button" aria-label="View details for ${escapeHtml(title)}"><div class="poster-wrap">${poster?`<img src="${escapeHtml(poster)}" alt="${escapeHtml(title)} poster" loading="lazy">`:'<div class="poster-fallback">CINORA</div>'}<span class="card-type">TV SERIES</span><div class="poster-overlay"><span class="quick-view">＋ More info</span></div></div><div class="card-info"><h3 class="card-title">${escapeHtml(title)}</h3><div class="card-sub"><span>${escapeHtml(year)}</span><span class="card-rating">${escapeHtml(rating)}</span></div></div></article>`;
}
function tvPlatformName(networks) {
  const names=(networks||[]).map(item=>typeof item==="string"?item:item?.name).filter(Boolean);
  const rules=[
    ["Netflix",/netflix/i],["Prime Video",/amazon prime|prime video/i],
    ["Disney+ / Hotstar",/disney\+|disney plus|hotstar|jiohotstar/i],
    ["HBO / Max",/hbo|max originals|max$/i],["Apple TV+",/apple tv/i],
    ["Hulu",/hulu/i],["Paramount+",/paramount\+/i],["Peacock",/peacock/i],
    ["SonyLIV",/sonyliv/i],["ZEE5",/zee5/i],["Hoichoi",/hoichoi/i],
    ["Chorki",/chorki/i],["Viu",/^viu$/i],["iQIYI",/iqiyi/i],
    ["Crunchyroll",/crunchyroll/i],["BBC iPlayer",/bbc iplayer/i]
  ];
  const matched=[...new Set(rules.filter(([,pattern])=>names.some(name=>pattern.test(name))).map(([label])=>label))];
  return matched.length?matched:names.length?["Other Networks"]:["Platform Unknown"];
}
function renderTVShelves() {
  const shelves=document.querySelector("#shelvesContainer");
  if(!shelves)return;
  const groups=new Map();
  for(const show of tvShows)for(const platform of tvPlatformName(show.tmdb?.networks)){
    if(!groups.has(platform))groups.set(platform,[]);
    groups.get(platform).push(show);
  }
  const order=["Netflix","Prime Video","Disney+ / Hotstar","HBO / Max","Apple TV+","Hulu","Paramount+","Peacock","SonyLIV","ZEE5","Hoichoi","Chorki","Viu","iQIYI","Crunchyroll","BBC iPlayer","Other Networks","Platform Unknown"];
  const rows=[...groups.entries()].sort((a,b)=>{
    const ai=order.indexOf(a[0]),bi=order.indexOf(b[0]);
    return (ai<0?999:ai)-(bi<0?999:bi)||a[0].localeCompare(b[0]);
  });
  shelves.hidden=false;movieGrid.hidden=true;
  shelves.innerHTML=rows.length?rows.map(([name,items])=>'<section class="movie-shelf tv-platform-shelf"><div class="shelf-heading"><h3>'+escapeHtml(name)+'</h3><span>'+items.length+' series</span></div><div class="shelf-track">'+items.map(tvCardMarkup).join("")+'</div></section>').join(""):'<p class="empty-state">No TV series have been indexed yet.</p>';
}
async function loadTVCatalog(value="") {
  const shelves=document.querySelector("#shelvesContainer");
  if(shelves)shelves.hidden=Boolean(value);
  movieGrid.hidden=!value;
  movieGrid.innerHTML='<p class="empty-state">Loading TV shows…</p>';
  if(!value&&shelves)shelves.innerHTML='<p class="empty-state">Loading streaming platforms…</p>';
  try {
    const response=await fetch(API_BASE+"/api/tv/catalog?page=1&limit=48"+(value?"&q="+encodeURIComponent(value):""));
    const payload=await response.json();if(!response.ok||!payload.ok)throw new Error(payload.error||"Could not load TV shows.");
    tvShows=payload.files||[];total=Number(payload.total)||0;
    if(value){movieGrid.hidden=false;movieGrid.innerHTML=tvShows.length?tvShows.map(tvCardMarkup).join(""):'<p class="empty-state">No matching TV shows found.</p>';}
    else renderTVShelves();
    if(libraryCount)libraryCount.textContent=total.toLocaleString()+" TV shows";
    if(loadMoreButton)loadMoreButton.hidden=true;
  }catch(error){
    if(value){movieGrid.hidden=false;movieGrid.innerHTML='<p class="empty-state">'+escapeHtml(catalogueErrorMessage(error))+'</p>';}
    else if(shelves){shelves.hidden=false;shelves.innerHTML='<p class="empty-state">'+escapeHtml(catalogueErrorMessage(error))+'</p>';}
  }
}
function renderMovies() {
  if (!movieGrid) return;
  const shelves = document.querySelector('#shelvesContainer');
  if (shelves) shelves.hidden = Boolean(query);
  movieGrid.hidden = !query;
  movieGrid.innerHTML = movies.length ? movies.map(movieCardMarkup).join('') : '<p class="empty-state">No matching titles found.</p>';
  if (libraryCount) libraryCount.textContent = query ? `${total.toLocaleString()} results` : `${total.toLocaleString()} movies`;
  if (loadMoreButton) loadMoreButton.hidden = !query || movies.length >= total;
}
function catalogueErrorMessage(error) {
  const message = String(error?.message || error || "");
  if (/D1_ERROR|daily row read limit|exceeded.*row read limit/i.test(message)) {
    return "Site is under maintenance. Please check back soon.";
  }
  return message || "Something went wrong. Please try again later.";
}

async function loadShelves() {
  const shelves = document.querySelector('#shelvesContainer');
  if (!shelves) return;
  shelves.hidden = false; movieGrid.hidden = true; shelves.innerHTML = '<p class="empty-state">Loading your movie shelves…</p>';
  try {
    const payload = await fetchJsonWithCache(API_BASE + "/api/catalog/shelves", "movie-shelves");
    total = Number(payload.total) || 0;
    if (libraryCount) libraryCount.textContent = total.toLocaleString() + ' movies';
    const rows = (payload.shelves || []).filter(shelf => shelf.files?.length);
    shelves.innerHTML = rows.length ? rows.map(shelf => `<section class="movie-shelf"><div class="shelf-heading"><h3>${escapeHtml(shelf.title)}</h3><span>${shelf.files.length} titles</span></div><div class="shelf-track">${shelf.files.map(movieCardMarkup).join('')}</div></section>`).join('') : '<p class="empty-state">Your movie shelves will appear here as the catalogue fills up.</p>';
  } catch (error) {
    console.error('Cinora shelves error:', error);
    shelves.innerHTML = `<p class="empty-state">${escapeHtml(catalogueErrorMessage(error))}</p>`;
  }
}
async function loadCatalog(append=false) {
  if (loading) return;
  loading = true;
  if (!append) {
    page = 1;
    movies = [];
    movieGrid.hidden = false;
    movieGrid.innerHTML = '<p class="empty-state">Loading the movie collection…</p>';
  }
  try {
    const payload = await fetchJsonWithCache(`${API_BASE}/api/catalog?page=${page}&limit=${limit}${query ? "&q="+encodeURIComponent(query) : ""}`, "movie-page-"+page+"-"+(query||"all"));
    total = Number(payload.total) || 0;
    movies = append ? movies.concat(payload.files || []) : (payload.files || []);
    renderMovies();
  } catch (error) {
    console.error("Cinora catalogue error:", error);
    if (!movies.length) movieGrid.innerHTML = `<p class="empty-state">${escapeHtml(catalogueErrorMessage(error))}</p>`;
    if (libraryCount) libraryCount.textContent = "Connection error";
  } finally { loading = false; }
}

async function runSearch(value) {
  query = value.trim();
  if (!query) {
    searchMovies = [];
    searchResults.innerHTML = '<span class="search-hint">Start typing to explore the collection.</span>';
    query = '';
    if(activeMode === "tv") loadTVCatalog(); else loadShelves();
    return;
  }
  try {
    const endpoint = activeMode === "tv" ? "/api/tv/catalog" : "/api/catalog";
    const response = await fetch(`${API_BASE}${endpoint}?q=${encodeURIComponent(query)}&page=1&limit=10`);
    const payload = await response.json();
    if (!response.ok || !payload.ok) throw new Error(payload.error || "Search failed.");
    searchMovies = payload.files || [];
    searchResults.innerHTML = searchMovies.length
      ? searchMovies.map(item => `<button class="search-result" type="button" data-search-id="${escapeHtml(item.id)}">${escapeHtml(activeMode === "tv" ? (item.tmdb?.name || item.title) : movieName(item))} ${((activeMode === "tv" ? item.tmdb?.first_air_date?.slice(0,4) || item.year : movieYear(item)) || "") ? "("+escapeHtml(activeMode === "tv" ? (item.tmdb?.first_air_date?.slice(0,4) || item.year) : movieYear(item))+")" : ""}</button>`).join("")
      : `<span class="search-hint">No matching ${activeMode === "tv" ? "TV shows" : "movies"} found.</span>`;
    total = Number(payload.total) || 0;
    if(activeMode === "tv") loadTVCatalog(query); else { movies = searchMovies; renderMovies(); }
  } catch (error) {
    searchResults.innerHTML = `<span class="search-hint">${escapeHtml(catalogueErrorMessage(error))}</span>`;
  }
}

function clearPlayerTracks() {
  if (moviePlayer) {
    [...moviePlayer.querySelectorAll("track")].forEach(track=>track.remove());
    if(moviePlayer.textTracks)for(let i=0;i<moviePlayer.textTracks.length;i++)moviePlayer.textTracks[i].mode="disabled";
  }
  if(audioSelect)audioSelect.innerHTML="";
  if(audioControl)audioControl.hidden=true;
  if(subtitleSelect)subtitleSelect.innerHTML='<option value="">Off</option>';
  if(subtitleControl)subtitleControl.hidden=true;
}
function closePlayer() {
  if (moviePlayer) { moviePlayer.pause(); moviePlayer.removeAttribute("src"); moviePlayer.load(); }
  activePlayerSource=null;
  clearPlayerTracks();
  if (playerModal) playerModal.hidden = true;
  document.body.classList.remove("player-open");
}
function setupAudioTrackPicker() {
  if(!moviePlayer||!audioSelect||!audioControl)return;
  const tracks=moviePlayer.audioTracks;
  if(!tracks||!tracks.length){audioControl.hidden=true;return;}
  audioSelect.innerHTML="";
  for(let i=0;i<tracks.length;i++){
    const track=tracks[i],option=document.createElement("option");
    option.value=String(i);option.textContent=track.label||track.language||("Audio "+(i+1));
    audioSelect.appendChild(option);
  }
  const selected=[...Array(tracks.length).keys()].find(i=>tracks[i].enabled);
  audioSelect.value=String(selected??0);
  audioControl.hidden=tracks.length<2;
  if(audioTrackListener&&tracks.removeEventListener)tracks.removeEventListener("change",audioTrackListener);
  audioTrackListener=()=>{const active=[...Array(tracks.length).keys()].find(i=>tracks[i].enabled);if(active!==undefined)audioSelect.value=String(active);};
  if(tracks.addEventListener)tracks.addEventListener("change",audioTrackListener);
}
async function loadPlayerSubtitles() {
  if(!activePlayerSource||!subtitleSelect||!subtitleControl)return;
  try{
    const {type,id}=activePlayerSource;
    const response=await fetch(API_BASE+"/api/player/tracks?type="+type+"&id="+encodeURIComponent(id));
    const payload=await response.json();
    if(!response.ok||!payload.ok)throw new Error(payload.error||"Subtitle lookup failed");
    for(const track of payload.tracks||[]){
      const node=document.createElement("track");
      node.kind="subtitles";node.label=track.label;node.srclang=track.lang||"und";node.dataset.file=track.name;
      node.src=API_BASE+"/api/player/subtitle?type="+type+"&id="+encodeURIComponent(id)+"&file="+encodeURIComponent(track.name);
      node.addEventListener("error",()=>console.warn("Cinora subtitle file failed to load:",track.name));
      moviePlayer.appendChild(node);
      node.addEventListener("load",()=>{if(subtitleSelect.value===track.name){const nodes=[...moviePlayer.querySelectorAll("track")];nodes.forEach((item,index)=>{if(moviePlayer.textTracks[index])moviePlayer.textTracks[index].mode=item.dataset.file===track.name?"showing":"disabled";});}});
      const option=document.createElement("option");option.value=track.name;option.textContent=track.label+" · "+track.name;subtitleSelect.appendChild(option);
    }
    subtitleControl.hidden=!(payload.tracks||[]).length;
    const preferred=(payload.tracks||[]).find(track=>/^en\b|english/i.test(track.label+" "+track.name))||(payload.tracks||[])[0];
    if(preferred){subtitleSelect.value=preferred.name;subtitleSelect.dispatchEvent(new Event("change"));}
  }catch(error){console.warn("Cinora subtitle lookup:",error.message);subtitleControl.hidden=true;}
}
function startPlayer(sourceId,title,fileName,type,sourceUrl) {
  if(!sourceId||!moviePlayer||!playerModal)return;
  closeDetails();closePlayer();clearPlayerTracks();
  activePlayerSource={id:String(sourceId),type,url:directMediaUrl(sourceUrl,type)};
  playerTitle.textContent=title+(fileName?" · "+fileName:"");
  // The site and Worker are different origins. Enable CORS mode so browser
  // text tracks are allowed to load from the Worker subtitle endpoint.
  
  // Register media events before loading the source to avoid missing fast loadedmetadata events.
  moviePlayer.addEventListener("loadedmetadata",setupAudioTrackPicker,{once:true});
  const directUrl=directMediaUrl(activePlayerSource?.url,type);if(directUrl){moviePlayer.removeAttribute("crossorigin");moviePlayer.src=directUrl;}else{moviePlayer.crossOrigin="anonymous";moviePlayer.src=API_BASE+(type==="tv"?"/api/tv/source/":"/api/catalog/source/")+encodeURIComponent(sourceId);}
  playerModal.hidden=false;document.body.classList.add("player-open");
  // Subtitle discovery is independent of video metadata. Run it immediately so it also
  // works when the browser delays or cannot parse the media container's metadata.
  loadPlayerSubtitles();
  moviePlayer.load();
  const attempt=moviePlayer.play();if(attempt&&attempt.catch)attempt.catch(error=>console.warn("Cinora playback needs a manual play:",error));
}
function playSource(sourceId,title,fileName,url){startPlayer(sourceId,title,fileName,"movie",url);}
function playTvSource(sourceId,title,fileName,url){startPlayer(sourceId,title,fileName,"tv",url);}
async function openTVDetails(id) {
  activeTvId=id;
  detailsModal.hidden=false;
  detailsModal.setAttribute("aria-hidden","false");
  document.body.classList.add("details-open");
  const eyebrow=document.querySelector("#detailsEyebrow");
  if(eyebrow)eyebrow.textContent="TV SERIES";
  detailsTitle.textContent="Loading series…";
  detailsMeta.textContent="Loading series information…";
  detailsOverview.textContent="";
  detailsLower.innerHTML='<p class="details-loading">Loading episodes…</p>';
  detailsDownload.hidden=true;
  delete detailsDownload.dataset.sourceId;
  delete detailsDownload.dataset.tvSourceId;
  detailsBackdrop.style.backgroundImage="none";
  try {
    const payload=await fetchJsonWithCache(API_BASE+"/api/tv/"+encodeURIComponent(id),"tv-detail-"+id);
    if(activeTvId!==id)return;
    const show=payload.series,tmdb=show.tmdb||{},episodes=payload.episodes||[],seasons=payload.seasons||[];
    const title=tmdb.name||show.title;
    const year=tmdb.first_air_date?.slice(0,4)||show.year||"";
    const rating=tmdb.vote_average?Number(tmdb.vote_average).toFixed(1):"";
    const genres=(tmdb.genres||[]).map(g=>g.name).filter(Boolean);
    detailsTitle.textContent=title;
    detailsMeta.innerHTML=[
      year?'<span class="tv-meta-year">'+escapeHtml(year)+'</span>':"",
      rating?'<span class="tv-meta-rating">★ '+escapeHtml(rating)+'/10</span>':"",
      (tmdb.networks?.length?'<span>'+escapeHtml(tmdb.networks.map(network=>network.name).filter(Boolean).join(' · '))+'</span>':""),
      '<span>'+seasons.length+' '+(seasons.length===1?'Season':'Seasons')+'</span>',
      '<span>'+episodes.length+' Episodes</span>'
    ].filter(Boolean).join('<i></i>');
    detailsOverview.textContent=tmdb.overview||"Pick an episode and continue watching.";
    detailsBackdrop.style.backgroundImage=tmdb.backdrop_path
      ?'url("'+TMDB_IMAGE+'original'+tmdb.backdrop_path+'")'
      :tmdb.poster_path?'url("'+TMDB_IMAGE+'w1280'+tmdb.poster_path+'")':"none";
    const firstPlayable=episodes.find(ep=>ep.source_id);
    if(firstPlayable){
      detailsDownload.href="#";
      detailsDownload.dataset.tvSourceId=firstPlayable.source_id;
      detailsDownload.dataset.sourceUrl=firstPlayable.source_url||"";
      detailsDownload.dataset.sourceUrl=firstPlayable.source_url||"";
      detailsDownload.dataset.fileName=firstPlayable.file_name||"";
      detailsDownload.dataset.tvTitle=title+" · S"+String(firstPlayable.season_number).padStart(2,"0")+"E"+String(firstPlayable.episode_number).padStart(2,"0");
      detailsDownload.textContent="▶  Play";
      detailsDownload.hidden=false;
      detailsDownload.classList.add("tv-primary-play");
    } else {
      detailsDownload.classList.remove("tv-primary-play");
    }
    const genreMarkup=genres.length?'<div class="tv-genre-list">'+genres.map(g=>'<span>'+escapeHtml(g)+'</span>').join("")+'</div>':"";
    const seasonOptions=seasons.map(season=>'<option value="'+Number(season.season_number)+'">'+escapeHtml(season.name||("Season "+season.season_number))+'</option>').join("");
    detailsLower.innerHTML=
      '<div class="tv-details-content">'+genreMarkup+
      '<div class="tv-episodes-heading"><div><span class="tv-section-kicker">NOW STREAMING ON CINORA</span><h3>Episodes</h3></div>'+
      (seasons.length?'<label class="tv-season-picker"><span>Season</span><select id="tvSeasonSelect">'+seasonOptions+'</select></label>':"")+
      '</div><div class="tv-episode-list" id="tvEpisodeList"></div></div>';
    const renderSeason=seasonNumber=>{
      const items=episodes.filter(ep=>Number(ep.season_number)===Number(seasonNumber))
        .filter((ep,index,list)=>list.findIndex(item=>item.id===ep.id)===index);
      const list=document.querySelector("#tvEpisodeList");
      if(!list)return;
      list.innerHTML=items.length?items.map(ep=>{
        const src=episodes.find(x=>x.id===ep.id&&x.source_id);
        const number=String(ep.episode_number).padStart(2,"0");
        const episodeTitle=ep.title||("Episode "+number);
        return '<article class="netflix-episode-card"><div class="netflix-episode-number">'+number+'</div>'+
          '<div class="netflix-episode-copy"><h4>'+escapeHtml(episodeTitle)+'</h4><p>Season '+escapeHtml(ep.season_number)+' · Episode '+escapeHtml(ep.episode_number)+'</p>'+
          (src?'<button class="netflix-episode-play" type="button" data-tv-source-id="'+escapeHtml(src.source_id)+'" data-source-url="'+escapeHtml(src.source_url||"")+'" data-file-name="'+escapeHtml(src.file_name)+'" data-tv-title="'+escapeHtml(title+" · S"+String(ep.season_number).padStart(2,"0")+"E"+String(ep.episode_number).padStart(2,"0"))+'">▶ Play episode</button>':'<span class="details-note">Episode source not available yet</span>')+
          '</div></article>';
      }).join(""):'<p class="details-note">No episodes have been indexed for this season yet.</p>';
    };
    const seasonSelect=document.querySelector("#tvSeasonSelect");
    if(seasonSelect){
      seasonSelect.addEventListener("change",()=>renderSeason(seasonSelect.value));
      renderSeason(seasonSelect.value);
    }else{
      renderSeason(seasons[0]?.season_number??1);
    }
  } catch(error) {
    if(activeTvId!==id)return;
    detailsTitle.textContent="Could not load TV series";
    detailsMeta.textContent="";
    detailsOverview.textContent=error.message||"Please try again.";
    detailsLower.innerHTML="";
  }
}
function closeDetails() {
  detailsModal.hidden = true;
  detailsModal.setAttribute("aria-hidden","true");
  document.body.classList.remove("details-open");
  activeMovieId = null;
  activeTvId = null;
}

async function openDetails(id) {
  activeMovieId = id;
  detailsModal.hidden = false;
  detailsModal.setAttribute("aria-hidden","false");
  document.body.classList.add("details-open");
  detailsTitle.textContent = "Loading title…";
  const eyebrow=document.querySelector("#detailsEyebrow"); if(eyebrow)eyebrow.textContent="CINORA MOVIE COLLECTION";
  detailsMeta.textContent = "Loading details…";
  detailsOverview.textContent = "";
  detailsLower.innerHTML = '<p class="details-loading">Loading available sources…</p>';
  detailsDownload.hidden = true;
  detailsBackdrop.style.backgroundImage = "none";
  try {
    const response = await fetch(API_BASE + "/api/catalog/" + encodeURIComponent(id));
    const payload = await response.json();
    if (!response.ok || !payload.ok) throw new Error(payload.error || "Could not load this title.");
    if (activeMovieId !== id) return;
    const movie = payload.movie;
    const tmdb = movie.tmdb || {};
    const sources = payload.sources || [];
    detailsTitle.textContent = tmdb.title || movie.title;
    detailsMeta.textContent = [tmdb.release_date?.slice(0,4) || movie.year, tmdb.vote_average ? "★ " + Number(tmdb.vote_average).toFixed(1) + " / 10" : "", sources.length + " source links"].filter(Boolean).join("  ·  ");
    detailsOverview.textContent = tmdb.overview || "Choose a source below to play this movie inside Cinora.";
    if (tmdb.backdrop_path) detailsBackdrop.style.backgroundImage = `url("${TMDB_IMAGE}original${tmdb.backdrop_path}")`;
    else if (tmdb.poster_path) detailsBackdrop.style.backgroundImage = `url("${TMDB_IMAGE}w1280${tmdb.poster_path}")`;
    if (sources[0]?.id) {
      detailsDownload.href = "#";
      detailsDownload.dataset.sourceId = sources[0].id;
      detailsDownload.dataset.sourceUrl = sources[0].url || "";
      detailsDownload.dataset.movieTitle = tmdb.title || movie.title;
      detailsDownload.hidden = false;
      detailsDownload.textContent = "▶ Play movie";
    }
    let extra = "";
    if (tmdb.id) {
      try {
        const detailResponse = await fetch(`${API_BASE}/api/tmdb/details?media_type=movie&id=${encodeURIComponent(tmdb.id)}`);
        const detailPayload = await detailResponse.json();
        const detail = detailPayload.details || {};
        if (activeMovieId !== id) return;
        const cast = detail.credits?.cast?.slice(0,10) || [];
        const crew = detail.credits?.crew || [];
        const director = crew.find(person => person.job === "Director");
        const writers = crew.filter(person => ["Writer","Screenplay","Story"].includes(person.job)).slice(0,3);
        const genres = detail.genres || [];
        const countries = (detail.production_countries || []).map(item => item.name);
        const companies = (detail.production_companies || []).slice(0,3).map(item => item.name);
        const languages = (detail.spoken_languages || []).slice(0,3).map(item => item.english_name || item.name);
        const runtime = detail.runtime ? `${Math.floor(detail.runtime/60)}h ${detail.runtime%60}m` : "";
        const facts = [
          ["Release date", detail.release_date],
          ["Runtime", runtime],
          ["Director", director?.name],
          ["Writer", writers.map(person=>person.name).join(", ")],
          ["Country", countries.join(", ")],
          ["Language", languages.join(", ")],
          ["Status", detail.status],
          ["Production", companies.join(", ")]
        ].filter(([,value])=>value);
        const factMarkup = facts.map(([label,value])=>`<div class="detail-fact"><span>${escapeHtml(label)}</span><strong>${escapeHtml(value)}</strong></div>`).join("");
        const genreMarkup = genres.length ? `<div class="details-block"><h3>Genres</h3><div class="details-genres">${genres.map(item=>`<span>${escapeHtml(item.name)}</span>`).join("")}</div></div>` : "";
        const castMarkup = cast.length ? `<div class="details-block"><h3>Cast &amp; Characters</h3><div class="cast-row">${cast.map(person=>`<div class="cast-person">${person.profile_path ? `<img src="${TMDB_IMAGE}w185${escapeHtml(person.profile_path)}" alt="${escapeHtml(person.name)}" loading="lazy">` : '<div class="cast-placeholder">?</div>'}<strong>${escapeHtml(person.name)}</strong><span>${escapeHtml(person.character || "")}</span></div>`).join("")}</div></div>` : "";
        const tagline = detail.tagline ? `<p class="details-tagline">${escapeHtml(detail.tagline)}</p>` : "";
        const factsMarkup = factMarkup ? `<div class="details-block"><h3>Movie information</h3><div class="details-facts">${factMarkup}</div></div>` : "";
        extra = `${tagline}${genreMarkup}${factsMarkup}${castMarkup}`;
        if (detail.vote_average) detailsMeta.textContent = [detail.release_date?.slice(0,4) || movie.year, "★ " + Number(detail.vote_average).toFixed(1) + " / 10", runtime, sources.length + " source links"].filter(Boolean).join("  ·  ");
      } catch (error) {
        console.warn("Cinora extended movie details unavailable:", error);
      }
    }
    const sourceMarkup = sources.length ? sources.map((source,index) => {
      const quality = source.quality === "Unknown" ? "Source " + (index+1) : source.quality.toUpperCase();
      return `<button class="version-button source-button" type="button" data-source-id="${escapeHtml(source.id)}" data-source-url="${escapeHtml(source.url||"")}" data-file-name="${escapeHtml(source.file_name)}" data-movie-title="${escapeHtml(tmdb.title || movie.title)}"><span>${escapeHtml(quality)}</span><small>${escapeHtml(source.file_name)}</small><b>▶</b></button>`;
    }).join("") : '<p class="details-note">No source links are currently listed for this title.</p>';
    detailsLower.innerHTML = `<div class="details-block"><h3>Available sources <span>(${sources.length})</span></h3><div class="version-list source-list">${sourceMarkup}</div></div>${extra}`;
  } catch (error) {
    if (activeMovieId !== id) return;
    detailsTitle.textContent = "Could not load title";
    detailsMeta.textContent = "";
    detailsOverview.textContent = error.message || "Please try again.";
    detailsLower.innerHTML = "";
  }
}

document.addEventListener("click",event=>{
  const tvCard=event.target.closest("[data-tv-id]"); if(tvCard){openTVDetails(tvCard.dataset.tvId);return;}
  const card=event.target.closest("[data-movie-id]"); if(card) openDetails(card.dataset.movieId);
});
document.addEventListener("keydown",event=>{
  if(event.key!=="Enter" && event.key!==" ") return;
  const tvCard=event.target.closest("[data-tv-id]"); if(tvCard){event.preventDefault();openTVDetails(tvCard.dataset.tvId);return;}
  const card=event.target.closest("[data-movie-id]"); if(card){event.preventDefault();openDetails(card.dataset.movieId);}
});
document.querySelector("#closeDetails")?.addEventListener("click",closeDetails);
detailsDownload?.addEventListener("click",event=>{
  event.preventDefault();
  if (detailsDownload.dataset.tvSourceId) playTvSource(detailsDownload.dataset.tvSourceId, detailsDownload.dataset.tvTitle, detailsDownload.dataset.fileName, detailsDownload.dataset.sourceUrl);
  else if (detailsDownload.dataset.sourceId) playSource(detailsDownload.dataset.sourceId, detailsDownload.dataset.movieTitle, "", detailsDownload.dataset.sourceUrl);
});
detailsLower?.addEventListener("click",event=>{
  const tvButton=event.target.closest("[data-tv-source-id]"); if(tvButton){playTvSource(tvButton.dataset.tvSourceId,tvButton.dataset.tvTitle,tvButton.dataset.fileName,tvButton.dataset.sourceUrl);return;}
  const button=event.target.closest("[data-source-id]"); if(!button)return;
  playSource(button.dataset.sourceId,button.dataset.movieTitle,button.dataset.fileName,button.dataset.sourceUrl);
});
document.querySelector("#closePlayer")?.addEventListener("click",closePlayer);
audioSelect?.addEventListener("change",()=>{const tracks=moviePlayer?.audioTracks,index=Number(audioSelect.value);if(!tracks||!Number.isInteger(index))return;for(let i=0;i<tracks.length;i++)tracks[i].enabled=i===index;});
subtitleSelect?.addEventListener("change",()=>{const wanted=subtitleSelect.value;const nodes=[...(moviePlayer?.querySelectorAll("track")||[])];nodes.forEach((node,index)=>{if(moviePlayer.textTracks[index])moviePlayer.textTracks[index].mode=wanted&&node.dataset.file===wanted?"showing":"disabled";});});
playerModal?.addEventListener("click",event=>{if(event.target===playerModal)closePlayer();});
moviePlayer?.addEventListener("error",()=>{ const note=document.querySelector("#playerError"); if(note) note.hidden=false; });
moviePlayer?.addEventListener("playing",()=>{ const note=document.querySelector("#playerError"); if(note) note.hidden=true; });
detailsModal?.addEventListener("click",event=>{if(event.target===detailsModal)closeDetails();});
document.addEventListener("keydown",event=>{if(event.key==="Escape"){closePlayer();closeDetails();document.querySelector(".main-nav")?.classList.remove("open");}});
document.querySelector("#searchToggle")?.addEventListener("click",()=>{searchPanel.hidden=false;searchInput.focus();});
document.querySelector("#closeSearch")?.addEventListener("click",()=>{searchPanel.hidden=true;searchInput.value="";query="";searchResults.innerHTML='<span class="search-hint">Start typing to explore the collection.</span>';loadShelves();});
searchInput?.addEventListener("input",()=>{
  window.clearTimeout(searchTimer);
  searchTimer=window.setTimeout(()=>runSearch(searchInput.value),300);
});
searchResults?.addEventListener("click",event=>{
  const result=event.target.closest("[data-search-id]");
  if(!result)return;
  searchPanel.hidden=true;
  if(activeMode==="tv")openTVDetails(result.dataset.searchId);else openDetails(result.dataset.searchId);
});
loadMoreButton?.addEventListener("click",()=>{page+=1;loadCatalog(true);});
document.querySelector("#menuToggle")?.addEventListener("click",()=>document.querySelector(".main-nav")?.classList.toggle("open"));
document.querySelectorAll(".main-nav a").forEach(link=>link.addEventListener("click",()=>document.querySelector(".main-nav")?.classList.remove("open")));
document.querySelectorAll(".main-nav a[data-mode]").forEach(link=>link.addEventListener("click",event=>{event.preventDefault();activeMode=link.dataset.mode;document.querySelectorAll(".main-nav a[data-mode]").forEach(item=>item.classList.toggle("active",item===link));searchInput.placeholder=activeMode==="tv"?"Search TV shows…":"Search movies by title or year…";query="";searchInput.value="";searchResults.innerHTML='<span class="search-hint">Start typing to explore the collection.</span>';if(activeMode==="tv"){loadTVCatalog();continueTVSync();}else loadShelves();}));

async function continueTVSync() {
  if (tvSyncRunning) return;
  tvSyncRunning = true;
  let batches=0;
  while(batches<60){
    try{
      const response=await fetch(API_BASE+"/api/tv/sync?limit=12");
      const payload=await response.json();
      if(response.status===429){await new Promise(resolve=>setTimeout(resolve,(Math.max(3,Number(payload.retry_after_seconds)||10)+1)*1000));continue;}
      if(!response.ok||!payload.ok){console.warn("Cinora TV sync stopped:",payload.error||response.status);break;}
      batches++;
      const pending=(payload.queue||[]).filter(x=>x.status==="pending").reduce((n,x)=>n+Number(x.count||0),0);
      const failed=(payload.queue||[]).filter(x=>x.status==="failed").reduce((n,x)=>n+Number(x.count||0),0);
      const count=Number(payload.totals?.series)||0;
      if(libraryCount&&activeMode==="tv")libraryCount.textContent=count.toLocaleString()+" TV shows · "+pending.toLocaleString()+" folders left";
      if(!pending){
        if(activeMode==="tv")await loadTVCatalog();
        console.info("Cinora TV directory sync complete:",payload.totals,"failed folders:",failed);
        break;
      }
      await new Promise(resolve=>setTimeout(resolve,11000));
    }catch(error){console.warn("Cinora TV sync paused:",error);break;}
  }
  tvSyncRunning = false;
}
async function continueDirectorySync() {
  if (movieSyncRunning) return;
  movieSyncRunning = true;
  let batches = 0;
  while (batches < 60) {
    try {
      const response = await fetch(API_BASE+"/api/catalog/sync?limit=12");
      const payload = await response.json();
      if (response.status === 429) {
        const wait = Math.max(3, Number(payload.retry_after_seconds) || 10);
        await new Promise(resolve => setTimeout(resolve, (wait + 1) * 1000));
        continue;
      }
      if (!response.ok || !payload.ok) {
        console.warn("Cinora directory sync stopped:", payload.error || response.status);
        break;
      }
      batches++;
      const pending = (payload.queue || []).filter(item => item.status === "pending").reduce((sum, item) => sum + Number(item.count || 0), 0);
      const failed = (payload.queue || []).filter(item => item.status === "failed").reduce((sum, item) => sum + Number(item.count || 0), 0);
      const count = Number(payload.totals?.movies) || 0;
      if (libraryCount && activeMode !== "tv") libraryCount.textContent = count.toLocaleString() + " movies · " + pending.toLocaleString() + " folders left";
      if (pending === 0) {
        console.info("Cinora directory sync complete:", payload.totals, "failed folders:", failed);
        if (activeMode === "movie" || activeMode === "home") await loadShelves();
        break;
      }
      await new Promise(resolve => setTimeout(resolve, 11000));
    } catch (error) {
      console.warn("Cinora directory sync paused:", error);
      break;
    }
  }
  movieSyncRunning = false;
}

const yearNode=document.querySelector("#year");
if(yearNode)yearNode.textContent=new Date().getFullYear();
loadShelves();
continueDirectorySync();
continueTVSync();
