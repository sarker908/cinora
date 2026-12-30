const DATA_BASE="https://pub-84b088de470c4dcb92d9283c1963e790.r2.dev";
const CTG_INDEX_URL=DATA_BASE+"/ctgfun-catalog.json";
const CTG_HOSTS=new Set(["dl.ctgfun.com","movie.ctgfun.com","data.ctgfun.com","ftp.ctgfun.com","media.ctgfun.com"]);
let ctgMoviesLoaded=false;
let ctgFullPromise=null;
const TMDB_IMAGE="https://image.tmdb.org/t/p/";
const TMDB_WORKER="https://old-frog-7abbcinehub-streamtape.niloy-sarker78.workers.dev";
const metadataPromises=new Map();
const MOVIE_META_CACHE_PREFIX="cinora:movie-meta:v2:";
let genreRefreshCount=0;
let activeGenreName=null;
// Separate lanes per section. A single shared FIFO let ~15k background movie
// lookups sit in front of every TV lookup, so TV genres never arrived.
const metadataQueues={movie:[],tv:[]};
let metadataActive=0;
let metadataObserver=null;
let mediaIndex=null,mediaMovies=[],mediaShows=[];
let homeMovieIndex=null,homeTVIndex=null,homeIndexesPromise=null;
function normalizedTitle(value){return String(value||"").normalize("NFKD").toLowerCase().replace(/(?<=\p{Script=Latin})[\u0300-\u036f]/gu,"").replace(/[^\p{L}\p{M}\p{N}]+/gu,"");}
function directMediaUrl(value,type){
  try{const u=new URL(value),validFile=/\.(mp4|mkv|m4v|webm|avi|mov|ts|mpg|mpeg)$/i.test(u.pathname);if(u.protocol!=="https:"||!validFile)return "";return CTG_HOSTS.has(u.hostname)?u.href:"";}catch{return "";}
}
async function ensureHomeIndexes(){
  if(homeMovieIndex&&homeTVIndex)return true;
  if(homeIndexesPromise)return homeIndexesPromise;
  homeIndexesPromise=(async()=>{
    let manifest=mediaIndex;
    if(!manifest){
      const response=await fetch(DATA_BASE+"/ctgfun-manifest.json",{cache:"no-store"});
      if(!response.ok)throw new Error("CTG Fun home manifest could not be loaded ("+response.status+").");
      manifest=await response.json();
    }
    if(manifest.schemaVersion!==2||!manifest.genreIndex||!manifest.tvHomeIndex)throw new Error("CTG Fun home indexes are not available yet. Please try again shortly.");
    const version=encodeURIComponent(manifest.updatedAt||"");
    const loadIndex=async(file,label)=>{
      const response=await fetch(DATA_BASE+"/"+encodeURIComponent(file)+"?v="+version);
      if(!response.ok)throw new Error("CTG Fun "+label+" failed ("+response.status+").");
      return response.json();
    };
    const [movies,shows]=await Promise.all([
      loadIndex(manifest.genreIndex,"movie home index"),
      loadIndex(manifest.tvHomeIndex,"TV home index")
    ]);
    if(!Array.isArray(movies.genres)||!Array.isArray(shows.genres)||!Array.isArray(shows.featured))throw new Error("CTG Fun home indexes have an unsupported format.");
    mediaIndex=manifest;homeMovieIndex=movies;homeTVIndex=shows;
    return true;
  })();
  try{return await homeIndexesPromise;}finally{homeIndexesPromise=null;}
}
async function loadCTGMovies(){
  if(ctgMoviesLoaded)return false;
  let manifest=mediaIndex;
  if(!manifest){
    const response=await fetch(DATA_BASE+"/ctgfun-manifest.json?v="+Date.now(),{cache:"no-store"});
    if(!response.ok)throw new Error("CTG Fun catalogue manifest could not be loaded ("+response.status+").");
    manifest=await response.json();
  }
  const tvFiles=Array.isArray(manifest.tvShowChunks)&&manifest.tvShowChunks.length?manifest.tvShowChunks:(manifest.tvShows?[manifest.tvShows]:[]);
  if(manifest.schemaVersion!==2||!manifest.chunks||!Array.isArray(manifest.chunks.movies)||!tvFiles.length||!manifest.showChunks)throw new Error("CTG Fun catalogue manifest has an unsupported format.");
  const version=encodeURIComponent(manifest.updatedAt||Date.now());
  const loadJSON=async(file,label)=>{const r=await fetch(DATA_BASE+"/"+encodeURIComponent(file)+"?v="+version);if(!r.ok)throw new Error("CTG Fun "+label+" failed ("+r.status+"): "+file);return r.json();};
  const [movieParts,tvParts]=await Promise.all([
    Promise.all(manifest.chunks.movies.map(file=>loadJSON(file,"movie chunk"))),
    Promise.all(tvFiles.map(file=>loadJSON(file,"TV show shard")))
  ]);
  const movieRows=movieParts.flat();
  const showRows=tvParts.flat();
  if(!Array.isArray(movieRows)||!Array.isArray(showRows)||(!movieRows.length&&!showRows.length))throw new Error("CTG Fun catalogue is empty or invalid.");
  const movieMap=new Map();
  for(const item of movieRows){
    const title=String(item.title||"").trim();if(!title)continue;
    const year=item.year||"",key=normalizedTitle(title)+"|"+String(year);
    if(!movieMap.has(key))movieMap.set(key,{id:"ctg-"+(item.id||key),title,year,addedAt:item.addedAt||"",tmdb:item.tmdb||null,source_count:0,sources:[]});
    const group=movieMap.get(key);
    if(!group.tmdb&&item.tmdb)group.tmdb=item.tmdb;
    if(!group.addedAt&&item.addedAt)group.addedAt=item.addedAt;
    if(item.directUrl&&!group.sources.some(source=>source.directUrl===item.directUrl)){
      group.sources.push({...item,id:"ctg-"+String(item.id||key)+"-"+group.sources.length,provider:"CTG Fun"});
    }
  }
  const previousMovieMetadata=new Map(mediaMovies.map(movie=>[String(movie.id),movie.tmdb]));

  mediaMovies=[...movieMap.values()].map(movie=>({
    ...movie,
    source_count:movie.sources.length,
    addedAt:movie.addedAt||"",
    tmdbBaked:Boolean(movie.tmdb),
    tmdb:movie.tmdb||(()=>{
      const cached=readMovieMetaCache(movie.id),previous=previousMovieMetadata.get(String(movie.id));
      return isTrustedMovieMetadata(movie,cached)?cached:isTrustedMovieMetadata(movie,previous)?previous:null;
    })(),
    ctgFun:true
  })).filter(movie=>movie.source_count>0).sort((a,b)=>(Date.parse(b.addedAt)||0)-(Date.parse(a.addedAt)||0));
  mediaShows=showRows.map(row=>({
    ...row,
    id:String(row.id),
    episodes:[],
    episodesLoaded:false,
    tmdb:row.tmdb||null,
    tmdbBaked:Boolean(row.tmdb),
    tmdbId:row.tmdbId||"",
    episodeChunks:manifest.showChunks[String(row.id)]||[],
    sourceDirectory:"CTG Fun"
  }));
  mediaIndex=manifest;
  ctgMoviesLoaded=true;
  return true;
}
async function ensureFullCatalogue(){
  if(ctgMoviesLoaded)return true;
  if(ctgFullPromise)return ctgFullPromise;
  ctgFullPromise=loadCTGMovies();
  try{return await ctgFullPromise;}finally{ctgFullPromise=null;}
}
const episodeChunkCache=new Map();
async function loadTVShowEpisodes(show){
  if(show.episodesLoaded)return show.episodes;if(show.episodesPromise)return show.episodesPromise;
  show.episodesPromise=(async()=>{const files=show.episodeChunks||[];if(!files.length)throw new Error("No episode chunks are listed for this TV show.");const version=encodeURIComponent(mediaIndex?.updatedAt||"");
    const parts=await Promise.all(files.map(async file=>{
      // A chunk file holds many shows (an object keyed by show id), so cache the whole chunk
      // and slice this show's rows out of it. Caching the slice made every other show in the
      // same chunk reuse the first show's episode list.
      let task=episodeChunkCache.get(file);
      if(!task){
        task=(async()=>{const r=await fetch(DATA_BASE+"/"+encodeURIComponent(file)+"?v="+version);if(!r.ok)throw new Error("Episode data failed ("+r.status+"): "+file);const payload=await r.json();if(!payload||typeof payload!=="object"||Array.isArray(payload))throw new Error("Invalid episode chunk: "+file);return payload;})();
        episodeChunkCache.set(file,task);
        // A parsed chunk can be large, so keep only the few most recently opened ones.
        while(episodeChunkCache.size>6)episodeChunkCache.delete(episodeChunkCache.keys().next().value);
      }
      let payload;try{payload=await task;}catch(error){episodeChunkCache.delete(file);throw error;}
      const rows=payload[String(show.id)];if(!Array.isArray(rows))throw new Error("Invalid episode chunk: "+file);return rows;}));
    show.episodes=parts.flat().sort((a,b)=>Number(a.seasonNumber)-Number(b.seasonNumber)||Number(a.episodeNumber)-Number(b.episodeNumber));show.episodesLoaded=true;return show.episodes;})();
  try{return await show.episodesPromise;}finally{show.episodesPromise=null;}
}
const movieGrid = document.querySelector("#movieGrid");
const libraryCount = document.querySelector("#libraryCount");
const loadMoreButton = document.querySelector("#loadMore");
const searchPanel = document.querySelector("#searchPanel");
const searchInput = document.querySelector("#searchInput");
const searchResults = document.querySelector("#searchResults");
const detailsModal = document.querySelector("#detailsModal");
const sponsorGate = document.querySelector("#sponsorGate");
const sponsorContinue = document.querySelector("#sponsorContinue");
const sponsorWatchAd = document.querySelector("#sponsorWatchAd");
const sponsorCountdown = document.querySelector("#sponsorCountdown");
const SPONSOR_GATE_KEY = "cinemate:sponsor-gate-dismissed-at";
const SPONSOR_GATE_INTERVAL = 24 * 60 * 60 * 1000;
let pendingMediaOpen = null;

function sponsorGateIsCoolingDown(){
  try{
    const dismissedAt=Number(localStorage.getItem(SPONSOR_GATE_KEY)||0);
    return dismissedAt>0 && Date.now()-dismissedAt<SPONSOR_GATE_INTERVAL;
  }catch{return false;}
}
function updateSponsorCountdown(){
  if(!sponsorCountdown)return;
  let dismissedAt=0;
  try{dismissedAt=Number(localStorage.getItem(SPONSOR_GATE_KEY)||0);}catch{}
  const remaining=dismissedAt+SPONSOR_GATE_INTERVAL-Date.now();
  if(!dismissedAt||remaining<=0){sponsorCountdown.hidden=true;return;}
  const totalMinutes=Math.ceil(remaining/60000);
  const hours=Math.floor(totalMinutes/60);
  const minutes=totalMinutes%60;
  sponsorCountdown.textContent="Next sponsor prompt in "+hours+"h "+minutes+"m";
  sponsorCountdown.hidden=false;
}
function requestMediaOpen(openMedia){
  if(!sponsorGate || sponsorGateIsCoolingDown()){
    openMedia();
    return;
  }
  pendingMediaOpen=openMedia;
  sponsorGate.hidden=false;
  document.body.classList.add("sponsor-gate-open");
  sponsorContinue?.focus();
}
function acceptSponsorGate(){
  if(!pendingMediaOpen)return;
  const openMedia=pendingMediaOpen;
  pendingMediaOpen=null;
  try{localStorage.setItem(SPONSOR_GATE_KEY,String(Date.now()));}catch{}
  if(sponsorGate)sponsorGate.hidden=true;
  document.body.classList.remove("sponsor-gate-open");
  openMedia();
}
sponsorContinue?.addEventListener("click",acceptSponsorGate);
sponsorWatchAd?.addEventListener("click",()=>{
  window.open("https://directyp.org/4/4539fba7738e88c676766306539660d5","_blank","noopener,noreferrer");
  acceptSponsorGate();
});
window.setInterval(updateSponsorCountdown,30000);
sponsorGate?.addEventListener("click",event=>{
  if(event.target===sponsorGate){
    event.preventDefault();
    event.stopPropagation();
  }
});
document.addEventListener("keydown",event=>{
  if(sponsorGate&&!sponsorGate.hidden&&event.key==="Escape"){
    event.preventDefault();
    event.stopImmediatePropagation();
  }
},true);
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
const CINORA_BASE = window.location.hostname === "sarker908.github.io" ? "/cinora/" : "/";
let restoringRoute = false;
function routePath(){return window.location.pathname.replace(/\/+$/,"")||CINORA_BASE.slice(0,-1);}
function routeUrl(){return activeMode==="tv"?CINORA_BASE+"tvshows/":activeMode==="movie"?CINORA_BASE+"movie/":CINORA_BASE+"home/";}
function writeRoute(path,{replace=false}={}){const target=path.startsWith(CINORA_BASE)?path:CINORA_BASE;if(window.location.pathname!==target)window.history[replace?"replaceState":"pushState"]({cinora:true},"",target);}
function updateActiveNavigation(){document.querySelectorAll(".main-nav a[data-mode]").forEach(link=>link.classList.toggle("active",link.dataset.mode===activeMode));if(searchInput)searchInput.placeholder="Search movies and TV shows…";}
function setSectionRoute(mode,{replace=false}={}){activeMode=mode==="tv"?"tv":mode==="movie"?"movie":"home";writeRoute(routeUrl(),{replace});updateActiveNavigation();}
async function restoreRoute(){
  const path=routePath(),base=CINORA_BASE.slice(0,-1);
  if(path===base||path===CINORA_BASE){activeMode="home";writeRoute(CINORA_BASE+"home/",{replace:true});}
  else if(path.startsWith(CINORA_BASE+"tvshows/"))activeMode="tv";
  else if(path.startsWith(CINORA_BASE+"movie/"))activeMode="movie";
  else activeMode="home";
  updateActiveNavigation();
  if(activeMode==="tv")loadTVCatalog();else loadShelves();
  const parts=path.replace(base,"").split("/").filter(Boolean);
  if(parts.length<2||!/^\d+$/.test(parts[1]))return;
  const type=parts[0],id=parts[1],details=await fetchTMDBDetails({id},type==="tv"?"tv":"movie");
  if(!details)return;
  await ensureFullCatalogue();
  if(type==="movie"){
    const title=normalizedTitle(details.title||details.original_title),year=String(details.release_date||"").slice(0,4);
    let item=mediaMovies.find(m=>String(m.tmdb?.id)===id);
    if(!item)item=mediaMovies.find(m=>normalizedTitle(m.title)===title&&(!year||!m.year||Math.abs(Number(m.year)-Number(year))<=1));
    if(item)requestMediaOpen(()=>openDetails(item.id));
  }else if(type==="tv"){
    const title=normalizedTitle(details.name||details.original_name),year=String(details.first_air_date||"").slice(0,4);
    let item=mediaShows.find(s=>String(s.tmdb?.id||s.tmdbId)===id);
    if(!item)item=mediaShows.find(s=>normalizedTitle(s.title)===title&&(!year||!s.year||Math.abs(Number(s.year)-Number(year))<=1));
    if(item)requestMediaOpen(()=>openTVDetails(item.id));
  }
}
window.addEventListener("popstate",()=>{restoringRoute=true;closePlayer();closeDetails();closeGenreModal();restoringRoute=false;restoreRoute();});

async function fetchTMDBDetails(tmdb,type){if(!tmdb?.id)return null;try{const r=await fetch(TMDB_WORKER+"/api/tmdb/details?media_type="+type+"&id="+encodeURIComponent(tmdb.id),{headers:{Accept:"application/json"}});if(!r.ok)throw new Error("TMDB details "+r.status);return (await r.json())?.details||null;}catch(e){console.warn("Cinemate details lookup failed:",e);return null;}}
function detailFact(label,value){return value===null||value===undefined||value===""?"":'<div class="detail-fact"><span>'+escapeHtml(label)+'</span><strong>'+escapeHtml(String(value))+'</strong></div>';}
function detailGenres(tmdb,type){const src=Array.isArray(tmdb?.genres)?tmdb.genres:[],fallback=Array.isArray(tmdb?.genre_ids)?tmdb.genre_ids.map(id=>({name:(type==="tv"?TV_GENRES[id]:MOVIE_GENRES[id])||""})):[],names=(src.length?src:fallback).map(g=>g.name).filter(Boolean);return names.length?'<div class="details-genres">'+[...new Set(names)].map(g=>'<span>'+escapeHtml(g)+'</span>').join("")+'</div>':"";}
function detailCastMarkup(details,type){const cast=(type==="tv"?(details?.aggregate_credits?.cast||details?.credits?.cast||[]):(details?.credits?.cast||[])).slice(0,12);if(!cast.length)return "";return '<div class="details-block"><h3>Cast</h3><div class="cast-row">'+cast.map(p=>'<div class="cast-person">'+(p.profile_path?'<img src="'+TMDB_IMAGE+'w185'+escapeHtml(p.profile_path)+'" alt="'+escapeHtml(p.name||"Cast member")+'" loading="lazy">':'<div class="cast-placeholder">'+escapeHtml((p.name||"?").slice(0,1))+'</div>')+'<strong>'+escapeHtml(p.name||"Unknown")+'</strong><span>'+escapeHtml(p.character||p.roles?.[0]?.character||"")+'</span></div>').join("")+'</div></div>';}
function detailFactsMarkup(d,type,show){const runtime=type==="tv"?(d.episode_run_time?.[0]?d.episode_run_time[0]+" min / episode":""):(d.runtime?d.runtime+" min":""),people=type==="tv"?(d.created_by||[]).map(p=>p.name).join(", "):(d.credits?.crew||[]).filter(p=>p.job==="Director").map(p=>p.name).slice(0,3).join(", "),countries=(d.production_countries||[]).map(p=>p.name).join(", "),companies=(d.production_companies||[]).map(p=>p.name).slice(0,3).join(", "),facts=type==="tv"?[detailFact("Seasons",d.number_of_seasons),detailFact("Episodes",d.number_of_episodes??show?.episodes?.length),detailFact("First aired",d.first_air_date),detailFact("Last aired",d.last_air_date),detailFact("Episode length",runtime),detailFact("Status",d.status),detailFact("Created by",people),detailFact("Network",(d.networks||[]).map(n=>n.name).join(", ")||(show?.tmdb?.networks||[]).map(n=>n.name).join(", ")),detailFact("Language",d.original_language?.toUpperCase()),detailFact("Country",countries),detailFact("Production",companies)]:[detailFact("Release date",d.release_date),detailFact("Runtime",runtime),detailFact("Director",people),detailFact("Status",d.status),detailFact("Language",d.original_language?.toUpperCase()),detailFact("Country",countries),detailFact("Production",companies),detailFact("Budget",d.budget?new Intl.NumberFormat("en-US",{style:"currency",currency:"USD",maximumFractionDigits:0}).format(d.budget):""),detailFact("Revenue",d.revenue?new Intl.NumberFormat("en-US",{style:"currency",currency:"USD",maximumFractionDigits:0}).format(d.revenue):"")];return '<div class="details-facts">'+facts.join("")+'</div>';}

function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
}
function movieName(movie) { return movie.tmdb?.title || movie.title || "Untitled"; }
function movieYear(movie) { return movie.tmdb?.release_date?.slice(0,4) || movie.year || ""; }
function posterUrl(movie) { return movie.tmdb?.poster_path ? TMDB_IMAGE + "w500" + movie.tmdb.poster_path : ""; }

function refreshMovieCard(movie) {
  const tmdb=movie.tmdb;
  if(!tmdb)return;
  document.querySelectorAll('[data-movie-id]').forEach(card=>{
    if(String(card.dataset.movieId)!==String(movie.id))return;
    const title=card.querySelector('.card-title');
    const meta=card.querySelector('.card-sub > span:first-child');
    const rating=card.querySelector('.card-rating');
    if(title)title.textContent=movieName(movie);
    if(meta)meta.textContent=movieYear(movie);
    if(rating&&tmdb.vote_average)rating.textContent='★ '+Number(tmdb.vote_average).toFixed(1);
    const wrap=card.querySelector('.poster-wrap');
    const url=posterUrl(movie);
    if(wrap&&url&&!wrap.querySelector('img')){
      const img=document.createElement('img');img.src=url;img.alt=movieName(movie)+' poster';img.loading='lazy';
      img.onerror=()=>img.remove();wrap.insertBefore(img,wrap.firstChild);wrap.querySelector('.poster-fallback')?.remove();
    }
  });
}
function runMetadataQueue() {
  while(metadataActive<3){
    // Serve the section being viewed first; the other lane only gets free slots.
    const lanes=activeMode==="tv"?[metadataQueues.tv,metadataQueues.movie]:[metadataQueues.movie,metadataQueues.tv];
    const lane=lanes.find(items=>items.length);if(!lane)break;
    const job=lane.shift();metadataActive++;
    job().finally(()=>{metadataActive--;runMetadataQueue();});
  }
}
function readMovieMetaCache(id){try{const raw=localStorage.getItem(MOVIE_META_CACHE_PREFIX+String(id));return raw?JSON.parse(raw):null;}catch{return null;}}
function isTrustedMovieMetadata(movie,tmdb){if(!tmdb)return false;const source=normalizedTitle(movie.title),matched=[tmdb.title,tmdb.original_title].map(normalizedTitle).filter(Boolean);if(!source||!matched.includes(source))return false;const sourceYear=Number(movie.year),releaseYear=Number(String(tmdb.release_date||"").slice(0,4));if(sourceYear&&releaseYear&&Math.abs(sourceYear-releaseYear)>1)return false;return true;}
function writeMovieMetaCache(id,tmdb){if(!tmdb)return;try{const ids=Array.isArray(tmdb.genre_ids)?tmdb.genre_ids:Array.isArray(tmdb.genres)?tmdb.genres.map(g=>g.id):[];const genres=Array.isArray(tmdb.genres)&&tmdb.genres.length?tmdb.genres.map(g=>({id:g.id,name:g.name})):ids.map(id=>({id,name:MOVIE_GENRES[Number(id)]})).filter(g=>g.name);const compact={id:tmdb.id||0,title:tmdb.title||"",original_title:tmdb.original_title||"",release_date:tmdb.release_date||"",poster_path:tmdb.poster_path||null,backdrop_path:tmdb.backdrop_path||null,vote_average:tmdb.vote_average||0,overview:tmdb.overview||"",genre_ids:ids,genres};localStorage.setItem(MOVIE_META_CACHE_PREFIX+String(id),JSON.stringify(compact));}catch(error){console.warn("Movie metadata cache is full:",error);}}
async function ensureMovieMetadata(movie) {
  if(movie.tmdb&&(movie.tmdbBaked||isTrustedMovieMetadata(movie,movie.tmdb)))return movie.tmdb;
  movie.tmdb=null;
  const cached=readMovieMetaCache(movie.id);if(cached&&isTrustedMovieMetadata(movie,cached)){movie.tmdb=cached;refreshMovieCard(movie);return cached;}
  const key=String(movie.id);
  if(metadataPromises.has(key))return metadataPromises.get(key);
  const task=new Promise(resolve=>{
    metadataQueues.movie.push(async()=>{
      try{
        const params=new URLSearchParams({media_type:'movie',title:movie.title||'',year:String(movie.year||'')});
        const response=await fetch(TMDB_WORKER+'/api/tmdb/match?'+params.toString(),{headers:{Accept:'application/json'}});
        if(!response.ok)throw new Error('TMDB metadata request failed ('+response.status+').');
        const data=await response.json();const candidate=data?.tmdb||null;movie.tmdb=isTrustedMovieMetadata(movie,candidate)?candidate:null;
        if(candidate&&!movie.tmdb)console.warn("Rejected mismatched TMDB result:",movie.title,candidate.title,candidate.original_title,candidate.release_date);
        if(movie.tmdb){writeMovieMetaCache(movie.id,movie.tmdb);refreshMovieCard(movie);const currentMovie=mediaMovies.find(item=>String(item.id)===key);if(currentMovie&&currentMovie!==movie){currentMovie.tmdb=movie.tmdb;refreshMovieCard(currentMovie);}genreRefreshCount++;}
        resolve(movie.tmdb);
      }catch(error){console.warn('Cinemate metadata lookup failed:',movie.title,error);resolve(null);}
    });
    runMetadataQueue();
  });
  metadataPromises.set(key,task);return task;
}
function observeMovieCards(root=document) {
  if(!('IntersectionObserver' in window))return;
  if(!metadataObserver)metadataObserver=new IntersectionObserver(entries=>{
    for(const entry of entries){if(!entry.isIntersecting)continue;metadataObserver.unobserve(entry.target);
      const movie=mediaMovies.find(item=>String(item.id)===String(entry.target.dataset.movieId));if(movie)ensureMovieMetadata(movie);
    }
  },{rootMargin:'500px'});
  root.querySelectorAll('.movie-card[data-movie-id]').forEach(card=>metadataObserver.observe(card));
}
function movieCardMarkup(movie) {
  const poster = posterUrl(movie), title = movieName(movie), year = movieYear(movie);
  const rating = movie.tmdb?.vote_average ? '★ ' + Number(movie.tmdb.vote_average).toFixed(1) : (movie.source_count || 0) + ' sources';
  return `<a class="movie-card" href="${movie.tmdb?.id?"/movie/"+encodeURIComponent(movie.tmdb.id)+"/":"/movie/"}" data-movie-id="${escapeHtml(movie.id)}" tabindex="0" aria-label="View details for ${escapeHtml(title)}"><div class="poster-wrap">${poster ? `<img src="${escapeHtml(poster)}" alt="${escapeHtml(title)} poster" loading="lazy">` : '<div class="poster-fallback">CINEMATE</div>'}<span class="card-type">MOVIE</span><div class="poster-overlay"><span class="quick-view">＋ More info</span></div></div><div class="card-info"><h3 class="card-title">${escapeHtml(title)}</h3><div class="card-sub"><span>${escapeHtml(year)}</span><span class="card-rating">${escapeHtml(rating)}</span></div></div></a>`;
}
const tvMetadataPromises=new Map();
const TV_META_CACHE_PREFIX="cinora:tv-meta:v2:";
// v1 entries stored the full TMDB details payload (credits, recommendations) and
// filled the localStorage quota. Drop them so compact v2 entries can be cached.
try{Object.keys(localStorage).filter(key=>key.startsWith("cinora:tv-meta:v1:")).forEach(key=>localStorage.removeItem(key));}catch{}
let tvMetadataObserver=null;
function readTVMetaCache(id){try{const raw=localStorage.getItem(TV_META_CACHE_PREFIX+String(id));return raw?JSON.parse(raw):null;}catch{return null;}}
function writeTVMetaCache(id,tmdb){if(!tmdb)return;try{localStorage.setItem(TV_META_CACHE_PREFIX+String(id),JSON.stringify(tmdb));}catch(error){console.warn("TV metadata cache is full:",error);}}
// Keep only the fields the TV UI reads. The details endpoint returns credits,
// aggregate credits and recommendations, which are far too large to hold for
// every show in memory or localStorage. Full details are fetched on demand when
// a series modal opens.
function compactTVMetadata(tmdb){
  if(!tmdb)return null;
  const ids=Array.isArray(tmdb.genre_ids)?tmdb.genre_ids:Array.isArray(tmdb.genres)?tmdb.genres.map(g=>g?.id).filter(Boolean):[];
  const genres=Array.isArray(tmdb.genres)&&tmdb.genres.length?tmdb.genres.map(g=>({id:g.id,name:g.name})):ids.map(id=>({id,name:TV_GENRES[Number(id)]})).filter(g=>g.name);
  return {
    id:tmdb.id||0,
    name:tmdb.name||"",title:tmdb.title||"",
    original_name:tmdb.original_name||"",original_title:tmdb.original_title||"",
    first_air_date:tmdb.first_air_date||"",release_date:tmdb.release_date||"",
    poster_path:tmdb.poster_path||null,backdrop_path:tmdb.backdrop_path||null,
    vote_average:tmdb.vote_average||0,overview:tmdb.overview||"",
    genre_ids:ids,genres,
    networks:Array.isArray(tmdb.networks)?tmdb.networks.map(n=>({id:n.id,name:n.name})).filter(n=>n.name):[]
  };
}

const TV_OTT_CACHE_PREFIX="cinora:tv-ott:v1:";
const tvOttPromises=new Map();
let tvShelfRefreshTimer=null;
function scheduleTVShelvesRefresh(){
  if(activeMode!=="tv"||query||tvShelfRefreshTimer!==null)return;
  // Shelves are patched in place and unchanged shelves are never recreated, so
  // refreshing while the pointer is over the page no longer flickers cards.
  // Waiting on :hover froze the page on desktop, because the pointer is almost
  // always over the shelves. Only wait while a details layer is open.
  tvShelfRefreshTimer=setTimeout(()=>{
    tvShelfRefreshTimer=null;
    if(activeMode!=="tv"||query)return;
    if(detailsModal&&!detailsModal.hidden){
      scheduleTVShelvesRefresh();
      return;
    }
    renderTVShelves();
  },400);
}
function readTVOTTCached(id){try{const value=JSON.parse(localStorage.getItem(TV_OTT_CACHE_PREFIX+String(id))||"null");return value&&value.expiresAt>Date.now()?value.data:null;}catch{return null;}}
function writeTVOTTCached(id,data){try{localStorage.setItem(TV_OTT_CACHE_PREFIX+String(id),JSON.stringify({data,expiresAt:Date.now()+6*60*60*1000}));}catch{}}
const tvOttRetryAfter=new Map();
async function ensureTVOTT(show){
  const id=show.tmdb?.id;if(!id){show.tvOttLookupDone=true;scheduleTVShelvesRefresh();return null;}
  if(show.ott?.providers?.length){show.tvOttLookupDone=true;return show.ott;}
  const key=String(id);
  const cached=readTVOTTCached(id);if(cached){show.ott=cached;show.tvOttLookupDone=true;scheduleTVShelvesRefresh();return cached;}
  if(tvOttPromises.has(key)){
    const shared=await tvOttPromises.get(key);
    show.ott=shared||null;show.tvOttLookupDone=true;scheduleTVShelvesRefresh();return shared;
  }
  if((tvOttRetryAfter.get(key)||0)>Date.now()){show.tvOttLookupDone=true;return null;}
  const task=(async()=>{try{
    const response=await fetch(TMDB_WORKER+"/api/tmdb/ott?media_type=tv&id="+encodeURIComponent(id),{headers:{Accept:"application/json"}});
    if(!response.ok)throw new Error("TV streaming lookup failed ("+response.status+").");
    const data=await response.json(),ott=data?.ott||null;
    if(ott)writeTVOTTCached(id,ott);
    else tvOttRetryAfter.set(key,Date.now()+60*1000);
    return ott;
  }catch(error){
    tvOttRetryAfter.set(key,Date.now()+60*1000);
    console.warn("Cinemate TV streaming lookup failed:",show.title,error);return null;
  }finally{
    tvOttPromises.delete(key);
  }})();
  tvOttPromises.set(key,task);
  const ott=await task;show.ott=ott||null;show.tvOttLookupDone=true;scheduleTVShelvesRefresh();return ott;
}
function tvPosterUrl(show){return show.tmdb?.poster_path?TMDB_IMAGE+"w500"+show.tmdb.poster_path:"";}
function refreshTVCard(show){
  const url=tvPosterUrl(show);if(!url)return;
  document.querySelectorAll("[data-tv-id]").forEach(card=>{
    if(String(card.dataset.tvId)!==String(show.id))return;
    const wrap=card.querySelector(".poster-wrap");
    if(wrap&&!wrap.querySelector("img")){
      const img=document.createElement("img");img.src=url;img.alt=(show.tmdb?.name||show.title)+" poster";img.loading="lazy";
      img.onerror=()=>{img.remove();if(!wrap.querySelector(".poster-fallback")){const fallback=document.createElement("div");fallback.className="poster-fallback";fallback.textContent="CINEMATE";wrap.insertBefore(fallback,wrap.firstChild);}};wrap.insertBefore(img,wrap.firstChild);wrap.querySelector(".poster-fallback")?.remove();
    }
    const resolvedTitle=show.tmdb?.name||show.tmdb?.title;
    const resolvedDate=show.tmdb?.first_air_date||show.tmdb?.release_date;
    const title=card.querySelector(".card-title");if(title&&resolvedTitle)title.textContent=resolvedTitle;
    const meta=card.querySelector(".card-sub > span:first-child");if(meta&&resolvedDate)meta.textContent=resolvedDate.slice(0,4);
  });
}
function isTrustedTVMetadata(show,tmdb){
  if(!tmdb)return false;
  // A matching TMDB ID from the source folder is stronger than title text.
  if(show.tmdbId&&tmdb.id&&String(show.tmdbId)===String(tmdb.id))return true;
  const source=normalizedTitle(show.title),names=[tmdb.name,tmdb.original_name,tmdb.title,tmdb.original_title].map(normalizedTitle).filter(Boolean);
  if(!source||!names.includes(source))return false;
  const sourceYear=Number(show.year),releaseYear=Number(String(tmdb.first_air_date||tmdb.release_date||"").slice(0,4));
  return !(sourceYear&&releaseYear&&Math.abs(sourceYear-releaseYear)>1);
}
function ensureTVMetadata(show){
  // Already-rendered metadata must not schedule another full shelf render.
  if(show.tmdb&&(show.tmdbBaked||isTrustedTVMetadata(show,show.tmdb))){refreshTVCard(show);return Promise.resolve(show.tmdb);}
  const cached=readTVMetaCache(show.id);
  if(cached&&isTrustedTVMetadata(show,cached)){show.tmdb=cached;refreshTVCard(show);if(activeMode==="tv"&&!query)scheduleTVShelvesRefresh();return Promise.resolve(cached);}
  const key=String(show.id);if(tvMetadataPromises.has(key))return tvMetadataPromises.get(key);
  const task=new Promise(resolve=>{
    metadataQueues.tv.push(async()=>{
      try{
        let candidate=null;
        // CTG Fun folders may carry the exact TMDB ID. Prefer that stable
        // identifier over title matching, which can fail on punctuation or aliases.
        if(show.tmdbId){
          const detailResponse=await fetch(TMDB_WORKER+"/api/tmdb/details?media_type=tv&id="+encodeURIComponent(show.tmdbId),{headers:{Accept:"application/json"}});
          if(detailResponse.ok)candidate=(await detailResponse.json())?.details||null;
        }
        if(!candidate){
          const params=new URLSearchParams({media_type:"tv",title:show.title||"",year:String(show.year||"")});
          const response=await fetch(TMDB_WORKER+"/api/tmdb/match?"+params.toString(),{headers:{Accept:"application/json"}});
          if(!response.ok)throw new Error("TV metadata request failed ("+response.status+").");
          candidate=(await response.json())?.tmdb||null;
        }
        show.tmdb=isTrustedTVMetadata(show,candidate)?compactTVMetadata(candidate):null;
        if(show.tmdb){
          writeTVMetaCache(show.id,show.tmdb);
          refreshTVCard(show);
          if(activeMode==="tv"&&!query)scheduleTVShelvesRefresh();
        }
        resolve(show.tmdb);
      }catch(error){console.warn("Cinemate TV metadata lookup failed:",show.title,error);resolve(null);}
    });
    runMetadataQueue();
  });
  tvMetadataPromises.set(key,task);task.finally(()=>tvMetadataPromises.delete(key));return task;
}
function observeTVPosters(root=document){
  if(!("IntersectionObserver" in window)){root.querySelectorAll(".movie-card[data-tv-id]").forEach(card=>{const show=mediaShows.find(x=>String(x.id)===String(card.dataset.tvId));if(show)ensureTVMetadata(show);});return;}
  if(!tvMetadataObserver)tvMetadataObserver=new IntersectionObserver(entries=>{
    for(const entry of entries){if(!entry.isIntersecting)continue;tvMetadataObserver.unobserve(entry.target);
      const show=mediaShows.find(x=>String(x.id)===String(entry.target.dataset.tvId));if(show)ensureTVMetadata(show);
    }
  },{rootMargin:"650px"});
  root.querySelectorAll(".movie-card[data-tv-id]").forEach(card=>tvMetadataObserver.observe(card));
}
function tvCardMarkup(show) {
  const title=show.tmdb?.name||show.tmdb?.title||show.title||"Untitled series",year=(show.tmdb?.first_air_date||show.tmdb?.release_date||"").slice(0,4)||show.year||"",poster=tvPosterUrl(show);
  return '<a class="movie-card" href="'+(show.tmdb?.id?"/tvshows/"+encodeURIComponent(show.tmdb.id)+"/":"/tvshows/")+'" data-tv-id="'+escapeHtml(show.id)+'" tabindex="0" aria-label="View details for '+escapeHtml(title)+'"><div class="poster-wrap">'+(poster?'<img src="'+escapeHtml(poster)+'" alt="'+escapeHtml(title)+' poster" loading="lazy">':'<div class="poster-fallback">CINEMATE</div>')+'<span class="card-type">TV SERIES</span><div class="poster-overlay"><span class="quick-view">＋ More info</span></div></div><div class="card-info"><h3 class="card-title">'+escapeHtml(title)+'</h3><div class="card-sub"><span>'+escapeHtml(year)+'</span><span class="card-rating">'+(show.episodeCount||0)+' episodes</span></div></div></a>';
}
function tvReleaseDate(show){return show.tmdb?.first_air_date||show.tmdb?.release_date||(show.year&&String(show.year).match(/^\d{4}$/)?String(show.year)+"-01-01":"");}
const FEATURED_TV_BY_PLATFORM={
  "Netflix":["Dark","Stranger Things","The Witcher","Money Heist","Squid Game","Black Mirror","Narcos","Ozark","The Crown","Peaky Blinders","Mindhunter","The Queen's Gambit","Alice in Borderland","Wednesday","One Piece","The Sandman","The Umbrella Academy","The Haunting of Hill House","The Glory","The Night Agent"],
  "Prime Video":["The Boys","The Family Man","Panchayat","Reacher","The Expanse","Invincible","Fleabag","The Marvelous Mrs. Maisel","Fallout","Good Omens"],
  "Max / HBO":["Game of Thrones","The Last of Us","Succession","The Sopranos","The Wire","Chernobyl","House of the Dragon","The Penguin","True Detective","Band of Brothers"],
  "Disney+":["The Mandalorian","Loki","WandaVision","Moon Knight","Andor"],
  "Apple TV+":["Severance","Ted Lasso","Silo","Slow Horses","For All Mankind"]
};
function featuredTVGroups(){
  return Object.entries(FEATURED_TV_BY_PLATFORM).map(([platform,titles])=>({
    platform,
    shows:titles.map(title=>mediaShows.find(show=>normalizedTitle(show.title)===normalizedTitle(title))).filter(Boolean)
  })).filter(group=>group.shows.length);
}
function featuredTVShows(platform){
  return featuredTVGroups().find(group=>group.platform===platform)?.shows||[];
}
function sortTVOTTFirst(shows){
  const featuredIds=new Set(featuredTVGroups().flatMap(group=>group.shows.map(show=>String(show.id))));
  return shows.sort((a,b)=>{
    const priority=Number(featuredIds.has(String(b.id)))-Number(featuredIds.has(String(a.id)));
    if(priority)return priority;
    return (Date.parse(b.addedAt||"")||0)-(Date.parse(a.addedAt||"")||0)||(Date.parse(tvReleaseDate(b))||0)-(Date.parse(tvReleaseDate(a))||0)||a.title.localeCompare(b.title,undefined,{sensitivity:"base"});
  });
}
const TV_GENRES={10759:"Action & Adventure",16:"Animation",35:"Comedy",80:"Crime",99:"Documentary",18:"Drama",10751:"Family",10762:"Kids",9648:"Mystery",10763:"News",10764:"Reality",10765:"Sci-Fi & Fantasy",10766:"Soap",10767:"Talk",10768:"War & Politics",37:"Western"};
let activeTVGenreName=null,activeTVPlatformName=null;
function isOtherOnlyTVShow(show){
  return show?.excludeFromGenres===true||/^TV-Series\/Pakistani-TV-Series(?:\/|$)/i.test(String(show?.sourceDirectory||"").replace(/\\/g,"/"));
}
function tvGenreNames(show){
  if(isOtherOnlyTVShow(show))return [];
  const tmdb=show.tmdb;if(!tmdb)return [];
  const names=Array.isArray(tmdb.genres)?tmdb.genres.map(g=>typeof g==="string"?g:g?.name).filter(Boolean):[];
  const ids=Array.isArray(tmdb.genre_ids)?tmdb.genre_ids:Array.isArray(tmdb.genres)?tmdb.genres.map(g=>g?.id).filter(Boolean):[];
  return [...new Set([...names,...ids.map(id=>TV_GENRES[Number(id)]).filter(Boolean)])];
}
async function openTVPlatformModal(platform){
  activeTVPlatformName=platform;activeTVGenreName=null;activeGenreType="tv";
  const modal=document.querySelector("#genreModal"),title=document.querySelector("#genreModalTitle"),count=document.querySelector("#genreModalCount"),grid=document.querySelector("#genreModalGrid");
  if(!modal||!grid)return;
  title.textContent=platform;count.textContent="Loading catalogue…";grid.innerHTML='<p class="empty-state">Loading the full catalogue…</p>';
  modal.hidden=false;document.body.classList.add("genre-open");
  try{await ensureFullCatalogue();activeGenreItems=featuredTVShows(platform);count.textContent=activeGenreItems.length.toLocaleString()+" featured series";renderGenreModalBatch(true);}
  catch(error){grid.innerHTML='<p class="empty-state">'+escapeHtml(catalogueErrorMessage(error))+'</p>';}
}
async function openTVGenreModal(name){
  activeTVGenreName=name;activeTVPlatformName=null;activeGenreType="tv";
  const modal=document.querySelector("#genreModal"),title=document.querySelector("#genreModalTitle"),count=document.querySelector("#genreModalCount"),grid=document.querySelector("#genreModalGrid");
  if(!modal||!grid)return;
  title.textContent=name;count.textContent="Loading catalogue…";grid.innerHTML='<p class="empty-state">Loading the full catalogue…</p>';
  modal.hidden=false;document.body.classList.add("genre-open");
  try{
    await ensureFullCatalogue();
    const pool=name==="Recently Added"?mediaShows.filter(show=>Date.parse(show.addedAt||"")):(name==="Other Shows"||name==="All Shows"||name==="Genre Pending")?mediaShows.filter(show=>name==="All Shows"||isOtherOnlyTVShow(show)||!tvGenreNames(show).length):mediaShows.filter(show=>!isOtherOnlyTVShow(show)&&tvGenreNames(show).includes(name));
    activeGenreItems=sortTVOTTFirst(pool.slice());
    count.textContent=activeGenreItems.length.toLocaleString()+" TV shows";renderGenreModalBatch(true);
  }catch(error){grid.innerHTML='<p class="empty-state">'+escapeHtml(catalogueErrorMessage(error))+'</p>';}
}
function tvShelfMarkup(name,shows,extraClass,platformShelf=false,totalCount=shows.length){
  const seeAllAttribute=platformShelf?'data-tv-platform-name':'data-tv-genre-name';
  return '<section class="movie-shelf tv-genre-shelf'+(extraClass?' '+extraClass:'')+'"><div class="shelf-heading"><h3>'+escapeHtml(name)+'</h3><div class="shelf-actions"><span>'+Number(totalCount||0).toLocaleString()+' titles</span><button class="shelf-see-all" type="button" '+seeAllAttribute+'="'+escapeHtml(name)+'">See all</button></div></div><div class="shelf-track">'+shows.slice(0,10).map(tvCardMarkup).join("")+'</div></section>';
}
const tvShelfMarkupCache=new WeakMap();
function patchShelves(container,sections){
  // Replace only shelves whose markup changed, so cards under the pointer are not recreated on every refresh.
  const wanted=sections.filter(section=>section.html);
  if(!wanted.length){container.innerHTML='<p class="empty-state">No TV shows are available in the index yet.</p>';return;}
  const existing=new Map();
  for(const child of [...container.children]){if(child.dataset&&child.dataset.shelfKey)existing.set(child.dataset.shelfKey,child);else child.remove();}
  let previous=null;
  for(const {key,html} of wanted){
    let element=existing.get(key);existing.delete(key);
    if(!element||tvShelfMarkupCache.get(element)!==html){
      const holder=document.createElement("div");holder.innerHTML=html;
      const next=holder.firstElementChild;next.dataset.shelfKey=key;tvShelfMarkupCache.set(next,html);
      if(element)element.replaceWith(next);
      element=next;
    }
    const place=previous?previous.nextSibling:container.firstChild;
    if(element!==place)container.insertBefore(element,place);
    previous=element;
  }
  existing.forEach(element=>element.remove());
}
async function renderTVShelves(){
  const shelves=document.querySelector("#shelvesContainer");if(!shelves)return;
  shelves.hidden=false;movieGrid.hidden=true;shelves.innerHTML='<p class="empty-state">Loading your TV shelves…</p>';
  try{await ensureHomeIndexes();}catch(error){shelves.innerHTML='<p class="empty-state">'+escapeHtml(catalogueErrorMessage(error))+'</p>';return;}
  const index=homeTVIndex;
  const sections=(index.featured||[]).map(group=>({
    key:"ott:"+group.name,
    html:tvShelfMarkup(group.name,group.items||[],"tv-ott-shelf",true,group.count)
  }));
  const genreSections=(index.genres||[]).map(group=>({
    key:"genre:"+group.name,
    html:tvShelfMarkup(group.name,group.items||[],"",false,group.count)
  }));
  const other=index.other||{name:"Other Shows",count:0,items:[]};
  const otherSection={key:"other",html:other.count?tvShelfMarkup(other.name,other.items||[],"tv-pending-shelf",false,other.count):""};
  const browseHeading={key:"browse-heading",html:genreSections.length||other.count?'<div class="tv-browse-heading"><h2>'+(genreSections.length?"Browse by genre":"Browse all shows")+'</h2></div>':""};
  patchShelves(shelves,[...sections,browseHeading,...genreSections,otherSection]);
  observeTVPosters(shelves);
}
async function loadTVCatalog(value=""){
  const shelves=document.querySelector("#shelvesContainer");
  if(!value){
    if(shelves)shelves.hidden=false;movieGrid.hidden=true;
    await renderTVShelves();
    if(libraryCount)libraryCount.textContent=Number(homeTVIndex?.count||0).toLocaleString()+" TV shows";
    if(loadMoreButton)loadMoreButton.hidden=true;
    return;
  }
  if(shelves)shelves.hidden=true;
  movieGrid.hidden=false;movieGrid.innerHTML='<p class="empty-state">Loading the TV catalogue…</p>';
  await ensureFullCatalogue();
  const q=normalizedTitle(value);tvShows=mediaShows.filter(show=>!q||normalizedTitle(show.title).includes(q));
  movieGrid.innerHTML=tvShows.length?tvShows.map(tvCardMarkup).join(""):'<p class="empty-state">No matching TV shows found.</p>';
  observeTVPosters(movieGrid);
  if(libraryCount)libraryCount.textContent=tvShows.length.toLocaleString()+" TV shows";
  if(loadMoreButton)loadMoreButton.hidden=true;
}
let tvUnbakedPrimed=false;
function primeUnbakedTVMetadata(){
  // Scan-time metadata covers most shows. Look up the remainder in the background, but only
  // when that remainder is small (it is large when scan-time enrichment is not configured).
  if(tvUnbakedPrimed||!mediaShows.length)return;
  tvUnbakedPrimed=true;
  const missing=mediaShows.filter(show=>!show.tmdb);
  if(missing.length>500)return;
  missing.forEach(show=>ensureTVMetadata(show));
}
function renderMovies() {
  if (!movieGrid) return;
  const shelves = document.querySelector('#shelvesContainer');
  if (shelves) shelves.hidden = Boolean(query);
  movieGrid.hidden = !query;
  movieGrid.innerHTML = movies.length ? movies.map(movieCardMarkup).join('') : '<p class="empty-state">No matching titles found.</p>';
  observeMovieCards(movieGrid);
  if (libraryCount) libraryCount.textContent = query ? `${total.toLocaleString()} results` : `${total.toLocaleString()} movies`;
  if (loadMoreButton) loadMoreButton.hidden = !query || movies.length >= total;
}
function catalogueErrorMessage(error){return error?.message||"Media index unavailable. Please try again later.";}
const MOVIE_GENRES={28:"Action",12:"Adventure",16:"Animation",35:"Comedy",80:"Crime",99:"Documentary",18:"Drama",10751:"Family",14:"Fantasy",36:"History",27:"Horror",10402:"Music",9648:"Mystery",10749:"Romance",878:"Science Fiction",10770:"TV Movie",53:"Thriller",10752:"War",37:"Western"};
function movieGenreNames(movie){const tmdb=movie.tmdb;if(!tmdb)return [];const ids=Array.isArray(tmdb.genre_ids)?tmdb.genre_ids:Array.isArray(tmdb.genres)?tmdb.genres.map(g=>g?.id):[];const fromIds=ids.map(id=>MOVIE_GENRES[Number(id)]).filter(Boolean);if(fromIds.length)return [...new Set(fromIds)];const genres=Array.isArray(tmdb.genres)?tmdb.genres:[];return [...new Set(genres.map(g=>MOVIE_GENRES[Number(g?.id)]||String(g?.name||"").trim()).filter(Boolean))];}
function isReleasedMovie(movie){const date=movieReleaseDate(movie);return Boolean(date&&Date.parse(date)<=Date.now());}
function movieReleaseDate(movie){return movie.tmdb?.release_date||((movie.year&&/^\d{4}$/.test(String(movie.year)))?String(movie.year)+"-01-01":"");}
let activeGenreItems=[],activeGenrePage=0,activeGenreType="movie";
const GENRE_PAGE_SIZE=40;
function renderGenreModalBatch(reset=true){
  const grid=document.querySelector("#genreModalGrid");if(!grid)return;
  if(reset){activeGenrePage=0;grid.innerHTML="";}
  const begin=activeGenrePage*GENRE_PAGE_SIZE,end=Math.min(activeGenreItems.length,begin+GENRE_PAGE_SIZE);
  const rows=activeGenreItems.slice(begin,end);
  const markup=rows.map(item=>activeGenreType==="tv"?tvCardMarkup(item):movieCardMarkup(item)).join("");
  grid.querySelector("[data-genre-load-more]")?.remove();
  if(reset)grid.innerHTML=markup||'<p class="empty-state">No titles are available in this collection yet.</p>';
  else if(markup)grid.insertAdjacentHTML("beforeend",markup);
  activeGenrePage++;
  if(end<activeGenreItems.length)grid.insertAdjacentHTML("beforeend",'<button class="button button-outline genre-load-more" type="button" data-genre-load-more>Load 40 more</button>');
  if(activeGenreType==="tv")observeTVPosters(grid);else observeMovieCards(grid);
}
async function openGenreModal(name){
  activeGenreName=name;activeGenreType="movie";
  const modal=document.querySelector("#genreModal"),title=document.querySelector("#genreModalTitle"),count=document.querySelector("#genreModalCount"),grid=document.querySelector("#genreModalGrid");
  if(!modal||!grid)return;
  title.textContent=name;count.textContent="Loading catalogue…";grid.innerHTML='<p class="empty-state">Loading the full catalogue…</p>';
  modal.hidden=false;document.body.classList.add("genre-open");
  try{
    await ensureFullCatalogue();
    activeGenreItems=mediaMovies.filter(movie=>isReleasedMovie(movie)&&(name==="Other Movies"?!movieGenreNames(movie).length:movieGenreNames(movie).includes(name))).sort((a,b)=>(Date.parse(movieReleaseDate(b))||0)-(Date.parse(movieReleaseDate(a))||0));
    count.textContent=activeGenreItems.length.toLocaleString()+" movies";renderGenreModalBatch(true);
  }catch(error){grid.innerHTML='<p class="empty-state">'+escapeHtml(catalogueErrorMessage(error))+'</p>';}
}
async function openRecentlyAddedModal(){
  activeGenreName=null;activeGenreType="movie";
  const modal=document.querySelector("#genreModal"),title=document.querySelector("#genreModalTitle"),count=document.querySelector("#genreModalCount"),grid=document.querySelector("#genreModalGrid");
  if(!modal||!grid)return;
  title.textContent="Recently Added Movies";count.textContent="Loading catalogue…";grid.innerHTML='<p class="empty-state">Loading the full catalogue…</p>';
  modal.hidden=false;document.body.classList.add("genre-open");
  try{
    await ensureFullCatalogue();const now=Date.now(),weekAgo=now-7*24*60*60*1000;
    activeGenreItems=mediaMovies.filter(movie=>{const addedAt=Date.parse(movie.addedAt);return Boolean(movie.tmdb?.id)&&Number.isFinite(addedAt)&&addedAt>=weekAgo&&addedAt<=now;}).sort((a,b)=>{const yearA=Number(movieYear(a))||0,yearB=Number(movieYear(b))||0;if(yearA!==yearB)return yearB-yearA;return Date.parse(b.addedAt)-Date.parse(a.addedAt);});
    count.textContent=activeGenreItems.length.toLocaleString()+" movies";renderGenreModalBatch(true);
  }catch(error){grid.innerHTML='<p class="empty-state">'+escapeHtml(catalogueErrorMessage(error))+'</p>';}
}
function closeGenreModal(){
  const modal=document.querySelector("#genreModal");if(modal)modal.hidden=true;
  activeGenreName=null;activeTVGenreName=null;activeTVPlatformName=null;activeGenreItems=[];activeGenrePage=0;
  {const tvGrid=document.querySelector("#genreModalGrid");if(tvGrid)delete tvGrid.dataset.tvSignature;}
  document.body.classList.remove("genre-open");
}
async function loadShelves(){
  const shelves=document.querySelector("#shelvesContainer");if(!shelves)return;
  shelves.hidden=false;movieGrid.hidden=true;shelves.innerHTML='<p class="empty-state">Loading your movie shelves…</p>';
  try{await ensureHomeIndexes();}catch(error){shelves.innerHTML='<p class="empty-state">'+escapeHtml(catalogueErrorMessage(error))+'</p>';return;}
  const index=homeMovieIndex;
  const shelfMarkup=(name,count,items,kind)=>'<section class="movie-shelf '+kind+'"><div class="shelf-heading"><h3>'+escapeHtml(name)+'</h3><div class="shelf-actions"><span>'+Number(count||0).toLocaleString()+' titles</span><button class="shelf-see-all" type="button" '+(name==="Recently Added Movies"?'data-recently-added-see-all':'data-genre-name="'+escapeHtml(name)+'"')+'>See all</button></div></div><div class="shelf-track">'+(items.length?items.map(movieCardMarkup).join(""):'<p class="empty-state">No titles available yet.</p>')+'</div></section>';
  const recent=index.recentlyAdded||{count:0,items:[]};
  const genres=(index.genres||[]).map(row=>shelfMarkup(row.name,row.count,row.items||[],"genre-movie-shelf")).join("");
  const other=index.other||{name:"Other Movies",count:0,items:[]};
  shelves.innerHTML=shelfMarkup("Recently Added Movies",recent.count,recent.items||[],"recently-added-shelf")+
    genres+(other.count?shelfMarkup(other.name,other.count,other.items||[],"genre-movie-shelf"):"");
  if(libraryCount)libraryCount.textContent=Number(index.stats?.movies||0).toLocaleString()+" movies";
  if(loadMoreButton)loadMoreButton.hidden=true;
  observeMovieCards(shelves);
}
let movieMetadataPrimed=false;
function primeMovieGenreMetadata(){
  if(movieMetadataPrimed||!mediaMovies.length)return;
  movieMetadataPrimed=true;
  const baked=mediaMovies.filter(movie=>movie.tmdbBaked&&movie.tmdb?.id).length;
  if(baked/mediaMovies.length>=0.5)return;
  const pending=mediaMovies.filter(movie=>!movie.tmdb);
  // Process the full missing set in batches of 500, waiting for each batch
  // before enqueueing the next. The worker queue itself runs at most 3 at once.
  const runBatch=async start=>{
    const batch=pending.slice(start,start+500);
    await Promise.all(batch.map(movie=>ensureMovieMetadata(movie)));
    if(start+500<pending.length)runBatch(start+500);
  };
  runBatch(0);
}
async function loadCatalog(){movies=mediaMovies;total=movies.length;renderMovies();}
async function runSearch(value){
  query=value.trim();
  if(!query){searchResults.innerHTML='<span class="search-hint">Start typing to explore movies and TV shows.</span>';return;}
  searchResults.innerHTML='<span class="search-hint">Loading movies and TV shows…</span>';
  try{await ensureFullCatalogue();}catch(error){searchResults.innerHTML='<span class="search-hint">'+escapeHtml(catalogueErrorMessage(error))+'</span>';return;}
  const q=normalizedTitle(query);
  const movieMatches=mediaMovies.filter(item=>normalizedTitle(movieName(item)).includes(q)||normalizedTitle(item.title).includes(q)||String(item.year||"").includes(query)).map(item=>({...item,searchType:"movie",searchTitle:movieName(item),searchYear:movieYear(item)}));
  const tvMatches=mediaShows.filter(item=>normalizedTitle(item.tmdb?.name||item.tmdb?.original_name||item.title).includes(q)||normalizedTitle(item.title).includes(q)||String(item.year||"").includes(query)).map(item=>({...item,searchType:"tv",searchTitle:item.tmdb?.name||item.tmdb?.original_name||item.title,searchYear:item.tmdb?.first_air_date?.slice(0,4)||item.year||""}));
  const items=[...movieMatches,...tvMatches].sort((a,b)=>{
    const aExact=normalizedTitle(a.searchTitle)===q?1:0,bExact=normalizedTitle(b.searchTitle)===q?1:0;
    return bExact-aExact||Number(b.searchYear||0)-Number(a.searchYear||0)||a.searchTitle.localeCompare(b.searchTitle);
  });
  searchResults.innerHTML=items.slice(0,24).map(item=>'<button class="search-result" type="button" data-search-id="'+escapeHtml(item.id)+'" data-search-type="'+item.searchType+'"><span class="search-result-type">'+(item.searchType==="tv"?"TV SHOW":"MOVIE")+'</span><span>'+escapeHtml(item.searchTitle)+(item.searchYear?' ('+escapeHtml(item.searchYear)+')':'')+'</span></button>').join("")||'<span class="search-hint">No matching movies or TV shows found.</span>';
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
  if (moviePlayer) { moviePlayer.pause(); moviePlayer.removeAttribute("src"); moviePlayer.load(); moviePlayer.hidden=false; }
  activePlayerSource=null;
  clearPlayerTracks();
  const panel=document.querySelector("#vlcHandoff");if(panel)panel.hidden=true;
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
async function loadPlayerSubtitles(){if(subtitleControl)subtitleControl.hidden=true;}
function openAndroidVLC(streamUrl){
  const media=new URL(streamUrl);
  const fallback="https://play.google.com/store/apps/details?id=org.videolan.vlc";
  const intent="intent://"+media.host+media.pathname+media.search+media.hash+
    "#Intent;scheme="+media.protocol.slice(0,-1)+
    ";package=org.videolan.vlc;type=video/*"+
    ";S.browser_fallback_url="+encodeURIComponent(fallback)+";end";
  window.location.href=intent;
}
function startPlayer(sourceId,title,fileName,type,sourceUrl){
  if(!moviePlayer||!playerModal)return;
  const direct=directMediaUrl(sourceUrl,type);
  closePlayer();clearPlayerTracks();
  if(!direct){const note=document.querySelector("#playerError");if(note){note.hidden=false;note.textContent="This media link is invalid or outside Cinemate approved media hosts.";}playerModal.hidden=false;document.body.classList.add("player-open");return;}
  activePlayerSource={id:String(sourceId||direct),type,url:direct};playerTitle.textContent=title+(fileName?" · "+fileName:"");
  const note=document.querySelector("#playerError");if(note)note.hidden=true;
  if(/Android/i.test(navigator.userAgent)){
    playerModal.hidden=true;document.body.classList.remove("player-open");
    openAndroidVLC(direct);
    return;
  }
  const panel=document.querySelector("#vlcHandoff");if(panel)panel.hidden=true;
  moviePlayer.hidden=false;moviePlayer.addEventListener("loadedmetadata",setupAudioTrackPicker,{once:true});
  moviePlayer.removeAttribute("crossorigin");moviePlayer.src=direct;
  playerModal.hidden=false;document.body.classList.add("player-open");moviePlayer.load();
  const attempt=moviePlayer.play();if(attempt&&attempt.catch)attempt.catch(()=>{});
}
function playSource(sourceId,title,fileName,url){startPlayer(sourceId,title,fileName,"movie",url);}
function playTvSource(sourceId,title,fileName,url){startPlayer(sourceId,title,fileName,"tv",url);}
async function openTVDetails(id){
  await ensureFullCatalogue();
  activeTvId=id;const show=mediaShows.find(x=>String(x.id)===String(id));if(!show)return;
  detailsModal.hidden=false;detailsModal.setAttribute("aria-hidden","false");document.body.classList.add("details-open");updateSponsorCountdown();
  const eyebrow=document.querySelector("#detailsEyebrow");if(eyebrow)eyebrow.textContent="TV SERIES";
  detailsTitle.textContent=show.tmdb?.name||show.title;detailsMeta.textContent=[show.year,(show.episodeCount||0)+" episodes",(show.seasonNumbers||[]).length+" seasons"].join(" · ");
  detailsOverview.textContent=show.tmdb?.overview||"Loading series information…";detailsBackdrop.style.backgroundImage=show.tmdb?.backdrop_path?'url("'+TMDB_IMAGE+'w1280'+show.tmdb.backdrop_path+'")':"none";
  detailsDownload.hidden=true;delete detailsDownload.dataset.sourceId;delete detailsDownload.dataset.tvSourceId;
  detailsLower.innerHTML='<div id="movieExtraDetails"><p class="details-loading">Loading title details…</p></div><div class="details-block tv-episodes-block"><div class="tv-season-picker"><label for="tvSeasonSelect">Season</label><select id="tvSeasonSelect" disabled><option value="">Loading seasons…</option></select></div><div class="tv-episode-list" id="tvEpisodeList"><p class="details-loading">Loading episodes…</p></div></div>';
  const tmdbTask=ensureTVMetadata(show);
  try{await loadTVShowEpisodes(show);if(String(activeTvId)!==String(show.id))return;
    const seasons=[...new Set(show.episodes.map(ep=>Number(ep.seasonNumber)))].sort((a,b)=>a-b),select=document.querySelector("#tvSeasonSelect");
    if(select){select.innerHTML=seasons.map(n=>'<option value="'+n+'">Season '+n+'</option>').join("");select.disabled=false;}
    const renderSeason=n=>{
      const list=document.querySelector("#tvEpisodeList");if(!list)return;
      const items=show.episodes.filter(ep=>Number(ep.seasonNumber)===Number(n)).sort((a,b)=>a.episodeNumber-b.episodeNumber);
      list.innerHTML=items.map(ep=>{
        const sources=Array.isArray(ep.sources)&&ep.sources.length?ep.sources:[ep];
        const episodeTitle=show.title+" · S"+String(ep.seasonNumber).padStart(2,"0")+"E"+String(ep.episodeNumber).padStart(2,"0");
        const buttons=sources.map((source,index)=>'<button class="netflix-episode-play" type="button" data-episode-id="'+escapeHtml(ep.id)+'" data-tv-source-id="'+escapeHtml(source.id||ep.id+"-"+index)+'" data-source-url="'+escapeHtml(source.directUrl||ep.directUrl||"")+'" data-file-name="'+escapeHtml(source.fileName||ep.fileName||"")+'" data-tv-title="'+escapeHtml(episodeTitle)+'">▶ Play '+escapeHtml(source.quality||("Source "+(index+1)))+'</button>').join("");
        return '<article class="netflix-episode-card"><div class="netflix-episode-number">'+String(ep.episodeNumber).padStart(2,"0")+'</div><div class="netflix-episode-copy"><h4>'+escapeHtml(ep.episodeTitle||("Episode "+ep.episodeNumber))+'</h4><p>Season '+ep.seasonNumber+' · Episode '+ep.episodeNumber+' · '+sources.length+' source'+(sources.length===1?"":"s")+'</p><div class="netflix-episode-sources">'+buttons+'</div></div></article>';
      }).join("")||'<p class="details-note">No episodes found for this season.</p>';
    };
    select?.addEventListener("change",()=>renderSeason(select.value));if(select&&seasons.length)renderSeason(select.value);else if(!seasons.length){const list=document.querySelector("#tvEpisodeList");if(list)list.innerHTML='<p class="details-note">No episodes found for this series.</p>';}const episodeMatch=routePath().match(/\/s(\d{2})e(\d{2})$/i);if(episodeMatch){const season=Number(episodeMatch[1]),episode=Number(episodeMatch[2]);if(select&&seasons.includes(season)){select.value=String(season);renderSeason(season);const target=show.episodes.find(ep=>Number(ep.seasonNumber)===season&&Number(ep.episodeNumber)===episode);if(target){const button=document.querySelector('[data-episode-id="'+CSS.escape(String(target.id))+'"]');button?.click();}}}
  }catch(error){if(String(activeTvId)===String(show.id)){const list=document.querySelector("#tvEpisodeList");if(list)list.innerHTML='<p class="details-note">'+escapeHtml(error.message)+'</p>';}}
  const tmdb=await tmdbTask;if(String(activeTvId)!==String(show.id)||!tmdb)return;const episodeSuffix=routePath().match(/\/s\d{2}e\d{2}$/i)?.[0]||"";writeRoute(CINORA_BASE+"tvshows/"+encodeURIComponent(tmdb.id)+"/"+episodeSuffix);const d=await fetchTMDBDetails(tmdb,"tv");if(String(activeTvId)!==String(show.id)||!d)return;
  detailsTitle.textContent=d.name||tmdb.name||show.title;detailsMeta.textContent=[String(d.first_air_date||show.year||"").slice(0,4),d.vote_average?'★ '+Number(d.vote_average).toFixed(1):"",d.status,(show.episodeCount||0)+" CTG Fun episodes"].filter(Boolean).join(" · ");
  detailsOverview.textContent=d.overview||tmdb.overview||"No synopsis is available for this series.";if(d.backdrop_path)detailsBackdrop.style.backgroundImage='url("'+TMDB_IMAGE+'w1280'+d.backdrop_path+'")';
  const extra=document.querySelector("#movieExtraDetails");if(extra)extra.innerHTML=(d.tagline?'<p class="details-tagline">“'+escapeHtml(d.tagline)+'”</p>':"")+detailGenres(d,"tv")+detailFactsMarkup(d,"tv",show)+detailCastMarkup(d,"tv");
}
function closeDetails() {
  detailsModal.hidden = true;
  detailsModal.setAttribute("aria-hidden","true");
  if(!restoringRoute&&(activeMovieId!==null||activeTvId!==null))writeRoute(routeUrl());
  document.body.classList.remove("details-open");
  activeMovieId = null;
  activeTvId = null;
  if(activeMode==="tv"&&!query)scheduleTVShelvesRefresh();
}

async function openDetails(id){
  activeMovieId=id;
  detailsModal.hidden=false;detailsModal.setAttribute("aria-hidden","false");document.body.classList.add("details-open");updateSponsorCountdown();
  detailsTitle.textContent="Loading movie…";detailsMeta.textContent="";detailsOverview.textContent="Loading the full catalogue and available sources…";
  await ensureFullCatalogue();
  const movie=mediaMovies.find(x=>String(x.id)===String(id));
  if(!movie){detailsOverview.textContent="This movie is no longer in the current catalogue.";return;}
  const eyebrow=document.querySelector("#detailsEyebrow");if(eyebrow)eyebrow.textContent="CINEMATE MOVIE COLLECTION";
  detailsTitle.textContent=movie.title;detailsMeta.textContent=[movie.year,movie.sources.length+" source files"].filter(Boolean).join(" · ");detailsOverview.textContent="Loading movie information…";detailsBackdrop.style.backgroundImage="none";
  const sources=movie.sources.slice().sort((a,b)=>((b.provider==="CTG Fun")-(a.provider==="CTG Fun"))||((parseInt(b.quality)||0)-(parseInt(a.quality)||0)));
  if(sources[0]){detailsDownload.href="#";detailsDownload.dataset.sourceId=sources[0].id;detailsDownload.dataset.sourceUrl=sources[0].directUrl;detailsDownload.dataset.movieTitle=movie.title;detailsDownload.hidden=false;detailsDownload.textContent="▶ Play movie";}
  const markup=sources.map((source,index)=>'<button class="version-button source-button" type="button" data-source-id="'+escapeHtml(source.id||index)+'" data-source-url="'+escapeHtml(source.directUrl)+'" data-file-name="'+escapeHtml(source.fileName)+'" data-movie-title="'+escapeHtml(movie.title)+'"><span>'+escapeHtml((source.provider==="CTG Fun"?"CTG Fun · ":"")+(source.quality||("Source "+(index+1))))+'</span><small>'+escapeHtml(source.fileName)+'</small><b>▶</b></button>').join("");
  detailsLower.innerHTML='<div id="movieExtraDetails"><p class="details-loading">Loading title details…</p></div><div class="details-block"><h3>Available sources <span>('+sources.length+')</span></h3><div class="version-list source-list">'+markup+'</div></div>';
  const tmdb=await ensureMovieMetadata(movie);if(String(activeMovieId)!==String(movie.id))return;if(!tmdb){detailsOverview.textContent="Movie details are temporarily unavailable. You can still play the available sources below.";return;}writeRoute(CINORA_BASE+"movie/"+encodeURIComponent(tmdb.id)+"/");
  const d=await fetchTMDBDetails(tmdb,"movie");if(String(activeMovieId)!==String(movie.id))return;const info=d||tmdb;
  detailsTitle.textContent=info.title||tmdb.title||movie.title;detailsMeta.textContent=[String(info.release_date||movie.year||"").slice(0,4),info.vote_average?'★ '+Number(info.vote_average).toFixed(1):"",info.status,movie.sources.length+" source files"].filter(Boolean).join(" · ");
  detailsOverview.textContent=info.overview||tmdb.overview||"No synopsis is available for this title.";if(info.backdrop_path)detailsBackdrop.style.backgroundImage='url("'+TMDB_IMAGE+'w1280'+info.backdrop_path+'")';
  const extra=document.querySelector("#movieExtraDetails");if(extra)extra.innerHTML=(info.tagline?'<p class="details-tagline">“'+escapeHtml(info.tagline)+'”</p>':"")+detailGenres(info,"movie")+detailFactsMarkup(info,"movie")+detailCastMarkup(info,"movie");
}
document.addEventListener("click",event=>{
  const loadGenreMore=event.target.closest("[data-genre-load-more]");if(loadGenreMore){renderGenreModalBatch(false);return;}
  const recentSeeAll=event.target.closest("[data-recently-added-see-all]");if(recentSeeAll){openRecentlyAddedModal();return;}
  const tvPlatformSeeAll=event.target.closest("[data-tv-platform-name]");if(tvPlatformSeeAll){openTVPlatformModal(tvPlatformSeeAll.dataset.tvPlatformName);return;}
  const tvSeeAll=event.target.closest("[data-tv-genre-name]");if(tvSeeAll){openTVGenreModal(tvSeeAll.dataset.tvGenreName);return;}
  const seeAll=event.target.closest("[data-genre-name]");if(seeAll){openGenreModal(seeAll.dataset.genreName);return;}
  const tvCard=event.target.closest("[data-tv-id]"); if(tvCard){event.preventDefault();requestMediaOpen(()=>openTVDetails(tvCard.dataset.tvId));return;}
  const card=event.target.closest("[data-movie-id]"); if(card){event.preventDefault();closeGenreModal();requestMediaOpen(()=>openDetails(card.dataset.movieId));}
});
document.querySelector("#closeGenreModal")?.addEventListener("click",closeGenreModal);
document.querySelector("#genreModal")?.addEventListener("click",event=>{if(event.target===event.currentTarget)closeGenreModal();});
document.addEventListener("keydown",event=>{
    if(sponsorGate&&!sponsorGate.hidden)return;
  if(event.key!=="Enter" && event.key!==" ") return;
  const tvCard=event.target.closest("[data-tv-id]"); if(tvCard){event.preventDefault();requestMediaOpen(()=>openTVDetails(tvCard.dataset.tvId));return;}
  const card=event.target.closest("[data-movie-id]"); if(card){event.preventDefault();requestMediaOpen(()=>openDetails(card.dataset.movieId));}
});
document.querySelector("#closeDetails")?.addEventListener("click",closeDetails);
detailsDownload?.addEventListener("click",event=>{
  event.preventDefault();
  if (detailsDownload.dataset.tvSourceId) playTvSource(detailsDownload.dataset.tvSourceId, detailsDownload.dataset.tvTitle, detailsDownload.dataset.fileName, detailsDownload.dataset.sourceUrl);
  else if (detailsDownload.dataset.sourceId) playSource(detailsDownload.dataset.sourceId, detailsDownload.dataset.movieTitle, "", detailsDownload.dataset.sourceUrl);
});
detailsLower?.addEventListener("click",event=>{
  const tvButton=event.target.closest("[data-tv-source-id]"); if(tvButton){const match=tvButton.dataset.tvTitle.match(/S(\d{2})E(\d{2})$/);const show=mediaShows.find(x=>String(x.id)===String(activeTvId));const id=show?.tmdb?.id||show?.tmdbId;if(match&&id)writeRoute(CINORA_BASE+"tvshows/"+encodeURIComponent(id)+"/s"+match[1]+"e"+match[2]+"/");playTvSource(tvButton.dataset.tvSourceId,tvButton.dataset.tvTitle,tvButton.dataset.fileName,tvButton.dataset.sourceUrl);return;}
  const button=event.target.closest("[data-source-id]"); if(!button)return;
  playSource(button.dataset.sourceId,button.dataset.movieTitle,button.dataset.fileName,button.dataset.sourceUrl);
});
document.querySelector("#closePlayer")?.addEventListener("click",closePlayer);

document.querySelector("#playInBrowser")?.addEventListener("click",playInBrowser);
audioSelect?.addEventListener("change",()=>{const tracks=moviePlayer?.audioTracks,index=Number(audioSelect.value);if(!tracks||!Number.isInteger(index))return;for(let i=0;i<tracks.length;i++)tracks[i].enabled=i===index;});
subtitleSelect?.addEventListener("change",()=>{const wanted=subtitleSelect.value;const nodes=[...(moviePlayer?.querySelectorAll("track")||[])];nodes.forEach((node,index)=>{if(moviePlayer.textTracks[index])moviePlayer.textTracks[index].mode=wanted&&node.dataset.file===wanted?"showing":"disabled";});});
playerModal?.addEventListener("click",event=>{if(event.target===playerModal)closePlayer();});
moviePlayer?.addEventListener("error",()=>{const note=document.querySelector("#playerError");if(note){note.hidden=false;note.textContent="Playback failed. This format may not be supported by your browser, or the source file may be unavailable.";}});
moviePlayer?.addEventListener("playing",()=>{ const note=document.querySelector("#playerError"); if(note) note.hidden=true; });
detailsModal?.addEventListener("click",event=>{if(event.target===detailsModal)closeDetails();});
document.addEventListener("keydown",event=>{
  if(event.key!=="Escape")return;
  if(playerModal&&!playerModal.hidden){closePlayer();return;}
  if(detailsModal&&!detailsModal.hidden){closeDetails();return;}
  closeGenreModal();
  document.querySelector(".main-nav")?.classList.remove("open");
});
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
  if(result.dataset.searchType==="tv")requestMediaOpen(()=>openTVDetails(result.dataset.searchId));
  else requestMediaOpen(()=>openDetails(result.dataset.searchId));
});
loadMoreButton?.addEventListener("click",()=>{page+=1;loadCatalog(true);});
document.querySelector("#menuToggle")?.addEventListener("click",()=>document.querySelector(".main-nav")?.classList.toggle("open"));
document.querySelectorAll(".main-nav a").forEach(link=>link.addEventListener("click",()=>document.querySelector(".main-nav")?.classList.remove("open")));
document.querySelectorAll(".main-nav a[data-mode]").forEach(link=>link.addEventListener("click",event=>{event.preventDefault();query="";searchInput.value="";searchResults.innerHTML='<span class="search-hint">Start typing to explore the collection.</span>';setSectionRoute(link.dataset.mode);closeDetails();if(activeMode==="tv")loadTVCatalog();else loadShelves();}));


const yearNode=document.querySelector("#year");
if(yearNode)yearNode.textContent=new Date().getFullYear();
(async()=>{await ensureHomeIndexes();restoreRoute();})().catch(error=>{console.error(error);const shelves=document.querySelector("#shelvesContainer");if(shelves)shelves.innerHTML='<p class="empty-state">'+escapeHtml(error.message)+'</p>';if(libraryCount)libraryCount.textContent="Index unavailable";});
