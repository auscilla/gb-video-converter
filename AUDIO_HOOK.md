# Audio hook for the standalone ROM player

This folder (`/workspace/gb-video/web-rom/`) is the ROM-download work tree. It was copied from `web/` (v1, no audio checkbox) and only this tree is modified.

**Matched [AUDIO_FORMAT.md](../AUDIO_FORMAT.md)** (Kris, last updated Dec 4, 2026, 8:15 PM ET). The hook follows that spec's standalone-ROM section, not a separate per-frame pad. Kris wrote: "Do not count audio per frame; count it per tick."

## Budget

| Item | Value |
|---|---|
| Sample rate | 8192 Hz mono |
| Bit depth / packing | 4-bit unsigned (8 = silence), packed as `(s[2k] << 4) \| s[2k+1]` (high nibble first, wave-RAM order) |
| Hardware tick | 256 Hz (`TAC = 0x04`, `TMA = 0xF0`) |
| Bytes per tick | 16 packed bytes = 32 samples |
| Ticks per 16 KB bank | 1024 (bank-aligned at `0x4000`, wrap to `0x4000` and `bank++` at `0x8000`) |
| **Budget** | **4096 packed bytes per second** (`16 * 256`). At 15 fps that is `round(nframes/15*256)` ticks, about 273 packed bytes per video frame on average — not a fixed per-frame field. |
| Tick count | `ticks = round(nframes / fps * 256)` |
| 4 MB cap | Audio banks (`ceil(ticks / 1024)`) are included in the 256-bank cap; frames are trimmed (even count) if the cart would overflow. |

JSZip project output is unchanged and still has no audio. The current UI has no audio checkbox, so `buildRom()` is called with `result.audio = null`, flag bit 0 is 0, and no audio banks are allocated. The player ISR is present and no-ops when the flag is clear.

## ROM header (bank 1 at `0x4000`, little endian)

Reserved region plus the audio table the player already reads:

| Offset | Type | Meaning |
|---|---|---|
| 0 | `"GBV1"` | magic |
| 4 | u16 | `nframes` |
| 6 | u32 | `rate_q16` = `round(fps / 59.7275 * 65536)` |
| 10 | u32 | `inv_q16` = `round(59.7275 / fps * 65536)` |
| 14 | u8 | flags: bit 0 = audio present, bit 1 = colour frames |
| 15 | u8 | reserved (0) |
| 16 | u16 | audio start bank (0 if no audio) |
| 18 | u16 | audio start pointer (`0x4000` when audio is present) |
| 20 | u32 | audio ticks |
| 24–31 | 8 bytes | **reserved**, written as 0, for later fields Kris may need |
| 32 | `nframes × { u16 bank, u16 ptr }` | frame index |

## JS hook

`packAudioForRom(samples)` in `app.js` is the drop-in point.

- **Input:** the `Uint8Array` from Kris's `encodeAudio(pcm, ticks)` in `web-audio/` / AUDIO_FORMAT.md: one 4-bit sample per byte, length `ticks * 32`.
- **Output:** `{ packed: Uint8Array, ticks }` with 16 packed bytes per tick, or `null` if `samples` is missing/empty.
- `buildRom(recs, fps, audioSamples, color, title)` calls `packAudioForRom(audioSamples)` and, when the result is non-null, appends the packed stream starting at a new bank-aligned `0x4000`, 1024 ticks per bank, and sets the header fields above.

To wire audio later: run `decodeAudio` + `encodeAudio` as in AUDIO_FORMAT.md (same length as the kept video, `seconds = recs.length / fps`), set `result.audio` to that `Uint8Array`, and pass it as the third argument of `buildRom`. No player change is required if the packed stream and header match this table.

## Player / ISR (already in `player/player.c`)

- **Timer ISR `tim()`:** if `a_left` is 0, return. Otherwise map the audio bank (MBC5 `0x2000` / `0x3000`), write 16 bytes to `FF30–FF3F` and the wave registers from AUDIO_FORMAT.md section 2 (`NR30=0`, wave RAM, then `NR30=0x80`, `NR31=0xFE`, `NR32=0x20`, `NR33=0x00`, `NR34=0xC7`), advance the pointer by 16 (wrap at `0x8000`), decrement `a_left`, restore the interrupted bank. Sound init in `main`: `NR52=0x80`, `NR50=0x77`, `NR51=0x44`.
- **VBlank hook:** when frame 0 is flipped on screen (and on every loop restart), the VBL handler sets `a_bank/a_ptr/a_left` from the header and `t0 = vblank_count`. Audio is never stretched; late video uploads skip frames.

Rebuild the stub with `player/build.sh` after changing the player (needs GBDK-2020; `GBDK_PATH` or `/workspace/gb-video/player/gbdk-tool`). The committed `rom/player.bin` is bank 0 of that stub (16 KB).
