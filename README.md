# iina-sub-capture

An [IINA](https://iina.io) plugin that captures on-screen subtitle dialog while
you watch and copies it to the clipboard. Useful for pulling quotes, building
vocabulary lists, or grabbing a scene's dialogue without fishing through a
subtitle file.

## What it does

- Adds one item to IINA's **Plugin** menu — **Toggle Subtitle Capture** (`⌘⇧X`).
  Press it once to start capturing; press it again to stop and copy.
  (`⌘⇧X` is used because IINA's defaults already claim `⌘⇧S` for the subtitle
  panel and `⌘⇧C` for the chapters panel.)
- While capturing, it polls the currently displayed subtitle text every 150 ms
  and appends each new line to a list. Repeated frames of the same line and
  blank gaps between lines are ignored, so you get one clean line per cue.
- An on-screen **"Capturing"** toast (with a blinking dot and a running line
  count) appears in the top-right corner so you always know it's active.
- Capture follows the playhead, so **scrubbing the timeline works** — whatever
  subtitle the current position shows is what gets captured.
- On **Stop & Copy**, the collected lines are joined with newlines, copied to
  the macOS clipboard via `pbcopy`, and an OSD shows how many lines were copied.

## Requirements

- macOS
- IINA **1.4.0 or newer**

## Limitations

- **Text subtitles only (SRT, ASS/SSA, WebVTT, etc.).** Image-based subtitle
  formats such as **PGS (Blu-ray)** and **VobSub (DVD)** are rendered as bitmaps,
  so IINA's `sub-text` property is empty for them — nothing will be captured.
  If Stop & Copy reports "no lines captured" on a disc rip, this is almost
  certainly why.
- Capture is based purely on the subtitle text IINA exposes at the playhead.
  If subtitles are turned off or there's no text track selected, there's nothing
  to capture.

## Installation

### From a packaged plugin

Double-click `iina-sub-capture.iinaplugin` (or drag it onto IINA), then enable
it in **IINA → Settings → Plugins**.

### For development

Symlink (or copy) the plugin bundle into IINA's plugins directory and enable it:

```sh
ln -s "$(pwd)/iina-sub-capture.iinaplugin" \
  ~/Library/Application\ Support/com.colliderli.iina/plugins/iina-sub-capture.iinaplugin
```

Then restart IINA, open **Settings → Plugins**, and turn on **Subtitle Capture**.

## Usage

1. Play a video that has a **text** subtitle track selected.
2. Plugin menu → **Toggle Subtitle Capture** (`⌘⇧X`). The "Capturing" toast appears.
3. Watch (or scrub) through the dialogue you want.
4. Press **`⌘⇧X`** again (or the same menu item). The lines are now on your
   clipboard; an OSD confirms the count.

## How it works

`main.js` uses IINA's plugin API:

- `iina.menu.item` / `iina.menu.addItem` register the toggle menu command and its
  key binding (`Meta+Shift+x`; `Meta` is ⌘ on macOS).
- `iina.mpv.getString("sub-text")` reads the displayed subtitle text each tick.
- `iina.overlay` (Simple Mode) draws the on-screen "Capturing" toast.
- `iina.core.osd` shows status messages.
- `iina.utils.exec("/bin/sh", ["-c", 'printf "%s" "$1" | pbcopy', "sh", text])`
  copies the result to the clipboard. The text is passed as a shell argument
  (`$1`), so it's treated as literal data and never re-parsed by the shell.

The `permissions` declared in `Info.json` are `show-osd` (for OSD messages) and
`video-overlay` (for the on-screen toast).

## License

MIT
