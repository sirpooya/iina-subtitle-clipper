// iina-sub-capture — grab subtitle dialog into the clipboard.
//
// IINA plugin API (verified against IINA 1.4.3, docs.iina.io):
//   iina.menu.item(title, action?, { keyBinding })  -> MenuItem
//   iina.menu.addItem(item)
//   iina.mpv.getString(name)                         -> string
//   iina.core.osd(message)
//   iina.overlay.simpleMode() / setStyle() / setContent() / setClickable() / show() / hide()
//   iina.utils.exec(file, args)                      -> Promise<{status, stdout, stderr}>
// keyBinding uses mpv key-name syntax: Meta = ⌘ Command on macOS. Letters lowercase.
// ES6 only (JavaScriptCore) — no async/await, no Node APIs.

const { menu, mpv, core, overlay, utils, console, preferences, file } = iina;

const POLL_INTERVAL_MS = 150;
const DEFAULT_SHORTCUT = "Meta+Shift+x";

// --- capture state ---------------------------------------------------------
let capturing = false;
let pollTimer = null;
let lines = [];           // appended subtitle lines, in capture order
let seen = Object.create(null); // set of every line captured this session

// Note: dedup is global for the session, not just vs. the previous line. This
// means scrubbing backward/forward over already-captured lines won't duplicate
// them. Trade-off: a line that genuinely recurs later in the dialogue is only
// captured once.

// --- on-screen "capturing" overlay toast -----------------------------------
// Built once in Simple Mode; we just show/hide it.
let overlayReady = false;

function setupOverlay() {
  if (overlayReady) return;
  overlay.simpleMode();
  overlay.setClickable(false); // let clicks fall through to the video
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
    }
    #sub-capture-toast.copied {
      background: rgba(30, 160, 70, 0.9); /* green confirmation */
    }
    #sub-capture-dot {
      width: 9px;
      height: 9px;
      border-radius: 50%;
      background: #fff;
      animation: sub-capture-blink 1s steps(2, start) infinite;
    }
    @keyframes sub-capture-blink { to { opacity: 0; } }
  `);
  overlayReady = true;
}

function showToast(count) {
  setupOverlay();
  const label = count > 0 ? `Capturing · ${count}` : "Capturing subtitles";
  overlay.setContent(
    `<div id="sub-capture-toast"><span id="sub-capture-dot"></span>${label}</div>`
  );
  overlay.show();
}

function hideToast() {
  if (overlayReady) overlay.hide();
}

// Green "Copied" confirmation in the same top-right spot; auto-hides after 1s.
// No blinking dot, a check mark instead.
function showCopiedToast(count) {
  setupOverlay();
  overlay.setContent(
    `<div id="sub-capture-toast" class="copied"><span>✓</span>Copied · ${count}</div>`
  );
  overlay.show();
  setTimeout(function () {
    overlay.hide();
  }, 1000);
}

// Native macOS notification banner (Notification Center), in addition to the
// in-window OSD. Uses osascript; text is passed as argv ($1) so it's never
// re-parsed by the shell.
function notify(message) {
  utils
    .exec("/usr/bin/osascript", [
      "-e",
      'on run argv\ndisplay notification (item 1 of argv) with title "Subtitle Capture"\nend run',
      message,
    ])
    .catch(function (err) {
      console.error("[sub-capture] notify error: " + err);
    });
}

// --- polling ---------------------------------------------------------------
function poll() {
  // sub-text is whatever the current playhead shows. Image subs (PGS/VobSub)
  // return an empty string here, so nothing gets captured for those.
  let text = mpv.getString("sub-text");
  if (typeof text !== "string") return;
  text = text.trim();
  if (text === "") return;        // skip blank gaps
  if (seen[text]) return;         // skip anything already captured (incl. on scrub-back)
  seen[text] = true;
  lines.push(text);
  showToast(lines.length); // refresh the toast with the running count
}

// --- start / stop -----------------------------------------------------------
function startCapture() {
  capturing = true;
  lines = [];
  seen = Object.create(null);
  showToast(0);
  core.osd("Subtitle capture started");
  console.log("[sub-capture] started");
  pollTimer = setInterval(poll, POLL_INTERVAL_MS);
}

function stopAndCopy() {
  capturing = false;
  if (pollTimer !== null) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
  mpv.set("pause", true); // pause playback on stop

  const count = lines.length;
  const text = lines.join("\n");
  console.log("[sub-capture] stopped, " + count + " line(s)");

  if (count === 0) {
    hideToast();
    core.osd("Subtitle capture stopped — no lines captured");
    return;
  }

  // Leave the (red) capturing toast up until the copy resolves, then swap it
  // to the green "Copied" confirmation.
  copyToClipboard(text, count);
}

// Copy via a temp file + absolute /usr/bin/pbcopy. We avoid relying on a
// subprocess PATH (utils.exec returns ERROR_BINARY_NOT_FOUND / -1 when a bare
// "pbcopy" can't be resolved), and we feed the text through a file because
// utils.exec has no stdin parameter.
function copyToClipboard(text, count) {
  const okMsg =
    "Copied " + count + " subtitle line" + (count === 1 ? "" : "s") + " to clipboard";

  let realPath;
  try {
    file.write("@tmp/sub-capture.txt", text);
    realPath = utils.resolvePath("@tmp/sub-capture.txt");
  } catch (e) {
    core.osd("Copy failed (write): " + e);
    notify("Copy failed");
    console.error("[sub-capture] write/resolve error: " + e);
    return;
  }

  // /usr/bin/pbcopy < file  — absolute paths, no PATH dependency.
  utils
    .exec("/bin/sh", ["-c", '/usr/bin/pbcopy < "$1"', "sh", realPath])
    .then(function (res) {
      if (res && res.status === 0) {
        core.osd(okMsg);
        notify(okMsg);
      } else {
        const s = res ? res.status : "?";
        core.osd("Copy failed (status " + s + ")");
        notify("Copy failed (status " + s + ")");
        console.error("[sub-capture] pbcopy failed status=" + s + " stderr=" + (res && res.stderr));
      }
    })
    .catch(function (err) {
      core.osd("Copy failed: " + err);
      notify("Copy failed");
      console.error("[sub-capture] exec error: " + err);
    });
}

// --- toggle -----------------------------------------------------------------
// Single shortcut: start if idle, stop & copy if already capturing.
function toggleCapture() {
  if (capturing) {
    stopAndCopy();
  } else {
    startCapture();
  }
}

// --- menu item --------------------------------------------------------------
// The shortcut is read from the plugin's preferences (editable in the Settings
// tab). IINA binds the menu key once, here at load time — so changing it in
// Settings only takes effect after the plugin is reloaded (toggle it off/on in
// IINA → Settings → Plugins, or restart IINA).
//
// Meta = ⌘ on macOS (mpv key-name syntax, as parsed by IINA's KeyBindingTranslator).
// Default Meta+Shift+x is free in IINA's defaults (Meta+Shift+s = sub-panel,
// Meta+Shift+c = chapters panel).
let shortcut = preferences.get("shortcut");
if (typeof shortcut !== "string" || shortcut.trim() === "") {
  shortcut = DEFAULT_SHORTCUT;
}
menu.addItem(menu.item("Toggle Subtitle Capture", toggleCapture, { keyBinding: shortcut.trim() }));
