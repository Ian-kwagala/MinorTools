#!/usr/bin/env python3
"""
MinorTools Hub Server & Automatic Tool Discovery Engine
-------------------------------------------------------
Automatically discovers every tool added to the MinorTools folder:
  - Any top-level `*.html` / `*.htm` file (except `index.html`)
  - Any subfolder containing an `index.html` (or single `.html` entry file)

Features:
  1. `python3 server.py`
     Starts the MinorTools web server (uses FastAPI + Nonstop Finder API if
     installed, or falls back cleanly to Python's built-in HTTP server with
     zero external dependencies).
  2. `python3 server.py --sync`
     Scans the folder and updates `tools-manifest.js` for static hosting /
     GitHub Pages / direct `file://` usage.
"""

from __future__ import annotations

import argparse
import datetime
import html
import json
import mimetypes
import os
import re
import sys
import time
import urllib.parse
import webbrowser
from html.parser import HTMLParser
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any, Dict, List, Optional


# =============================================================================
# 1. CONFIGURATION & SAFETY ALLOWLISTS
# =============================================================================

# Base project folder where `index.html` and all tool files live
ROOT_DIR = Path(__file__).resolve().parent

# Include pre-packaged `./vendor` dependencies automatically on Cloud Run (`--no-build`)
VENDOR_DIR = ROOT_DIR / "vendor"
if VENDOR_DIR.is_dir() and str(VENDOR_DIR) not in sys.path:
    sys.path.insert(0, str(VENDOR_DIR))

# Pre-generated JavaScript manifest so `index.html` also works offline via `file://`
MANIFEST_FILE = ROOT_DIR / "tools-manifest.js"

# HTML pages that belong to site navigation/errors rather than individual tools
EXCLUDED_HTML_FILES = {
    "index.html",
    "index.htm",
    "404.html",
}

# Support, build, and asset folders that should not be treated as standalone tools
EXCLUDED_DIRS = {
    ".git",
    ".github",
    ".vscode",
    ".idea",
    "__pycache__",
    "node_modules",
    "venv",
    ".venv",
    "env",
    "dist",
    "build",
    "assets",
    "static",
    "css",
    "js",
    "img",
    "images",
    "icons",
    "lib",
    "vendor",
}

# File extensions allowed to be served to browsers (protects `.py`, `.env`, `.git`, etc.)
SAFE_STATIC_EXTENSIONS = {
    ".html",
    ".htm",
    ".css",
    ".js",
    ".mjs",
    ".json",
    ".svg",
    ".png",
    ".jpg",
    ".jpeg",
    ".gif",
    ".webp",
    ".ico",
    ".woff",
    ".woff2",
    ".ttf",
    ".otf",
    ".txt",
    ".mp3",
    ".mp4",
    ".wav",
    ".webm",
    ".wasm",
}


# =============================================================================
# 2. HTML METADATA PARSER (Reads title, description, and icon from each tool)
# =============================================================================

class ToolHTMLMetadataParser(HTMLParser):
    """Lightweight stdlib HTML parser that extracts title, description, icon, and meta tags."""

    def __init__(self) -> None:
        super().__init__()
        # Extracted metadata fields populated while scanning the HTML document
        self.meta: Dict[str, str] = {}
        self.icon_href: str = ""
        self.title_text: str = ""
        self.h1_text: str = ""
        self.subtitle_text: str = ""
        self.first_p_text: str = ""

        # Internal state flags tracking which HTML element the parser is currently inside
        self._in_title = False
        self._in_h1 = False
        self._in_p = False
        self._current_p_class = ""
        self._p_buffer: List[str] = []
        self._skip_depth = 0

    def handle_starttag(self, tag: str, attrs: List[tuple[str, Optional[str]]]) -> None:
        tag_lower = tag.lower()
        attr_map = {k.lower(): (v or "") for k, v in attrs}

        # Ignore text inside <script>, <style>, <svg>, or <noscript> blocks
        if tag_lower in ("script", "style", "svg", "noscript"):
            self._skip_depth += 1
            return

        if self._skip_depth > 0:
            return

        # Capture <meta name="..." content="..."> or <meta property="..." content="...">
        if tag_lower == "meta":
            name = (attr_map.get("name") or attr_map.get("property") or "").strip().lower()
            content = attr_map.get("content", "").strip()
            if name and content and name not in self.meta:
                self.meta[name] = content

        # Capture the tool's favicon (<link rel="icon" href="...">) for its card thumbnail
        elif tag_lower == "link":
            rel = attr_map.get("rel", "").lower()
            href = attr_map.get("href", "").strip()
            if "icon" in rel and href and not self.icon_href:
                self.icon_href = href

        # Begin recording <title>, first <h1>, or <p> paragraphs
        elif tag_lower == "title" and not self.title_text:
            self._in_title = True
        elif tag_lower == "h1" and not self.h1_text:
            self._in_h1 = True
        elif tag_lower == "p":
            self._in_p = True
            self._current_p_class = attr_map.get("class", "").lower()
            self._p_buffer = []

    def handle_endtag(self, tag: str) -> None:
        tag_lower = tag.lower()

        # Exit ignored <script>/<style>/<svg>/<noscript> blocks
        if tag_lower in ("script", "style", "svg", "noscript") and self._skip_depth > 0:
            self._skip_depth -= 1
            return

        if tag_lower == "title":
            self._in_title = False
        elif tag_lower == "h1":
            self._in_h1 = False
        elif tag_lower == "p" and self._in_p:
            # Save explicit `.subtitle` / `.tagline` paragraphs or the first descriptive paragraph
            self._in_p = False
            text = _clean_whitespace("".join(self._p_buffer))
            if text:
                if ("subtitle" in self._current_p_class or "tagline" in self._current_p_class) and not self.subtitle_text:
                    self.subtitle_text = text
                elif not self.first_p_text and len(text) >= 16:
                    self.first_p_text = text
            self._p_buffer = []

    def handle_data(self, data: str) -> None:
        # Append visible text content into whichever tag buffer is currently active
        if self._skip_depth > 0:
            return
        if self._in_title:
            self.title_text += data
        elif self._in_h1:
            self.h1_text += " " + data
        elif self._in_p:
            self._p_buffer.append(data)


# =============================================================================
# 3. METADATA EXTRACTION & AUTO-CATEGORIZATION HELPERS
# =============================================================================

def _clean_whitespace(value: str) -> str:
    """Decode HTML entities and collapse repeated spaces/newlines into single spaces."""
    return re.sub(r"\s+", " ", html.unescape(value or "")).strip()


def _humanize_slug(slug: str) -> str:
    """Convert a filename slug like `mp4-to-mp3` into a readable title (`MP4 To MP3`)."""
    words = re.split(r"[-_\s]+", slug.strip())
    acronyms = {"mp3", "mp4", "pdf", "csv", "json", "html", "css", "js", "api", "qr", "url", "ui", "ai", "bmi"}
    formatted = []
    for word in words:
        if not word:
            continue
        if word.lower() in acronyms:
            formatted.append(word.upper())
        else:
            formatted.append(word.capitalize())
    return " ".join(formatted) or "Untitled Tool"


def _infer_category(name: str, description: str, slug: str) -> str:
    """Automatically assign a category chip based on keywords in the tool's title/description."""
    combined = f"{name} {description} {slug}".lower()
    if any(k in combined for k in ("mp3", "mp4", "audio", "music", "song", "video", "media", "mix", "playlist", "spotify", "wav")):
        return "Audio & Media"
    if any(k in combined for k in ("image", "photo", "png", "jpg", "svg", "color", "crop", "resize")):
        return "Image & Design"
    if any(k in combined for k in ("json", "regex", "base64", "code", "jwt", "api", "hash", "uuid", "diff", "sql")):
        return "Developer"
    if any(k in combined for k in ("pdf", "doc", "text", "markdown", "word", "note", "csv")):
        return "Documents & Text"
    if any(k in combined for k in ("calc", "unit", "currency", "timer", "clock", "convert")):
        return "Converters & Math"
    return "Utilities"


def extract_tool_info(html_path: Path, root_dir: Path = ROOT_DIR) -> Dict[str, Any]:
    """Read an HTML file and extract structured metadata for the MinorTools index page."""
    rel_path = html_path.relative_to(root_dir).as_posix()
    is_subfolder = "/" in rel_path
    slug = html_path.parent.name if (is_subfolder and html_path.stem.lower() == "index") else html_path.stem

    # Read up to the first 90 KB of the HTML file to parse its head and hero text quickly
    try:
        raw_html = html_path.read_text(encoding="utf-8", errors="ignore")
    except Exception:
        raw_html = ""

    parser = ToolHTMLMetadataParser()
    try:
        parser.feed(raw_html[:90000])
    except Exception:
        pass

    raw_title = _clean_whitespace(parser.title_text)
    h1_title = _clean_whitespace(parser.h1_text)
    title_tagline = ""

    # If <title> includes a separator (e.g. "Nonstop Finder — Every song in the mix"),
    # split out the clean tool name and keep the tagline as a fallback description.
    for sep in (" — ", " – ", " | ", " - "):
        if sep in raw_title:
            left, right = raw_title.split(sep, 1)
            if left.strip():
                raw_title = left.strip()
                title_tagline = right.strip()
                break

    # Priority order for tool display name
    name = (
        parser.meta.get("tool-name")
        or parser.meta.get("application-name")
        or raw_title
        or h1_title
        or _humanize_slug(slug)
    )

    # Priority order for tool card summary description
    description = (
        parser.meta.get("tool-description")
        or parser.meta.get("description")
        or parser.meta.get("og:description")
        or parser.subtitle_text
        or parser.first_p_text
        or title_tagline
        or f"Open {name} directly in your browser."
    )

    # Detect whether this tool uses a Python backend script or runs 100% in the browser
    companion_py = (
        html_path.with_suffix(".py").exists()
        or (is_subfolder and any(p.suffix == ".py" for p in html_path.parent.glob("*.py")))
    )
    uses_backend_api = companion_py or ("/api/" in raw_html and "fetch(" in raw_html)
    runtime = parser.meta.get("tool-runtime") or ("Python + Web" if uses_backend_api else "Browser")

    category = parser.meta.get("tool-category") or _infer_category(name, description, slug)

    # Resolve relative icon paths when a tool lives inside its own subfolder
    icon = parser.meta.get("tool-icon") or parser.icon_href or ""
    if icon and not icon.startswith(("data:", "http://", "https://", "/")):
        if is_subfolder:
            icon = f"{html_path.parent.relative_to(root_dir).as_posix()}/{icon.lstrip('./')}"

    stat = html_path.stat()
    updated_iso = datetime.datetime.fromtimestamp(stat.st_mtime, tz=datetime.timezone.utc).strftime(
        "%Y-%m-%dT%H:%M:%SZ"
    )

    return {
        "id": slug,
        "name": name,
        "description": description,
        "href": rel_path,
        "category": category,
        "runtime": runtime,
        "icon": icon,
        "updatedAt": updated_iso,
    }


# =============================================================================
# 4. PROJECT FOLDER SCANNER & MANIFEST SYNC
# =============================================================================

def discover_tools(root_dir: Path = ROOT_DIR) -> List[Dict[str, Any]]:
    """Scan `root_dir` for all standalone `.html` tools and tool subfolders."""
    discovered: List[Dict[str, Any]] = []

    if not root_dir.exists():
        return discovered

    for entry in sorted(root_dir.iterdir(), key=lambda p: p.name.lower()):
        # Skip hidden files/folders (starting with `.`) and private templates (starting with `_`)
        if entry.name.startswith((".", "_")):
            continue

        # Case 1: Top-level `.html` / `.htm` tool file in the MinorTools root folder
        if entry.is_file() and entry.suffix.lower() in (".html", ".htm"):
            lower_name = entry.name.lower()
            if lower_name in EXCLUDED_HTML_FILES or lower_name.startswith("google"):
                continue
            discovered.append(extract_tool_info(entry, root_dir))

        # Case 2: Multi-file tool placed in its own subfolder (e.g. `my-tool/index.html`)
        elif entry.is_dir() and entry.name.lower() not in EXCLUDED_DIRS:
            index_candidate = entry / "index.html"
            named_candidate = entry / f"{entry.name}.html"
            target_html: Optional[Path] = None

            if index_candidate.is_file():
                target_html = index_candidate
            elif named_candidate.is_file():
                target_html = named_candidate
            else:
                # If a subfolder contains exactly one `.html` file, treat that file as its entry page
                html_files = sorted(
                    f for f in entry.glob("*.html")
                    if not f.name.startswith((".", "_")) and f.name.lower() != "404.html"
                )
                if len(html_files) == 1:
                    target_html = html_files[0]

            if target_html is not None:
                discovered.append(extract_tool_info(target_html, root_dir))

    # Sort tools alphabetically by display name for consistent rendering
    discovered.sort(key=lambda item: item["name"].lower())
    return discovered


def sync_manifest(root_dir: Path = ROOT_DIR, tools: Optional[List[Dict[str, Any]]] = None) -> List[Dict[str, Any]]:
    """Write `tools-manifest.js` whenever the discovered list of tools changes."""
    tool_list = tools if tools is not None else discover_tools(root_dir)

    # Omit volatile `updatedAt` timestamps in the committed manifest so git diffs stay clean
    comparable = [{k: v for k, v in t.items() if k != "updatedAt"} for t in tool_list]

    payload_json = json.dumps(comparable, indent=2, ensure_ascii=False)
    js_content = (
        "// Auto-generated by server.py — do not edit manually.\n"
        "// Any new .html tool (or <folder>/index.html) placed in MinorTools is indexed automatically.\n"
        "// Loaded by index.html for instant initial rendering and offline file:// support.\n"
        f"window.MINOR_TOOLS_MANIFEST = {payload_json};\n"
    )

    manifest_path = root_dir / "tools-manifest.js"
    existing = ""
    if manifest_path.exists():
        try:
            existing = manifest_path.read_text(encoding="utf-8")
        except Exception:
            existing = ""

    # Only rewrite the file on disk when tool metadata actually changed
    if existing != js_content:
        try:
            manifest_path.write_text(js_content, encoding="utf-8")
        except OSError:
            pass

    return tool_list


# =============================================================================
# 5. SAFE STATIC FILE RESOLVER & ZERO-DEPENDENCY FALLBACK SERVER
# =============================================================================

def resolve_safe_static_file(rel_url_path: str, root_dir: Path = ROOT_DIR) -> Optional[Path]:
    """
    Safely map a requested URL path to a static file inside `root_dir`.
    Blocks directory traversal (`..`), hidden dot-files, and non-web source files.
    """
    cleaned = urllib.parse.unquote(rel_url_path).strip("/")
    if not cleaned:
        index_file = root_dir / "index.html"
        return index_file if index_file.is_file() else None

    # Block hidden directories/files (like `.git` or `.env`) and Python cache folders
    parts = Path(cleaned).parts
    if any(part.startswith(".") or part in ("__pycache__",) for part in parts):
        return None

    # Ensure the resolved real path stays strictly inside `root_dir`
    candidate = (root_dir / cleaned).resolve()
    try:
        candidate.relative_to(root_dir.resolve())
    except ValueError:
        return None

    # Support folder URLs like `/my-tool/` by resolving `index.html` inside that folder
    if candidate.is_dir():
        candidate = candidate / "index.html"

    if not candidate.is_file():
        return None

    if candidate.suffix.lower() not in SAFE_STATIC_EXTENSIONS:
        return None

    return candidate


def run_stdlib_server(host: str, port: int) -> None:
    """
    Run a multi-threaded HTTP server using only Python's standard library.
    Used automatically on computers where FastAPI/Uvicorn have not been installed yet.
    """
    default_favicon_svg = (
        "<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 64 64'>"
        "<rect width='64' height='64' rx='16' fill='#0f172a'/>"
        "<path d='M18 23h28M18 32h18M18 41h23' stroke='#34d399' stroke-width='5' stroke-linecap='round'/>"
        "</svg>"
    ).encode("utf-8")

    class MinorToolsHandler(SimpleHTTPRequestHandler):
        def __init__(self, *args: Any, **kwargs: Any) -> None:
            super().__init__(*args, directory=str(ROOT_DIR), **kwargs)

        def _send_cors_headers(self) -> None:
            """Allow `file://` or hosted frontends to reach a local `127.0.0.1:8000` hardware agent."""
            origin = self.headers.get("Origin") or "*"
            self.send_header("Access-Control-Allow-Origin", origin)
            self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
            self.send_header("Access-Control-Allow-Headers", "Content-Type")

        def do_OPTIONS(self) -> None:
            self.send_response(204)
            self._send_cors_headers()
            self.end_headers()

        def do_POST(self) -> None:
            parsed = urllib.parse.urlparse(self.path)

            # Upload bandwidth probe endpoint for PC Diagnostics network speed test
            if parsed.path == "/api/diagnostics/netprobe":
                length = int(self.headers.get("Content-Length") or "0")
                received = len(self.rfile.read(min(length, 8 * 1024 * 1024))) if length > 0 else 0
                body = json.dumps({"ok": True, "receivedBytes": received, "ts": time.time()}).encode("utf-8")
                self.send_response(200)
                self._send_cors_headers()
                self.send_header("Content-Type", "application/json; charset=utf-8")
                self.send_header("Cache-Control", "no-store")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
                return

            self.send_error(404, "Endpoint not found")

        def do_GET(self) -> None:
            parsed = urllib.parse.urlparse(self.path)

            # Live folder discovery API endpoint called by `index.html`
            if parsed.path == "/api/tools":
                tools = sync_manifest(ROOT_DIR)
                body = json.dumps({"ok": True, "source": "live-server", "tools": tools}).encode("utf-8")
                self.send_response(200)
                self._send_cors_headers()
                self.send_header("Content-Type", "application/json; charset=utf-8")
                self.send_header("Cache-Control", "no-store")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
                return

            # Deep OS & hardware telemetry endpoint for `pc_diagnostics.html`
            if parsed.path == "/api/diagnostics/hardware":
                import pc_diagnostics

                client_ip = self.client_address[0] if self.client_address else ""
                is_local = client_ip in ("127.0.0.1", "::1", "localhost") and not os.environ.get("K_SERVICE")
                snapshot = pc_diagnostics.collect_full_hardware_snapshot()
                snapshot["isLocalMachine"] = is_local
                body = json.dumps(snapshot).encode("utf-8")
                self.send_response(200)
                self._send_cors_headers()
                self.send_header("Content-Type", "application/json; charset=utf-8")
                self.send_header("Cache-Control", "no-store")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
                return

            # Latency & download speed probe endpoint for `pc_diagnostics.html`
            if parsed.path == "/api/diagnostics/netprobe":
                import pc_diagnostics

                qs = urllib.parse.parse_qs(parsed.query)
                kb = int((qs.get("kb") or ["256"])[0])
                payload = pc_diagnostics.generate_netprobe_bytes(kb)
                self.send_response(200)
                self._send_cors_headers()
                self.send_header("Content-Type", "application/octet-stream")
                self.send_header("Cache-Control", "no-store")
                self.send_header("Content-Length", str(len(payload)))
                self.end_headers()
                self.wfile.write(payload)
                return

            # Basic health check endpoint
            if parsed.path == "/api/health":
                body = json.dumps({"ok": True, "mode": "stdlib"}).encode("utf-8")
                self.send_response(200)
                self._send_cors_headers()
                self.send_header("Content-Type", "application/json; charset=utf-8")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
                return

            # Default SVG favicon so newly added bare HTML tools never hit a 404 on `/favicon.ico`
            if parsed.path == "/favicon.ico" and not (ROOT_DIR / "favicon.ico").is_file():
                self.send_response(200)
                self.send_header("Content-Type", "image/svg+xml")
                self.send_header("Content-Length", str(len(default_favicon_svg)))
                self.end_headers()
                self.wfile.write(default_favicon_svg)
                return

            # Serve `index.html` or any static tool/asset inside `MinorTools`
            safe_file = resolve_safe_static_file(parsed.path, ROOT_DIR)
            if safe_file is None:
                self.send_error(404, "File not found")
                return

            ctype, _ = mimetypes.guess_type(str(safe_file))
            data = safe_file.read_bytes()
            self.send_response(200)
            self.send_header("Content-Type", ctype or "application/octet-stream")
            self.send_header("Cache-Control", "no-cache")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

    with ThreadingHTTPServer((host, port), MinorToolsHandler) as httpd:
        print(f"MinorTools Hub running (stdlib mode) at http://{host}:{port}")
        httpd.serve_forever()


# =============================================================================
# 6. CLI & SERVER ENTRYPOINT
# =============================================================================

def main() -> None:
    """Parse CLI flags, sync `tools-manifest.js`, and launch the web server."""
    parser = argparse.ArgumentParser(description="MinorTools Hub Server & Tool Auto-Discovery")
    parser.add_argument("--sync", action="store_true", help="Scan folder, update tools-manifest.js, and exit")
    parser.add_argument("--host", default="", help="Host interface to bind")
    parser.add_argument("--port", type=int, default=int(os.environ.get("PORT", "8000")), help="Port to listen on")
    args = parser.parse_args()

    # Always refresh `tools-manifest.js` on startup or when `--sync` is passed
    tools = sync_manifest(ROOT_DIR)
    if args.sync:
        print(f"Synced {len(tools)} tool(s) into {MANIFEST_FILE.name}:")
        for t in tools:
            print(f"  - {t['name']} ({t['href']})")
        return

    # Bind to 0.0.0.0 on cloud hosts (when PORT env var is set) or 127.0.0.1 locally
    default_host = "0.0.0.0" if os.environ.get("PORT") else "127.0.0.1"
    host = args.host or os.environ.get("HOST", default_host)
    port = args.port
    url = f"http://{host}:{port}"

    # Prefer full FastAPI mode so Nonstop Finder's `/api/scan/*` and `/api/spotify/*` routes
    # work on the same port; fall back to stdlib HTTP mode if FastAPI/Uvicorn aren't installed.
    try:
        import uvicorn
        import nonstop_song_finder

        print(f"MinorTools Hub + Nonstop Finder API running at: {url}")
        if host in ("127.0.0.1", "localhost") and not os.environ.get("NO_BROWSER"):
            webbrowser.open(url)
        uvicorn.run(nonstop_song_finder.app, host=host, port=port)
    except ImportError:
        if host in ("127.0.0.1", "localhost") and not os.environ.get("NO_BROWSER"):
            webbrowser.open(url)
        run_stdlib_server(host, port)


if __name__ == "__main__":
    main()
