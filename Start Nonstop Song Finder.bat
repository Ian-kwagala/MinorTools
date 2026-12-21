@echo off
setlocal
cd /d "%~dp0"
title Nonstop Song Finder - Backend
set "URL=http://127.0.0.1:8000"

rem If the backend is already running, just open the tool.
powershell -NoProfile -Command "try { Invoke-WebRequest -UseBasicParsing -TimeoutSec 2 '%URL%/api/health' | Out-Null; exit 0 } catch { exit 1 }"
if %errorlevel%==0 (
    echo Backend already running. Opening the tool...
    start "" "%URL%"
    exit /b 0
)

echo Starting Nonstop Song Finder backend...
echo (Keep this window open while using the tool. Close it to stop the backend.)
echo.

rem Prefer uv (installs dependencies automatically from the script header).
where uv >nul 2>nul
if %errorlevel%==0 (
    uv run nonstop_song_finder.py
    goto :end
)

rem Fallback: plain Python - install dependencies if missing.
where py >nul 2>nul && (set "PY=py") || (set "PY=python")
%PY% -c "import fastapi, uvicorn, multipart, shazamio, yt_dlp, imageio_ffmpeg, httpx" >nul 2>nul
if not %errorlevel%==0 (
    echo Installing required Python packages...
    %PY% -m pip install fastapi uvicorn python-multipart shazamio yt-dlp imageio-ffmpeg httpx
)
%PY% nonstop_song_finder.py

:end
echo.
echo Backend stopped.
pause
