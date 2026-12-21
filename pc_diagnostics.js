/**
 * PC & Laptop Diagnostics — Interactive Test Suites & Report Generator
 * =====================================================================
 * Sections:
 *   1. Central Diagnostic State & Check Registry
 *   2. Stepper Navigation & Guided Wizard Flow
 *   3. Module 1: Browser + Deep Local Python Hardware & Battery Telemetry
 *   4. Module 2: Display Refresh Rate (Hz) & Fullscreen Dead-Pixel Overlay
 *   5. Module 3: Interactive Keyboard Key-Map (NKRO + Chatter) & Trackpad Pad
 *   6. Module 4: Stereo Speakers (Web Audio), Mic Recorder/Playback & Webcam
 *   7. Module 5: CPU (Single + Multi-Worker), Memory & WebGL GPU Benchmark
 *   8. Module 6: Network Latency, Jitter & Download/Upload Throughput Test
 *   9. Module 8: Live In-Tool Report Scoring & PDF / TXT / JSON / Clipboard Exports
 */

(() => {
  "use strict";

  // ===========================================================================
  // 1. CENTRAL DIAGNOSTIC STATE & CHECK REGISTRY
  // ===========================================================================

  // Ordered registry of the 10 graded diagnostic checks included in the final report
  const CHECK_DEFINITIONS = [
    { key: "power",       label: "Power, Charger & Battery",    stepTab: "sec-system" },
    { key: "display",     label: "Display Panel & Pixels",      stepTab: "sec-display" },
    { key: "keyboard",    label: "Keyboard Matrix & Keys",      stepTab: "sec-input" },
    { key: "pointing",    label: "Trackpad / Mouse Input",      stepTab: "sec-input" },
    { key: "speakers",    label: "Stereo Speakers & Audio",     stepTab: "sec-media" },
    { key: "microphone",  label: "Microphone Recording",        stepTab: "sec-media" },
    { key: "webcam",      label: "Webcam Video Feed",           stepTab: "sec-media" },
    { key: "performance", label: "CPU, RAM & GPU Benchmark",    stepTab: "sec-performance" },
    { key: "network",     label: "Network Latency & Speed",     stepTab: "sec-network" },
    { key: "chassis",     label: "Chassis, Hinges & Body",      stepTab: "sec-physical" },
    { key: "ports",       label: "Physical USB / HDMI / Audio", stepTab: "sec-physical" },
    { key: "cooling",     label: "Cooling Fan & Thermals",      stepTab: "sec-physical" },
  ];

  // Live state storing hardware telemetry, measured metrics, verdicts, and notes
  const state = {
    activeSection: "sec-system",
    deepHardware: null, // Populated when local Python `/api/diagnostics/hardware` responds
    apiBase: window.location.protocol === "file:" ? "http://127.0.0.1:8000" : "",
    browserSpecs: {
      osPlatform: "Detecting...",
      cpuCores: navigator.hardwareConcurrency || null,
      deviceMemoryGb: navigator.deviceMemory || null,
      gpuVendor: "Detecting...",
      gpuRenderer: "Detecting...",
      storageQuotaGb: null,
      batteryPercent: null,
      batteryCharging: null,
    },
    displayMetrics: {
      resolution: `${window.screen.width} × ${window.screen.height}`,
      physicalPixels: `${Math.round(window.screen.width * (window.devicePixelRatio || 1))} × ${Math.round(window.screen.height * (window.devicePixelRatio || 1))}`,
      scaleFactor: `${(window.devicePixelRatio || 1).toFixed(2)}x`,
      refreshHz: null,
      colorDepth: `${window.screen.colorDepth || 24}-bit`,
      colorGamut: window.matchMedia && window.matchMedia("(color-gamut: p3)").matches ? "Wide P3" : "sRGB",
      touchPoints: navigator.maxTouchPoints || 0,
    },
    inputMetrics: {
      testedKeys: new Set(),
      activeKeys: new Set(),
      lastKeyTimes: new Map(),
      peakRollover: 0,
      chatterKeys: new Set(),
      mouseActions: { left: false, right: false, middle: false, scrollUp: false, scrollDown: false },
    },
    mediaMetrics: {
      speakersPlayed: new Set(),
      micPeakPercent: null,
      webcamResolution: null,
      webcamLabel: null,
    },
    benchmarkMetrics: {
      ran: false,
      singleCoreScore: null,
      multiCoreScore: null,
      multiCoreScaling: null,
      memoryGbPerSec: null,
      gpuFps: null,
      tierLabel: "Not Run",
    },
    networkMetrics: {
      ran: false,
      online: navigator.onLine,
      avgLatencyMs: null,
      minLatencyMs: null,
      jitterMs: null,
      downloadMbps: null,
      uploadMbps: null,
      effectiveType: navigator.connection?.effectiveType || null,
    },
    verdicts: {}, // key -> "pass" | "warn" | "fail" | "na"
    notes: {},    // key -> string
  };

  // Helper: HTML-escape dynamic text before rendering
  function esc(str) {
    return String(str ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  // Helper: Show a brief bottom-right confirmation toast
  let toastTimer = null;
  function showToast(msg) {
    const el = document.getElementById("toastBanner");
    el.textContent = msg;
    el.classList.remove("hidden");
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.add("hidden"), 2600);
  }

  // ===========================================================================
  // 2. STEPPER NAVIGATION, VERDICT BUTTONS & GUIDED WIZARD
  // ===========================================================================

  function switchSection(sectionId) {
    state.activeSection = sectionId;
    document.querySelectorAll(".module-section").forEach((sec) => {
      sec.classList.toggle("active", sec.id === sectionId);
    });
    document.querySelectorAll(".step-tab").forEach((tab) => {
      tab.classList.toggle("active", tab.getAttribute("data-target") === sectionId);
    });

    // Resize trackpad canvas when Input section becomes visible
    if (sectionId === "sec-input") {
      resizeTrackpadCanvas();
    }
    // Stop live webcam stream automatically if user leaves the Sound & Camera section
    if (sectionId !== "sec-media") {
      stopWebcamStream();
      stopSpeakerTone();
    }
    // Refresh the Full Report view whenever the user navigates to it
    if (sectionId === "sec-report") {
      renderFullReport();
    }
    window.scrollTo({ top: 0, behavior: "smooth" });
  }

  // Wire top stepper tab clicks & Next/Previous footer buttons
  document.querySelectorAll(".step-tab").forEach((tab) => {
    tab.addEventListener("click", () => switchSection(tab.getAttribute("data-target")));
  });

  document.querySelectorAll("[data-goto]").forEach((btn) => {
    btn.addEventListener("click", () => switchSection(btn.getAttribute("data-goto")));
  });

  document.getElementById("startGuidedWizardBtn").addEventListener("click", () => {
    switchSection("sec-system");
    showToast("Guided test started — complete each step and click Next!");
  });

  document.getElementById("jumpToReportBtn").addEventListener("click", () => {
    switchSection("sec-report");
  });

  // Update verdict state, highlight active button, and refresh step tab status dots
  function setCheckVerdict(checkKey, verdict) {
    state.verdicts[checkKey] = verdict;

    document.querySelectorAll(`.verdict-group[data-check-key="${checkKey}"] .verdict-btn`).forEach((btn) => {
      const v = btn.getAttribute("data-verdict");
      btn.classList.remove("selected-pass", "selected-warn", "selected-fail", "selected-na");
      if (v === verdict) {
        btn.classList.add(`selected-${v}`);
      }
    });

    updateStepperDotsAndCounters();
  }

  // Wire all `.verdict-group` buttons and `.note-input` fields declaratively
  document.querySelectorAll(".verdict-group").forEach((group) => {
    const key = group.getAttribute("data-check-key");
    group.querySelectorAll(".verdict-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        setCheckVerdict(key, btn.getAttribute("data-verdict"));
      });
    });
  });

  document.querySelectorAll(".note-input[data-note-key]").forEach((inp) => {
    const key = inp.getAttribute("data-note-key");
    inp.addEventListener("input", () => {
      state.notes[key] = inp.value.trim();
    });
  });

  // Aggregate status across checks belonging to each step tab
  function aggregateDotClass(keys) {
    const vals = keys.map((k) => state.verdicts[k]).filter(Boolean);
    if (vals.length === 0) return "";
    if (vals.includes("fail")) return "fail";
    if (vals.includes("warn")) return "warn";
    if (vals.length < keys.length) return "warn";
    if (vals.every((v) => v === "na")) return "na";
    return "pass";
  }

  function updateStepperDotsAndCounters() {
    const totalChecks = CHECK_DEFINITIONS.length;
    const completedChecks = CHECK_DEFINITIONS.filter((c) => Boolean(state.verdicts[c.key])).length;
    document.getElementById("completionBadge").textContent = `(${completedChecks}/${totalChecks})`;

    const tabGroups = {
      "dot-system": ["power"],
      "dot-display": ["display"],
      "dot-input": ["keyboard", "pointing"],
      "dot-media": ["speakers", "microphone", "webcam"],
      "dot-performance": ["performance"],
      "dot-network": ["network"],
      "dot-physical": ["chassis", "ports", "cooling"],
    };

    for (const [dotId, keys] of Object.entries(tabGroups)) {
      const dotEl = document.getElementById(dotId);
      if (dotEl) {
        const cls = aggregateDotClass(keys);
        dotEl.className = `step-status-dot${cls ? " " + cls : ""}`;
      }
    }

    const reportDot = document.getElementById("dot-report");
    if (reportDot) {
      reportDot.className = `step-status-dot${completedChecks === totalChecks ? " pass" : ""}`;
    }
  }

  // ===========================================================================
  // 3. MODULE 1: BROWSER + DEEP LOCAL PYTHON HARDWARE & BATTERY TELEMETRY
  // ===========================================================================

  // Extract GPU renderer & vendor via WebGL debug extension
  function detectWebGlGpu() {
    try {
      const canvas = document.createElement("canvas");
      const gl = canvas.getContext("webgl") || canvas.getContext("experimental-webgl");
      if (!gl) {
        state.browserSpecs.gpuVendor = "Unavailable";
        state.browserSpecs.gpuRenderer = "WebGL Disabled";
        return;
      }
      const dbg = gl.getExtension("WEBGL_debug_renderer_info");
      if (dbg) {
        state.browserSpecs.gpuVendor = gl.getParameter(dbg.UNMASKED_VENDOR_WEBGL) || gl.getParameter(gl.VENDOR);
        state.browserSpecs.gpuRenderer = gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) || gl.getParameter(gl.RENDERER);
      } else {
        state.browserSpecs.gpuVendor = gl.getParameter(gl.VENDOR) || "Generic GPU";
        state.browserSpecs.gpuRenderer = gl.getParameter(gl.RENDERER) || "WebGL GPU";
      }
    } catch (_) {
      state.browserSpecs.gpuRenderer = "Unknown GPU";
    }
  }

  // Detect OS & CPU architecture via User-Agent Client Hints or standard navigator.userAgent
  async function detectBrowserPlatform() {
    const ua = navigator.userAgent || "";
    let fallbackOs = navigator.platform || "Unknown OS";
    if (/Windows NT 10/i.test(ua)) fallbackOs = "Windows 10 / 11";
    else if (/Mac OS X/i.test(ua)) fallbackOs = "macOS";
    else if (/CrOS/i.test(ua)) fallbackOs = "ChromeOS";
    else if (/Linux/i.test(ua)) fallbackOs = "Linux";

    state.browserSpecs.osPlatform = fallbackOs;

    if (navigator.userAgentData && navigator.userAgentData.getHighEntropyValues) {
      try {
        const hi = await navigator.userAgentData.getHighEntropyValues(["platform", "platformVersion", "architecture", "bitness", "model"]);
        const parts = [hi.platform || fallbackOs];
        if (hi.architecture) parts.push(`${hi.architecture}${hi.bitness ? "-" + hi.bitness : ""}`);
        state.browserSpecs.osPlatform = parts.join(" ");
        if (hi.model && !document.getElementById("deviceModelInput").value) {
          document.getElementById("deviceModelInput").value = hi.model;
        }
      } catch (_) {}
    }

    // Estimate browser storage quota
    if (navigator.storage && navigator.storage.estimate) {
      try {
        const est = await navigator.storage.estimate();
        if (est && est.quota) {
          state.browserSpecs.storageQuotaGb = (est.quota / (1024 ** 3)).toFixed(1);
        }
      } catch (_) {}
    }
  }

  // Monitor live Battery Status API (`navigator.getBattery`) for charger plug-in events
  async function initBrowserBatteryListener() {
    const label = document.getElementById("liveBatteryStatusLabel");
    if (!navigator.getBattery) {
      label.textContent = "Browser Battery API not exposed (use Deep Hardware Agent or confirm manually)";
      return;
    }
    try {
      const batt = await navigator.getBattery();
      const syncBatt = () => {
        const pct = Math.round((batt.level || 0) * 100);
        state.browserSpecs.batteryPercent = pct;
        state.browserSpecs.batteryCharging = Boolean(batt.charging);
        label.textContent = `${pct}% (${batt.charging ? "AC Plugged In / Charging" : "Running on Battery"})`;
        renderSystemSpecs();
      };
      syncBatt();
      batt.addEventListener("chargingchange", () => {
        syncBatt();
        showToast(batt.charging ? "Charger detected: AC Power Connected!" : "AC Unplugged: Running on Battery");
      });
      batt.addEventListener("levelchange", syncBatt);
    } catch (_) {
      label.textContent = "Battery telemetry unavailable";
    }
  }

  // Probe the Python hardware endpoint (only uses OS hardware stats when `isLocalMachine` is true)
  async function fetchDeepHardwareTelemetry() {
    const modeDot = document.getElementById("telemetryModeDot");
    const modeText = document.getElementById("telemetryModeText");
    const sourceNote = document.getElementById("hardwareSourceNote");

    const candidateBases = [];
    if (window.location.protocol !== "file:") {
      candidateBases.push("");
    }
    if (!["localhost", "127.0.0.1"].includes(window.location.hostname)) {
      candidateBases.push("http://127.0.0.1:8000");
    } else if (window.location.protocol === "file:") {
      candidateBases.push("http://127.0.0.1:8000");
    }

    for (const base of candidateBases) {
      try {
        const res = await fetch(`${base}/api/diagnostics/hardware?t=${Date.now()}`, { cache: "no-store" });
        if (!res.ok) continue;
        const data = await res.json();
        if (data && data.ok) {
          state.apiBase = base;
          if (data.isLocalMachine) {
            state.deepHardware = data;
            modeDot.className = "mode-dot deep";
            modeText.textContent = "Deep Hardware Agent Active";
            sourceNote.textContent = "Source: Local Python OS Telemetry + Browser WebGL";

            if (data.battery && data.battery.present) {
              const b = data.battery;
              const wearStr = b.healthPercent !== null ? ` — Health: ${b.healthPercent}%` : "";
              document.getElementById("liveBatteryStatusLabel").textContent =
                `${b.percent ?? "?"}% (${b.status}${wearStr})`;
            }
            renderSystemSpecs();
            return;
          }
        }
      } catch (_) {}
    }

    state.deepHardware = null;
    modeDot.className = "mode-dot";
    modeText.textContent = "Browser Telemetry Mode";
    sourceNote.textContent = "Source: Browser Web APIs (run `python pc_diagnostics.py` locally for deep disk & battery wear %)";
    renderSystemSpecs();
  }

  function renderSystemSpecs() {
    const grid = document.getElementById("systemSpecGrid");
    const hw = state.deepHardware;
    const b = state.browserSpecs;

    const tiles = [];

    // 1. Operating System
    tiles.push({
      label: "Operating System",
      value: hw ? `${hw.os.system} ${hw.os.release}` : b.osPlatform,
      sub: hw ? `Host: ${hw.os.hostname}` : `Language: ${navigator.language || "en"}`,
    });

    // 2. Processor (CPU)
    tiles.push({
      label: "Processor (CPU)",
      value: hw ? hw.cpu.model : `${b.cpuCores || "?"}-Thread Processor`,
      sub: hw
        ? `${hw.cpu.physicalCores} Physical / ${hw.cpu.logicalCores} Logical Cores${hw.cpu.maxClockMhz ? ` @ ${hw.cpu.maxClockMhz} MHz` : ""}`
        : `Logical Threads: ${b.cpuCores || "Unknown"}`,
    });

    // 3. System Memory (RAM)
    tiles.push({
      label: "Physical Memory (RAM)",
      value: hw && hw.memory.totalGb
        ? `${hw.memory.totalGb} GB Total`
        : (b.deviceMemoryGb ? `~${b.deviceMemoryGb}+ GB (Browser Cap)` : "Protected by Browser"),
      sub: hw && hw.memory.availableGb !== null
        ? `${hw.memory.availableGb} GB Free (${hw.memory.usedPercent}% Used)`
        : "Run local Python agent for exact RAM usage",
    });

    // 4. Graphics Adapter (GPU)
    tiles.push({
      label: "Graphics (GPU)",
      value: b.gpuRenderer,
      sub: `Vendor: ${b.gpuVendor}`,
    });

    // 5. Storage Drives
    if (hw && Array.isArray(hw.storage) && hw.storage.length > 0) {
      hw.storage.forEach((d) => {
        tiles.push({
          label: `Storage (${d.mount})`,
          value: `${d.freeGb} GB Free / ${d.totalGb} GB`,
          sub: `${d.type} — ${d.usedPercent}% Used`,
        });
      });
    } else {
      tiles.push({
        label: "Storage Quota",
        value: b.storageQuotaGb ? `~${b.storageQuotaGb} GB Browser Pool` : "Standard Storage",
        sub: "Run local Python agent for physical SSD/HDD capacity",
      });
    }

    // 6. Battery & Wear Health
    if (hw && hw.battery && hw.battery.present) {
      const bat = hw.battery;
      tiles.push({
        label: "Battery Health & Wear",
        value: bat.healthPercent !== null ? `${bat.healthPercent}% Max Capacity` : `${bat.percent ?? "?"}% Charged`,
        sub: `${bat.status}${bat.cycleCount ? ` • ${bat.cycleCount} Cycles` : ""}`,
      });
    } else {
      tiles.push({
        label: "Power / Battery",
        value: b.batteryPercent !== null
          ? `${b.batteryPercent}% (${b.batteryCharging ? "Charging" : "On Battery"})`
          : (hw ? hw.battery.status : "AC / Desktop or Restricted"),
        sub: hw && hw.thermals?.cpuTempCelsius ? `CPU Temp: ${hw.thermals.cpuTempCelsius}°C` : "Verify AC charger below",
      });
    }

    grid.innerHTML = tiles
      .map(
        (t) => `
        <div class="spec-tile">
          <div class="spec-label">${esc(t.label)}</div>
          <div class="spec-value">${esc(t.value)}</div>
          <div class="spec-sub">${esc(t.sub)}</div>
        </div>
      `
      )
      .join("");
  }

  document.getElementById("rescanHardwareBtn").addEventListener("click", () => {
    detectWebGlGpu();
    fetchDeepHardwareTelemetry();
    showToast("Hardware telemetry refreshed");
  });

  // ===========================================================================
  // 4. MODULE 2: DISPLAY REFRESH RATE (HZ) & FULLSCREEN DEAD-PIXEL OVERLAY
  // ===========================================================================

  function measureRefreshRateHz() {
    let frames = 0;
    let startTs = null;

    function step(ts) {
      if (startTs === null) {
        startTs = ts;
      } else {
        frames += 1;
      }
      if (frames < 45) {
        requestAnimationFrame(step);
      } else {
        const elapsedSec = (ts - startTs) / 1000;
        if (elapsedSec > 0) {
          state.displayMetrics.refreshHz = Math.round(frames / elapsedSec);
          renderDisplaySpecs();
        }
      }
    }
    requestAnimationFrame(step);
  }

  function renderDisplaySpecs() {
    const d = state.displayMetrics;
    const grid = document.getElementById("displaySpecGrid");
    const items = [
      { label: "Viewport / CSS Resolution", value: d.resolution, sub: `Physical: ${d.physicalPixels} (${d.scaleFactor} scale)` },
      { label: "Measured Refresh Rate", value: d.refreshHz ? `${d.refreshHz} Hz` : "Measuring...", sub: "Live requestAnimationFrame timing" },
      { label: "Color Depth & Gamut", value: `${d.colorDepth} • ${d.colorGamut}`, sub: "Panel color output capability" },
      { label: "Touchscreen Digitizer", value: d.touchPoints > 0 ? `Yes (${d.touchPoints}-point touch)` : "Non-touch Display", sub: "Touch input hardware" },
    ];

    grid.innerHTML = items
      .map(
        (t) => `
        <div class="spec-tile">
          <div class="spec-label">${esc(t.label)}</div>
          <div class="spec-value">${esc(t.value)}</div>
          <div class="spec-sub">${esc(t.sub)}</div>
        </div>
      `
      )
      .join("");
  }

  // Fullscreen Dead-Pixel & Uniformity Slide Definitions
  const PIXEL_SLIDES = [
    { bg: "#000000", label: "Slide 1/6 — Pure Black: Inspect for bright stuck pixels & edge backlight bleed" },
    { bg: "#ffffff", label: "Slide 2/6 — Pure White: Inspect for dark dead pixels, dust, & brightness uniformity" },
    { bg: "#ff0000", label: "Slide 3/6 — Pure Red: Inspect red sub-pixel grid uniformity" },
    { bg: "#00ff00", label: "Slide 4/6 — Pure Green: Inspect green sub-pixel grid uniformity" },
    { bg: "#0000ff", label: "Slide 5/6 — Pure Blue: Inspect blue sub-pixel grid uniformity" },
    {
      bg: "repeating-linear-gradient(90deg, #0f172a 0px, #0f172a 24px, #f8fafc 24px, #f8fafc 48px)",
      label: "Slide 6/6 — Contrast Bars: Check sharpness, ghosting, & flicker (Click to finish)",
    },
  ];

  let currentSlideIdx = -1;
  const pixelOverlay = document.getElementById("pixelTestOverlay");
  const pixelHud = document.getElementById("pixelOverlayHud");

  function openPixelSlide(idx) {
    currentSlideIdx = idx;
    const slide = PIXEL_SLIDES[currentSlideIdx];
    pixelOverlay.style.background = slide.bg;
    pixelHud.textContent = `${slide.label} (Click or Space = Next, Esc = Exit)`;
    pixelOverlay.classList.remove("hidden");

    if (!document.fullscreenElement && pixelOverlay.requestFullscreen) {
      pixelOverlay.requestFullscreen().catch(() => {});
    }
  }

  function closePixelOverlay() {
    currentSlideIdx = -1;
    pixelOverlay.classList.add("hidden");
    if (document.fullscreenElement && document.exitFullscreen) {
      document.exitFullscreen().catch(() => {});
    }
  }

  document.getElementById("startPixelTestBtn").addEventListener("click", () => openPixelSlide(0));
  document.getElementById("remeasureHzBtn").addEventListener("click", () => {
    state.displayMetrics.refreshHz = null;
    renderDisplaySpecs();
    measureRefreshRateHz();
  });

  document.querySelectorAll(".swatch-chip").forEach((chip) => {
    chip.addEventListener("click", () => {
      openPixelSlide(parseInt(chip.getAttribute("data-slide-idx"), 10) || 0);
    });
  });

  pixelOverlay.addEventListener("click", () => {
    if (currentSlideIdx + 1 < PIXEL_SLIDES.length) {
      openPixelSlide(currentSlideIdx + 1);
    } else {
      closePixelOverlay();
    }
  });

  // ===========================================================================
  // 5. MODULE 3: INTERACTIVE KEYBOARD MAP (NKRO + CHATTER) & TRACKPAD TESTER
  // ===========================================================================

  const KEYBOARD_LAYOUT = [
    [
      { code: "Escape", label: "Esc" }, { code: "F1", label: "F1" }, { code: "F2", label: "F2" },
      { code: "F3", label: "F3" }, { code: "F4", label: "F4" }, { code: "F5", label: "F5" },
      { code: "F6", label: "F6" }, { code: "F7", label: "F7" }, { code: "F8", label: "F8" },
      { code: "F9", label: "F9" }, { code: "F10", label: "F10" }, { code: "F11", label: "F11" },
      { code: "F12", label: "F12" }, { code: "Delete", label: "Del" },
    ],
    [
      { code: "Backquote", label: "`" }, { code: "Digit1", label: "1" }, { code: "Digit2", label: "2" },
      { code: "Digit3", label: "3" }, { code: "Digit4", label: "4" }, { code: "Digit5", label: "5" },
      { code: "Digit6", label: "6" }, { code: "Digit7", label: "7" }, { code: "Digit8", label: "8" },
      { code: "Digit9", label: "9" }, { code: "Digit0", label: "0" }, { code: "Minus", label: "-" },
      { code: "Equal", label: "=" }, { code: "Backspace", label: "Backspace", cls: "w-18" },
    ],
    [
      { code: "Tab", label: "Tab", cls: "w-15" }, { code: "KeyQ", label: "Q" }, { code: "KeyW", label: "W" },
      { code: "KeyE", label: "E" }, { code: "KeyR", label: "R" }, { code: "KeyT", label: "T" },
      { code: "KeyY", label: "Y" }, { code: "KeyU", label: "U" }, { code: "KeyI", label: "I" },
      { code: "KeyO", label: "O" }, { code: "KeyP", label: "P" }, { code: "BracketLeft", label: "[" },
      { code: "BracketRight", label: "]" }, { code: "Backslash", label: "\\", cls: "w-15" },
    ],
    [
      { code: "CapsLock", label: "Caps", cls: "w-18" }, { code: "KeyA", label: "A" }, { code: "KeyS", label: "S" },
      { code: "KeyD", label: "D" }, { code: "KeyF", label: "F" }, { code: "KeyG", label: "G" },
      { code: "KeyH", label: "H" }, { code: "KeyJ", label: "J" }, { code: "KeyK", label: "K" },
      { code: "KeyL", label: "L" }, { code: "Semicolon", label: ";" }, { code: "Quote", label: "'" },
      { code: "Enter", label: "Enter", cls: "w-22" },
    ],
    [
      { code: "ShiftLeft", label: "Shift", cls: "w-22" }, { code: "KeyZ", label: "Z" }, { code: "KeyX", label: "X" },
      { code: "KeyC", label: "C" }, { code: "KeyV", label: "V" }, { code: "KeyB", label: "B" },
      { code: "KeyN", label: "N" }, { code: "KeyM", label: "M" }, { code: "Comma", label: "," },
      { code: "Period", label: "." }, { code: "Slash", label: "/" }, { code: "ShiftRight", label: "Shift", cls: "w-22" },
    ],
    [
      { code: "ControlLeft", label: "Ctrl", cls: "w-15" }, { code: "MetaLeft", label: "Win/Cmd", cls: "w-15" },
      { code: "AltLeft", label: "Alt", cls: "w-15" }, { code: "Space", label: "Spacebar", cls: "w-space" },
      { code: "AltRight", label: "Alt", cls: "w-15" }, { code: "ControlRight", label: "Ctrl", cls: "w-15" },
      { code: "ArrowLeft", label: "←" }, { code: "ArrowUp", label: "↑" },
      { code: "ArrowDown", label: "↓" }, { code: "ArrowRight", label: "→" },
    ],
  ];

  function buildKeyboardMap() {
    const container = document.getElementById("keyboardMapContainer");
    container.innerHTML = KEYBOARD_LAYOUT.map(
      (row) =>
        `<div class="kb-row">${row
          .map(
            (k) =>
              `<div class="kb-key${k.cls ? " " + k.cls : ""}" id="kb-${k.code}">${esc(k.label)}</div>`
          )
          .join("")}</div>`
    ).join("");
  }

  function updateKeyboardStatsUI(lastCode) {
    document.getElementById("kbTestedCount").textContent = String(state.inputMetrics.testedKeys.size);
    if (lastCode) document.getElementById("kbLastKey").textContent = lastCode;
    document.getElementById("kbPeakRollover").textContent = String(state.inputMetrics.peakRollover);
    document.getElementById("kbChatterCount").textContent = String(state.inputMetrics.chatterKeys.size);
  }

  document.addEventListener("keydown", (event) => {
    // Handle fullscreen pixel overlay keyboard navigation first
    if (currentSlideIdx >= 0) {
      if (event.key === "Escape") {
        event.preventDefault();
        closePixelOverlay();
      } else if (event.key === " " || event.key === "ArrowRight") {
        event.preventDefault();
        if (currentSlideIdx + 1 < PIXEL_SLIDES.length) openPixelSlide(currentSlideIdx + 1);
        else closePixelOverlay();
      } else if (event.key === "ArrowLeft" && currentSlideIdx > 0) {
        event.preventDefault();
        openPixelSlide(currentSlideIdx - 1);
      }
      return;
    }

    // Only capture keyboard tester events when Module 3 is visible and user isn't typing a note
    if (state.activeSection !== "sec-input") return;
    const activeTag = (document.activeElement?.tagName || "").toLowerCase();
    if (activeTag === "input" || activeTag === "textarea") return;

    event.preventDefault();
    const code = event.code;
    const now = performance.now();

    // Detect mechanical switch chatter (non-repeat keydown firing twice under 28ms)
    if (!event.repeat) {
      const prevTs = state.inputMetrics.lastKeyTimes.get(code);
      if (prevTs !== undefined && now - prevTs < 28) {
        state.inputMetrics.chatterKeys.add(code);
        const keyEl = document.getElementById(`kb-${code}`);
        if (keyEl) keyEl.classList.add("chatter");
      }
      state.inputMetrics.lastKeyTimes.set(code, now);
    }

    state.inputMetrics.testedKeys.add(code);
    state.inputMetrics.activeKeys.add(code);
    if (state.inputMetrics.activeKeys.size > state.inputMetrics.peakRollover) {
      state.inputMetrics.peakRollover = state.inputMetrics.activeKeys.size;
    }

    const keyEl = document.getElementById(`kb-${code}`);
    if (keyEl) {
      keyEl.classList.add("tested", "active");
    }
    updateKeyboardStatsUI(code);
  });

  document.addEventListener("keyup", (event) => {
    if (state.activeSection !== "sec-input") return;
    state.inputMetrics.activeKeys.delete(event.code);
    const keyEl = document.getElementById(`kb-${event.code}`);
    if (keyEl) keyEl.classList.remove("active");
  });

  document.getElementById("resetKeyboardBtn").addEventListener("click", () => {
    state.inputMetrics.testedKeys.clear();
    state.inputMetrics.activeKeys.clear();
    state.inputMetrics.lastKeyTimes.clear();
    state.inputMetrics.chatterKeys.clear();
    state.inputMetrics.peakRollover = 0;
    document.querySelectorAll(".kb-key").forEach((el) => el.classList.remove("tested", "active", "chatter"));
    updateKeyboardStatsUI("None");
  });

  // Trackpad & Mouse Test Pad
  const tpZone = document.getElementById("trackpadZone");
  const tpCanvas = document.getElementById("trackpadCanvas");
  const tpCtx = tpCanvas.getContext("2d");
  let lastPt = null;

  function resizeTrackpadCanvas() {
    const rect = tpZone.getBoundingClientRect();
    if (rect.width > 0 && rect.height > 0) {
      tpCanvas.width = rect.width;
      tpCanvas.height = rect.height;
    }
  }

  function markMouseAction(actionKey, elementId) {
    state.inputMetrics.mouseActions[actionKey] = true;
    const el = document.getElementById(elementId);
    if (el) {
      el.classList.add("ok");
      const b = el.querySelector("b");
      if (b) b.textContent = "Verified";
    }
  }

  tpZone.addEventListener("mousemove", (e) => {
    document.getElementById("trackpadHintText").classList.add("hidden");
    if (tpCanvas.width === 0) resizeTrackpadCanvas();
    const rect = tpCanvas.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const y = e.clientY - rect.top;

    tpCtx.strokeStyle = "#34d399";
    tpCtx.lineWidth = 2;
    tpCtx.lineCap = "round";
    if (lastPt) {
      tpCtx.beginPath();
      tpCtx.moveTo(lastPt.x, lastPt.y);
      tpCtx.lineTo(x, y);
      tpCtx.stroke();
    }
    lastPt = { x, y };
  });

  tpZone.addEventListener("mouseleave", () => {
    lastPt = null;
  });

  tpZone.addEventListener("mousedown", (e) => {
    e.preventDefault();
    if (e.button === 0) markMouseAction("left", "indLeftClick");
    else if (e.button === 1) markMouseAction("middle", "indMiddleClick");
    else if (e.button === 2) markMouseAction("right", "indRightClick");
  });

  tpZone.addEventListener("contextmenu", (e) => e.preventDefault());

  tpZone.addEventListener(
    "wheel",
    (e) => {
      e.preventDefault();
      if (e.deltaY < 0) markMouseAction("scrollUp", "indScrollUp");
      else if (e.deltaY > 0) markMouseAction("scrollDown", "indScrollDown");
    },
    { passive: false }
  );

  document.getElementById("clearTrackpadCanvasBtn").addEventListener("click", () => {
    tpCtx.clearRect(0, 0, tpCanvas.width, tpCanvas.height);
    lastPt = null;
  });

  // ===========================================================================
  // 6. MODULE 4: STEREO SPEAKERS (WEB AUDIO), MIC RECORDER & WEBCAM
  // ===========================================================================

  let activeAudioCtx = null;
  let activeOsc = null;

  function stopSpeakerTone() {
    if (activeOsc) {
      try { activeOsc.stop(); } catch (_) {}
      activeOsc = null;
    }
    if (activeAudioCtx) {
      activeAudioCtx.close().catch(() => {});
      activeAudioCtx = null;
    }
    document.getElementById("speakerActionStatus").textContent = "Stopped";
  }

  // Play panned stereo test tone (`pan`: -1 = Left, +1 = Right, 0 = Frequency Sweep)
  function playSpeakerTest(mode) {
    stopSpeakerTone();
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) {
      showToast("Web Audio API is not supported in this browser.");
      return;
    }

    activeAudioCtx = new AudioCtx();
    const osc = activeAudioCtx.createOscillator();
    const gain = activeAudioCtx.createGain();
    const panner = activeAudioCtx.createStereoPanner ? activeAudioCtx.createStereoPanner() : null;

    const now = activeAudioCtx.currentTime;
    const statusEl = document.getElementById("speakerActionStatus");

    if (mode === "left") {
      if (panner) panner.pan.setValueAtTime(-1, now);
      osc.type = "sine";
      osc.frequency.setValueAtTime(440, now);
      osc.frequency.setValueAtTime(554.37, now + 0.45);
      gain.gain.setValueAtTime(0.28, now);
      gain.gain.exponentialRampToValueAtTime(0.001, now + 1.2);
      statusEl.textContent = "Playing LEFT channel...";
      state.mediaMetrics.speakersPlayed.add("Left");
      osc.stop(now + 1.25);
    } else if (mode === "right") {
      if (panner) panner.pan.setValueAtTime(1, now);
      osc.type = "sine";
      osc.frequency.setValueAtTime(523.25, now);
      osc.frequency.setValueAtTime(659.25, now + 0.45);
      gain.gain.setValueAtTime(0.28, now);
      gain.gain.exponentialRampToValueAtTime(0.001, now + 1.2);
      statusEl.textContent = "Playing RIGHT channel...";
      state.mediaMetrics.speakersPlayed.add("Right");
      osc.stop(now + 1.25);
    } else {
      if (panner) panner.pan.setValueAtTime(0, now);
      osc.type = "sine";
      osc.frequency.setValueAtTime(80, now);
      osc.frequency.exponentialRampToValueAtTime(6000, now + 3.2);
      gain.gain.setValueAtTime(0.22, now);
      gain.gain.exponentialRampToValueAtTime(0.001, now + 3.35);
      statusEl.textContent = "Sweeping 80 Hz → 6,000 Hz (listen for buzzing)...";
      state.mediaMetrics.speakersPlayed.add("Sweep");
      osc.stop(now + 3.4);
    }

    if (panner) {
      osc.connect(panner);
      panner.connect(gain);
    } else {
      osc.connect(gain);
    }
    gain.connect(activeAudioCtx.destination);
    activeOsc = osc;
    osc.onended = () => {
      statusEl.textContent = "Completed — select speaker verdict below";
    };
    osc.start(now);
  }

  document.getElementById("playLeftSpeakerBtn").addEventListener("click", () => playSpeakerTest("left"));
  document.getElementById("playRightSpeakerBtn").addEventListener("click", () => playSpeakerTest("right"));
  document.getElementById("playSweepSpeakerBtn").addEventListener("click", () => playSpeakerTest("sweep"));
  document.getElementById("stopSpeakerBtn").addEventListener("click", stopSpeakerTone);

  // Microphone 3-Second Live Level + Automatic Playback Test
  document.getElementById("startMicTestBtn").addEventListener("click", async () => {
    const btn = document.getElementById("startMicTestBtn");
    const badge = document.getElementById("micPeakBadge");
    const bar = document.getElementById("micLevelBar");
    const audioEl = document.getElementById("micPlaybackAudio");

    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      badge.textContent = "Unsupported in this browser context";
      return;
    }

    btn.disabled = true;
    btn.textContent = "Speak now (Recording 3s)...";
    badge.textContent = "Listening...";

    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      const ctx = new AudioCtx();
      const source = ctx.createMediaStreamSource(stream);
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 512;
      source.connect(analyser);

      const samples = new Uint8Array(analyser.fftSize);
      let peakPct = 0;
      let measuring = true;

      function updateMeter() {
        if (!measuring) return;
        analyser.getByteTimeDomainData(samples);
        let maxDev = 0;
        for (let i = 0; i < samples.length; i++) {
          const dev = Math.abs(samples[i] - 128);
          if (dev > maxDev) maxDev = dev;
        }
        const pct = Math.min(100, Math.round((maxDev / 128) * 160));
        if (pct > peakPct) peakPct = pct;
        bar.style.width = `${pct}%`;
        requestAnimationFrame(updateMeter);
      }
      updateMeter();

      // Record audio clip if MediaRecorder is available
      const chunks = [];
      const recorder = window.MediaRecorder ? new MediaRecorder(stream) : null;
      if (recorder) {
        recorder.ondataavailable = (e) => {
          if (e.data && e.data.size > 0) chunks.push(e.data);
        };
        recorder.start();
      }

      await new Promise((r) => setTimeout(r, 3100));
      measuring = false;
      bar.style.width = "0%";

      if (recorder && recorder.state !== "inactive") {
        await new Promise((resolve) => {
          recorder.onstop = resolve;
          recorder.stop();
        });
        const blob = new Blob(chunks, { type: recorder.mimeType || "audio/webm" });
        audioEl.src = URL.createObjectURL(blob);
        audioEl.classList.remove("hidden");
        audioEl.play().catch(() => {});
      }

      // Immediately release hardware microphone tracks
      stream.getTracks().forEach((t) => t.stop());
      ctx.close().catch(() => {});

      state.mediaMetrics.micPeakPercent = peakPct;
      badge.textContent = peakPct > 8 ? `Peak level: ${peakPct}% (Playing back)` : `Very low input (${peakPct}%) — check mute`;
    } catch (err) {
      badge.textContent = `Mic blocked or not found (${err.name || "Error"})`;
    } finally {
      btn.disabled = false;
      btn.textContent = "Record 3-Second Mic Test";
    }
  });

  // Webcam Live Stream Preview & Resolution Inspector
  let activeWebcamStream = null;

  function stopWebcamStream() {
    if (activeWebcamStream) {
      activeWebcamStream.getTracks().forEach((t) => t.stop());
      activeWebcamStream = null;
    }
    const video = document.getElementById("webcamVideo");
    video.srcObject = null;
    video.classList.add("hidden");
    document.getElementById("webcamPlaceholder").classList.remove("hidden");
    document.getElementById("stopWebcamBtn").classList.add("hidden");
  }

  document.getElementById("startWebcamBtn").addEventListener("click", async () => {
    const badge = document.getElementById("webcamInfoBadge");
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      badge.textContent = "Unsupported in this context";
      return;
    }
    stopWebcamStream();
    badge.textContent = "Starting camera...";
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { width: { ideal: 1920 }, height: { ideal: 1080 } },
      });
      activeWebcamStream = stream;
      const track = stream.getVideoTracks()[0];
      const settings = track ? track.getSettings() : {};
      const resStr = settings.width && settings.height ? `${settings.width}×${settings.height}` : "Active";
      const fpsStr = settings.frameRate ? ` @ ${Math.round(settings.frameRate)}fps` : "";

      state.mediaMetrics.webcamResolution = `${resStr}${fpsStr}`;
      state.mediaMetrics.webcamLabel = track?.label || "Integrated Camera";
      badge.textContent = `${resStr}${fpsStr}`;

      const video = document.getElementById("webcamVideo");
      video.srcObject = stream;
      video.classList.remove("hidden");
      document.getElementById("webcamPlaceholder").classList.add("hidden");
      document.getElementById("stopWebcamBtn").classList.remove("hidden");
    } catch (err) {
      badge.textContent = `Camera unavailable (${err.name || "Blocked"})`;
    }
  });

  document.getElementById("stopWebcamBtn").addEventListener("click", () => {
    stopWebcamStream();
    document.getElementById("webcamInfoBadge").textContent = "Stopped";
  });

  // ===========================================================================
  // 7. MODULE 5: CPU (SINGLE + MULTI-WORKER), MEMORY & WEBGL GPU BENCHMARK
  // ===========================================================================

  // Stage 1: Single-thread arithmetic + bitwise mixing throughput
  function runSingleCoreCpuStage(durationMs = 700) {
    const start = performance.now();
    let ops = 0;
    let acc = 0x9e3779b9;
    while (performance.now() - start < durationMs) {
      for (let i = 1; i <= 25000; i++) {
        acc = (acc ^ ((acc << 5) + (acc >>> 2) + i)) | 0;
        acc = Math.imul(acc, 0x85ebca6b) ^ Math.trunc(Math.sqrt(i * 17));
      }
      ops += 25000;
    }
    const elapsedSec = (performance.now() - start) / 1000;
    return { opsPerSec: ops / elapsedSec, checksum: acc };
  }

  // Stage 2: True multi-core parallel benchmark using concurrent Web Workers
  async function runMultiCoreWorkerStage(workerCount, durationMs = 800) {
    if (!window.Worker || !window.Blob) {
      const fallback = runSingleCoreCpuStage(durationMs);
      return { totalOpsPerSec: fallback.opsPerSec, workers: 1 };
    }

    const workerCode = `
      self.onmessage = function(e) {
        const dur = e.data.durationMs;
        const t0 = performance.now();
        let ops = 0;
        let acc = 0x9e3779b9 ^ e.data.seed;
        while (performance.now() - t0 < dur) {
          for (let i = 1; i <= 25000; i++) {
            acc = (acc ^ ((acc << 5) + (acc >>> 2) + i)) | 0;
            acc = Math.imul(acc, 0x85ebca6b) ^ Math.trunc(Math.sqrt(i * 17));
          }
          ops += 25000;
        }
        const sec = (performance.now() - t0) / 1000;
        self.postMessage({ opsPerSec: ops / sec, acc });
      };
    `;

    const blobUrl = URL.createObjectURL(new Blob([workerCode], { type: "application/javascript" }));
    const threads = Math.max(1, Math.min(32, workerCount || 4));

    const promises = Array.from({ length: threads }, (_, idx) => {
      return new Promise((resolve) => {
        const w = new Worker(blobUrl);
        w.onmessage = (ev) => {
          w.terminate();
          resolve(ev.data.opsPerSec || 0);
        };
        w.onerror = () => {
          w.terminate();
          resolve(0);
        };
        w.postMessage({ durationMs, seed: idx + 1 });
      });
    });

    const results = await Promise.all(promises);
    URL.revokeObjectURL(blobUrl);
    const totalOpsPerSec = results.reduce((a, b) => a + b, 0);
    return { totalOpsPerSec, workers: threads };
  }

  // Stage 3: Memory Sequential Read/Write Bandwidth across an 8 MB Float64 buffer
  function runMemoryStage(durationMs = 550) {
    const len = 1024 * 1024; // 1M float64 = 8 MB
    const src = new Float64Array(len);
    const dst = new Float64Array(len);
    for (let i = 0; i < len; i++) src[i] = i * 0.5;

    const start = performance.now();
    let bytesProcessed = 0;
    while (performance.now() - start < durationMs) {
      for (let i = 0; i < len; i += 4) {
        dst[i] = src[i] * 1.0001 + 1.0;
        dst[i + 1] = src[i + 1] * 1.0001 + 1.0;
        dst[i + 2] = src[i + 2] * 1.0001 + 1.0;
        dst[i + 3] = src[i + 3] * 1.0001 + 1.0;
      }
      bytesProcessed += len * 8 * 2; // 8 MB read + 8 MB write
    }
    const sec = (performance.now() - start) / 1000;
    return { gbPerSec: Number(((bytesProcessed / (1024 ** 3)) / sec).toFixed(2)), guard: dst[4] };
  }

  // Stage 4: GPU WebGL Fragment Shader Multi-Pass Render Benchmark
  async function runGpuWebGlStage(framesToRun = 48) {
    const canvas = document.getElementById("gpuBenchCanvas");
    const gl = canvas.getContext("webgl") || canvas.getContext("experimental-webgl");
    if (!gl) return { fps: null, ok: false };

    const vsSrc = `
      attribute vec2 aPos;
      varying vec2 vUv;
      void main() {
        vUv = aPos * 0.5 + 0.5;
        gl_Position = vec4(aPos, 0.0, 1.0);
      }
    `;
    // Trig-heavy procedural wave shader to exercise GPU ALU pipelines
    const fsSrc = `
      precision mediump float;
      varying vec2 vUv;
      uniform float uTime;
      void main() {
        vec2 p = vUv * 6.0 - 3.0;
        float acc = 0.0;
        for (int i = 1; i <= 28; i++) {
          float fi = float(i);
          acc += sin(p.x * fi + uTime) * cos(p.y * fi - uTime * 0.7) / fi;
        }
        vec3 col = vec3(
          0.08 + 0.14 * sin(acc * 2.0),
          0.45 + 0.35 * cos(acc * 1.7),
          0.38 + 0.30 * sin(acc * 2.5 + 1.0)
        );
        gl_FragColor = vec4(col, 1.0);
      }
    `;

    const compile = (type, src) => {
      const sh = gl.createShader(type);
      gl.shaderSource(sh, src);
      gl.compileShader(sh);
      return sh;
    };

    const prog = gl.createProgram();
    gl.attachShader(prog, compile(gl.VERTEX_SHADER, vsSrc));
    gl.attachShader(prog, compile(gl.FRAGMENT_SHADER, fsSrc));
    gl.linkProgram(prog);
    gl.useProgram(prog);

    const buf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);

    const aPos = gl.getAttribLocation(prog, "aPos");
    gl.enableVertexAttribArray(aPos);
    gl.vertexAttribPointer(aPos, 2, gl.FLOAT, false, 0, 0);
    const uTime = gl.getUniformLocation(prog, "uTime");

    let count = 0;
    const t0 = performance.now();

    return new Promise((resolve) => {
      function renderFrame(ts) {
        gl.viewport(0, 0, canvas.width, canvas.height);
        gl.uniform1f(uTime, ts * 0.004);
        // Draw multiple passes per frame to stress fill-rate & fragment shaders
        for (let p = 0; p < 8; p++) {
          gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
        }
        gl.finish();
        count += 1;
        if (count < framesToRun) {
          requestAnimationFrame(renderFrame);
        } else {
          const sec = (performance.now() - t0) / 1000;
          resolve({ fps: Math.round(count / Math.max(0.01, sec)), ok: true });
        }
      }
      requestAnimationFrame(renderFrame);
    });
  }

  document.getElementById("runBenchmarkBtn").addEventListener("click", async () => {
    const btn = document.getElementById("runBenchmarkBtn");
    const bar = document.getElementById("benchProgressBar");
    const status = document.getElementById("benchStatusLabel");
    const badge = document.getElementById("benchTierBadge");

    btn.disabled = true;
    bar.style.width = "10%";
    status.textContent = "Stage 1/4: Running CPU Single-Core compute test...";
    await new Promise((r) => setTimeout(r, 40));

    const single = runSingleCoreCpuStage(680);
    const singleScore = Math.round(single.opsPerSec / 45000);
    document.getElementById("scoreSingleCpu").textContent = String(singleScore);
    document.getElementById("subSingleCpu").textContent = `${(single.opsPerSec / 1e6).toFixed(1)}M ops/sec`;

    bar.style.width = "38%";
    const threads = state.deepHardware?.cpu?.logicalCores || state.browserSpecs.cpuCores || 4;
    status.textContent = `Stage 2/4: Stressing ${threads} parallel CPU threads...`;
    await new Promise((r) => setTimeout(r, 40));

    const multi = await runMultiCoreWorkerStage(threads, 780);
    const multiScore = Math.round(multi.totalOpsPerSec / 45000);
    const scaling = (multiScore / Math.max(1, singleScore)).toFixed(2);
    document.getElementById("scoreMultiCpu").textContent = String(multiScore);
    document.getElementById("subMultiCpu").textContent = `${scaling}x scaling (${multi.workers} workers)`;

    bar.style.width = "68%";
    status.textContent = "Stage 3/4: Measuring RAM array read/write bandwidth...";
    await new Promise((r) => setTimeout(r, 40));

    const mem = runMemoryStage(520);
    document.getElementById("scoreMemory").textContent = `${mem.gbPerSec} GB/s`;
    document.getElementById("subMemory").textContent = "Sequential Float64 stream";

    bar.style.width = "86%";
    status.textContent = "Stage 4/4: Running WebGL GPU shader stress test...";
    const gpu = await runGpuWebGlStage(44);
    document.getElementById("scoreGpu").textContent = gpu.ok ? `${gpu.fps} FPS` : "N/A";
    document.getElementById("subGpu").textContent = gpu.ok ? "8-pass procedural shader" : "WebGL unavailable";

    bar.style.width = "100%";

    // Classify overall performance tier
    let tier = "Everyday / Office Ready";
    let verdict = "pass";
    if (multiScore >= 2600 && mem.gbPerSec >= 6) {
      tier = "High-Performance Tier";
    } else if (multiScore >= 1100) {
      tier = "Solid Multitasking Tier";
    } else if (multiScore < 350 || (gpu.ok && gpu.fps < 15)) {
      tier = "Low Throughput / Throttled";
      verdict = "warn";
    }

    state.benchmarkMetrics = {
      ran: true,
      singleCoreScore: singleScore,
      multiCoreScore: multiScore,
      multiCoreScaling: `${scaling}x`,
      memoryGbPerSec: mem.gbPerSec,
      gpuFps: gpu.fps,
      tierLabel: tier,
    };

    badge.textContent = tier;
    badge.className = `status-pill ${verdict}`;
    status.textContent = `Benchmark complete — Single: ${singleScore}, Multi: ${multiScore}, RAM: ${mem.gbPerSec} GB/s`;
    setCheckVerdict("performance", verdict);
    btn.disabled = false;
  });

  // ===========================================================================
  // 8. MODULE 6: NETWORK LATENCY, JITTER & SPEED TEST
  // ===========================================================================

  document.getElementById("runNetworkTestBtn").addEventListener("click", async () => {
    const btn = document.getElementById("runNetworkTestBtn");
    const bar = document.getElementById("netProgressBar");
    const status = document.getElementById("netStatusLabel");
    const pill = document.getElementById("netOnlinePill");

    btn.disabled = true;
    bar.style.width = "12%";
    state.networkMetrics.online = navigator.onLine;

    // Pick probe endpoint: active local/hosted MinorTools server first, public Cloudflare speed CDN fallback
    const probeBase = state.apiBase;
    const useServerProbe = window.location.protocol !== "file:" || Boolean(probeBase);
    const pingUrlFn = (i) =>
      useServerProbe
        ? `${probeBase}/api/diagnostics/netprobe?kb=1&seq=${i}&t=${Date.now()}`
        : `https://speed.cloudflare.com/__down?bytes=1024&seq=${i}&t=${Date.now()}`;

    const rtts = [];
    status.textContent = "Measuring round-trip ping latency & packet jitter (6 samples)...";

    for (let i = 0; i < 6; i++) {
      const t0 = performance.now();
      try {
        const res = await fetch(pingUrlFn(i), { cache: "no-store" });
        if (res.ok) {
          await res.arrayBuffer();
          rtts.push(performance.now() - t0);
        }
      } catch (_) {}
      bar.style.width = `${15 + i * 9}%`;
    }

    if (rtts.length === 0) {
      bar.style.width = "100%";
      pill.textContent = "Offline / Blocked";
      pill.className = "status-pill fail";
      status.textContent = "Could not reach network test endpoint — verify Wi-Fi / Ethernet connection.";
      setCheckVerdict("network", "fail");
      btn.disabled = false;
      return;
    }

    const avgRtt = rtts.reduce((a, b) => a + b, 0) / rtts.length;
    const minRtt = Math.min(...rtts);
    let jitterSum = 0;
    for (let i = 1; i < rtts.length; i++) {
      jitterSum += Math.abs(rtts[i] - rtts[i - 1]);
    }
    const jitter = rtts.length > 1 ? jitterSum / (rtts.length - 1) : 0;

    document.getElementById("netLatencyVal").textContent = `${avgRtt.toFixed(1)} ms`;
    document.getElementById("netLatencySub").textContent = `Best ping: ${minRtt.toFixed(1)} ms`;
    document.getElementById("netJitterVal").textContent = `${jitter.toFixed(1)} ms`;

    // Download speed probe (2 MB burst)
    bar.style.width = "76%";
    status.textContent = "Measuring download transfer speed...";
    let downMbps = null;
    try {
      const dlUrl = useServerProbe
        ? `${probeBase}/api/diagnostics/netprobe?kb=2048&t=${Date.now()}`
        : `https://speed.cloudflare.com/__down?bytes=2097152&t=${Date.now()}`;
      const t0 = performance.now();
      const dlRes = await fetch(dlUrl, { cache: "no-store" });
      if (dlRes.ok) {
        const buf = await dlRes.arrayBuffer();
        const sec = Math.max(0.005, (performance.now() - t0) / 1000);
        downMbps = Number(((buf.byteLength * 8) / 1e6 / sec).toFixed(1));
      }
    } catch (_) {}

    // Upload speed probe (1 MB POST when MinorTools Python endpoint is active)
    bar.style.width = "92%";
    let upMbps = null;
    if (useServerProbe) {
      status.textContent = "Measuring upload throughput...";
      try {
        const uploadPayload = new Uint8Array(1024 * 1024);
        const t0 = performance.now();
        const upRes = await fetch(`${probeBase}/api/diagnostics/netprobe?t=${Date.now()}`, {
          method: "POST",
          body: uploadPayload,
        });
        if (upRes.ok) {
          const sec = Math.max(0.005, (performance.now() - t0) / 1000);
          upMbps = Number(((uploadPayload.byteLength * 8) / 1e6 / sec).toFixed(1));
        }
      } catch (_) {}
    }

    bar.style.width = "100%";

    const connHint = navigator.connection?.effectiveType
      ? `Browser link: ${navigator.connection.effectiveType.toUpperCase()}`
      : (state.deepHardware ? `Local IP: ${state.deepHardware.network.localIp}` : "Active link");

    document.getElementById("netDownVal").textContent = downMbps !== null ? `${downMbps} Mbps` : "Verified";
    document.getElementById("netDownSub").textContent = useServerProbe ? "Endpoint transfer rate" : "CDN download speed";
    document.getElementById("netUpVal").textContent = upMbps !== null ? `${upMbps} Mbps` : (navigator.onLine ? "Online" : "Offline");
    document.getElementById("netUpSub").textContent = connHint;

    let netVerdict = "pass";
    if (avgRtt > 300 || jitter > 80) netVerdict = "warn";

    state.networkMetrics = {
      ran: true,
      online: true,
      avgLatencyMs: Number(avgRtt.toFixed(1)),
      minLatencyMs: Number(minRtt.toFixed(1)),
      jitterMs: Number(jitter.toFixed(1)),
      downloadMbps: downMbps,
      uploadMbps: upMbps,
      effectiveType: connHint,
    };

    pill.textContent = netVerdict === "pass" ? "Healthy" : "High Latency";
    pill.className = `status-pill ${netVerdict}`;
    status.textContent = "Network diagnostic complete.";
    setCheckVerdict("network", netVerdict);
    btn.disabled = false;
  });

  // ===========================================================================
  // 9. MODULE 8: FULL IN-TOOL REPORT & PDF / TXT / JSON / CLIPBOARD EXPORTS
  // ===========================================================================

  function getMeasuredDetailForCheck(key) {
    const hw = state.deepHardware;
    switch (key) {
      case "power":
        if (hw?.battery?.present) {
          return `Charge: ${hw.battery.percent ?? "?"}% • ${hw.battery.status}${hw.battery.healthPercent !== null ? ` • Wear Health: ${hw.battery.healthPercent}%` : ""}`;
        }
        return state.browserSpecs.batteryPercent !== null
          ? `Charge: ${state.browserSpecs.batteryPercent}% (${state.browserSpecs.batteryCharging ? "Charging" : "Battery"})`
          : "Desktop AC / Manual Charger Verification";
      case "display":
        return `${state.displayMetrics.resolution} (${state.displayMetrics.scaleFactor}) • ${state.displayMetrics.refreshHz ? state.displayMetrics.refreshHz + " Hz" : "Standard Hz"} • ${state.displayMetrics.colorGamut}`;
      case "keyboard":
        return `${state.inputMetrics.testedKeys.size} keys tested • Peak rollover: ${state.inputMetrics.peakRollover}KRO • Chatter warnings: ${state.inputMetrics.chatterKeys.size}`;
      case "pointing": {
        const m = state.inputMetrics.mouseActions;
        const done = Object.entries(m).filter(([, ok]) => ok).map(([k]) => k);
        return done.length > 0 ? `Verified: ${done.join(", ")}` : "Manual trackpad/mouse check";
      }
      case "speakers":
        return state.mediaMetrics.speakersPlayed.size > 0
          ? `Tested channels: ${Array.from(state.mediaMetrics.speakersPlayed).join(", ")}`
          : "Stereo audio check";
      case "microphone":
        return state.mediaMetrics.micPeakPercent !== null
          ? `Recorded & played back (Peak signal: ${state.mediaMetrics.micPeakPercent}%)`
          : "Microphone check";
      case "webcam":
        return state.mediaMetrics.webcamResolution
          ? `${state.mediaMetrics.webcamLabel || "Camera"} (${state.mediaMetrics.webcamResolution})`
          : "Camera check";
      case "performance":
        return state.benchmarkMetrics.ran
          ? `Single: ${state.benchmarkMetrics.singleCoreScore} • Multi: ${state.benchmarkMetrics.multiCoreScore} (${state.benchmarkMetrics.multiCoreScaling}) • RAM: ${state.benchmarkMetrics.memoryGbPerSec} GB/s • GPU: ${state.benchmarkMetrics.gpuFps ?? "N/A"} FPS`
          : "Benchmark not run";
      case "network":
        return state.networkMetrics.ran
          ? `Ping: ${state.networkMetrics.avgLatencyMs} ms • Jitter: ${state.networkMetrics.jitterMs} ms • Down: ${state.networkMetrics.downloadMbps ?? "—"} Mbps`
          : (navigator.onLine ? "Browser reports Online (speed test not run)" : "Offline");
      case "chassis":
      case "ports":
      case "cooling":
        return document.getElementById("generalPhysicalNotes").value.trim() || "Hands-on physical inspection";
      default:
        return "—";
    }
  }

  function computeReportSummary() {
    let passCount = 0;
    let warnCount = 0;
    let failCount = 0;
    let naCount = 0;
    let pendingCount = 0;
    let pointsSum = 0;
    let gradedCount = 0;

    for (const def of CHECK_DEFINITIONS) {
      const v = state.verdicts[def.key];
      if (v === "pass") {
        passCount++;
        pointsSum += 100;
        gradedCount++;
      } else if (v === "warn") {
        warnCount++;
        pointsSum += 55;
        gradedCount++;
      } else if (v === "fail") {
        failCount++;
        gradedCount++;
      } else if (v === "na") {
        naCount++;
      } else {
        pendingCount++;
      }
    }

    const score = gradedCount > 0 ? Math.round(pointsSum / gradedCount) : null;
    let grade = "Inspection Incomplete — Run Tests Above";
    let circleClass = "";

    if (score !== null) {
      if (failCount === 0 && score >= 90) {
        grade = "Excellent Condition — Ready for Use";
        circleClass = "";
      } else if (failCount === 0 && score >= 75) {
        grade = "Good Condition — Minor Notes";
        circleClass = "warn";
      } else if (score >= 55) {
        grade = "Fair Condition — Attention Recommended";
        circleClass = "warn";
      } else {
        grade = "Action Required — Hardware / Physical Issues Found";
        circleClass = "fail";
      }
    }

    // Build intelligent diagnostic findings & buyer/technician recommendations
    const findings = [];
    const hw = state.deepHardware;

    if (hw?.battery?.present && hw.battery.healthPercent !== null && hw.battery.healthPercent < 75) {
      findings.push(`Battery wear alert: Maximum charge capacity is ${hw.battery.healthPercent}% of factory design — factor in a battery replacement soon.`);
    }
    if (hw?.storage) {
      hw.storage.forEach((d) => {
        if (d.usedPercent >= 90) {
          findings.push(`Low disk space on ${d.mount} (${d.freeGb} GB free, ${d.usedPercent}% full) — clean up files or upgrade SSD capacity.`);
        }
      });
    }
    if (state.inputMetrics.chatterKeys.size > 0) {
      findings.push(`Keyboard switch chatter detected on: ${Array.from(state.inputMetrics.chatterKeys).join(", ")} (keys double-fired under 28ms).`);
    }

    CHECK_DEFINITIONS.forEach((def) => {
      const v = state.verdicts[def.key];
      const note = state.notes[def.key];
      if (v === "fail") {
        findings.push(`FAILED — ${def.label}${note ? `: ${note}` : " requires repair or replacement."}`);
      } else if (v === "warn") {
        findings.push(`WARNING — ${def.label}${note ? `: ${note}` : " showed minor wear or reduced performance."}`);
      }
    });

    if (pendingCount > 0) {
      findings.push(`${pendingCount} check(s) have not been marked yet — complete remaining tabs for a 100% verified certificate.`);
    } else if (findings.length === 0) {
      findings.push("All hardware, audio/visual, performance, network, and physical checks passed with no defects reported.");
    }

    return { score, grade, circleClass, passCount, warnCount, failCount, naCount, pendingCount, findings };
  }

  function renderFullReport() {
    const summary = computeReportSummary();
    const model = document.getElementById("deviceModelInput").value.trim() || (state.deepHardware?.os?.hostname || "Computer Under Test");
    const serial = document.getElementById("deviceSerialInput").value.trim();
    const inspector = document.getElementById("inspectorNameInput").value.trim();
    const nowStr = new Date().toLocaleString();

    const circle = document.getElementById("reportScoreCircle");
    circle.className = `score-circle${summary.circleClass ? " " + summary.circleClass : ""}`;
    document.getElementById("reportScoreVal").textContent = summary.score !== null ? `${summary.score}` : "—";
    document.getElementById("reportGradeTitle").textContent = summary.grade;

    const metaParts = [`Device: ${model}`];
    if (serial) metaParts.push(`Serial/Tag: ${serial}`);
    if (inspector) metaParts.push(`Inspector: ${inspector}`);
    document.getElementById("reportDeviceMetaLine").textContent = metaParts.join("  •  ");
    document.getElementById("reportTimestampLine").textContent = `Generated: ${nowStr}`;

    document.getElementById("cntPass").textContent = String(summary.passCount);
    document.getElementById("cntWarn").textContent = String(summary.warnCount);
    document.getElementById("cntFail").textContent = String(summary.failCount);
    document.getElementById("cntPending").textContent = String(summary.pendingCount);

    document.getElementById("reportRecommendationsList").innerHTML = summary.findings
      .map((f) => `<li>${esc(f)}</li>`)
      .join("");

    // Hardware + Benchmark Profile Cards inside Report
    const hw = state.deepHardware;
    const profileCards = [
      { label: "CPU", value: hw ? hw.cpu.model : `${state.browserSpecs.cpuCores || "?"} Logical Cores` },
      { label: "RAM", value: hw?.memory?.totalGb ? `${hw.memory.totalGb} GB` : (state.browserSpecs.deviceMemoryGb ? `~${state.browserSpecs.deviceMemoryGb}+ GB` : "Browser Protected") },
      { label: "GPU", value: state.browserSpecs.gpuRenderer },
      { label: "Display", value: `${state.displayMetrics.resolution} @ ${state.displayMetrics.refreshHz || "?"} Hz` },
      { label: "Benchmark Tier", value: state.benchmarkMetrics.tierLabel },
      { label: "Network Ping", value: state.networkMetrics.ran ? `${state.networkMetrics.avgLatencyMs} ms (${state.networkMetrics.downloadMbps ?? "—"} Mbps)` : (navigator.onLine ? "Online" : "Offline") },
    ];
    document.getElementById("reportSpecSummaryGrid").innerHTML = profileCards
      .map(
        (c) => `
        <div class="spec-tile">
          <div class="spec-label">${esc(c.label)}</div>
          <div class="spec-value">${esc(c.value)}</div>
        </div>
      `
      )
      .join("");

    // Detailed Breakdown Rows
    const statusLabels = { pass: "PASS", warn: "WARNING", fail: "FAIL", na: "N/A" };
    document.getElementById("reportBreakdownTbody").innerHTML = CHECK_DEFINITIONS.map((def) => {
      const v = state.verdicts[def.key] || "pending";
      const pillText = statusLabels[v] || "UNTESTED";
      const note = state.notes[def.key] || (def.key === "chassis" ? document.getElementById("generalPhysicalNotes").value.trim() : "") || "—";
      return `
        <tr>
          <td><strong>${esc(def.label)}</strong></td>
          <td><span class="status-pill ${esc(v)}">${esc(pillText)}</span></td>
          <td>${esc(getMeasuredDetailForCheck(def.key))}</td>
          <td>${esc(note)}</td>
        </tr>
      `;
    }).join("");
  }

  // Build Structured Report Data Object for JSON / TXT / Clipboard Exports
  function buildReportExportPayload() {
    const summary = computeReportSummary();
    const hw = state.deepHardware;
    return {
      reportTitle: "MinorTools PC & Laptop Diagnostic Report",
      generatedAt: new Date().toISOString(),
      device: {
        model: document.getElementById("deviceModelInput").value.trim() || hw?.os?.hostname || "Unspecified Computer",
        serialOrTag: document.getElementById("deviceSerialInput").value.trim() || null,
        inspector: document.getElementById("inspectorNameInput").value.trim() || null,
      },
      overall: {
        score: summary.score,
        grade: summary.grade,
        passed: summary.passCount,
        warnings: summary.warnCount,
        failed: summary.failCount,
        notApplicable: summary.naCount,
        untested: summary.pendingCount,
      },
      hardware: {
        telemetryMode: hw ? "deep-python-local" : "browser-web-api",
        os: hw ? `${hw.os.system} ${hw.os.release}` : state.browserSpecs.osPlatform,
        cpu: hw ? hw.cpu : { logicalCores: state.browserSpecs.cpuCores },
        memory: hw ? hw.memory : { approxGb: state.browserSpecs.deviceMemoryGb },
        gpu: { vendor: state.browserSpecs.gpuVendor, renderer: state.browserSpecs.gpuRenderer },
        storage: hw ? hw.storage : [{ browserQuotaGb: state.browserSpecs.storageQuotaGb }],
        battery: hw ? hw.battery : { percent: state.browserSpecs.batteryPercent, charging: state.browserSpecs.batteryCharging },
        display: state.displayMetrics,
      },
      benchmark: state.benchmarkMetrics,
      network: state.networkMetrics,
      checks: CHECK_DEFINITIONS.map((def) => ({
        key: def.key,
        subsystem: def.label,
        status: (state.verdicts[def.key] || "untested").toUpperCase(),
        measured: getMeasuredDetailForCheck(def.key),
        notes: state.notes[def.key] || "",
      })),
      generalPhysicalNotes: document.getElementById("generalPhysicalNotes").value.trim(),
      findings: summary.findings,
    };
  }

  function formatPlainTextReport( concise = false ) {
    const data = buildReportExportPayload();
    const scoreStr = data.overall.score !== null ? `${data.overall.score}/100` : "Incomplete";
    const lines = [
      "============================================================",
      "  PC & LAPTOP DIAGNOSTIC REPORT (MinorTools)",
      "============================================================",
      `Device:     ${data.device.model}${data.device.serialOrTag ? ` (SN: ${data.device.serialOrTag})` : ""}`,
      `Date:       ${new Date(data.generatedAt).toLocaleString()}`,
      `Health:     ${scoreStr} — ${data.overall.grade}`,
      `Results:    ${data.overall.passed} Passed | ${data.overall.warnings} Warnings | ${data.overall.failed} Failed | ${data.overall.untested} Untested`,
      "------------------------------------------------------------",
      `OS:         ${data.hardware.os}`,
      `CPU:        ${data.hardware.cpu.model || `${data.hardware.cpu.logicalCores || "?"} Threads`}`,
      `RAM:        ${data.hardware.memory.totalGb ? `${data.hardware.memory.totalGb} GB` : (data.hardware.memory.approxGb ? `~${data.hardware.memory.approxGb}+ GB` : "N/A")}`,
      `GPU:        ${data.hardware.gpu.renderer}`,
      `Display:    ${data.hardware.display.resolution} @ ${data.hardware.display.refreshHz || "?"} Hz`,
    ];

    if (data.benchmark.ran) {
      lines.push(`Benchmark:  ${data.benchmark.tierLabel} (Single ${data.benchmark.singleCoreScore} / Multi ${data.benchmark.multiCoreScore} / RAM ${data.benchmark.memoryGbPerSec} GB/s)`);
    }
    if (data.network.ran) {
      lines.push(`Network:    Ping ${data.network.avgLatencyMs} ms | Jitter ${data.network.jitterMs} ms | Down ${data.network.downloadMbps ?? "—"} Mbps`);
    }

    lines.push("------------------------------------------------------------");
    lines.push("SUBSYSTEM CHECKS:");
    data.checks.forEach((c) => {
      const notePart = c.notes ? ` — Note: ${c.notes}` : "";
      lines.push(`  [${c.status.padEnd(8)}] ${c.subsystem}: ${concise ? "" : c.measured}${notePart}`);
    });

    if (data.findings.length > 0) {
      lines.push("------------------------------------------------------------");
      lines.push("FINDINGS & RECOMMENDATIONS:");
      data.findings.forEach((f) => lines.push(`  * ${f}`));
    }
    lines.push("============================================================");
    return lines.join("\n");
  }

  function triggerFileDownload(filename, mimeType, content) {
    const blob = new Blob([content], { type: mimeType });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    a.click();
    URL.revokeObjectURL(url);
  }

  document.getElementById("printPdfReportBtn").addEventListener("click", () => {
    renderFullReport();
    window.print();
  });

  document.getElementById("copySummaryReportBtn").addEventListener("click", async () => {
    renderFullReport();
    const text = formatPlainTextReport(true);
    try {
      await navigator.clipboard.writeText(text);
      showToast("Diagnostic summary copied to clipboard!");
    } catch (_) {
      showToast("Could not access clipboard automatically.");
    }
  });

  document.getElementById("downloadTxtReportBtn").addEventListener("click", () => {
    renderFullReport();
    const safeModel = (document.getElementById("deviceModelInput").value.trim() || "pc_diagnostic")
      .replace(/[^a-z0-9-_]+/gi, "_")
      .toLowerCase();
    triggerFileDownload(`${safeModel}_report.txt`, "text/plain;charset=utf-8", formatPlainTextReport(false));
    showToast("Downloaded TXT report");
  });

  document.getElementById("downloadJsonReportBtn").addEventListener("click", () => {
    renderFullReport();
    const payload = buildReportExportPayload();
    const safeModel = (payload.device.model || "pc_diagnostic")
      .replace(/[^a-z0-9-_]+/gi, "_")
      .toLowerCase();
    triggerFileDownload(`${safeModel}_report.json`, "application/json;charset=utf-8", JSON.stringify(payload, null, 2));
    showToast("Downloaded JSON report");
  });

  // ===========================================================================
  // 10. INITIALIZE DIAGNOSTIC SUITE ON PAGE LOAD
  // ===========================================================================

  buildKeyboardMap();
  detectWebGlGpu();
  renderDisplaySpecs();
  measureRefreshRateHz();
  updateStepperDotsAndCounters();

  detectBrowserPlatform().then(() => {
    renderSystemSpecs();
    fetchDeepHardwareTelemetry();
  });
  initBrowserBatteryListener();
})();
