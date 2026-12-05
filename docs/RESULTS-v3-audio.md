# web-v3 audio candidate — final test (Dec 4, 2026, ET)
Clip: Steamboat Willie (1928, public domain), 10 s from 27 s, 15 fps, 192 tiles. Built by web-v3 page (local server), audio on.

| output | md5 | bytes |
|---|---|---|
| steamboat_willie_240p_fi.zip | e6319373e27b0f63a9839fd9c1d0e634 | 640760 |
| steamboat_willie_240p_fi.gb  | 6be8d88c0ee52753a8f682f501841f89 | 1048576 |
| steamboat_willie_240p_fi.gbc | 18f288fb7ce6fbbfddc152e7b8168fd3 | 1048576 |
player.bin md5 00d065f8aa2cf88747979da1d2fc2a9d

| run | frames/loop | fps (loop) | pic−sound start | pic−sound end | drift | lost audio ticks |
|---|---|---|---|---|---|---|
| .gb  mGBA real DMG | 150/150 | 15.007 | −34.5 ms | −28.0 ms | +6.5 ms | 0 |
| .gbc mGBA real CGB | 150/150 | 15.007 | −32.3 ms | −25.8 ms | +6.5 ms | 0 |
| zip GB Studio 4.3.2 official Play | 150/150 | 15.007 | −16.3 ms | −10.9 ms | +5.4 ms | 0 |
(mGBA picture times have 16.7 ms frame resolution; negative = picture slightly ahead of sound, constant offset.)
Audio off: zip identical to web-v2/v1 except random UUIDs (frame data byte-identical).

Approach: .gbc on CGB = double speed (cpu_fast) + 16-byte bursts, timer TMA 0xE0. DMG (.gb, and the zip plugin) = 16 bytes per
HBlank with the GBDK stack-pop/HALT technique (own version: clears only the LCD IF bit, restores a timer IRQ lost to the
IF read-modify-write race via a TIMA-wrap check, chunks of <=8 lines that always end before line 143, LY re-checked with
interrupts off). Upload 192 tiles: ~2 VBlanks (was 3.66 on DMG). Plus EARLY flip allowance (ROM: 1 VBlank, plugin: 5 ticks).
