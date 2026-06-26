// iina-sub-capture — grab subtitle dialog within a timeline range into the clipboard.
//
// Model: capture is a TIME RANGE. On start we record the playback position
// (startTime) and load the whole subtitle track (with timestamps). The live
// count = subtitle cues whose start time is in [startTime, currentTime]. Moving
// the playhead back shrinks the window; moving forward grows it. On stop we copy
// every cue text in [startTime, stopTime], joined by newlines.
//
// Subtitle sources:
//   - external .srt/.ass: read the file directly (track-list/N/external-filename)
//   - embedded (e.g. inside .mkv): extracted to SRT with ffmpeg
//
// IINA plugin API (verified against IINA 1.4.3, docs.iina.io):
//   menu.item(title, action?, { keyBinding }) / menu.addItem(item)
//   mpv.getString(name) / mpv.getNumber(name) / mpv.set(name, value)
//   core.osd(message)
//   overlay.simpleMode()/setStyle()/setContent()/setClickable()/show()/hide()
//   utils.exec(file, args) -> Promise<{status, stdout, stderr}>  (no stdin)
//   utils.resolvePath(path) ; file.read(path)/write(path, content)
// keyBinding uses mpv key-name syntax: Meta = ⌘ on macOS. Letters lowercase.
// ES6 only (JavaScriptCore) — no async/await, no Node APIs.

const { menu, mpv, core, overlay, utils, console, preferences, file } = iina;

const DEFAULT_SHORTCUT = "Meta+Shift+x";
const UPDATE_INTERVAL_MS = 150;
// ffmpeg is needed only for embedded subtitle tracks. Common Homebrew/MacPorts
// locations; overridable in the plugin's Settings tab.
const FFMPEG_CANDIDATES = [
  "/opt/homebrew/bin/ffmpeg",
  "/usr/local/bin/ffmpeg",
  "/opt/local/bin/ffmpeg",
];

// --- capture state ----------------------------------------------------------
let capturing = false;
let updateTimer = null;
let startTime = 0;          // playback position (s) when capture began
let cues = [];              // [{ start, end, text }] for the whole track, sorted by start
let cuesReady = false;      // becomes true once the track is loaded
let cueLoadError = null;    // string if loading failed

// Cache parsed cues per (media path + sub track id) so re-starting capture on
// the same video/track skips the ffmpeg extraction.
let cueCache = Object.create(null);
function cacheKey() {
  return (mpv.getString("path") || "?") + "#sid" + mpv.getNumber("sid");
}

// --- on-screen overlay toast ------------------------------------------------
let overlayReady = false;

function setupOverlay() {
  if (overlayReady) return;
  overlay.simpleMode();
  overlay.setClickable(false); // clicks fall through to the video
  overlay.setStyle(`
    #sub-capture-toast {
      position: absolute;
      top: 16px;
      right: 16px;
      padding: 6px 12px;
      border-radius: 8px;
      background: rgba(200, 30, 30, 0.85);
      color: #fff;
      font: 600 13px -apple-system, "Helvetica Neue", sans-serif;
      letter-spacing: 0.3px;
      display: flex;
      align-items: center;
      gap: 7px;
      white-space: nowrap;
    }
    #sub-capture-toast.copied { background: rgba(30, 160, 70, 0.9); }
    #sub-capture-toast.warn   { background: rgba(190, 120, 20, 0.9); }
    #sub-capture-dot {
      width: 9px; height: 9px; border-radius: 50%; background: #fff;
      animation: sub-capture-blink 1s steps(2, start) infinite;
    }
    @keyframes sub-capture-blink { to { opacity: 0; } }
  `);
  overlayReady = true;
}

function showCapturingToast(count, loading) {
  setupOverlay();
  let label;
  if (loading) label = "Loading subtitles…";
  else label = count > 0 ? `Capturing · ${count}` : "Capturing subtitles";
  overlay.setContent(
    `<div id="sub-capture-toast"><span id="sub-capture-dot"></span>${label}</div>`
  );
  overlay.show();
}

// Green "Copied" confirmation, same spot, auto-hides after 1s.
function showCopiedToast(count) {
  setupOverlay();
  overlay.setContent(
    `<div id="sub-capture-toast" class="copied"><span>✓</span>Copied · ${count}</div>`
  );
  overlay.show();
  setTimeout(function () { overlay.hide(); }, 1000);
}

function showWarnToast(message) {
  setupOverlay();
  overlay.setContent(`<div id="sub-capture-toast" class="warn">${message}</div>`);
  overlay.show();
  setTimeout(function () { overlay.hide(); }, 2500);
}

function hideToast() {
  if (overlayReady) overlay.hide();
}

// --- SRT parsing ------------------------------------------------------------
// Parse "HH:MM:SS,mmm" (or with '.') into seconds.
function parseTimecode(tc) {
  const m = tc.trim().match(/(\d+):(\d{2}):(\d{2})[,.](\d{1,3})/);
  if (!m) return null;
  return (
    parseInt(m[1], 10) * 3600 +
    parseInt(m[2], 10) * 60 +
    parseInt(m[3], 10) +
    parseInt(m[4], 10) / 1000
  );
}

// Strip simple ASS/HTML override tags and normalize a cue's text block.
function cleanText(block) {
  return block
    .replace(/\{[^}]*\}/g, "")      // ASS override blocks {\an8} etc.
    .replace(/<[^>]+>/g, "")        // HTML/SRT tags <i>, <b>, ...
    .replace(/\r/g, "")
    .split("\n")
    .map(function (l) { return l.trim(); })
    .filter(function (l) { return l.length > 0; })
    .join(" ")
    .trim();
}

// Parse an SRT string into [{start, end, text}].
function parseSRT(srt) {
  const out = [];
  const blocks = srt.replace(/\r/g, "").split(/\n\s*\n/);
  for (let i = 0; i < blocks.length; i++) {
    const lines = blocks[i].split("\n");
    // find the "--> " timing line (index varies: may have a numeric counter first)
    let tIdx = -1;
    for (let j = 0; j < lines.length; j++) {
      if (lines[j].indexOf("-->") !== -1) { tIdx = j; break; }
    }
    if (tIdx === -1) continue;
    const parts = lines[tIdx].split("-->");
    const start = parseTimecode(parts[0]);
    const end = parts[1] ? parseTimecode(parts[1]) : null;
    if (start === null) continue;
    const text = cleanText(lines.slice(tIdx + 1).join("\n"));
    if (text) out.push({ start: start, end: end === null ? start : end, text: text });
  }
  out.sort(function (a, b) { return a.start - b.start; });
  return out;
}

// --- locating / loading the current subtitle track --------------------------
function currentSubTrackInfo() {
  // Returns { external, filename, relIndex } for the currently selected sub
  // track, or null. relIndex = 0-based position among subtitle tracks (for
  // ffmpeg's -map 0:s:<relIndex>).
  const sid = mpv.getNumber("sid");
  if (!sid || sid < 1) return null; // no sub selected / "no"
  const n = mpv.getNumber("track-list/count");
  if (!n) return null;
  let subOrdinal = -1;
  for (let i = 0; i < n; i++) {
    const type = mpv.getString("track-list/" + i + "/type");
    if (type !== "sub") continue;
    subOrdinal++;
    const id = mpv.getNumber("track-list/" + i + "/id");
    if (id === sid) {
      const external = mpv.getString("track-list/" + i + "/external") === "yes";
      const filename = mpv.getString("track-list/" + i + "/external-filename");
      return { external: external, filename: filename, relIndex: subOrdinal };
    }
  }
  return null;
}

function findFfmpeg() {
  const custom = preferences.get("ffmpegPath");
  const list = (typeof custom === "string" && custom.trim())
    ? [custom.trim()].concat(FFMPEG_CANDIDATES)
    : FFMPEG_CANDIDATES;
  for (let i = 0; i < list.length; i++) {
    try { if (file.exists(list[i])) return list[i]; } catch (e) { /* ignore */ }
  }
  return null;
}

// Load all cues for the current track. Calls cb() when done (sets the module
// state cues/cuesReady/cueLoadError).
function loadCues(cb) {
  cues = [];
  cuesReady = false;
  cueLoadError = null;

  // Cache hit: reuse previously parsed cues for this media/track.
  const key = cacheKey();
  if (cueCache[key]) {
    cues = cueCache[key];
    cuesReady = true;
    console.log("[sub-capture] cache hit: " + cues.length + " cues");
    cb();
    return;
  }

  const info = currentSubTrackInfo();
  if (!info) {
    cueLoadError = "No text subtitle track selected";
    cb();
    return;
  }

  // External text file: read it directly.
  if (info.external && info.filename) {
    try {
      const content = file.read(info.filename);
      cues = parseSRT(content);   // SRT or close-enough; ASS handled loosely
      cuesReady = true;
      cueCache[key] = cues;
      console.log("[sub-capture] loaded " + cues.length + " cues from external file");
    } catch (e) {
      cueLoadError = "Could not read subtitle file";
      console.error("[sub-capture] external read error: " + e);
    }
    cb();
    return;
  }

  // Embedded track: extract to SRT via ffmpeg.
  const ffmpeg = findFfmpeg();
  if (!ffmpeg) {
    cueLoadError = "ffmpeg not found (needed for embedded subs)";
    cb();
    return;
  }
  const moviePath = mpv.getString("path");
  if (!moviePath) {
    cueLoadError = "Could not determine media path";
    cb();
    return;
  }

  // ffmpeg -i movie -map 0:s:<relIndex> -f srt - 2>/dev/null
  utils
    .exec(ffmpeg, [
      "-loglevel", "error",
      "-i", moviePath,
      "-map", "0:s:" + info.relIndex,
      "-f", "srt",
      "-",
    ])
    .then(function (res) {
      if (res && res.status === 0 && res.stdout) {
        cues = parseSRT(res.stdout);
        cuesReady = true;
        cueCache[key] = cues;
        console.log("[sub-capture] extracted " + cues.length + " cues via ffmpeg");
      } else {
        cueLoadError = "ffmpeg extraction failed";
        console.error("[sub-capture] ffmpeg status=" + (res && res.status) + " stderr=" + (res && res.stderr));
      }
      cb();
    })
    .catch(function (err) {
      cueLoadError = "ffmpeg error";
      console.error("[sub-capture] ffmpeg exec error: " + err);
      cb();
    });
}

// --- range helpers ----------------------------------------------------------
function nowTime() {
  const t = mpv.getNumber("time-pos");
  return typeof t === "number" && !isNaN(t) ? t : startTime;
}

// Cues whose start is within [startTime, upto], clamped to the start point.
function cuesInRange(upto) {
  const lo = startTime;
  const hi = Math.max(lo, upto);
  const res = [];
  for (let i = 0; i < cues.length; i++) {
    const s = cues[i].start;
    if (s >= lo && s <= hi) res.push(cues[i]);
  }
  return res;
}

// --- live update tick -------------------------------------------------------
function tick() {
  if (!capturing) return;
  if (!cuesReady) {
    showCapturingToast(0, true); // still loading
    return;
  }
  const count = cuesInRange(nowTime()).length;
  showCapturingToast(count, false);
}

// --- start / stop -----------------------------------------------------------
function startCapture() {
  capturing = true;
  startTime = nowTime();
  showCapturingToast(0, true);
  core.osd("Subtitle capture started");
  console.log("[sub-capture] started at t=" + startTime.toFixed(2));

  loadCues(function () {
    if (!capturing) return; // user already stopped
    if (cueLoadError) {
      showWarnToast(cueLoadError);
      core.osd("Subtitle capture: " + cueLoadError);
    }
    tick();
  });

  updateTimer = setInterval(tick, UPDATE_INTERVAL_MS);
}

function stopAndCopy() {
  capturing = false;
  if (updateTimer !== null) { clearInterval(updateTimer); updateTimer = null; }
  mpv.set("pause", true); // pause playback on stop

  const stopTime = nowTime();

  if (!cuesReady) {
    hideToast();
    core.osd("Subtitle capture stopped — subtitles weren't loaded");
    return;
  }

  const inRange = cuesInRange(stopTime);
  const count = inRange.length;
  const text = inRange.map(function (c) { return c.text; }).join("\n");
  console.log("[sub-capture] stopped [" + startTime.toFixed(2) + ", " + stopTime.toFixed(2) + "] => " + count + " cue(s)");

  if (count === 0) {
    hideToast();
    core.osd("Subtitle capture stopped — no lines in range");
    return;
  }

  copyToClipboard(text, count); // green toast happens on success
}

// --- clipboard --------------------------------------------------------------
// Temp file + absolute /usr/bin/pbcopy: utils.exec has no stdin and a bare
// "pbcopy" may not resolve on the subprocess PATH (ERROR_BINARY_NOT_FOUND/-1).
function copyToClipboard(text, count) {
  let realPath;
  try {
    file.write("@tmp/sub-capture.txt", text);
    realPath = utils.resolvePath("@tmp/sub-capture.txt");
  } catch (e) {
    hideToast();
    core.osd("Copy failed (write): " + e);
    console.error("[sub-capture] write/resolve error: " + e);
    return;
  }

  utils
    .exec("/bin/sh", ["-c", '/usr/bin/pbcopy < "$1"', "sh", realPath])
    .then(function (res) {
      if (res && res.status === 0) {
        showCopiedToast(count);
        core.osd("Copied " + count + " subtitle line" + (count === 1 ? "" : "s") + " to clipboard");
      } else {
        const s = res ? res.status : "?";
        hideToast();
        core.osd("Copy failed (status " + s + ")");
        console.error("[sub-capture] pbcopy failed status=" + s + " stderr=" + (res && res.stderr));
      }
    })
    .catch(function (err) {
      hideToast();
      core.osd("Copy failed: " + err);
      console.error("[sub-capture] exec error: " + err);
    });
}

// --- toggle + menu ----------------------------------------------------------
function toggleCapture() {
  if (capturing) stopAndCopy();
  else startCapture();
}

// IINA binds the menu key once, at load. Changing the shortcut in Settings
// takes effect after the plugin is reloaded. Meta = ⌘ (mpv key-name syntax);
// default Meta+Shift+x is free in IINA's defaults.
let shortcut = preferences.get("shortcut");
if (typeof shortcut !== "string" || shortcut.trim() === "") shortcut = DEFAULT_SHORTCUT;
menu.addItem(menu.item("Toggle Subtitle Capture", toggleCapture, { keyBinding: shortcut.trim() }));
