# Standalone MBC5 video player

Source for `../rom/player.bin` (16 KB, bank 0). The browser converter (`../app.js`) appends clip data from bank 1 up and rewrites the cartridge header (title, CGB flag, ROM size, checksums).

- `player.c` — GBDK-2020 player (DMG-compatible grayscale, optional GBC palettes, optional audio ISR).
- `build.sh` — builds the stub. Set `GBDK_PATH` to a GBDK-2020 install (`bin/lcc`), or use `/workspace/gb-video/player/gbdk-tool`.
- `player.map` / `player.noi` — linker symbols (for tests peeking WRAM counters).

CGB flag in the stub is 0x80. `buildRom()` overwrites it: **0x80** for `.gb` (plays on every model), **0xC0** for `.gbc` (CGB-only).

Audio layout is documented in `../AUDIO_HOOK.md` and matches `../../AUDIO_FORMAT.md`.
