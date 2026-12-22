#!/usr/bin/env python3
# /// script
# requires-python = ">=3.11"
# dependencies = [
#     "fastapi>=0.110.0",
#     "uvicorn>=0.29.0",
#     "python-multipart>=0.0.9",
#     "httpx>=0.27.0",
#     "yt-dlp>=2024.4.9",
#     "shazamio>=0.6.0",
#     "imageio-ffmpeg>=0.5.1",
# ]
# ///
"""
MinorTools Hub Server & Single-File HTML Tool Runtime
=====================================================
Keeps the project folder clean and clutter-free by enforcing a Single-File HTML
Tool Architecture: every tool lives inside ONE organized `.html` file containing
its CSS (`<style>`), HTML (`<body>`), Frontend JS (`<script>`), and optional
Python Backend (`<script type="text/x-python" id="tool-backend">`).

How Single-File HTML Tools Work for Developers:
  1. Drop a single `my_tool.html` file into the `MinorTools` folder.
  2. Put styles in `<style>`, UI markup in `<body>`, and frontend JS in `<script>`.
  3. If your tool needs Python backend API routes, add an inert script block
     before `</body>`:
       <script type="text/x-python" id="tool-backend">
       def register_routes(app):
           @app.get("/api/my-tool/ping")
           async def ping():
               return {"ok": True}
       </script>
     (Optional: also define `handle_stdlib_request(method, path, query, body, client_ip)`
     if your routes only use Python's standard library and should work even before
     `pip install -r requirements.txt` is run.)
     NOTE: Inside Python strings, write `<\\/script>` instead of literal `</script>`.

CLI Commands:
  - `python server.py`          -> Syncs manifest, loads all embedded Python backends, and starts server
  - `python server.py --sync`   -> Updates the inline manifest inside `index.html` and exits
  - `python server.py --tool X` -> Starts server and opens tool `X` directly in the browser
"""

from __future__ import annotations

import argparse
import datetime
import html
import inspect
import json
import mimetypes
import os
import re
import sys
import textwrap
import time
import traceback
import types
import urllib.parse
import webbrowser
from html.parser import HTMLParser
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple


# =============================================================================
# 1. CONFIGURATION & SAFETY ALLOWLISTS
# =============================================================================

ROOT_DIR = Path(__file__).resolve().parent

# Include pre-packaged `./vendor` dependencies automatically on Cloud Run (`--no-build`)
VENDOR_DIR = ROOT_DIR / "vendor"
if VENDOR_DIR.is_dir() and str(VENDOR_DIR) not in sys.path:
    sys.path.insert(0, str(VENDOR_DIR))

INDEX_HTML_FILE = ROOT_DIR / "index.html"
MANIFEST_START_MARKER = "<!-- MINOR_TOOLS_MANIFEST_START -->"
MANIFEST_END_MARKER = "<!-- MINOR_TOOLS_MANIFEST_END -->"

# Script MIME types recognized as embedded server-side Python backends inside `.html` tools
PYTHON_SCRIPT_TYPES = {
    "text/x-python",
    "application/x-python",
    "text/python",
}

# HTML pages that belong to site navigation/errors rather than individual tools
EXCLUDED_HTML_FILES = {
    "index.html",
    "index.htm",
    "404.html",
}

# Support, build, and asset folders excluded from tool discovery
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
# 2. SINGLE-FILE HTML PARSER (Extracts Card Metadata + Embedded Python Code)
# =============================================================================

class ToolHTMLParser(HTMLParser):
    """
    Single-pass stdlib HTML parser that extracts:
      1. Launcher card metadata (`<title>`, `<meta>`, favicon `<link>`, `<h1>`, subtitle)
      2. Embedded Python backend blocks (`<script type="text/x-python">`) with exact line offsets
    """

    def __init__(self) -> None:
        super().__init__(convert_charrefs=False)
        self.meta: Dict[str, str] = {}
        self.icon_href: str = ""
        self.title_text: str = ""
        self.h1_text: str = ""
        self.subtitle_text: str = ""
        self.first_p_text: str = ""
        self.python_blocks: List[Tuple[int, str]] = []

        self._in_title = False
        self._in_h1 = False
        self._in_p = False
        self._current_p_class = ""
        self._p_buffer: List[str] = []
        self._skip_depth = 0

        self._in_python_script = False
        self._python_start_line = 1
        self._python_buffer: List[str] = []

    def handle_starttag(self, tag: str, attrs: List[tuple[str, Optional[str]]]) -> None:
        tag_lower = tag.lower()
        attr_map = {k.lower(): html.unescape(v or "") for k, v in attrs}

        if tag_lower == "script":
            script_type = attr_map.get("type", "").strip().lower()
            backend_attr = attr_map.get("data-tool-backend", "").strip().lower()
            if script_type in PYTHON_SCRIPT_TYPES or backend_attr == "python":
                self._in_python_script = True
                self._python_start_line = self.getpos()[0]
                self._python_buffer = []
                return

        if tag_lower in ("script", "style", "svg", "noscript"):
            self._skip_depth += 1
            return

        if self._skip_depth > 0:
            return

        if tag_lower == "meta":
            name = (attr_map.get("name") or attr_map.get("property") or "").strip().lower()
            content = attr_map.get("content", "").strip()
            if name and content and name not in self.meta:
                self.meta[name] = content

        elif tag_lower == "link":
            rel = attr_map.get("rel", "").lower()
            href = attr_map.get("href", "").strip()
            if "icon" in rel and href and not self.icon_href:
                self.icon_href = href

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

        if tag_lower == "script" and self._in_python_script:
            self._in_python_script = False
            raw_code = "".join(self._python_buffer)
            if raw_code.strip():
                self.python_blocks.append((self._python_start_line, raw_code))
            self._python_buffer = []
            return

        if tag_lower in ("script", "style", "svg", "noscript") and self._skip_depth > 0:
            self._skip_depth -= 1
            return

        if tag_lower == "title":
            self._in_title = False
        elif tag_lower == "h1":
            self._in_h1 = False
        elif tag_lower == "p" and self._in_p:
            self._in_p = False
            text = _clean_whitespace("".join(self._p_buffer))
            if text:
                if ("subtitle" in self._current_p_class or "tagline" in self._current_p_class) and not self.subtitle_text:
                    self.subtitle_text = text
                elif not self.first_p_text and len(text) >= 16:
                    self.first_p_text = text
            self._p_buffer = []

    def handle_data(self, data: str) -> None:
        if self._in_python_script:
            self._python_buffer.append(data)
            return
        if self._skip_depth > 0:
            return
        if self._in_title:
            self.title_text += data
        elif self._in_h1:
            self.h1_text += " " + data
        elif self._in_p:
            self._p_buffer.append(data)

    def handle_entityref(self, name: str) -> None:
        val = f"&{name};"
        if self._in_python_script:
            self._python_buffer.append(val)
        else:
            self.handle_data(html.unescape(val))

    def handle_charref(self, name: str) -> None:
        val = f"&#{name};"
        if self._in_python_script:
            self._python_buffer.append(val)
        else:
            self.handle_data(html.unescape(val))


# =============================================================================
# 3. METADATA EXTRACTION & AUTO-CATEGORIZATION HELPERS
# =============================================================================

def _clean_whitespace(value: str) -> str:
    """Decode HTML entities and collapse repeated spaces/newlines into single spaces."""
    return re.sub(r"\s+", " ", html.unescape(value or "")).strip()


def _humanize_slug(slug: str) -> str:
    """Convert a filename slug like `mp4-to-mp3` into a readable title (`MP4 To MP3`)."""
    words = re.split(r"[-_\s]+", slug.strip())
    acronyms = {"mp3", "mp4", "pdf", "csv", "json", "html", "css", "js", "api", "qr", "url", "ui", "ai", "bmi", "pc"}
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
    if any(k in combined for k in ("pc", "laptop", "hardware", "diagnostic", "battery", "cpu", "gpu", "keyboard", "display")):
        return "System & Hardware"
    if any(k in combined for k in ("image", "photo", "png", "jpg", "svg", "color", "crop", "resize")):
        return "Image & Design"
    if any(k in combined for k in ("json", "regex", "base64", "code", "jwt", "api", "hash", "uuid", "diff", "sql")):
        return "Developer"
    if any(k in combined for k in ("pdf", "doc", "text", "markdown", "word", "note", "csv")):
        return "Documents & Text"
    if any(k in combined for k in ("calc", "unit", "currency", "timer", "clock", "convert")):
        return "Converters & Math"
    return "Utilities"


def parse_tool_html_file(html_path: Path) -> ToolHTMLParser:
    """Parse an HTML tool file and return the populated `ToolHTMLParser` instance."""
    try:
        raw_html = html_path.read_text(encoding="utf-8", errors="ignore")
    except Exception:
        raw_html = ""

    parser = ToolHTMLParser()
    try:
        parser.feed(raw_html)
    except Exception:
        pass
    return parser


def extract_tool_info(html_path: Path, root_dir: Path = ROOT_DIR) -> Dict[str, Any]:
    """Read an HTML file and extract structured metadata for the MinorTools index page."""
    rel_path = html_path.relative_to(root_dir).as_posix()
    is_subfolder = "/" in rel_path
    slug = html_path.parent.name if (is_subfolder and html_path.stem.lower() == "index") else html_path.stem

    try:
        raw_html = html_path.read_text(encoding="utf-8", errors="ignore")
    except Exception:
        raw_html = ""

    parser = ToolHTMLParser()
    try:
        parser.feed(raw_html)
    except Exception:
        pass

    raw_title = _clean_whitespace(parser.title_text)
    h1_title = _clean_whitespace(parser.h1_text)
    title_tagline = ""

    for sep in (" — ", " – ", " | ", " - "):
        if sep in raw_title:
            left, right = raw_title.split(sep, 1)
            if left.strip():
                raw_title = left.strip()
                title_tagline = right.strip()
                break

    name = (
        parser.meta.get("tool-name")
        or parser.meta.get("application-name")
        or raw_title
        or h1_title
        or _humanize_slug(slug)
    )

    description = (
        parser.meta.get("tool-description")
        or parser.meta.get("description")
        or parser.meta.get("og:description")
        or parser.subtitle_text
        or parser.first_p_text
        or title_tagline
        or f"Open {name} directly in your browser."
    )

    has_embedded_python = len(parser.python_blocks) > 0
    uses_backend_api = has_embedded_python or ("/api/" in raw_html and "fetch(" in raw_html)
    runtime = parser.meta.get("tool-runtime") or ("Python + Web" if uses_backend_api else "Browser")

    category = parser.meta.get("tool-category") or _infer_category(name, description, slug)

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
# 4. PROJECT FOLDER SCANNER & INLINE MANIFEST SYNC (`index.html`)
# =============================================================================

def iter_tool_html_files(root_dir: Path = ROOT_DIR) -> List[Path]:
    """Return all standalone `.html` tool entry files in `root_dir`."""
    files: List[Path] = []
    if not root_dir.exists():
        return files

    for entry in sorted(root_dir.iterdir(), key=lambda p: p.name.lower()):
        if entry.name.startswith((".", "_")):
            continue

        if entry.is_file() and entry.suffix.lower() in (".html", ".htm"):
            lower_name = entry.name.lower()
            if lower_name in EXCLUDED_HTML_FILES or lower_name.startswith("google"):
                continue
            files.append(entry)

        elif entry.is_dir() and entry.name.lower() not in EXCLUDED_DIRS:
            index_candidate = entry / "index.html"
            named_candidate = entry / f"{entry.name}.html"
            if index_candidate.is_file():
                files.append(index_candidate)
            elif named_candidate.is_file():
                files.append(named_candidate)
            else:
                html_files = sorted(
                    f for f in entry.glob("*.html")
                    if not f.name.startswith((".", "_")) and f.name.lower() != "404.html"
                )
                if len(html_files) == 1:
                    files.append(html_files[0])

    return files


def discover_tools(root_dir: Path = ROOT_DIR) -> List[Dict[str, Any]]:
    """Scan `root_dir` for all `.html` tools and return sorted card metadata."""
    discovered = [extract_tool_info(path, root_dir) for path in iter_tool_html_files(root_dir)]
    discovered.sort(key=lambda item: item["name"].lower())
    return discovered


def sync_manifest(root_dir: Path = ROOT_DIR, tools: Optional[List[Dict[str, Any]]] = None) -> List[Dict[str, Any]]:
    """
    Update the inline `window.MINOR_TOOLS_MANIFEST` block directly inside `index.html`
    so offline `file://` and static GitHub Pages work without a separate `.js` file.
    """
    tool_list = tools if tools is not None else discover_tools(root_dir)
    comparable = [{k: v for k, v in t.items() if k != "updatedAt"} for t in tool_list]
    payload_json = json.dumps(comparable, indent=2, ensure_ascii=False)

    replacement_block = (
        f"{MANIFEST_START_MARKER}\n"
        "  <script id=\"minor-tools-manifest\">\n"
        f"    window.MINOR_TOOLS_MANIFEST = {payload_json.replace(chr(10), chr(10) + '    ')};\n"
        "  </script>\n"
        f"  {MANIFEST_END_MARKER}"
    )

    index_path = root_dir / "index.html"
    if index_path.is_file():
        try:
            existing_html = index_path.read_text(encoding="utf-8")
            pattern = re.compile(
                re.escape(MANIFEST_START_MARKER) + r".*?" + re.escape(MANIFEST_END_MARKER),
                re.DOTALL,
            )
            if pattern.search(existing_html):
                updated_html = pattern.sub(lambda _: replacement_block, existing_html, count=1)
                if updated_html != existing_html:
                    index_path.write_text(updated_html, encoding="utf-8")
        except OSError:
            pass

    return tool_list


# =============================================================================
# 5. EMBEDDED PYTHON BACKEND LOADER (`<script type="text/x-python">`)
# =============================================================================

def load_embedded_tool_backends(root_dir: Path = ROOT_DIR) -> Tuple[List[types.ModuleType], List[Tuple[str, str]]]:
    """
    Extract and execute `<script type="text/x-python">` blocks from all `.html` tools.
    Preserves exact line offsets so Python stack traces report the true line inside
    the `.html` file!

    Returns `(loaded_modules, skipped_tools_with_reason)`.
    """
    loaded: List[types.ModuleType] = []
    skipped: List[Tuple[str, str]] = []

    for html_path in iter_tool_html_files(root_dir):
        parser = parse_tool_html_file(html_path)
        if not parser.python_blocks:
            continue

        safe_slug = re.sub(r"[^a-zA-Z0-9_]", "_", html_path.stem)
        module_name = f"minortools_embedded_{safe_slug}"
        module = types.ModuleType(module_name)
        module.__file__ = str(html_path)
        module.__dict__["TOOL_HTML_PATH"] = html_path
        module.__dict__["ROOT_DIR"] = root_dir
        sys.modules[module_name] = module

        try:
            for start_line, raw_code in parser.python_blocks:
                # Allow `<\/script>` inside Python string literals without closing the HTML tag
                unescaped = raw_code.replace("<\\/script>", "</script>").replace("<\\/SCRIPT>", "</SCRIPT>")
                dedented = textwrap.dedent(unescaped)
                # Align compiled line numbers with the exact lines inside the `.html` file
                line_aligned_source = ("\n" * max(0, start_line - 1)) + dedented
                compiled = compile(line_aligned_source, str(html_path), "exec")
                exec(compiled, module.__dict__)
            loaded.append(module)
        except ModuleNotFoundError as exc:
            sys.modules.pop(module_name, None)
            reason = f"Missing dependency `{exc.name}` (install via: pip install -r requirements.txt)"
            skipped.append((html_path.name, reason))
        except Exception as exc:
            sys.modules.pop(module_name, None)
            traceback.print_exc()
            skipped.append((html_path.name, str(exc)))

    return loaded, skipped


# =============================================================================
# 6. SAFE STATIC FILE RESOLVER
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

    parts = Path(cleaned).parts
    if any(part.startswith(".") or part in ("__pycache__",) for part in parts):
        return None

    candidate = (root_dir / cleaned).resolve()
    try:
        candidate.relative_to(root_dir.resolve())
    except ValueError:
        return None

    if candidate.is_dir():
        candidate = candidate / "index.html"

    if not candidate.is_file():
        return None

    if candidate.suffix.lower() not in SAFE_STATIC_EXTENSIONS:
        return None

    return candidate


# =============================================================================
# 7. FASTAPI APPLICATION BUILDER (Full Backend Mode — Local & Cloud Run)
# =============================================================================

DEFAULT_FAVICON_SVG = (
    "<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 64 64'>"
    "<rect width='64' height='64' rx='16' fill='#0f172a'/>"
    "<path d='M18 23h28M18 32h18M18 41h23' stroke='#34d399' stroke-width='5' stroke-linecap='round'/>"
    "</svg>"
)


def create_fastapi_app(root_dir: Path = ROOT_DIR) -> Any:
    """Create the central FastAPI app and mount all embedded Python backends from `.html` tools."""
    from fastapi import FastAPI, HTTPException
    from fastapi.middleware.cors import CORSMiddleware
    from fastapi.responses import FileResponse, HTMLResponse, JSONResponse

    app = FastAPI(title="MinorTools Hub")
    app.add_middleware(
        CORSMiddleware,
        allow_origin_regex=".*",
        allow_credentials=True,
        allow_methods=["*"],
        allow_headers=["*"],
    )

    loaded_modules, skipped_tools = load_embedded_tool_backends(root_dir)
    mounted_names: List[str] = []

    for mod in loaded_modules:
        register_fn = getattr(mod, "register_routes", None)
        router_obj = getattr(mod, "router", None)
        tool_file = Path(getattr(mod, "__file__", "tool.html")).name
        if callable(register_fn):
            register_fn(app)
            mounted_names.append(tool_file)
        elif router_obj is not None:
            app.include_router(router_obj)
            mounted_names.append(tool_file)

    for tool_name, reason in skipped_tools:
        print(f"[MinorTools] Note: Skipped backend in {tool_name}: {reason}")

    @app.get("/")
    async def home_page():
        """Serve the MinorTools self-indexing launcher at `/`."""
        index_file = root_dir / "index.html"
        if not index_file.is_file():
            raise HTTPException(status_code=404, detail="index.html not found.")
        return FileResponse(index_file, headers={"Cache-Control": "no-cache"})

    @app.get("/api/tools")
    async def list_project_tools():
        """Scan `MinorTools`, refresh `index.html`'s inline manifest, and return all tools."""
        tools = sync_manifest(root_dir)
        return JSONResponse(
            {"ok": True, "source": "live-server", "tools": tools},
            headers={"Cache-Control": "no-store"},
        )

    @app.get("/api/health")
    async def health_check():
        """Health check for tool frontends and cloud hosting platforms."""
        return JSONResponse({
            "ok": True,
            "mode": "fastapi",
            "mountedTools": mounted_names,
        })

    @app.get("/favicon.ico")
    async def favicon():
        """Serve the MinorTools SVG icon so browser tabs always have a crisp favicon."""
        return HTMLResponse(content=DEFAULT_FAVICON_SVG, media_type="image/svg+xml")

    @app.get("/{resource_path:path}")
    async def serve_project_tool_asset(resource_path: str):
        """Serve any single-file `.html` tool or static asset placed inside `MinorTools`."""
        target = resolve_safe_static_file(resource_path, root_dir)
        if target is None:
            raise HTTPException(status_code=404, detail="Tool or resource not found.")
        return FileResponse(target, headers={"Cache-Control": "no-cache"})

    return app


# =============================================================================
# 8. ZERO-DEPENDENCY STDLIB FALLBACK SERVER
# =============================================================================

def run_stdlib_server(host: str, port: int, root_dir: Path = ROOT_DIR) -> None:
    """
    Multi-threaded HTTP server using only Python's standard library.
    Automatically mounts stdlib-compatible `handle_stdlib_request` hooks embedded
    inside `.html` tools (such as `pc_diagnostics.html`) even before `pip install`.
    """
    loaded_modules, skipped_tools = load_embedded_tool_backends(root_dir)
    stdlib_handlers = [
        getattr(mod, "handle_stdlib_request")
        for mod in loaded_modules
        if callable(getattr(mod, "handle_stdlib_request", None))
    ]
    for tool_name, reason in skipped_tools:
        print(f"[MinorTools] Note: {tool_name} backend inactive in stdlib mode ({reason})")

    favicon_bytes = DEFAULT_FAVICON_SVG.encode("utf-8")

    class MinorToolsHandler(SimpleHTTPRequestHandler):
        def __init__(self, *args: Any, **kwargs: Any) -> None:
            super().__init__(*args, directory=str(root_dir), **kwargs)

        def _send_cors_headers(self) -> None:
            origin = self.headers.get("Origin") or "*"
            self.send_header("Access-Control-Allow-Origin", origin)
            self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
            self.send_header("Access-Control-Allow-Headers", "Content-Type, X-Session-Id")
            self.send_header("Access-Control-Allow-Credentials", "true")

        def _send_bytes(
            self,
            status: int,
            content_type: str,
            body: bytes,
            cache_control: str = "no-store",
            extra_headers: Optional[Dict[str, str]] = None,
        ) -> None:
            self.send_response(status)
            self._send_cors_headers()
            self.send_header("Content-Type", content_type)
            self.send_header("Cache-Control", cache_control)
            if extra_headers:
                for hk, hv in extra_headers.items():
                    self.send_header(hk, hv)
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def _dispatch_embedded_stdlib(self, method: str, body_bytes: bytes = b"") -> bool:
            parsed = urllib.parse.urlparse(self.path)
            query = urllib.parse.parse_qs(parsed.query)
            client_ip = self.client_address[0] if self.client_address else ""
            req_headers = {k.lower(): v for k, v in self.headers.items()}
            for handler_fn in stdlib_handlers:
                param_count = len(inspect.signature(handler_fn).parameters)
                if param_count >= 6:
                    result = handler_fn(method, parsed.path, query, body_bytes, client_ip, req_headers)
                else:
                    result = handler_fn(method, parsed.path, query, body_bytes, client_ip)
                if result is not None:
                    extra_headers: Optional[Dict[str, str]] = None
                    if len(result) == 4:
                        status, content_type, payload, extra_headers = result
                    else:
                        status, content_type, payload = result
                    if isinstance(payload, str):
                        payload = payload.encode("utf-8")
                    self._send_bytes(status, content_type, payload, extra_headers=extra_headers)
                    return True
            return False

        def do_OPTIONS(self) -> None:
            self.send_response(204)
            self._send_cors_headers()
            self.end_headers()

        def do_POST(self) -> None:
            length = int(self.headers.get("Content-Length") or "0")
            body_bytes = self.rfile.read(min(length, 16 * 1024 * 1024)) if length > 0 else b""
            if self._dispatch_embedded_stdlib("POST", body_bytes):
                return

            if self.path.startswith("/api/") and skipped_tools:
                msg = json.dumps({
                    "detail": "Full Python dependencies are not installed yet. Run: pip install -r requirements.txt"
                }).encode("utf-8")
                self._send_bytes(503, "application/json; charset=utf-8", msg)
                return

            self.send_error(404, "Endpoint not found")

        def do_GET(self) -> None:
            parsed = urllib.parse.urlparse(self.path)

            if parsed.path == "/api/tools":
                tools = sync_manifest(root_dir)
                body = json.dumps({"ok": True, "source": "live-server", "tools": tools}).encode("utf-8")
                self._send_bytes(200, "application/json; charset=utf-8", body)
                return

            if parsed.path == "/api/health":
                body = json.dumps({"ok": True, "mode": "stdlib"}).encode("utf-8")
                self._send_bytes(200, "application/json; charset=utf-8", body)
                return

            if self._dispatch_embedded_stdlib("GET"):
                return

            if parsed.path == "/favicon.ico" and not (root_dir / "favicon.ico").is_file():
                self._send_bytes(200, "image/svg+xml", favicon_bytes, cache_control="no-cache")
                return

            if parsed.path.startswith("/api/") and skipped_tools:
                msg = json.dumps({
                    "detail": "Full Python dependencies are not installed yet. Run: pip install -r requirements.txt"
                }).encode("utf-8")
                self._send_bytes(503, "application/json; charset=utf-8", msg)
                return

            safe_file = resolve_safe_static_file(parsed.path, root_dir)
            if safe_file is None:
                self.send_error(404, "File not found")
                return

            ctype, _ = mimetypes.guess_type(str(safe_file))
            self._send_bytes(200, ctype or "application/octet-stream", safe_file.read_bytes(), cache_control="no-cache")

    with ThreadingHTTPServer((host, port), MinorToolsHandler) as httpd:
        print(f"MinorTools Hub running (stdlib mode) at http://{host}:{port}")
        httpd.serve_forever()


def __getattr__(name: str) -> Any:
    """Allow `uvicorn server:app` to lazily build the FastAPI application."""
    if name == "app":
        return create_fastapi_app(ROOT_DIR)
    raise AttributeError(f"module {__name__!r} has no attribute {name!r}")


# =============================================================================
# 9. CLI & SERVER ENTRYPOINT
# =============================================================================

def main() -> None:
    """Parse CLI flags, sync the inline manifest in `index.html`, and launch the server."""
    parser = argparse.ArgumentParser(description="MinorTools Hub Server & Single-File HTML Tool Runtime")
    parser.add_argument("--sync", action="store_true", help="Scan folder, update inline manifest in index.html, and exit")
    parser.add_argument("--tool", default="", help="Optional .html tool filename to open directly on startup")
    parser.add_argument("--host", default="", help="Host interface to bind")
    parser.add_argument("--port", type=int, default=int(os.environ.get("PORT", "8000")), help="Port to listen on")
    args = parser.parse_args()

    tools = sync_manifest(ROOT_DIR)
    if args.sync:
        print(f"Synced {len(tools)} single-file HTML tool(s) into index.html:")
        for t in tools:
            print(f"  - {t['name']} ({t['href']}) [{t['runtime']}]")
        return

    default_host = "0.0.0.0" if os.environ.get("PORT") else "127.0.0.1"
    host = args.host or os.environ.get("HOST", default_host)
    port = args.port
    tool_suffix = f"/{args.tool.lstrip('/')}" if args.tool else ""
    url = f"http://{host}:{port}{tool_suffix}"

    try:
        import fastapi  # noqa: F401
        import uvicorn

        fastapi_app = create_fastapi_app(ROOT_DIR)
        print(f"MinorTools Hub (FastAPI mode) running at: {url}")
        if host in ("127.0.0.1", "localhost") and not os.environ.get("NO_BROWSER"):
            webbrowser.open(url)
        uvicorn.run(fastapi_app, host=host, port=port)
    except ImportError:
        if host in ("127.0.0.1", "localhost") and not os.environ.get("NO_BROWSER"):
            webbrowser.open(url)
        run_stdlib_server(host, port, ROOT_DIR)


if __name__ == "__main__":
    main()
