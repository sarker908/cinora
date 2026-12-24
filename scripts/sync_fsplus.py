#!/usr/bin/env python3
"""FS Plus media indexer. Standard library only; never downloads video files."""
from __future__ import annotations
import argparse, concurrent.futures, hashlib, html, json, os, posixpath, re, subprocess, sys, tempfile, time, urllib.error, urllib.parse, urllib.request
from datetime import datetime, timezone
from html.parser import HTMLParser
from pathlib import Path

BASE="https://fs.plus.net.bd/"
ROOTS=("Movies/","TV-Series/")
EXTS={".mp4",".mkv",".m4v",".webm",".avi",".mov",".ts"}
UA="CinemateFSPlusIndexer/1.0 (+https://github.com/sarker908/cinora)"
TIMEOUT=22; RETRIES=4; WORKERS=5; MAX_SECONDS=6600; MAX_DIRS=30000; MAX_BYTES=8*1024*1024
OUTPUT=Path(__file__).resolve().parents[1]/"data"/"fsplus.json"
YEAR=re.compile(r"(?<!\d)(?:19|20)\d{2}(?!\d)")
EP=re.compile(r"(?i)(?:^|[\s._\-\[])[Ss](\d{1,2})[\s._\-]*[Ee](\d{1,3})(?!\d)")
EP_WORD=re.compile(r"(?i)\b(?:season|series)\s*(\d{1,2})\D{0,8}(?:episode|ep)\s*(\d{1,3})\b")
QUALITY=re.compile(r"(?i)(2160p|4k|1080p|720p|576p|540p|480p|360p|8k)")
NOISE=re.compile(r"(?i)\b(2160p|4k|1080p|720p|576p|540p|480p|360p|8k|bluray|blu.?ray|web.?dl|web.?rip|hdtv|hdrip|brrip|dvdrip|x264|x265|h264|h265|hevc|av1|aac|dts|proper|repack|extended|remastered)\b.*$")


def is_south_indian(row):
    return any(norm(part) == "southindian" for part in str(row.get("sourceDirectory", "")).split("/"))
def keep_south_indian(row):
    """Keep every South Indian movie from 2015 onward, including future releases."""
    try:
        year = int(row.get("year"))
    except (TypeError, ValueError):
        return False
    return year >= 2015
def keep_movie(row):
    return not is_south_indian(row) or keep_south_indian(row)

def clean(s):
    s=urllib.parse.unquote(s);s=re.sub(r"\.[a-z0-9]{2,5}$","",s,flags=re.I)
    s=re.sub(r"[\[\](){}]"," ",s);s=re.sub(r"[._]+"," ",s);return re.sub(r"\s+"," ",s).strip(" -_.")
def norm(s): return re.sub(r"[^a-z0-9]+","",clean(s).lower())
def title_year(s):
    s=clean(s);s=re.sub(r"(?i)\s*tmdb[-_ ]?\d+"," ",s);m=YEAR.search(s);y=int(m.group()) if m else None
    if m:s=s[:m.start()]+" "+s[m.end():]
    s=NOISE.sub("",s);s=re.sub(r"\s+"," ",s).strip(" -_.")
    return s,y
def quality(s):
    m=QUALITY.search(s);return ("2160p" if m and m.group(1).lower()=="4k" else m.group(1).lower()) if m else None
def sid(kind,key):return hashlib.sha1((kind+":"+key).encode()).hexdigest()[:16]

class Anchors(HTMLParser):
    def __init__(self):super().__init__(convert_charrefs=True);self.items=[];self.href=None;self.row_text=[];self.in_row=False
    def handle_starttag(self,tag,attrs):
        if tag.lower()=="tr":self.href=None;self.row_text=[];self.in_row=True
        elif tag.lower()=="a":self.href=dict(attrs).get("href")
    def handle_data(self,data):
        if self.in_row:self.row_text.append(data)
    def handle_endtag(self,tag):
        if tag.lower()=="tr":
            if self.href is not None:self.items.append((self.href," ".join(self.row_text)))
            self.href=None;self.in_row=False

def get_html(url):
    last=None
    for n in range(RETRIES):
        try:
            req=urllib.request.Request(url,headers={"User-Agent":UA,"Accept":"text/html,*/*;q=0.8"})
            with urllib.request.urlopen(req,timeout=TIMEOUT) as r:
                if r.status!=200:raise RuntimeError("HTTP "+str(r.status))
                body=r.read(MAX_BYTES+1)
                if len(body)>MAX_BYTES:raise RuntimeError("listing too large")
                return body.decode(r.headers.get_content_charset() or "utf-8","replace")
        except (urllib.error.URLError,TimeoutError,OSError,RuntimeError) as e:
            last=e
            if n+1<RETRIES:time.sleep(min(2**n,12))
    raise RuntimeError(str(last))
def safe_target(href,current):
    if not href or href.startswith(("#","javascript:","mailto:")):return None
    u=urllib.parse.urlsplit(urllib.parse.urljoin(current,href));p=urllib.parse.unquote(u.path)
    if u.scheme!="https" or u.hostname!="fs.plus.net.bd" or u.username or u.password:return None
    if ".." in p.split("/"):return None
    normalized=posixpath.normpath(p)
    if not any(normalized.startswith("/"+root.rstrip("/")+"/") for root in ROOTS):return None
    return urllib.parse.urlunsplit((u.scheme,u.netloc,u.path,u.query,""))
def parse_modified_at(row_text):
    match=re.search(r"(?<!\d)(\d{4}-\d{2}-\d{2})\s+(\d{2}:\d{2})(?::(\d{2}))?",str(row_text or ""))
    if not match:return ""
    try:
        stamp=datetime.strptime(match.group(1)+" "+match.group(2)+":"+str(match.group(3) or "00"),"%Y-%m-%d %H:%M:%S")
        return stamp.replace(tzinfo=timezone.utc).isoformat(timespec="seconds").replace("+00:00","Z")
    except ValueError:return ""
def list_page(url,body):
    parser=Anchors();parser.feed(body);dirs=[];files=[];pages=[]
    for href,row_text in parser.items:
        if href in ("../","./"):continue
        parsed=urllib.parse.urlsplit(href)
        query=urllib.parse.parse_qs(parsed.query)
        is_page=any(k.lower() in {"page","p","offset","start"} for k in query)
        if parsed.query and not is_page:continue
        target=safe_target(href,url)
        if not target:continue
        p=urllib.parse.unquote(urllib.parse.urlsplit(target).path);name=p.rstrip("/").split("/")[-1]
        if not name or name.startswith("."):continue
        if is_page:pages.append(target)
        elif p.endswith("/"):dirs.append(target)
        elif Path(name).suffix.lower() in EXTS:files.append((target,parse_modified_at(row_text)))
    return list(dict.fromkeys(dirs)),list(dict.fromkeys(files)),list(dict.fromkeys(pages))
def parts(url):return [urllib.parse.unquote(x) for x in urllib.parse.urlsplit(url).path.strip("/").split("/") if x]
def movie(url,added_at=""):
    p=parts(url);fn=p[-1];ft,fy=title_year(fn)
    generic={"movies","movie","english","hindi","foreign","asian","south indian","indian bangla","extras","featurettes","samples","sample","trailers","trailer","bonus"}
    candidates=[x for x in reversed(p[1:-1]) if norm(x) not in generic and not YEAR.fullmatch(clean(x)) and not re.fullmatch(r"\d{4}[-_]\d{4}",x)]
    folder=candidates[0] if candidates else ""
    title,y=title_year(folder)
    # The year directly under South-Indian is authoritative. Movie folder
    # names and filenames can contain unrelated numbers.
    south_index=next((i for i,part in enumerate(p) if norm(part)=="southindian"),None)
    south_year=None
    if south_index is not None and south_index+1<len(p):
        match=re.fullmatch(r"(?:19|20)\d{2}",clean(p[south_index+1]))
        if match:south_year=int(match.group())
    if south_year is not None:
        y=south_year
    elif not y and fy:
        y=fy
    if not y:
        for part in reversed(p[1:-1]):
            match=re.fullmatch(r"(?:19|20)\d{2}",clean(part))
            if match:
                y=int(match.group())
                break
    if not title:title=ft
    key=norm(title)+":"+str(y or "")
    return {"id":sid("movie",key),"title":title or ft,"year":y,"fileName":fn,"directUrl":url,"extension":Path(fn).suffix.lower().lstrip("."),"quality":quality(fn),"sourceDirectory":"/".join(p[:-1]),"addedAt":added_at or "1970-01-01T00:00:00Z"}
def episode(url,added_at=""):
    p=parts(url)
    if len(p)<3:return None
    fn=p[-1];m=EP.search(fn) or EP_WORD.search(fn);season=ep=None
    if m:season,ep=int(m.group(1)),int(m.group(2))
    if ep is None:
        em=re.search(r"(?i)\b(?:episode|ep)\s*0*(\d{1,3})\b",fn)
        sm=next((re.search(r"(?i)\bseason\s*0*(\d{1,2})\b",x) for x in reversed(p[:-1]) if re.search(r"(?i)\bseason\s*0*\d+\b",x)),None)
        special=any(re.search(r"(?i)\bspecials\b",x) for x in p[:-1])
        if em and (sm or special):season,ep=(int(sm.group(1)) if sm else 0),int(em.group(1))
    if ep is None:return None
    if season is None:
        sm=next((re.search(r"(?i)\bseason\s*0*(\d{1,2})\b",x) for x in reversed(p[:-1]) if re.search(r"(?i)\bseason\s*0*\d+\b",x)),None)
        season=int(sm.group(1)) if sm else (0 if any(re.search(r"(?i)\bspecials\b",x) for x in p[:-1]) else 1)
    showparts=p[1:-1];idx=next((i for i,x in enumerate(showparts) if re.search(r"(?i)(?:\bseason\s*0*\d+\b|\bspecials\b)",x)),None)
    if idx is not None:showparts=showparts[:idx]
    
    show,sy=title_year(showparts[-1] if showparts else fn)
    et,_=title_year(fn);et=re.sub(r"(?i)\bS\d{1,2}[\s._-]*E\d{1,3}\b"," ",et);et=NOISE.sub("",et).strip(" -_.")
    return {"id":sid("episode",norm(show)+":"+str(season)+":"+str(ep)+":"+url),"showId":sid("show",norm(show)+":"+str(sy or "")),"showTitle":show,"showYear":sy,"seasonNumber":season,"episodeNumber":ep,"episodeTitle":et or "Episode "+str(ep),"fileName":fn,"directUrl":url,"extension":Path(fn).suffix.lower().lstrip("."),"quality":quality(fn),"sourceDirectory":"/".join(p[:-1]),"addedAt":added_at or "1970-01-01T00:00:00Z"}
def git_publish(path):
    subprocess.run(["git","add",str(path)],check=True)
    staged=subprocess.run(["git","diff","--cached","--quiet"])
    if staged.returncode==0:return
    if staged.returncode!=1:raise RuntimeError("git diff failed")
    subprocess.run(["git","config","user.name","github-actions[bot]"],check=True)
    subprocess.run(["git","config","user.email","41898282+github-actions[bot]@users.noreply.github.com"],check=True)
    subprocess.run(["git","commit","-m","chore: progressively publish FS Plus index"],check=True)
    # Another checkpoint or workflow may update main at the same time.
    # Retry with a fresh fetch/rebase instead of failing the entire scan.
    for attempt in range(8):
        subprocess.run(["git","fetch","origin","main"],check=True)
        subprocess.run(["git","rebase","origin/main"],check=True)
        pushed=subprocess.run(["git","push","origin","HEAD:main"])
        if pushed.returncode==0:
            return
        if attempt==7:
            raise RuntimeError("could not publish checkpoint after 8 push attempts")
        time.sleep(min(2 ** attempt, 20))

def is_excluded_pakistani(source_directory):
    normalized=str(source_directory or "").replace("\\", "/")
    return re.match(r"(?i)^TV-Series/Pakistani-TV-Series(?:/|$)", normalized) is not None

def is_excluded_pakistani_url(url):
    path=urllib.parse.unquote(urllib.parse.urlsplit(url).path).lstrip("/")
    return is_excluded_pakistani(path)

def merge_progress(old,new):
    merged={}
    for row in old.get("movies",[])+old.get("episodes",[])+new.get("movies",[])+new.get("episodes",[]):
        if not is_excluded_pakistani(row.get("sourceDirectory", "")) and ("showTitle" in row or keep_movie(row)):
            row.setdefault("addedAt","1970-01-01T00:00:00Z")
            merged[row["directUrl"]]=row
    movies=sorted((x for x in merged.values() if "showTitle" not in x),key=lambda x:(x["title"].casefold(),x["year"] or 0,x["fileName"].casefold()))
    episodes=sorted((x for x in merged.values() if "showTitle" in x),key=lambda x:(x["showTitle"].casefold(),x["seasonNumber"],x["episodeNumber"],x["fileName"].casefold()))
    result=dict(new);result["movies"]=movies;result["episodes"]=episodes
    result["stats"]=dict(new["stats"],movieFiles=len(movies),episodeFiles=len(episodes))
    return result

STATE_PATH=OUTPUT.with_name("fsplus-scan-state.json.gz")

def save_scan_state(path, queue, seen, movies, episodes, errors):
    payload={"version":1,"queue":queue,"seen":sorted(seen),"movies":list(movies.values()),"episodes":list(episodes.values()),"errors":errors}
    raw=json.dumps(payload,ensure_ascii=False,separators=(",",":")).encode("utf-8")
    path.parent.mkdir(parents=True,exist_ok=True)
    fd,tmp=tempfile.mkstemp(prefix="fsplus-state-",suffix=".gz",dir=path.parent)
    try:
        import gzip
        with os.fdopen(fd,"wb") as f:
            with gzip.GzipFile(fileobj=f,mode="wb",mtime=0) as gz:gz.write(raw)
            f.flush();os.fsync(f.fileno())
        os.replace(tmp,path)
    finally:
        if os.path.exists(tmp):os.unlink(tmp)

def load_scan_state(path):
    import gzip
    with gzip.open(path,"rt",encoding="utf-8") as f:state=json.load(f)
    if state.get("version")!=1 or not isinstance(state.get("queue"),list) or not isinstance(state.get("seen"),list):
        raise RuntimeError("scan checkpoint has an unsupported or invalid format")
    return state

def recover_checkpoint(queue, seen, errors):
    """Make an interrupted/failed checkpoint runnable again without losing indexed rows."""
    failed=[]
    for item in errors:
        url=item.get("directory") if isinstance(item,dict) else None
        if url and url not in failed:
            failed.append(url)
    if failed:
        for url in failed:
            seen.discard(url)
            if url not in queue:
                queue.append(url)
        return len(failed),False
    if not queue:
        # An empty queue with no recorded errors means the process stopped after
        # its last checkpoint but before final publication. Rewalk from the roots;
        # existing media rows are keyed by directUrl and therefore deduplicate.
        seen.clear()
        queue.extend(urllib.parse.urljoin(BASE,x) for x in ("TV-Series/English/","TV-Series/","Movies/"))
        return 0,True
    return 0,False


def scan(checkpoint_every=8, git_publish_enabled=False, output=OUTPUT, year_filter=None):
    started=time.monotonic()
    state_path=output.with_name("fsplus-scan-state.json.gz")
    if state_path.exists():
        state=load_scan_state(state_path)
        queue=list(state["queue"]);seen=set(state["seen"])
        movies={x["directUrl"]:x for x in state.get("movies",[])}
        episodes={x["directUrl"]:x for x in state.get("episodes",[])}
        errors=list(state.get("errors",[]))
        retried,restarted=recover_checkpoint(queue,seen,errors)
        print(json.dumps({"resume":True,"queuedDirectories":len(queue),"directoriesScanned":len(seen),"movieFiles":len(movies),"episodeFiles":len(episodes),"retriedFailedDirectories":retried,"restartedTraversal":restarted}),flush=True)
    else:
        queue=[urllib.parse.urljoin(BASE,"Movies/") ] if year_filter is not None else [urllib.parse.urljoin(BASE,x) for x in ("TV-Series/English/","TV-Series/","Movies/")]
        seen=set();movies={};episodes={};errors=[]
        print('{"resume":false,"message":"Starting a new full scan"}',flush=True)
    last_checkpoint=len(seen)
    def snapshot(complete):
        data={"schemaVersion":1,"complete":complete,"updatedAt":datetime.now(timezone.utc).isoformat(timespec="seconds").replace("+00:00","Z"),"source":BASE,"stats":{"directoriesScanned":len(seen),"movieFiles":len(movies),"episodeFiles":len(episodes),"errors":len(errors)},"movies":list(movies.values()),"episodes":list(episodes.values()),"scanErrors":errors[:100]}
        if not complete and output.exists():
            try:data=merge_progress(json.loads(output.read_text(encoding="utf-8")),data)
            except Exception as e:raise RuntimeError("existing index unreadable; refusing progress publish") from e
        # Early checkpoints can contain only directory listings, before the
        # breadth-first scan reaches folders with media files. Never validate
        # or publish an empty partial index; persist the traversal state instead.
        if data["movies"] or data["episodes"]:
            publish(data,output)
        elif complete:
            raise RuntimeError("zero media files discovered; last index preserved")
        save_scan_state(state_path,queue,seen,movies,episodes,errors)
        if git_publish_enabled:git_publish(state_path)
        print(json.dumps({"checkpoint":True,"complete":complete,"queuedDirectories":len(queue),**data["stats"]}),flush=True)
    while queue:
        if time.monotonic()-started>MAX_SECONDS:
            snapshot(False)
            raise RuntimeError("maximum scan duration reached; resumable checkpoint saved")
        if len(seen)>=MAX_DIRS:
            snapshot(False)
            raise RuntimeError("maximum directory count reached; resumable checkpoint saved")
        batch=[]
        while queue and len(batch)<WORKERS:
            u=queue.pop(0)
            if u not in seen:seen.add(u);batch.append(u)
        with concurrent.futures.ThreadPoolExecutor(max_workers=WORKERS) as pool:
            futures={u:pool.submit(get_html,u) for u in batch}
            for u in batch:
                try:
                    ds,fs,ps=list_page(u,futures[u].result())
                    # A successful listing resolves any error saved for this URL.
                    errors=[item for item in errors if item.get("directory")!=u]
                    queue.extend(x for x in ds+ps if not is_excluded_pakistani_url(x) and x not in seen and x not in queue)
                    for v,modified_at in fs:
                        if "/TV-Series/" in urllib.parse.unquote(urllib.parse.urlsplit(v).path):
                            e=episode(v,modified_at)
                            if e:episodes[v]=e
                        else:
                            item=movie(v,modified_at)
                            if keep_movie(item) and (year_filter is None or item.get("year")==year_filter):movies[v]=item
                except Exception as e:
                    errors=[item for item in errors if item.get("directory")!=u]
                    errors.append({"directory":u,"error":str(e)[:400]})
        if len(seen)-last_checkpoint>=checkpoint_every:
            snapshot(False);last_checkpoint=len(seen)
    if errors:
        snapshot(False)
        raise RuntimeError(f"{len(errors)} directory listing errors; resumable checkpoint preserved")
    if not movies and not episodes:raise RuntimeError("zero media files discovered; last index preserved")
    data={"schemaVersion":1,"complete":True,"updatedAt":datetime.now(timezone.utc).isoformat(timespec="seconds").replace("+00:00","Z"),"source":BASE,"stats":{"directoriesScanned":len(seen),"movieFiles":len(movies),"episodeFiles":len(episodes),"errors":0},"movies":sorted((x for x in movies.values() if keep_movie(x)),key=lambda x:(x["title"].casefold(),x["year"] or 0,x["fileName"].casefold())),"episodes":list(episodes.values()),"scanErrors":[]}
    publish(data,output)
    if state_path.exists():state_path.unlink()
    print(json.dumps({"checkpoint":True,"complete":True,**data["stats"]}),flush=True)
    return data
def validate(d):
    if d.get("schemaVersion")!=1 or not isinstance(d.get("movies"),list) or not isinstance(d.get("episodes"),list):raise ValueError("bad index schema")
    urls=set()
    for row in d["movies"]+d["episodes"]:
        u=urllib.parse.urlsplit(row.get("directUrl",""))
        if u.scheme!="https" or u.hostname!="fs.plus.net.bd":raise ValueError("invalid media URL")
        if row["directUrl"] in urls:raise ValueError("duplicate URL")
        urls.add(row["directUrl"])
    if not urls:raise ValueError("empty index")
def publish(data,path):
    validate(data);path.parent.mkdir(parents=True,exist_ok=True)
    if path.exists():
        try:old=json.loads(path.read_text(encoding="utf-8"));nold=len(old.get("movies",[]))+len(old.get("episodes",[]));nnew=len(data["movies"])+len(data["episodes"])
        except Exception as e:raise RuntimeError("existing index unreadable; refusing overwrite") from e
        if nold>=20 and nnew<max(10,int(nold*.65)):raise RuntimeError(f"unexpected shrink {nold} to {nnew}; previous index preserved")
    fd,tmp=tempfile.mkstemp(prefix="fsplus-",suffix=".json",dir=path.parent)
    try:
        with os.fdopen(fd,"w",encoding="utf-8") as f:json.dump(data,f,ensure_ascii=False,separators=(",",":"));f.write("\n");f.flush();os.fsync(f.fileno())
        validate(json.loads(Path(tmp).read_text(encoding="utf-8")));os.replace(tmp,path)
    finally:
        if os.path.exists(tmp):os.unlink(tmp)
def self_test():
    # Failed checkpoint directories must be requeued even when the saved queue is empty.
    failed_roots=[urllib.parse.urljoin(BASE,x) for x in ("TV-Series/English/","TV-Series/","Movies/")]
    recovered_queue=[];recovered_seen=set(failed_roots)
    recovered_count,restarted=recover_checkpoint(recovered_queue,recovered_seen,[{"directory":u,"error":"timeout"} for u in failed_roots])
    assert recovered_count==3 and not restarted
    assert set(recovered_queue)==set(failed_roots) and not (set(failed_roots)&recovered_seen)
    # An empty checkpoint without errors is an interrupted final traversal; restart safely.
    empty_queue=[];empty_seen={"https://fs.plus.net.bd/Movies/English/"}
    recovered_count,restarted=recover_checkpoint(empty_queue,empty_seen,[])
    assert recovered_count==0 and restarted and not empty_seen and len(empty_queue)==3
    assert parse_modified_at("A movie 2026-12-17 06:18 1703203 KB")=="2026-12-17T06:18:00Z"
    assert parse_modified_at("Parent Directory")==""
    assert title_year("The.Dark.Knight [2008].1080p.mkv")==("The Dark Knight",2008)
    assert title_year("Interstellar (2014)")==("Interstellar",2014)
    assert quality("Film.2160p.WEB-DL.mkv")=="2160p"
    e=episode("https://fs.plus.net.bd/TV-Series/English/1899/Season%201/S01.E02.1080p.mkv")
    assert e and e["showTitle"]=="1899" and e["seasonNumber"]==1 and e["episodeNumber"]==2
    e=episode("https://fs.plus.net.bd/TV-Series/English/1899/Season%201/Episode%2003.mkv")
    assert e and e["episodeNumber"]==3
    special=episode("https://fs.plus.net.bd/TV-Series/English/1899%20(2022)%20%5Btmdb-90669%5D/Specials/1899.S00E01.mp4")
    assert special and special["showTitle"]=="1899" and special["showYear"]==2022 and special["seasonNumber"]==0
    m=movie("https://fs.plus.net.bd/Movies/English/Inception%20(2010)/Inception.2010.1080p.mp4")
    assert m["title"]=="Inception" and m["year"]==2010 and m["quality"]=="1080p"
    hit=movie("https://fs.plus.net.bd/Movies/South-Indian/2022/RRR%20(2022)/RRR.2022.1080p.mkv")
    ordinary=movie("https://fs.plus.net.bd/Movies/South-Indian/2022/Small%20Film%20(2022)/Small.Film.2022.1080p.mkv")
    assert keep_movie(hit) and keep_movie(ordinary)
    south_2015=movie("https://fs.plus.net.bd/Movies/South-Indian/2015/Small%20Film/Small.Film.1080p.mkv")
    wrong_year=movie("https://fs.plus.net.bd/Movies/South-Indian/2025/Kaliyugam%202064%20%282025%29/Kaliyugam.2064.2025_1080P_%5BE-BOX%5D.mp4")
    assert wrong_year["year"] == 2025
    south_2014=movie("https://fs.plus.net.bd/Movies/South-Indian/2014/Small%20Film/Small.Film.2014.1080p.mkv")
    south_future=movie("https://fs.plus.net.bd/Movies/South-Indian/2027/New%20Film/New.Film.1080p.mkv")
    south_unknown=movie("https://fs.plus.net.bd/Movies/South-Indian/Unknown/New%20Film/New.Film.1080p.mkv")
    assert south_2015["title"] == "Small Film" and south_2015["year"] == 2015 and keep_movie(south_2015)
    assert south_2014["year"] == 2014 and not keep_movie(south_2014)
    assert south_future["year"] == 2027 and keep_movie(south_future)
    assert south_unknown["year"] is None and not keep_movie(south_unknown)
    assert keep_movie(movie("https://fs.plus.net.bd/Movies/English/2022/Small%20Film%20(2022)/Small.Film.2022.1080p.mkv"))
    print("FS Plus scanner self-tests passed.")
def main():
    p=argparse.ArgumentParser();p.add_argument("--self-test",action="store_true");p.add_argument("--output",type=Path,default=OUTPUT);p.add_argument("--checkpoint-every",type=int,default=8);p.add_argument("--git-publish",action="store_true");p.add_argument("--year",type=int,help="Scan only movies matching this release year");a=p.parse_args()
    if a.self_test:self_test();return 0
    try:
        if a.output!=OUTPUT and a.git_publish:raise RuntimeError("--git-publish requires the default output path")
        scan(max(1,a.checkpoint_every),a.git_publish,a.output,a.year);return 0
    except Exception as e:print("Scan failed: "+str(e),file=sys.stderr);return 1
if __name__=="__main__":raise SystemExit(main())
