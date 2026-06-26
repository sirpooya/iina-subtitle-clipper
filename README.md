# iina-sub-capture

An [IINA](https://iina.io) plugin that copies a video's subtitle dialogue over a
chosen timeline range to the clipboard.

## Use

Plugin menu → **Toggle Subtitle Capture** (default `⌘⇧X`):

1. Seek to where you want to start, then toggle on. A red **Capturing** toast
   shows the running line count.
2. Play or scrub. Capture is a **time range** from your start point to the
   current playhead — scrubbing forward grows it, scrubbing back shrinks it.
3. Toggle off. The lines in range are copied to the clipboard, playback pauses,
   and a green **✓ Copied · N** toast confirms.

Paste with `⌘V`.

## How it captures

It reads the whole subtitle track with timestamps and selects every cue between
your start and stop positions — so it doesn't matter how fast you skip around.

- **External** `.srt` / `.ass` — read directly.
- **Embedded** (e.g. inside `.mkv`) — extracted with **ffmpeg**. Auto-detected at
  `/opt/homebrew/bin` / `/usr/local/bin`; set a custom path in the plugin's
  **Settings** tab. Cues are cached per video after the first load.

## Settings

Plugin's **Settings** tab: change the **shortcut** (mpv key syntax, e.g.
`Meta+Shift+x`; `Meta` = ⌘) and the **ffmpeg path**. Changing the shortcut takes
effect after the plugin reloads (toggle it off/on in Settings → Plugins).

## Requirements

- macOS, IINA **1.4.0+**
- `ffmpeg` (only for embedded subtitles)

## Limitations

- **Text subtitles only.** Image subs (PGS/VobSub) have no text and can't be
  captured.
- A line that recurs at different times is captured each time it falls in range.

## Install

Settings → Plugins → **Install Package…** → pick `iina-sub-capture.iinaplgz`,
then enable **Subtitle Capture**.

## License

MIT
