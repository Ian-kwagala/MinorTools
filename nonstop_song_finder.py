# /// script
# requires-python = ">=3.11,<3.13"
# dependencies = [
#     "fastapi",
#     "uvicorn",
#     "python-multipart",
#     "shazamio",
#     "yt-dlp",
#     "imageio-ffmpeg",
#     "httpx",
# ]
# ///
"""
Nonstop Finder — Online-Ready Background Scanner & Compliant Spotify Export
---------------------------------------------------------------------------
Works both locally (with nonstop_song_finder.html) and deployed online.

Spotify Developer Agreement compliance built in:
  - Per-user temporary sessions (HttpOnly cookie, in-memory only — no indefinite storage).
  - Explicit user consent required before redirecting to Spotify OAuth.
  - Minimum scope requested (playlist-modify-private, playlist-modify-public).
  - Instant permanent deletion of all user Spotify data on Disconnect.
  - Server-side credentials via environment variables (SPOTIFY_CLIENT_ID,
    SPOTIFY_CLIENT_SECRET, SPOTIFY_REDIRECT_URI) so secrets are never exposed.
  - Zero caching or storage of Spotify track catalogs/content.
"""

import asyncio
import datetime
import json
import os
import re
import secrets
import shutil
import subprocess
import tempfile
import time
import urllib.parse
import uuid
import webbrowser
from pathlib import Path
from typing import Dict, List, Optional, Tuple

import httpx
import uvicorn
from fastapi import FastAPI, File, Form, HTTPException, Request, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, HTMLResponse, JSONResponse, RedirectResponse
from pydantic import BaseModel


# Path to the companion HTML file sitting next to this Python script
HTML_FILE = Path(__file__).parent / "nonstop_song_finder.html"

# Local fallback file for desktop testing (when environment variables are not set).
# Stored in AppData so your 'Minor tools' folder stays clean.
APP_DATA_DIR = Path(os.environ.get("APPDATA") or Path.home()) / "NonstopFinder"
LOCAL_CONFIG_FILE = APP_DATA_DIR / "spotify_app_keys.json"

SESSION_COOKIE_NAME = "nf_session"
SESSION_MAX_AGE_SECONDS = 60 * 60 * 6  # Auto-expire temporary sessions after 6 hours


# =============================================================================
# 1. IN-MEMORY STORES (Temporary scan jobs & temporary per-user Spotify sessions)
# =============================================================================

# Scan jobs live only in memory and are cleared automatically after finishing
JOBS: Dict[str, Dict] = {}

# Per-user Spotify sessions live ONLY in temporary memory (never stored indefinitely).
# Structure: { session_id: { access_token, refresh_token, expires_at, user_id, user_name, created_at } }
USER_SESSIONS: Dict[str, Dict] = {}

# Short-lived OAuth CSRF state tokens: { state_token: { session_id, created_at } }
OAUTH_STATES: Dict[str, Dict] = {}


def cleanup_expired_sessions() -> None:
    """Remove expired temporary sessions so no old user data lingers in memory."""
    now = time.time()
    expired = [
        sid for sid, sess in USER_SESSIONS.items()
        if (now - sess.get("created_at", 0)) > SESSION_MAX_AGE_SECONDS
    ]
    for sid in expired:
        USER_SESSIONS.pop(sid, None)

    expired_states = [
        st for st, info in OAUTH_STATES.items()
        if (now - info.get("created_at", 0)) > 600
    ]
    for st in expired_states:
        OAUTH_STATES.pop(st, None)


def create_job(source_label: str) -> str:
    """Create a new background scan job and return its unique ID."""
    job_id = uuid.uuid4().hex[:10]
    JOBS[job_id] = {
        "id": job_id,
        "status": "queued",          # queued | downloading | scanning | done | cancelled | error
        "message": "Starting scan...",
        "source_name": source_label,
        "duration_label": "",
        "current_step": 0,
        "total_steps": 0,
        "percent": 0,
        "eta_seconds": None,
        "eta_label": "",
        "songs": [],                 # List of {artist, title, timestamp}
        "error": None,
        "fallback_upload": False,    # True when YouTube blocks cloud audio download
        "cancel_requested": False,
        "created_at": datetime.datetime.now().strftime("%Y-%m-%d %H:%M"),
    }
    return job_id


# =============================================================================
# 2. CREDENTIAL MANAGEMENT (Env vars first for online hosting; AppData locally)
# =============================================================================

def get_spotify_app_credentials(request: Optional[Request] = None) -> Dict[str, str]:
    """
    Load Spotify Developer App credentials securely on the server side.
    Priority:
      1. Environment variables (best for online hosting: Railway, Render, Fly.io)
      2. Local AppData config file (for local desktop use)
    """
    client_id = os.environ.get("SPOTIFY_CLIENT_ID", "").strip()
    client_secret = os.environ.get("SPOTIFY_CLIENT_SECRET", "").strip()
    redirect_uri = os.environ.get("SPOTIFY_REDIRECT_URI", "").strip()

    if (not client_id or not client_secret) and LOCAL_CONFIG_FILE.exists():
        try:
            saved = json.loads(LOCAL_CONFIG_FILE.read_text(encoding="utf-8"))
            client_id = client_id or saved.get("client_id", "").strip()
            client_secret = client_secret or saved.get("client_secret", "").strip()
            redirect_uri = redirect_uri or saved.get("redirect_uri", "").strip()
        except Exception:
            pass

    if not redirect_uri:
        public_url = os.environ.get("PUBLIC_URL", "").strip().rstrip("/")
        if public_url:
            redirect_uri = f"{public_url}/api/spotify/callback"
        elif request is not None:
            base = str(request.base_url).rstrip("/")
            redirect_uri = f"{base}/api/spotify/callback"
        else:
            redirect_uri = "http://127.0.0.1:8000/api/spotify/callback"

    return {
        "client_id": client_id,
        "client_secret": client_secret,
        "redirect_uri": redirect_uri,
        "managed_by_env": bool(os.environ.get("SPOTIFY_CLIENT_ID") and os.environ.get("SPOTIFY_CLIENT_SECRET")),
    }


def save_local_spotify_keys(client_id: str, client_secret: str, redirect_uri: str) -> None:
    """Save Spotify app keys locally in AppData (never exposed to third parties)."""
    APP_DATA_DIR.mkdir(parents=True, exist_ok=True)
    LOCAL_CONFIG_FILE.write_text(
        json.dumps(
            {
                "client_id": client_id,
                "client_secret": client_secret,
                "redirect_uri": redirect_uri,
            },
            indent=2,
        ),
        encoding="utf-8",
    )


# =============================================================================
# 3. MEDIA & TIME HELPERS (FFmpeg, duration reading, clip cutting, countdown)
# =============================================================================

def get_ffmpeg_path() -> str:
    """Find system FFmpeg or fall back to the copy bundled in imageio-ffmpeg."""
    system_ffmpeg = shutil.which("ffmpeg")
    if system_ffmpeg:
        return system_ffmpeg

    import imageio_ffmpeg
    return imageio_ffmpeg.get_ffmpeg_exe()


def format_timestamp(seconds: float) -> str:
    """Convert seconds (like 125) into a clean timestamp (02:05 or 01:02:05)."""
    total_seconds = int(seconds)
    hours, remainder = divmod(total_seconds, 3600)
    minutes, secs = divmod(remainder, 60)
    if hours > 0:
        return f"{hours:02d}:{minutes:02d}:{secs:02d}"
    return f"{minutes:02d}:{secs:02d}"


def format_countdown(seconds: Optional[float]) -> str:
    """Turn remaining seconds into a short, friendly countdown label."""
    if seconds is None:
        return ""
    secs = max(0, int(round(seconds)))
    if secs <= 2:
        return "Finishing up..."
    hours, rem = divmod(secs, 3600)
    minutes, s = divmod(rem, 60)
    if hours > 0:
        return f"~{hours}h {minutes}m left"
    if minutes > 0:
        return f"~{minutes}m {s:02d}s left"
    return f"~{s}s left"


def get_media_duration(file_path: str, ffmpeg_path: str) -> float:
    """Read the total length (in seconds) of any video or audio file using FFmpeg."""
    result = subprocess.run(
        [ffmpeg_path, "-i", file_path],
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="ignore",
    )
    match = re.search(r"Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)", result.stderr)
    if not match:
        raise ValueError("Could not read the duration of this video/audio file.")

    hours, minutes, secs = match.groups()
    return int(hours) * 3600 + int(minutes) * 60 + float(secs)


def extract_audio_clip(
    ffmpeg_path: str,
    source_path: str,
    start_seconds: float,
    clip_seconds: int,
    output_clip_path: str,
) -> bool:
    """Cut a short MP3 audio clip from the nonstop file at `start_seconds`."""
    cmd = [
        ffmpeg_path,
        "-y",
        "-ss", str(start_seconds),
        "-i", source_path,
        "-t", str(clip_seconds),
        "-vn",
        "-acodec", "libmp3lame",
        "-ar", "44100",
        "-ac", "2",
        "-b:a", "128k",
        "-loglevel", "error",
        output_clip_path,
    ]
    result = subprocess.run(cmd, capture_output=True, text=True)
    return result.returncode == 0 and os.path.exists(output_clip_path)


def is_direct_media_url(url: str) -> bool:
    """Return True if the link points directly to an audio/video file (.mp3, .mp4, etc.)."""
    path = urllib.parse.urlparse(url).path.lower()
    return path.endswith((".mp3", ".m4a", ".wav", ".ogg", ".flac", ".aac", ".mp4", ".webm", ".mkv"))


def split_artist_and_title(raw_text: str) -> Tuple[str, str]:
    """
    Split a tracklist line like 'Burna Boy - Last Last' into (artist, title).
    If no dash separator is found, treat the whole line as the song title.
    """
    cleaned = re.sub(r"^\s*\d+[\.\)]\s*", "", raw_text).strip()
    cleaned = cleaned.strip("-–—:|• ")
    for sep in (" - ", " – ", " — ", " | "):
        if sep in cleaned:
            artist, title = cleaned.split(sep, 1)
            if artist.strip() and title.strip():
                return artist.strip(), title.strip()
    return "Unknown Artist", cleaned


def parse_tracklist_from_description(description: str) -> List[Dict[str, str]]:
    """
    Look for timestamped song lines inside a video description, such as:
      00:00 Artist - Song Title
      03:45 - Artist - Song Title
      [1:02:10] Artist – Song Title
    """
    if not description:
        return []

    songs: List[Dict[str, str]] = []
    seen = set()
    # Matches optional brackets + timestamp (MM:SS or HH:MM:SS) + track text
    line_pattern = re.compile(
        r"^\s*[\[\(]?(\d{1,2}:\d{2}(?::\d{2})?)[\]\)]?\s*[-–—:|]?\s*(.+?)\s*$"
    )

    for line in description.splitlines():
        match = line_pattern.match(line.strip())
        if not match:
            continue
        ts, raw_label = match.groups()
        # Skip very short or non-song labels like "Intro" or links
        if len(raw_label) < 3 or raw_label.lower().startswith(("http://", "https://")):
            continue
        artist, title = split_artist_and_title(raw_label)
        if not title:
            continue
        key = make_song_key(artist, title)
        if key in seen:
            continue
        seen.add(key)
        songs.append({"artist": artist, "title": title, "timestamp": ts})

    return songs


def extract_metadata_tracklist_sync(url: str) -> Tuple[Optional[str], Optional[float], List[Dict[str, str]]]:
    """
    Fast metadata-only check (no audio download):
      1. Checks if the video already has Chapters with song names.
      2. Otherwise checks if the Description has a timestamped tracklist.
    Returns (title, duration_seconds, songs_list).
    """
    if is_direct_media_url(url):
        return None, None, []

    import yt_dlp

    ydl_opts = {
        "quiet": True,
        "no_warnings": True,
        "noplaylist": True,
        "skip_download": True,
    }
    try:
        with yt_dlp.YoutubeDL(ydl_opts) as ydl:
            info = ydl.extract_info(url, download=False)
    except Exception:
        return None, None, []

    if not isinstance(info, dict):
        return None, None, []

    title = info.get("title") or "Nonstop Mix"
    duration = info.get("duration")

    # 1) Try video chapters first (often the cleanest DJ tracklist on YouTube)
    chapters = info.get("chapters") or []
    if len(chapters) >= 2:
        chapter_songs: List[Dict[str, str]] = []
        seen = set()
        for ch in chapters:
            raw_title = (ch.get("title") or "").strip()
            if not raw_title or raw_title.lower() in ("intro", "outro"):
                continue
            artist, song_title = split_artist_and_title(raw_title)
            key = make_song_key(artist, song_title)
            if key in seen:
                continue
            seen.add(key)
            ts = format_timestamp(float(ch.get("start_time") or 0))
            chapter_songs.append({"artist": artist, "title": song_title, "timestamp": ts})
        if len(chapter_songs) >= 2:
            return title, duration, chapter_songs

    # 2) Fall back to parsing timestamped lines from the video description
    desc_songs = parse_tracklist_from_description(info.get("description") or "")
    if len(desc_songs) >= 2:
        return title, duration, desc_songs

    return title, duration, []


def download_audio_sync(url: str, temp_dir: str) -> Tuple[str, str]:
    """
    Download only the audio stream from a web link into a temporary folder.
    Supports direct .mp3/.mp4 URLs as well as Mixcloud, SoundCloud, and YouTube.
    """
    # Direct media links (e.g. https://site.com/mix.mp3) download directly without yt-dlp
    if is_direct_media_url(url):
        parsed = urllib.parse.urlparse(url)
        filename = Path(parsed.path).name or "mix.mp3"
        dest_path = os.path.join(temp_dir, filename)
        with httpx.stream("GET", url, follow_redirects=True, timeout=60) as resp:
            resp.raise_for_status()
            with open(dest_path, "wb") as f:
                for chunk in resp.iter_bytes(chunk_size=1024 * 256):
                    f.write(chunk)
        return dest_path, Path(filename).stem

    import yt_dlp

    output_template = os.path.join(temp_dir, "mix.%(ext)s")
    ydl_opts = {
        "format": "bestaudio/best",
        "outtmpl": output_template,
        "noplaylist": True,
        "quiet": True,
        "no_warnings": True,
    }
    try:
        with yt_dlp.YoutubeDL(ydl_opts) as ydl:
            info = ydl.extract_info(url, download=True)
            title = info.get("title") or "Nonstop Mix"
            downloaded_path = ydl.prepare_filename(info)
        return downloaded_path, title
    except Exception as err:
        err_text = str(err).lower()
        is_youtube = "youtube.com" in url.lower() or "youtu.be" in url.lower()
        if is_youtube and any(k in err_text for k in ("sign in", "bot", "403", "forbidden", "confirm")):
            raise RuntimeError("YOUTUBE_CLOUD_BLOCK") from err
        raise


# =============================================================================
# 4. BACKGROUND SONG SCANNER (Shazam recognition + live ETA countdown)
# =============================================================================

def make_song_key(artist: str, title: str) -> str:
    """Normalize artist + title so duplicate detections are caught reliably."""
    return re.sub(r"[^a-z0-9]", "", f"{artist} {title}".lower())


async def recognize_clip(shazam_client, clip_path: str) -> Optional[Dict[str, str]]:
    """Send one short audio clip to Shazam and return {artist, title} if matched."""
    recognize_fn = getattr(shazam_client, "recognize", None) or getattr(
        shazam_client, "recognize_song"
    )

    for attempt in range(2):
        try:
            response = await recognize_fn(clip_path)
            track = response.get("track") if isinstance(response, dict) else None
            if not track:
                return None

            title = (track.get("title") or "").strip()
            artist = (track.get("subtitle") or "Unknown Artist").strip()
            if not title:
                return None

            return {"artist": artist, "title": title}
        except Exception:
            if attempt == 0:
                await asyncio.sleep(2.0)
            else:
                return None
    return None


async def run_scan_job(
    job_id: str,
    url: Optional[str] = None,
    uploaded_file_path: Optional[str] = None,
    temp_dir: Optional[str] = None,
    step_seconds: int = 35,
    clip_seconds: int = 12,
    delay_seconds: float = 1.5,
) -> None:
    """Run the nonstop song scan in the background and update progress + countdown live."""
    from shazamio import Shazam

    job = JOBS[job_id]
    work_dir = temp_dir or tempfile.mkdtemp(prefix="nonstop_job_")

    try:
        ffmpeg_path = get_ffmpeg_path()

        if url:
            # Step 1: Try reading Chapters or Description tracklist first (instant!)
            job["status"] = "downloading"
            job["message"] = "Checking link for an existing tracklist..."
            job["eta_label"] = "Checking..."
            meta_title, meta_dur, instant_songs = await asyncio.to_thread(
                extract_metadata_tracklist_sync, url
            )
            if meta_title:
                job["source_name"] = meta_title
            if meta_dur:
                job["duration_label"] = format_timestamp(float(meta_dur))

            if instant_songs:
                job["songs"] = instant_songs
                job["status"] = "done"
                job["percent"] = 100
                job["eta_seconds"] = 0
                job["eta_label"] = "Instant match!"
                job["message"] = f"Done! Found {len(instant_songs)} songs instantly from the video's tracklist."
                return

            # Step 2: No tracklist in chapters/description -> download audio to scan
            job["message"] = "Downloading audio from link..."
            job["eta_label"] = "Calculating..."
            media_path, title = await asyncio.to_thread(download_audio_sync, url, work_dir)
            job["source_name"] = title
        elif uploaded_file_path:
            media_path = uploaded_file_path
        else:
            raise ValueError("No link or file was provided.")

        if job["cancel_requested"]:
            job["status"] = "cancelled"
            job["eta_seconds"] = None
            job["eta_label"] = ""
            job["message"] = "Scan cancelled."
            return

        duration = await asyncio.to_thread(get_media_duration, media_path, ffmpeg_path)
        timestamps = list(range(0, max(1, int(duration)), step_seconds))
        total_steps = len(timestamps)

        initial_eta = total_steps * (delay_seconds + 2.3)
        job["status"] = "scanning"
        job["duration_label"] = format_timestamp(duration)
        job["total_steps"] = total_steps
        job["eta_seconds"] = int(initial_eta)
        job["eta_label"] = format_countdown(initial_eta)
        job["message"] = f"Scanning {total_steps} segments across {job['duration_label']}..."

        shazam = Shazam()
        seen_keys = set()
        clip_path = os.path.join(work_dir, "sample.mp3")
        scan_started_at = time.monotonic()

        for idx, start_sec in enumerate(timestamps, start=1):
            if job["cancel_requested"]:
                job["status"] = "cancelled"
                job["eta_seconds"] = None
                job["eta_label"] = ""
                job["message"] = f"Scan stopped early. Found {len(job['songs'])} songs."
                return

            time_label = format_timestamp(start_sec)
            job["current_step"] = idx
            job["percent"] = int(((idx - 1) / total_steps) * 100)
            job["message"] = f"Listening at {time_label} ({idx}/{total_steps})..."

            ok = await asyncio.to_thread(
                extract_audio_clip, ffmpeg_path, media_path, start_sec, clip_seconds, clip_path
            )
            if ok:
                song = await recognize_clip(shazam, clip_path)
                if song:
                    key = make_song_key(song["artist"], song["title"])
                    if key not in seen_keys:
                        seen_keys.add(key)
                        job["songs"].append({
                            "artist": song["artist"],
                            "title": song["title"],
                            "timestamp": time_label,
                        })

            if idx < total_steps and delay_seconds > 0:
                await asyncio.sleep(delay_seconds)

            elapsed = time.monotonic() - scan_started_at
            avg_per_step = elapsed / idx
            remaining_steps = total_steps - idx
            eta_secs = avg_per_step * remaining_steps
            job["percent"] = int((idx / total_steps) * 100)
            job["eta_seconds"] = int(round(eta_secs))
            job["eta_label"] = format_countdown(eta_secs)

        job["status"] = "done"
        job["percent"] = 100
        job["eta_seconds"] = 0
        job["eta_label"] = "Done"
        job["message"] = f"Done! Found {len(job['songs'])} unique songs."

    except Exception as err:
        job["status"] = "error"
        job["eta_seconds"] = None
        job["eta_label"] = ""
        if str(err) == "YOUTUBE_CLOUD_BLOCK":
            job["fallback_upload"] = True
            job["error"] = "YouTube blocked this cloud server from downloading the audio."
            job["message"] = (
                "YouTube blocked this server from downloading the audio (and no tracklist was listed "
                "in the video description). Switch to 'Upload audio' and drop your MP3/MP4 file instead — "
                "or try a Mixcloud / SoundCloud link."
            )
        else:
            job["error"] = str(err)
            job["message"] = f"Something went wrong: {err}"
    finally:
        # Always delete temporary audio/clips immediately so nothing is kept on disk
        shutil.rmtree(work_dir, ignore_errors=True)


# =============================================================================
# 5. PER-USER SPOTIFY TOKEN HELPER
# =============================================================================

async def get_user_spotify_token(request: Request) -> Tuple[str, Dict]:
    """Return a valid access token for the current user's temporary session."""
    cleanup_expired_sessions()
    sid = request.cookies.get(SESSION_COOKIE_NAME) or request.headers.get("X-Session-Id")
    sess = USER_SESSIONS.get(sid) if sid else None

    if not sess or not sess.get("access_token"):
        raise HTTPException(status_code=401, detail="Please connect your Spotify account first.")

    if time.time() >= (sess.get("expires_at", 0) - 60):
        creds = get_spotify_app_credentials(request)
        refresh_token = sess.get("refresh_token")
        if not refresh_token or not creds["client_id"] or not creds["client_secret"]:
            USER_SESSIONS.pop(sid, None)
            raise HTTPException(status_code=401, detail="Session expired. Please reconnect Spotify.")

        async with httpx.AsyncClient(timeout=15) as client:
            res = await client.post(
                "https://accounts.spotify.com/api/token",
                data={
                    "grant_type": "refresh_token",
                    "refresh_token": refresh_token,
                    "client_id": creds["client_id"],
                    "client_secret": creds["client_secret"],
                },
            )
            if res.status_code != 200:
                USER_SESSIONS.pop(sid, None)
                raise HTTPException(status_code=401, detail="Could not refresh Spotify session. Please reconnect.")
            token_data = res.json()
            sess["access_token"] = token_data["access_token"]
            if token_data.get("refresh_token"):
                sess["refresh_token"] = token_data["refresh_token"]
            sess["expires_at"] = time.time() + int(token_data.get("expires_in", 3600))

    return sess["access_token"], sess


# =============================================================================
# 6. FASTAPI WEB SERVER & API ROUTES
# =============================================================================

app = FastAPI(title="Nonstop Finder")

# Allow requests from both hosted origins and local file:// testing
app.add_middleware(
    CORSMiddleware,
    allow_origin_regex=".*",
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)


class UrlScanRequest(BaseModel):
    url: str
    step_seconds: int = 35


class SpotifySetupRequest(BaseModel):
    client_id: str
    client_secret: str
    redirect_uri: str = ""


class SpotifyPlaylistRequest(BaseModel):
    name: str
    public: bool = False
    songs: List[Dict[str, str]]


# --- MinorTools Hub & Live Folder Discovery Routes ---

@app.get("/")
async def home_page():
    """Serve the MinorTools index launcher at `/` (falling back to nonstop_song_finder.html)."""
    index_file = Path(__file__).parent / "index.html"
    if index_file.exists():
        return FileResponse(index_file)
    if not HTML_FILE.exists():
        raise HTTPException(status_code=404, detail="nonstop_song_finder.html not found.")
    return FileResponse(HTML_FILE)


@app.get("/api/tools")
async def list_project_tools():
    """Scan the MinorTools folder on each request, update tools-manifest.js, and return all tools."""
    from server import sync_manifest

    tools = sync_manifest(Path(__file__).parent)
    return JSONResponse(
        {"ok": True, "source": "live-server", "tools": tools},
        headers={"Cache-Control": "no-store"},
    )


@app.get("/api/diagnostics/hardware")
async def diagnostics_hardware(request: Request):
    """Return deep local OS & hardware telemetry for `pc_diagnostics.html`."""
    from fastapi.responses import Response
    import pc_diagnostics

    client_host = (request.client.host if request.client else "") or ""
    is_local = client_host in ("127.0.0.1", "::1", "localhost") and not os.environ.get("K_SERVICE")
    snapshot = await asyncio.to_thread(pc_diagnostics.collect_full_hardware_snapshot)
    snapshot["isLocalMachine"] = is_local
    return JSONResponse(snapshot, headers={"Cache-Control": "no-store"})


@app.get("/api/diagnostics/netprobe")
async def diagnostics_netprobe_download(kb: int = 256):
    """Serve an uncached payload buffer for measuring network latency, jitter, and download Mbps."""
    from fastapi.responses import Response
    import pc_diagnostics

    payload = pc_diagnostics.generate_netprobe_bytes(kb)
    return Response(
        content=payload,
        media_type="application/octet-stream",
        headers={"Cache-Control": "no-store"},
    )


@app.post("/api/diagnostics/netprobe")
async def diagnostics_netprobe_upload(request: Request):
    """Accept an upload probe buffer to measure client upload throughput."""
    body = await request.body()
    return JSONResponse(
        {"ok": True, "receivedBytes": len(body), "ts": time.time()},
        headers={"Cache-Control": "no-store"},
    )


@app.get("/favicon.ico")
async def favicon():
    """Serve the MinorTools SVG icon so browser tabs always show a crisp favicon."""
    svg = (
        "<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 64 64'>"
        "<rect width='64' height='64' rx='16' fill='#0f172a'/>"
        "<path d='M20 24h24M20 32h16M20 40h20' stroke='#34d399' stroke-width='5' stroke-linecap='round'/>"
        "</svg>"
    )
    return HTMLResponse(content=svg, media_type="image/svg+xml")


@app.get("/api/health")
async def health_check():
    """Health check for frontend status indicator and online hosting platforms."""
    return JSONResponse({"ok": True})


@app.post("/api/scan/url")
async def start_url_scan(payload: UrlScanRequest):
    """Start a background scan from an online link (YouTube, SoundCloud, Mixcloud, etc.)."""
    url = payload.url.strip()
    if not (url.startswith("http://") or url.startswith("https://")):
        raise HTTPException(status_code=400, detail="Please enter a valid http:// or https:// link.")

    # Do not allow Spotify links (per Developer Terms: no stream ripping from Spotify)
    if "open.spotify.com" in url.lower() or "spotify.com" in url.lower():
        raise HTTPException(
            status_code=400,
            detail="Spotify links cannot be scanned. Please paste a DJ mix link from YouTube, SoundCloud, or Mixcloud.",
        )

    step = max(15, min(120, payload.step_seconds))
    job_id = create_job(url)
    asyncio.create_task(run_scan_job(job_id=job_id, url=url, step_seconds=step))
    return JSONResponse({"job_id": job_id})


@app.post("/api/scan/file")
async def start_file_scan(
    file: UploadFile = File(...),
    step_seconds: int = Form(35),
):
    """Start a background scan from an uploaded video or audio file."""
    if not file.filename:
        raise HTTPException(status_code=400, detail="No file selected.")

    step = max(15, min(120, step_seconds))
    temp_dir = tempfile.mkdtemp(prefix="nonstop_upload_")
    safe_ext = Path(file.filename).suffix or ".mp3"
    saved_path = os.path.join(temp_dir, f"upload{safe_ext}")

    with open(saved_path, "wb") as out_file:
        while chunk := await file.read(1024 * 1024):
            out_file.write(chunk)

    job_id = create_job(Path(file.filename).stem)
    asyncio.create_task(
        run_scan_job(
            job_id=job_id,
            uploaded_file_path=saved_path,
            temp_dir=temp_dir,
            step_seconds=step,
        )
    )
    return JSONResponse({"job_id": job_id})


@app.get("/api/jobs/{job_id}")
async def get_job_status(job_id: str):
    """Return live progress, countdown, and found songs for a background scan."""
    job = JOBS.get(job_id)
    if not job:
        raise HTTPException(status_code=404, detail="Scan job not found.")
    return JSONResponse(job)


@app.post("/api/jobs/{job_id}/cancel")
async def cancel_job(job_id: str):
    """Ask a running background scan to stop gracefully."""
    job = JOBS.get(job_id)
    if not job:
        raise HTTPException(status_code=404, detail="Scan job not found.")
    job["cancel_requested"] = True
    return JSONResponse({"ok": True})


# --- Compliant Spotify OAuth & Playlist Routes ---

@app.get("/api/spotify/status")
async def spotify_status(request: Request):
    """Check whether server Spotify keys are configured and if THIS user is signed in."""
    cleanup_expired_sessions()
    creds = get_spotify_app_credentials(request)
    sid = request.cookies.get(SESSION_COOKIE_NAME) or request.headers.get("X-Session-Id")
    sess = USER_SESSIONS.get(sid) if sid else None

    return JSONResponse({
        "configured": bool(creds["client_id"] and creds["client_secret"]),
        "managed_by_env": creds["managed_by_env"],
        "connected": bool(sess and sess.get("access_token")),
        "user_name": (sess or {}).get("user_name", ""),
        "redirect_uri": creds["redirect_uri"],
    })


@app.post("/api/spotify/setup")
async def spotify_setup(payload: SpotifySetupRequest, request: Request):
    """Save local Spotify Developer App keys (disabled when managed by online env vars)."""
    creds = get_spotify_app_credentials(request)
    if creds["managed_by_env"]:
        raise HTTPException(status_code=403, detail="Spotify keys are managed securely by the server.")

    cid = payload.client_id.strip()
    secret = payload.client_secret.strip()
    if not cid or not secret:
        raise HTTPException(status_code=400, detail="Both Client ID and Client Secret are required.")

    redirect_uri = payload.redirect_uri.strip() or creds["redirect_uri"]
    save_local_spotify_keys(cid, secret, redirect_uri)
    return JSONResponse({"ok": True})


@app.get("/api/spotify/login")
async def spotify_login(request: Request, consent: str = ""):
    """
    Redirect the user to Spotify's official login page ONLY after they explicitly
    accepted the End-User Agreement, Privacy Policy, and permission notice.
    """
    if consent != "accepted":
        return HTMLResponse(
            "<h3>Permission Required</h3>"
            "<p>You must review and accept the End-User Agreement &amp; Privacy Policy before connecting Spotify.</p>",
            status_code=400,
        )

    creds = get_spotify_app_credentials(request)
    if not creds["client_id"] or not creds["client_secret"]:
        return HTMLResponse(
            "<h3>Spotify is not configured on this server yet.</h3>",
            status_code=400,
        )

    # Create a temporary CSRF state token tied to a fresh or existing session ID
    sid = request.cookies.get(SESSION_COOKIE_NAME) or secrets.token_urlsafe(24)
    state_token = secrets.token_urlsafe(20)
    OAUTH_STATES[state_token] = {"session_id": sid, "created_at": time.time()}

    # Request ONLY the minimum scopes required to create and populate a playlist
    params = urllib.parse.urlencode({
        "client_id": creds["client_id"],
        "response_type": "code",
        "redirect_uri": creds["redirect_uri"],
        "scope": "playlist-modify-public playlist-modify-private",
        "state": state_token,
        "show_dialog": "true",
    })
    return RedirectResponse(f"https://accounts.spotify.com/authorize?{params}")


@app.get("/api/spotify/callback")
async def spotify_callback(
    request: Request,
    code: Optional[str] = None,
    state: Optional[str] = None,
    error: Optional[str] = None,
):
    """Handle Spotify OAuth callback, create a temporary HttpOnly session, and confirm."""
    if error or not code or not state:
        return HTMLResponse(
            f"<h3>Spotify connection was cancelled or failed ({error or 'invalid request'}).</h3>"
            "<p>No data was stored. You can close this tab.</p>",
            status_code=400,
        )

    state_info = OAUTH_STATES.pop(state, None)
    if not state_info:
        return HTMLResponse("<h3>Login session expired. Please try connecting again.</h3>", status_code=400)

    sid = state_info["session_id"]
    creds = get_spotify_app_credentials(request)

    async with httpx.AsyncClient(timeout=15) as client:
        token_res = await client.post(
            "https://accounts.spotify.com/api/token",
            data={
                "grant_type": "authorization_code",
                "code": code,
                "redirect_uri": creds["redirect_uri"],
                "client_id": creds["client_id"],
                "client_secret": creds["client_secret"],
            },
        )
        if token_res.status_code != 200:
            return HTMLResponse(
                f"<h3>Could not complete Spotify sign-in:</h3><pre>{token_res.text}</pre>",
                status_code=400,
            )

        token_data = token_res.json()
        access_token = token_data["access_token"]

        # Read only the user's ID and display name (minimum data needed to create a playlist)
        me_res = await client.get(
            "https://api.spotify.com/v1/me",
            headers={"Authorization": f"Bearer {access_token}"},
        )
        me_data = me_res.json() if me_res.status_code == 200 else {}

    # Store session temporarily in memory only
    USER_SESSIONS[sid] = {
        "access_token": access_token,
        "refresh_token": token_data.get("refresh_token", ""),
        "expires_at": time.time() + int(token_data.get("expires_in", 3600)),
        "user_id": me_data.get("id", ""),
        "user_name": me_data.get("display_name") or me_data.get("id") or "Spotify User",
        "created_at": time.time(),
    }

    html = HTMLResponse(
        f"""
        <html>
          <body style="font-family:sans-serif;background:#080b14;color:#eef2ff;display:flex;align-items:center;justify-content:center;height:100vh;text-align:center;">
            <div>
              <h2 style="color:#34d399;">Spotify Connected!</h2>
              <p style="color:#94a3b8;margin-top:8px;">You can close this tab and return to Nonstop Finder.</p>
              <script>
                // Also notify opener window for local file:// mode
                if (window.opener) {{
                  window.opener.postMessage({{ type: "nf_spotify_connected", sessionId: "{sid}" }}, "*");
                }}
                setTimeout(() => window.close(), 1200);
              </script>
            </div>
          </body>
        </html>
        """
    )
    # Secure HttpOnly cookie for online use (so JS cannot steal the session token)
    is_https = request.url.scheme == "https" or request.headers.get("x-forwarded-proto") == "https"
    html.set_cookie(
        key=SESSION_COOKIE_NAME,
        value=sid,
        max_age=SESSION_MAX_AGE_SECONDS,
        httponly=True,
        samesite="lax",
        secure=is_https,
    )
    return html


@app.post("/api/spotify/disconnect")
async def spotify_disconnect(request: Request):
    """
    Immediately stop processing and permanently delete all Spotify data
    for this user (exceeds the 5-day deletion requirement with instant deletion).
    """
    sid = request.cookies.get(SESSION_COOKIE_NAME) or request.headers.get("X-Session-Id")
    if sid:
        USER_SESSIONS.pop(sid, None)

    res = JSONResponse({"ok": True, "deleted": True})
    res.delete_cookie(SESSION_COOKIE_NAME)
    return res


@app.post("/api/spotify/create-playlist")
async def spotify_create_playlist(payload: SpotifyPlaylistRequest, request: Request):
    """
    Search Spotify in real time for each found track, create a playlist in the user's
    account, and add the matched tracks. Zero Spotify content is stored or cached.
    """
    if not payload.songs:
        raise HTTPException(status_code=400, detail="Your song list is empty.")

    token, sess = await get_user_spotify_token(request)
    headers = {"Authorization": f"Bearer {token}", "Content-Type": "application/json"}

    async with httpx.AsyncClient(timeout=20) as client:
        user_id = sess.get("user_id")
        if not user_id:
            me_res = await client.get("https://api.spotify.com/v1/me", headers=headers)
            if me_res.status_code != 200:
                raise HTTPException(status_code=401, detail="Could not read Spotify profile. Please reconnect.")
            user_id = me_res.json()["id"]
            sess["user_id"] = user_id

        track_uris: List[str] = []
        not_found: List[str] = []

        for song in payload.songs:
            artist = (song.get("artist") or "").strip()
            title = (song.get("title") or "").strip()
            if not title:
                continue

            query = f"track:{title} artist:{artist}" if artist else title
            search_res = await client.get(
                "https://api.spotify.com/v1/search",
                headers=headers,
                params={"q": query, "type": "track", "limit": 1},
            )
            items = search_res.json().get("tracks", {}).get("items", []) if search_res.status_code == 200 else []

            if not items and artist:
                fallback_res = await client.get(
                    "https://api.spotify.com/v1/search",
                    headers=headers,
                    params={"q": f"{artist} {title}", "type": "track", "limit": 1},
                )
                items = fallback_res.json().get("tracks", {}).get("items", []) if fallback_res.status_code == 200 else []

            if items:
                uri = items[0]["uri"]
                if uri not in track_uris:
                    track_uris.append(uri)
            else:
                not_found.append(f"{artist} - {title}" if artist else title)

        if not track_uris:
            raise HTTPException(status_code=404, detail="None of those songs were found on Spotify.")

        playlist_name = payload.name.strip() or "Nonstop Mix Tracklist"
        create_res = await client.post(
            f"https://api.spotify.com/v1/users/{user_id}/playlists",
            headers=headers,
            json={
                "name": playlist_name,
                "description": "Created with Nonstop Finder",
                "public": payload.public,
            },
        )
        if create_res.status_code not in (200, 201):
            raise HTTPException(status_code=400, detail=f"Could not create playlist: {create_res.text}")

        playlist_data = create_res.json()
        playlist_id = playlist_data["id"]
        playlist_url = playlist_data.get("external_urls", {}).get("spotify", "")

        for i in range(0, len(track_uris), 100):
            batch = track_uris[i : i + 100]
            add_res = await client.post(
                f"https://api.spotify.com/v1/playlists/{playlist_id}/tracks",
                headers=headers,
                json={"uris": batch},
            )
            if add_res.status_code not in (200, 201):
                raise HTTPException(status_code=400, detail=f"Created playlist, but failed adding songs: {add_res.text}")

    return JSONResponse({
        "ok": True,
        "playlist_url": playlist_url,
        "added_count": len(track_uris),
        "not_found": not_found,
    })


# Catch-all static route (placed after all `/api/*` endpoints) so clicking any tool card
# on `index.html` serves that tool's `.html` file or subfolder assets safely.
@app.get("/{resource_path:path}")
async def serve_project_tool_asset(resource_path: str):
    """Serve any HTML tool or static asset placed inside the MinorTools folder."""
    from server import resolve_safe_static_file

    target = resolve_safe_static_file(resource_path, Path(__file__).parent)
    if target is None:
        raise HTTPException(status_code=404, detail="Tool or resource not found.")
    return FileResponse(target, headers={"Cache-Control": "no-cache"})


# =============================================================================
# 7. SERVER ENTRYPOINT (Works locally AND on online cloud hosts)
# =============================================================================

if __name__ == "__main__":
    # When hosted online (PORT env var set), listen on 0.0.0.0; locally listen on 127.0.0.1
    default_host = "0.0.0.0" if os.environ.get("PORT") else "127.0.0.1"
    host = os.environ.get("HOST", default_host)
    port = int(os.environ.get("PORT", "8000"))

    url = f"http://{host}:{port}"
    print(f"Nonstop Finder server running at: {url}")

    if host in ("127.0.0.1", "localhost") and not os.environ.get("NO_BROWSER"):
        webbrowser.open(url)

    uvicorn.run(app, host=host, port=port)
