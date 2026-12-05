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

volatile UWORD gbv_ticks;      /* VBlanks since boot of the scene (wraps) */
volatile UWORD gbv_swaps;      /* frames actually put on screen (for measuring fps) */
volatile UBYTE gbv_pending;    /* 0 = none, 1 = show A, 2 = show B */
UWORD gbv_shown;               /* frame index on screen */
UWORD gbv_t0;
UWORD gbv_loops;
UBYTE gbv_started;
static UBYTE gbv_isr_on;

/* copy src->dst, two bytes per STAT check, interrupts off per pair (safe while the LCD is on) */
const UBYTE *gbv_src;
UBYTE *gbv_dst;
UWORD gbv_pairs;
static void gbv_copy(void) NONBANKED __naked {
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
    jr 2$
1$:
    di
3$:
    ldh a, (0x41)
    and #0x02
    jr nz, 3$
    ld a, (de)
    ld (hl+), a
    inc de
    ld a, (de)
    ld (hl+), a
    inc de
    ei
2$:
    dec c
    jr nz, 1$
    dec b
    jr nz, 1$
    ret
__endasm;
}


/* tile data: 8 bytes per HBlank. Sync to the mode 3 -> mode 0 edge: from there VRAM stays writable
 * for mode 0 (51 M-cycles with sprites/window off, as here) + the next line's mode 2 (20), and the
 * 8-byte burst ends <= 56 M-cycles after the edge. In VBlank (mode 1) bursts run back to back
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

static void gbv_vbl(void) NONBANKED {
    gbv_ticks++;
    if (gbv_pending) {
        if (gbv_pending == 2) LCDC_REG |= (LCDCF_BG8000 | LCDCF_BG9C00);
        else LCDC_REG &= (UBYTE)~(LCDCF_BG8000 | LCDCF_BG9C00);
        gbv_pending = 0;
        gbv_swaps++;
    }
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
    gbv_src = p; gbv_dst = odd ? (UBYTE *)0x8000 : (UBYTE *)0x9000; gbv_pairs = (UWORD)nlo << 1; gbv_copy8();
    p += (UWORD)nlo << 4;
    if (nhi) { gbv_src = p; gbv_dst = odd ? (UBYTE *)0x8C00 : (UBYTE *)0x8800; gbv_pairs = (UWORD)nhi << 1; gbv_copy8(); }
    p += (UWORD)nhi << 4;
    map = odd ? (UBYTE *)0x9C00 : (UBYTE *)0x9800;
    for (r = 0; r != 18; r++) { gbv_src = p; gbv_dst = map; gbv_pairs = 10; gbv_copy(); p += 20; map += 32; }
    SWITCH_ROM(save);
    gbv_pending = odd ? 2 : 1;
}

void gbvideo_init(void) BANKED {
    camera_settings = CAMERA_LOCK_FLAG;
    PLAYER.flags |= ACTOR_FLAG_HIDDEN;
    hide_sprites = TRUE;
    gbv_shown = 0; gbv_started = 0; gbv_pending = 0; gbv_loops = 0; gbv_swaps = 0;
    if (!gbv_isr_on) { CRITICAL { add_VBL(gbv_vbl); } gbv_isr_on = 1; }
}

void gbvideo_update(void) BANKED {
    UWORD target, n;
    if (gbv_pending) return;
    if (!gbv_started) { gbv_started = 1; gbv_t0 = gbv_ticks; return; }
    target = (UWORD)(((uint32_t)(UWORD)(gbv_ticks - gbv_t0) * GBV_RATE_Q16) >> 16);
    if (target <= gbv_shown) return;
    if (target >= GBV_NFRAMES) {
        if (gbv_shown == GBV_NFRAMES - 1) {
#if GBV_LOOP
            gbv_loops++; gbv_t0 = gbv_ticks; gbv_shown = 0; gbv_upload(0);
#endif
            return;
        }
        target = GBV_NFRAMES - 1;
    }
    n = target;
    if (!((n ^ gbv_shown) & 1)) n--;   /* keep A/B alternation */
    if (n <= gbv_shown) return;
    gbv_shown = n;
    gbv_upload(n);
}
