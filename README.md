# gb-video-converter

## GB video converter

Converts a video in the browser into a GB Studio 4.3.2 project zip for the original Game Boy (DMG). Nothing is uploaded.

The page keeps Download GB Studio project (.zip) and adds Download .gb ROM (4-shade, CGB flag 0x80) and Download .gbc ROM (colour, 8 palettes x 4 per tile, CGB flag 0xC0). Both ROMs are built in the browser from the prebuilt player and the converted frames.

Audio is now optional (4-bit, 8192 Hz, wave channel) in the zip, .gb and .gbc. The .gbc slowdown is fixed (CGB double speed), and all three run at about 15 fps with drift under 10 ms. It was tested on Steamboat Willie (1928, public domain).

The 256 Hz buzz from the wave-channel reload is removed in the zip, .gb and .gbc. A noise-channel filler holds the level during the reload (NR34=0x87), and DC is removed from the samples. Duration auto-fills from the video length, capped at 62 s, with a notice when the clip is capped.

Live site: https://auscilla.github.io/gb-video-converter/

Only convert footage you have the rights to.

Limits:

- Browser-playable codecs only (H.264 MP4 or WebM; HEVC .mov may fail outside Safari)
- Audio is optional (4-bit, 8192 Hz, wave channel)
- Duration auto-fills from the video length and caps at 62 s
- Always loops
- 4 MB cart cap
- Long clips use a lot of memory
