#pragma bank 255
/* gb-video player scene type "GBVIDEO" (GB Studio 4.3.2, DMG).
 * Streams full-screen frames from banked ROM. Double-buffered in VRAM:
 *   buffer A (even frames) = GB Studio's normal layout: LCDC BG 8800 mode + map 9800,
 *            tiles 0..127 -> 0x9000, tiles 128..191 -> 0x8800  (frame 0 = the scene background itself)
 *   buffer B (odd frames)  = LCDC BG 8000 mode + map 9C00,
 *            tiles 0..127 -> 0x8000, tiles 192..255 -> 0x8C00
 * The hidden buffer is written while the other one is on screen, then a VBL handler flips
 * LCDC bits 3/4, so there is no tearing. Frames are paced by a VBL tick counter; if the
 * upload is slower than the target rate, frames are skipped to stay in real time.
 * Optional soundtrack (GBV_AUDIO): GB Studio's own sfx player on the 256 Hz timer streams 32 4-bit samples
 * (8192 Hz) per tick to the wave channel; it is started with frame 0 (and restarted when the clip loops),
 * and with sound on, frames are timed by the sound itself (gbv_atick8, counted per played tick in sfx_player.c),
 * so the picture cannot drift from the soundtrack. Without sound, frames flip at their due VBlank.
 * Multi-bank streams use the 0xFF "continue in bank" op added in src/core/sfx_player.c.
 * Frame record: [n_lo][n_hi][n_lo*16 bytes][n_hi*16 bytes][20x18 map]. Data: gbv_data.h + src/gbv_data/ (generated). */
#include "data/states_defines.h"
#include "states/gbvideo.h"
#include "actor.h"
#include "camera.h"
#include "interrupts.h"
#include "bankdata.h"
#include "gbv_data.h"

BANKREF_EXTERN(gbv_index)
extern const far_ptr_t gbv_index[];

#include "sfx_player.h"
#ifndef GBV_AUDIO
#define GBV_AUDIO 0
#endif
#ifndef GBV_LEAD
#define GBV_LEAD 4u                /* VBlanks: upload the frame that is due this far ahead */
#endif
#if GBV_AUDIO
BANKREF_EXTERN(gbv_audio_ref)
extern const far_ptr_t gbv_audio_ref;
static UBYTE gbv_abank;
static const UBYTE *gbv_aptr;
extern volatile UBYTE gbv_atick8;      /* +1 per played sound tick (src/core/sfx_player.c) */
static UBYTE gbv_alast;
volatile UWORD gbv_aclock;             /* sound ticks (1/256 s) since frame 0 was shown */
#define GBV_LEAD_T 19u                 /* sound ticks: upload a frame only if it can be ready by its due tick (a 192-tile
                                          upload takes ~17 ticks); otherwise skip ahead, so the picture stays on the sound */
#define GBV_EARLY_T 5u                 /* a ready frame may flip up to ~1 VBlank (5 ticks) before its due tick, so the
                                          occasional 3-VBlank gap at 15 fps never leaves the picture behind the sound */
#endif

volatile UWORD gbv_ticks;      /* VBlanks since boot of the scene (wraps) */
volatile UWORD gbv_swaps;      /* frames actually put on screen (for measuring fps) */
volatile UBYTE gbv_pending;    /* 0 = none, 1 = show A, 2 = show B (flip waits for gbv_flip_at) */
volatile UWORD gbv_flip_at;    /* VBlanks after gbv_t0 at which the pending frame is due */
volatile UBYTE gbv_rebase;     /* pending frame is frame 0 of the next loop */
volatile UWORD gbv_onscreen;   /* frame index on screen */
UWORD gbv_shown;               /* frame index last uploaded (on screen or pending) */
volatile UWORD gbv_t0;
UWORD gbv_loops;
UBYTE gbv_started;
static UBYTE gbv_isr_on;

/* VRAM copy arguments */
const UBYTE *gbv_src;
UBYTE *gbv_dst;
UWORD gbv_pairs;
/* tile data: 8 bytes per HBlank. Sync to the mode 3 -> mode 0 edge: from there VRAM stays writable
 * for mode 0 (51 M-cycles with sprites/window off, as here) + the next line's mode 2 (20), and the
 * 8-byte burst ends <= 56 M-cycles after the edge. Used for tiles and map rows. In VBlank (mode 1) bursts run back to back
 * while LY is 144..151, with interrupts allowed between bursts so the VBL flip happens in VBlank.
 * gbv_pairs = number of 8-byte bursts here. */
static void gbv_copy8(void) NONBANKED __naked {
__asm
    ld hl, #_gbv_src
    ld a, (hl+)
    ld e, a
    ld d, (hl)
    ld hl, #_gbv_pairs
    ld a, (hl+)
    ld c, a
    ld b, (hl)
    ld hl, #_gbv_dst
    ld a, (hl+)
    ld h, (hl)
    ld l, a
    inc b
    inc c
    jr 9$
1$:
    di
2$:
    ldh a, (0x41)
    and #0x03
    cp #0x01
    jr z, 4$
    cp #0x03
    jr nz, 2$
3$:
    ldh a, (0x41)
    and #0x03
    jr nz, 3$
5$:
    ld a, (de)
    inc de
    ld (hl+), a
    ld a, (de)
    inc de
    ld (hl+), a
    ld a, (de)
    inc de
    ld (hl+), a
    ld a, (de)
    inc de
    ld (hl+), a
    ld a, (de)
    inc de
    ld (hl+), a
    ld a, (de)
    inc de
    ld (hl+), a
    ld a, (de)
    inc de
    ld (hl+), a
    ld a, (de)
    inc de
    ld (hl+), a
    ei
9$:
    dec c
    jr nz, 1$
    dec b
    jr nz, 1$
    ret
4$:
    ldh a, (0x44)
    cp #152
    jr nc, 2$
    cp #144
    jr c, 2$        ; LY reads 0 for most of line 153 (still mode 1): treat as unsafe
    jr 5$
__endasm;
}

/* tile data, 16 bytes per HBlank with the stack-pop technique of GBDK's hblank_copy_vram (4 bytes preloaded, HALT until the
 * mode 0 STAT interrupt, then 16 writes inside mode 0 + mode 2). Unlike the GBDK routine it clears only the LCD bit of IF,
 * so timer (audio) and VBlank requests raised meanwhile stay pending and run right after; each call is <= 8 lines and
 * ends before line 144, so the VBlank flip is never delayed. gbv_pairs = number of 16-byte chunks (1..8). */
/* Clearing the LCD bit of IF is a read-modify-write, so a timer request landing in that window would be lost. A chunk is
 * far shorter than one 256 Hz tick, so if TIMA wrapped during the chunk and IF.2 is clear, the request is put back. */
UWORD gbv_sp_save; UBYTE gbv_ie_save, gbv_stat_save, gbv_cnt, gbv_tima0;
static void gbv_hb16(void) NONBANKED __naked {
__asm
0$:
    di
    ldh a, (0x44)                   ; re-check LY with interrupts off: an ISR between the C check and here could
    cp #134                         ; otherwise push the chunk into VBlank (no mode 0 there) and delay the flip
    jr c, 3$
    ei
    jr 0$
3$:
    ldh a, (0x05)
    ld (_gbv_tima0), a
    ld hl, #0xFFFF
    ld a, (hl)
    ld (_gbv_ie_save), a
    ld (hl), #0x02
    ldh a, (0x41)
    ld (_gbv_stat_save), a
    ld a, #0x08
    ldh (0x41), a
    ld a, (_gbv_pairs)
    ld (_gbv_cnt), a
    ld (_gbv_sp_save), sp
    ld hl, #_gbv_src
    ld a, (hl+)
    ld h, (hl)
    ld l, a
    ld sp, hl
    ld hl, #_gbv_dst
    ld a, (hl+)
    ld h, (hl)
    ld l, a
1$:
    pop de
    pop bc
    ldh a, (0x0F)
    and #0xFD
    ldh (0x0F), a
    ld a, e
    halt
    nop
    ld (hl+), a
    ld a, d
    ld (hl+), a
    ld a, c
    ld (hl+), a
    ld a, b
    ld (hl+), a
    .rept 5
    pop de
    ld a, e
    ld (hl+), a
    ld a, d
    ld (hl+), a
    .endm
    pop de
    ld a, e
    ld (hl+), a
    ld (hl), d
    inc hl
    ld a, (_gbv_cnt)
    dec a
    ld (_gbv_cnt), a
    jr nz, 1$
    ld hl, #_gbv_sp_save
    ld a, (hl+)
    ld h, (hl)
    ld l, a
    ld sp, hl
    ld a, (_gbv_stat_save)
    ldh (0x41), a
    ldh a, (0x0F)
    and #0xFD
    ldh (0x0F), a
    ldh a, (0x05)
    ld b, a
    ld a, (_gbv_tima0)
    cp b
    jr c, 2$
    jr z, 2$
    ldh a, (0x0F)
    or #0x04
    ldh (0x0F), a
2$:
    ld a, (_gbv_ie_save)
    ldh (0xFF), a
    ei
    ret
__endasm;
}

static void gbv_hb16n(const UBYTE *src, UBYTE *dst, UWORD n) NONBANKED {
    UBYTE k, ly;
    while (n) {
        do { ly = LY_REG; } while (ly > 133u);      /* 8 lines from here end before line 143 */
        k = n > 8u ? 8u : (UBYTE)n;
        gbv_src = src; gbv_dst = dst; gbv_pairs = k; gbv_hb16();
        src += (UWORD)k << 4; dst += (UWORD)k << 4; n -= k;
    }
}

#if GBV_AUDIO
/* Buzz fix (256 Hz): to load wave RAM the sound player must switch the wave channel off for ~80 M-cycles every tick
 * (1/256 s). GB Studio's player (binjgb) outputs 0 for a channel that is off, and GB Studio's sfx player also takes the
 * channel out of the mix (NR51) for that time, so the output fell from the wave's average level to 0 256 times a second:
 * a pulse train, i.e. a loud 256 Hz buzz with all its harmonics. The samples are encoded around 8 (app.js), and the
 * noise channel is held at a constant 8 for the gap instead: clock shift 15 never clocks the LFSR (binjgb, hardware),
 * and it is retriggered every tick so mGBA never clocks it either; a short fast-clocked start sets mGBA's held sample
 * to 1 x volume. sfx_player.c swaps the wave channel for it in NR51 only during the reload. */
#define GBV_FILL_INIT() do { NR41_REG = 0x00; NR42_REG = 0x80; NR43_REG = 0x00; NR44_REG = 0x80; \
        __asm__("nop\n nop\n nop\n nop\n nop\n nop\n nop\n nop"); NR43_REG = 0xF0; NR44_REG = 0x80; } while (0)
#endif

static void gbv_vbl(void) NONBANKED {
    gbv_ticks++;
#if GBV_AUDIO
    /* with sound, the picture follows the sound clock: frame n flips at the first VBlank once tick ceil(n*256/fps)
     * has (nearly) played, or once the soundtrack has ended */
    { UBYTE c = gbv_atick8; gbv_aclock += (UBYTE)(c - gbv_alast); gbv_alast = c; }
    if (gbv_pending && ((UWORD)(gbv_aclock + GBV_EARLY_T) >= gbv_flip_at || sfx_play_bank == SFX_STOP_BANK)) {
#else
    if (gbv_pending && (UWORD)(gbv_ticks - gbv_t0) >= gbv_flip_at) {
#endif
        if (gbv_pending == 2) LCDC_REG |= (LCDCF_BG8000 | LCDCF_BG9C00);
        else LCDC_REG &= (UBYTE)~(LCDCF_BG8000 | LCDCF_BG9C00);
        gbv_pending = 0;
        gbv_swaps++;
        gbv_onscreen = gbv_shown;
        if (gbv_rebase) {
            gbv_t0 += gbv_flip_at; gbv_rebase = 0;
#if GBV_AUDIO
            GBV_FILL_INIT(); sfx_set_sample(gbv_abank, gbv_aptr);    /* restart the soundtrack with frame 0 */
            gbv_aclock = 0;
#endif
        }
    }
}

/* VBlank count (from gbv_t0) at which frame n is due: ceil(n * 59.7275 / fps) */
static UWORD gbv_sched(UWORD n) {
#if GBV_AUDIO
    return (UWORD)(((uint32_t)n * GBV_TPF_Q12 + 4095ul) >> 12);      /* sound ticks: ceil(n * 256 / fps) */
#else
    return (UWORD)(((uint32_t)n * GBV_INV_Q16 + 65535ul) >> 16);
#endif
}

static void gbv_upload(UWORD n) NONBANKED {
    far_ptr_t f;
    UBYTE save = CURRENT_BANK, nlo, nhi, odd = (UBYTE)(n & 1), r;
    const UBYTE *p;
    UBYTE *map;
    ReadBankedFarPtr(&f, (const unsigned char *)&gbv_index[n], BANK(gbv_index));
    SWITCH_ROM(f.bank);
    p = (const UBYTE *)f.ptr;
    nlo = p[0]; nhi = p[1]; p += 2;
    gbv_hb16n(p, odd ? (UBYTE *)0x8000 : (UBYTE *)0x9000, nlo);
    p += (UWORD)nlo << 4;
    if (nhi) gbv_hb16n(p, odd ? (UBYTE *)0x8C00 : (UBYTE *)0x8800, nhi);
    p += (UWORD)nhi << 4;
    map = odd ? (UBYTE *)0x9C00 : (UBYTE *)0x9800;
    /* map rows: 3 bursts of 8 = 24 bytes per row; columns 20-23 (never on screen, SCX = 0) get the next row's bytes */
    for (r = 0; r != 18; r++) { gbv_src = p; gbv_dst = map; gbv_pairs = 3; gbv_copy8(); p += 20; map += 32; }
    SWITCH_ROM(save);
    gbv_pending = odd ? 2 : 1;
}

void gbvideo_init(void) BANKED {
    camera_settings = CAMERA_LOCK_FLAG;
    PLAYER.flags |= ACTOR_FLAG_HIDDEN;
    hide_sprites = TRUE;
    gbv_shown = 0; gbv_onscreen = 0; gbv_started = 0; gbv_pending = 0; gbv_rebase = 0; gbv_loops = 0; gbv_swaps = 0;
#if GBV_AUDIO
    { far_ptr_t a; ReadBankedFarPtr(&a, (const unsigned char *)&gbv_audio_ref, BANK(gbv_audio_ref)); gbv_abank = a.bank; gbv_aptr = (const UBYTE *)a.ptr; }
#endif
    if (!gbv_isr_on) { CRITICAL { add_VBL(gbv_vbl); } gbv_isr_on = 1; }
}

/* Frames are uploaded ahead of time into the hidden buffer and flipped by the VBL handler exactly at
 * their due VBlank, so the picture keeps time with the VBlank clock (and the soundtrack, which runs from
 * the 256 Hz timer of the same crystal). If an upload is slower than the frame period, frames are skipped. */
void gbvideo_update(void) BANKED {
    UWORD target, n;
    if (gbv_pending) return;
    if (!gbv_started) {
        gbv_started = 1;
        CRITICAL {
            gbv_t0 = gbv_ticks;
#if GBV_AUDIO
            GBV_FILL_INIT();
            sfx_set_sample(gbv_abank, gbv_aptr);
            gbv_aclock = 0;
#endif
        }
        return;
    }
#if GBV_AUDIO
    { UWORD now; CRITICAL { now = gbv_aclock; } target = (UWORD)(((uint32_t)(UWORD)(now + GBV_LEAD_T) * GBV_TRATE_Q16) >> 16); }
#else
    target = (UWORD)(((uint32_t)(UWORD)(gbv_ticks - gbv_t0 + GBV_LEAD) * GBV_RATE_Q16) >> 16);
#endif
    n = gbv_shown + 1;
    if (target > n) n = target;
    if (!((n ^ gbv_shown) & 1)) n++;   /* keep A/B alternation (n > shown + 1 here): round up, so a late picture
                                           catches up to its due VBlank instead of lagging the sound */
    if (n >= GBV_NFRAMES) {
        if (gbv_shown == GBV_NFRAMES - 1) {
#if GBV_LOOP
            gbv_loops++; gbv_shown = 0; gbv_flip_at = gbv_sched(GBV_NFRAMES); gbv_rebase = 1; gbv_upload(0);
#endif
            return;
        }
        n = GBV_NFRAMES - 1;
        if (!((n ^ gbv_shown) & 1)) n--;
    }
    gbv_shown = n;
    gbv_flip_at = gbv_sched(n);
    gbv_upload(n);
}
