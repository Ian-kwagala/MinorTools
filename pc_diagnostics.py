#!/usr/bin/env python3
"""
PC & Laptop Hardware Diagnostics — Hybrid Local Telemetry Backend
-----------------------------------------------------------------
Works seamlessly alongside `pc_diagnostics.html`:
  - Uses 100% Python Standard Library (zero mandatory `pip install` needed!)
    with optional `psutil` enrichment when available.
  - Collects deep OS & hardware metrics across Windows, Linux, and macOS:
      * Exact CPU model, architecture, physical/logical core counts & frequency
      * Exact physical RAM total, available, and active utilization %
      * Connected storage drives (total/used/free GB, filesystem/media type)
      * Laptop battery health & wear % (full charge capacity vs. design capacity,
        charge %, AC power status, cycle count where available)
      * Thermal sensors (when exposed by OS hardware drivers)
      * Network interfaces (active adapters and IPv4 addresses)
  - Exposes `/api/diagnostics/hardware` and `/api/diagnostics/netprobe` so both
    `server.py` and `nonstop_song_finder.py` (or standalone `python pc_diagnostics.py`)
    can provide deep hardware inspection and local latency/bandwidth probes.
"""

from __future__ import annotations

import ctypes
import datetime
import json
import os
import platform
import re
import shutil
import socket
import subprocess
import sys
import time
import webbrowser
from pathlib import Path
from typing import Any, Dict, List, Optional


# =============================================================================
# 1. SAFE COMMAND & FILE READ HELPERS
# =============================================================================

def _run_cmd(cmd: List[str], timeout: float = 3.5) -> str:
    """Run a read-only OS inspection command safely and return stdout (or empty string)."""
    try:
        res = subprocess.run(
            cmd,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="ignore",
            timeout=timeout,
        )
        return (res.stdout or "").strip()
    except Exception:
        return ""


def _read_text(path: Path) -> str:
    """Safely read a small sysfs/procfs text file without raising on permission errors."""
    try:
        return path.read_text(encoding="utf-8", errors="ignore").strip()
    except Exception:
        return ""


def _bytes_to_gb(num_bytes: Optional[float]) -> Optional[float]:
    """Convert raw bytes into gigabytes rounded to 2 decimal places."""
    if num_bytes is None or num_bytes <= 0:
        return None
    return round(float(num_bytes) / (1024 ** 3), 2)


# =============================================================================
# 2. CPU TELEMETRY COLLECTOR (Windows, Linux, macOS)
# =============================================================================

def collect_cpu_info() -> Dict[str, Any]:
    """Gather exact processor model name, architecture, core counts, and clock speed."""
    sys_name = platform.system()
    logical_cores = os.cpu_count() or 1
    physical_cores: Optional[int] = None
    model_name = platform.processor() or ""
    max_mhz: Optional[float] = None

    # Optional enrichment via `psutil` if installed on the system
    try:
        import psutil  # type: ignore

        physical_cores = psutil.cpu_count(logical=False) or None
        freq = psutil.cpu_freq()
        if freq and (freq.max or freq.current):
            max_mhz = round(float(freq.max or freq.current), 0)
    except Exception:
        pass

    # Linux: read human-friendly CPU model and core details from `/proc/cpuinfo`
    if sys_name == "Linux":
        cpuinfo = _read_text(Path("/proc/cpuinfo"))
        if cpuinfo:
            for line in cpuinfo.splitlines():
                if ":" not in line:
                    continue
                k, v = [p.strip() for p in line.split(":", 1)]
                if k in ("model name", "Hardware", "Processor") and v and (
                    not model_name or model_name in ("x86_64", "aarch64", "arm64")
                ):
                    model_name = v
                elif k == "cpu MHz" and max_mhz is None:
                    try:
                        max_mhz = round(float(v), 0)
                    except ValueError:
                        pass

            # Count unique (physical id, core id) pairs if physical_cores not yet known
            if physical_cores is None:
                core_pairs = set()
                cur_phys = "0"
                for line in cpuinfo.splitlines():
                    if line.startswith("physical id"):
                        cur_phys = line.split(":", 1)[1].strip()
                    elif line.startswith("core id"):
                        core_pairs.add((cur_phys, line.split(":", 1)[1].strip()))
                if core_pairs:
                    physical_cores = len(core_pairs)

        max_freq_sys = _read_text(Path("/sys/devices/system/cpu/cpu0/cpufreq/cpuinfo_max_freq"))
        if max_freq_sys.isdigit():
            max_mhz = round(int(max_freq_sys) / 1000.0, 0)

    # macOS: query `sysctl` for Apple Silicon / Intel brand string and core count
    elif sys_name == "Darwin":
        brand = _run_cmd(["sysctl", "-n", "machdep.cpu.brand_string"])
        if brand:
            model_name = brand
        phys_str = _run_cmd(["sysctl", "-n", "hw.physicalcpu"])
        if phys_str.isdigit():
            physical_cores = int(phys_str)

    # Windows: query PowerShell CIM (`Win32_Processor`) for clean CPU title and cores
    elif sys_name == "Windows":
        ps_out = _run_cmd([
            "powershell",
            "-NoProfile",
            "-Command",
            "Get-CimInstance Win32_Processor | Select-Object -First 1 Name,NumberOfCores,MaxClockSpeed | ConvertTo-Json -Compress",
        ])
        if ps_out:
            try:
                data = json.loads(ps_out)
                if isinstance(data, dict):
                    model_name = (data.get("Name") or model_name).strip()
                    if data.get("NumberOfCores"):
                        physical_cores = int(data["NumberOfCores"])
                    if data.get("MaxClockSpeed"):
                        max_mhz = float(data["MaxClockSpeed"])
            except Exception:
                pass

    return {
        "model": model_name or f"{platform.machine()} Processor",
        "architecture": platform.machine() or "Unknown",
        "logicalCores": logical_cores,
        "physicalCores": physical_cores or logical_cores,
        "maxClockMhz": max_mhz,
    }


# =============================================================================
# 3. PHYSICAL RAM TELEMETRY COLLECTOR
# =============================================================================

def collect_memory_info() -> Dict[str, Any]:
    """Read real physical RAM capacity, available memory, and usage percentage."""
    total_bytes: Optional[int] = None
    avail_bytes: Optional[int] = None

    # Try `psutil` first if present
    try:
        import psutil  # type: ignore

        vm = psutil.virtual_memory()
        total_bytes = int(vm.total)
        avail_bytes = int(vm.available)
    except Exception:
        pass

    sys_name = platform.system()

    # Linux: parse `/proc/meminfo` (`MemTotal` and `MemAvailable`)
    if total_bytes is None and sys_name == "Linux":
        meminfo = _read_text(Path("/proc/meminfo"))
        vals: Dict[str, int] = {}
        for line in meminfo.splitlines():
            parts = line.split()
            if len(parts) >= 2 and parts[1].isdigit():
                vals[parts[0].rstrip(":")] = int(parts[1]) * 1024
        total_bytes = vals.get("MemTotal")
        avail_bytes = vals.get("MemAvailable") or vals.get("MemFree")

    # Windows: call Win32 `GlobalMemoryStatusEx` directly via stdlib `ctypes`
    elif total_bytes is None and sys_name == "Windows":
        try:
            class MEMORYSTATUSEX(ctypes.Structure):
                _fields_ = [
                    ("dwLength", ctypes.c_ulong),
                    ("dwMemoryLoad", ctypes.c_ulong),
                    ("ullTotalPhys", ctypes.c_ulonglong),
                    ("ullAvailPhys", ctypes.c_ulonglong),
                    ("ullTotalPageFile", ctypes.c_ulonglong),
                    ("ullAvailPageFile", ctypes.c_ulonglong),
                    ("ullTotalVirtual", ctypes.c_ulonglong),
                    ("ullAvailVirtual", ctypes.c_ulonglong),
                    ("sullAvailExtendedVirtual", ctypes.c_ulonglong),
                ]

            stat = MEMORYSTATUSEX()
            stat.dwLength = ctypes.sizeof(MEMORYSTATUSEX)
            if ctypes.windll.kernel32.GlobalMemoryStatusEx(ctypes.byref(stat)):  # type: ignore[attr-defined]
                total_bytes = int(stat.ullTotalPhys)
                avail_bytes = int(stat.ullAvailPhys)
        except Exception:
            pass

    # macOS: query `sysctl hw.memsize` + `vm_stat`
    elif total_bytes is None and sys_name == "Darwin":
        mem_str = _run_cmd(["sysctl", "-n", "hw.memsize"])
        if mem_str.isdigit():
            total_bytes = int(mem_str)
        vm_out = _run_cmd(["vm_stat"])
        if vm_out and total_bytes:
            free_pages = 0
            for line in vm_out.splitlines():
                if any(k in line for k in ("Pages free", "Pages inactive", "Pages speculative")):
                    m = re.search(r":\s*(\d+)", line)
                    if m:
                        free_pages += int(m.group(1))
            if free_pages > 0:
                avail_bytes = free_pages * 4096

    used_bytes = (total_bytes - avail_bytes) if (total_bytes and avail_bytes is not None) else None
    used_pct = round((used_bytes / total_bytes) * 100, 1) if (total_bytes and used_bytes is not None) else None

    return {
        "totalGb": _bytes_to_gb(total_bytes),
        "availableGb": _bytes_to_gb(avail_bytes),
        "usedGb": _bytes_to_gb(used_bytes),
        "usedPercent": used_pct,
    }


# =============================================================================
# 4. STORAGE DRIVES & DISK HEALTH COLLECTOR
# =============================================================================

def collect_storage_info() -> List[Dict[str, Any]]:
    """Inspect mounted storage drives, capacity, free space, and SSD/rotational hints."""
    drives: List[Dict[str, Any]] = []
    sys_name = platform.system()

    if sys_name == "Windows":
        # Check all valid drive letters A-Z on Windows
        for code in range(ord("C"), ord("Z") + 1):
            mount = f"{chr(code)}:\\"
            if not os.path.exists(mount):
                continue
            try:
                usage = shutil.disk_usage(mount)
                if usage.total <= 0:
                    continue
                used_pct = round((usage.used / usage.total) * 100, 1)
                drives.append({
                    "mount": mount,
                    "totalGb": _bytes_to_gb(usage.total),
                    "usedGb": _bytes_to_gb(usage.used),
                    "freeGb": _bytes_to_gb(usage.free),
                    "usedPercent": used_pct,
                    "type": "Local Drive",
                })
            except Exception:
                continue
    else:
        # Check primary POSIX mounts without duplicate virtual filesystems
        candidate_mounts = ["/"]
        home_str = str(Path.home())
        if os.path.exists(home_str):
            candidate_mounts.append(home_str)

        seen_devices = set()
        for mount in candidate_mounts:
            try:
                st = os.stat(mount)
                if st.st_dev in seen_devices:
                    continue
                seen_devices.add(st.st_dev)

                usage = shutil.disk_usage(mount)
                if usage.total <= 0:
                    continue

                media_type = "Storage Volume"
                if sys_name == "Linux":
                    # Check sysfs rotational flag (0 = SSD/NVMe, 1 = HDD)
                    for rot_file in sorted(Path("/sys/block").glob("*/queue/rotational")):
                        dev_name = rot_file.parts[3]
                        if dev_name.startswith(("loop", "ram", "sr")):
                            continue
                        rot_val = _read_text(rot_file)
                        if rot_val == "0":
                            media_type = "NVMe / SSD" if dev_name.startswith("nvme") else "SSD"
                            break
                        elif rot_val == "1":
                            media_type = "HDD (Rotational)"
                            break

                drives.append({
                    "mount": mount,
                    "totalGb": _bytes_to_gb(usage.total),
                    "usedGb": _bytes_to_gb(usage.used),
                    "freeGb": _bytes_to_gb(usage.free),
                    "usedPercent": round((usage.used / usage.total) * 100, 1),
                    "type": media_type,
                })
            except Exception:
                continue

    return drives


# =============================================================================
# 5. LAPTOP BATTERY WEAR & POWER HEALTH COLLECTOR
# =============================================================================

def collect_battery_info() -> Dict[str, Any]:
    """
    Detect laptop battery presence, charge %, AC status, cycle count, and
    battery wear health % (`full_charge_capacity / design_capacity * 100`).
    """
    sys_name = platform.system()

    # Linux: inspect `/sys/class/power_supply/BAT*`
    if sys_name == "Linux":
        power_dir = Path("/sys/class/power_supply")
        if power_dir.exists():
            bats = sorted(power_dir.glob("BAT*"))
            if bats:
                bat = bats[0]
                status = _read_text(bat / "status") or "Unknown"
                cap_str = _read_text(bat / "capacity")
                cycles_str = _read_text(bat / "cycle_count")

                # Energy (uWh) or Charge (uAh) full vs design capacity
                full_raw = _read_text(bat / "energy_full") or _read_text(bat / "charge_full")
                design_raw = _read_text(bat / "energy_full_design") or _read_text(bat / "charge_full_design")

                health_pct: Optional[float] = None
                if full_raw.isdigit() and design_raw.isdigit() and int(design_raw) > 0:
                    health_pct = round(min(100.0, (int(full_raw) / int(design_raw)) * 100.0), 1)

                return {
                    "present": True,
                    "percent": int(cap_str) if cap_str.isdigit() else None,
                    "charging": status.lower() in ("charging", "full"),
                    "status": status,
                    "healthPercent": health_pct,
                    "cycleCount": int(cycles_str) if cycles_str.isdigit() and int(cycles_str) > 0 else None,
                }

    # macOS: inspect `pmset -g batt` and `system_profiler SPPowerDataType`
    elif sys_name == "Darwin":
        batt_out = _run_cmd(["pmset", "-g", "batt"])
        if "InternalBattery" in batt_out:
            pct_match = re.search(r"(\d+)%", batt_out)
            charging = "AC Power" in batt_out or "charging" in batt_out.lower()
            prof = _run_cmd(["system_profiler", "SPPowerDataType"])
            cyc_match = re.search(r"Cycle Count:\s*(\d+)", prof)
            max_cap_match = re.search(r"Maximum Capacity:\s*(\d+)%", prof)
            cond_match = re.search(r"Condition:\s*(.+)", prof)
            return {
                "present": True,
                "percent": int(pct_match.group(1)) if pct_match else None,
                "charging": charging,
                "status": (cond_match.group(1).strip() if cond_match else ("Charging" if charging else "Discharging")),
                "healthPercent": float(max_cap_match.group(1)) if max_cap_match else None,
                "cycleCount": int(cyc_match.group(1)) if cyc_match else None,
            }

    # Windows: inspect battery charge & WMI static/full charged capacities via PowerShell
    elif sys_name == "Windows":
        ps_script = (
            "$b = Get-CimInstance Win32_Battery | Select-Object -First 1 EstimatedChargeRemaining,BatteryStatus; "
            "$d = Get-CimInstance -Namespace root/wmi -ClassName BatteryStaticData -ErrorAction SilentlyContinue | Select-Object -First 1 DesignedCapacity; "
            "$f = Get-CimInstance -Namespace root/wmi -ClassName BatteryFullChargedCapacity -ErrorAction SilentlyContinue | Select-Object -First 1 FullChargedCapacity; "
            "$c = Get-CimInstance -Namespace root/wmi -ClassName BatteryCycleCount -ErrorAction SilentlyContinue | Select-Object -First 1 CycleCount; "
            "[pscustomobject]@{bat=$b; design=$d.DesignedCapacity; full=$f.FullChargedCapacity; cycles=$c.CycleCount} | ConvertTo-Json -Compress"
        )
        ps_out = _run_cmd(["powershell", "-NoProfile", "-Command", ps_script], timeout=4.5)
        if ps_out:
            try:
                parsed = json.loads(ps_out)
                bat_obj = parsed.get("bat")
                if bat_obj:
                    design = parsed.get("design")
                    full = parsed.get("full")
                    health_pct = None
                    if isinstance(design, (int, float)) and isinstance(full, (int, float)) and design > 0:
                        health_pct = round(min(100.0, (float(full) / float(design)) * 100.0), 1)
                    b_status = int(bat_obj.get("BatteryStatus") or 0)
                    is_charging = b_status in (2, 6, 7, 8, 9)
                    return {
                        "present": True,
                        "percent": bat_obj.get("EstimatedChargeRemaining"),
                        "charging": is_charging,
                        "status": "AC / Charging" if is_charging else "On Battery",
                        "healthPercent": health_pct,
                        "cycleCount": parsed.get("cycles"),
                    }
            except Exception:
                pass

    return {
        "present": False,
        "percent": None,
        "charging": None,
        "status": "No battery detected (Desktop or VM)",
        "healthPercent": None,
        "cycleCount": None,
    }


# =============================================================================
# 6. THERMAL & NETWORK ADAPTER SUMMARY
# =============================================================================

def collect_thermal_and_network() -> Dict[str, Any]:
    """Read CPU temperature (if exposed by OS drivers) and active local IPv4 addresses."""
    temp_c: Optional[float] = None

    if platform.system() == "Linux":
        tz_dir = Path("/sys/class/thermal")
        if tz_dir.exists():
            for zone in sorted(tz_dir.glob("thermal_zone*")):
                raw = _read_text(zone / "temp")
                if raw.isdigit():
                    val = int(raw) / 1000.0 if int(raw) > 1000 else float(raw)
                    if 15.0 <= val <= 115.0:
                        temp_c = round(val, 1)
                        break

    # Determine primary outbound local LAN IP without sending packets externally
    local_ip = "127.0.0.1"
    try:
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as s:
            s.connect(("10.255.255.255", 1))
            local_ip = s.getsockname()[0]
    except Exception:
        pass

    return {
        "cpuTempCelsius": temp_c,
        "hostname": socket.gethostname(),
        "localIp": local_ip,
    }


# =============================================================================
# 7. COMBINED HARDWARE SNAPSHOT & NETWORK SPEED PROBE PAYLOAD
# =============================================================================

def collect_full_hardware_snapshot() -> Dict[str, Any]:
    """Return a complete deep hardware telemetry dictionary for `/api/diagnostics/hardware`."""
    env_Info = collect_thermal_and_network()
    return {
        "ok": True,
        "collectedAt": datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "os": {
            "system": platform.system(),
            "release": platform.release(),
            "version": platform.version(),
            "platform": platform.platform(),
            "hostname": env_Info["hostname"],
            "pythonVersion": platform.python_version(),
        },
        "cpu": collect_cpu_info(),
        "memory": collect_memory_info(),
        "storage": collect_storage_info(),
        "battery": collect_battery_info(),
        "thermals": {
            "cpuTempCelsius": env_Info["cpuTempCelsius"],
        },
        "network": {
            "localIp": env_Info["localIp"],
        },
    }


def generate_netprobe_bytes(size_kb: int = 512) -> bytes:
    """Return a deterministic byte buffer (clamped 1 KB..4096 KB) for latency & throughput probing."""
    clamped_kb = max(1, min(4096, int(size_kb)))
    chunk = b"MinorToolsDiagnosticsNetProbe0123456789ABCDEF" * 23  # ~1035 bytes
    buf = (chunk * clamped_kb)[: clamped_kb * 1024]
    return buf


# =============================================================================
# 8. STANDALONE CLI ENTRYPOINT (`python pc_diagnostics.py`)
# =============================================================================

def main() -> None:
    """
    Launch the MinorTools server and open `pc_diagnostics.html` directly,
    or print JSON telemetry to the terminal when `--json` is passed.
    """
    if "--json" in sys.argv:
        print(json.dumps(collect_full_hardware_snapshot(), indent=2))
        return

    import server

    port = int(os.environ.get("PORT", "8000"))
    host = os.environ.get("HOST", "127.0.0.1")
    target_url = f"http://{host}:{port}/pc_diagnostics.html"

    server.sync_manifest(server.ROOT_DIR)
    print(f"PC & Laptop Diagnostics running at: {target_url}")

    if host in ("127.0.0.1", "localhost") and not os.environ.get("NO_BROWSER"):
        webbrowser.open(target_url)

    try:
        import uvicorn
        import nonstop_song_finder

        uvicorn.run(nonstop_song_finder.app, host=host, port=port)
    except ImportError:
        server.run_stdlib_server(host, port)


if __name__ == "__main__":
    main()
