# web-v4 final pass (Dec 4, 2026, ~9:55 PM ET)
Artifacts (page output, audio on, Steamboat Willie 27 s +10 s, 15 fps, 192 tiles):
- steamboat_willie_240p_fi.zip 685678fe9ce0d0e778de42a3acdeed2a (637,661 bytes)
- steamboat_willie_240p_fi.gb  d54851f2298d8dbba67f8b22408a8b58 (1 MB)
- steamboat_willie_240p_fi.gbc ecc8e25b90cbc2857f413d0993e4e59c (1 MB)
- player.bin 633d8fad56b01309e920508413a9d9dc
ROM fix = same as zip: noise channel held at level 8 swapped in (NR51 0x88) only during the wave-RAM reload gap, retriggered each
tick, primed so mGBA holds 1 x volume; NR34 0x87 (length off); restore NR51 in two steps (0xCC then 0x44) because the wave
channel restarts ~5 us after the trigger write. Zip got the same two-step restore.
binjgb = native build of github binji/binjgb main (tools/binjgbsync); validated against official Play: the v3 and v4-after
zip-built ROMs give the same spectra as the Play captures (validate/).
The earlier "+7.9 dB at 256 Hz" on the zip was the soundtrack itself (strong ~256 Hz note in the clip's first second, see the
source stream); measured clip-aligned (clip 1.5-9.5 s) the zip line is at the floor. Table: BUZZ_TABLE.md.
superseded-rom-r2/: tried 10 extra nops in CGB double speed for the restore; .gbc binjgb barely changed and .gb sync got worse
(drift 16.5/23.2 ms) -> reverted to r1 (the artifacts above).
Audio-off zip (audio-off/): 7db361f3a10307033b8f1146bb5c7dce; builds and plays in official Play (14.91 fps, 7/8 framebuffer
samples exactly match a converted frame); identical to web-v2/v1 except random UUIDs.
Clip time 1.5-9.5 s (clip start found by correlation). dBFS (dB above local floor). before = v3 final (zip, mGBA ROMs) / v4-after ROMs (binjgb).

| output | 256 | 512 | 768 | 1024 | 1280 | 1536 | 1792 | 2048 |
|---|---|---|---|---|---|---|---|---|
| zip in official Play before | -36.8 (+20.6) | -41.7 (+13.7) | -45.2 (+10.1) | -42.7 (+13.0) | -41.7 (+14.0) | -43.3 (+10.5) | -42.8 (+6.8) | -40.7 (+4.3) |
| zip in official Play after | -62.3 (+0.7) | -60.6 (+2.4) | -62.5 (+0.7) | -62.4 (-1.5) | -61.2 (-0.0) | -57.6 (-1.9) | -45.9 (+3.7) | -47.9 (-2.5) |
| .gb mGBA (DMG) before | -56.1 (+1.7) | -59.5 (+2.3) | -62.9 (-0.8) | -62.7 (-0.6) | -62.0 (+1.5) | -58.7 (+2.0) | -56.7 (+1.2) | -46.7 (+0.8) |
| .gb mGBA (DMG) after | -57.5 (+1.7) | -58.9 (+3.1) | -61.7 (+1.6) | -63.6 (-1.0) | -61.5 (+2.7) | -62.2 (+0.9) | -57.7 (+1.1) | -47.1 (+0.6) |
| .gbc mGBA (CGB) before | -56.9 (+0.6) | -59.7 (+1.8) | -61.4 (+1.3) | -63.0 (-0.7) | -63.0 (-0.2) | -61.4 (+0.6) | -56.9 (+1.0) | -47.0 (+0.6) |
| .gbc mGBA (CGB) after | -58.1 (+0.5) | -60.8 (+1.6) | -61.3 (+2.8) | -64.2 (-1.3) | -61.4 (+2.9) | -62.3 (-0.1) | -58.3 (+0.1) | -47.6 (+1.3) |
| .gb binjgb (DMG) before | -33.7 (+23.9) | -37.8 (+17.2) | -40.3 (+13.9) | -38.4 (+16.2) | -37.6 (+18.0) | -38.8 (+14.8) | -38.9 (+11.3) | -39.2 (+5.8) |
| .gb binjgb (DMG) after | -60.3 (+1.8) | -60.1 (+1.9) | -60.1 (+2.3) | -59.5 (+0.4) | -58.7 (+1.0) | -52.4 (+0.4) | -51.7 (-1.1) | -46.7 (-0.7) |
| .gbc binjgb (CGB) before | -39.3 (+23.9) | -40.3 (+22.3) | -39.8 (+23.1) | -39.2 (+21.8) | -39.7 (+22.5) | -40.8 (+18.5) | -40.6 (+14.4) | -39.3 (+7.4) |
| .gbc binjgb (CGB) after | -60.1 (+3.3) | -57.9 (+5.1) | -62.4 (+1.0) | -58.9 (+2.6) | -59.6 (+3.9) | -57.8 (+1.7) | -55.2 (-0.5) | -45.9 (+1.1) |
| source stream (content reference) | -51.2 (+2.6) | -46.9 (+6.8) | -53.8 (+0.6) | -51.0 (+1.8) | -50.3 (+4.8) | -52.2 (+0.6) | -46.5 (+0.6) | -28.9 (+3.4) |
