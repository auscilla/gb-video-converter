/* gb-video standalone ROM player (GBDK-2020). Built once into bank 0 (player.bin, 16 KB); the web converter
 * appends the clip data from bank 1 up and fixes the cartridge header. Runs on DMG, MGB, SGB, GBC, GBA.
 *
 * Bank 1 @0x4000 header (little endian):
 *   0 "GBV1"  4 u16 nframes  6 u32 rate_q16 (fps / 59.7275 * 65536)  10 u32 inv_q16 (59.7275 / fps * 65536)
 *  14 u8 flags (bit0 audio, bit1 colour frames)  16 u16 audio bank  18 u16 audio ptr  20 u32 audio ticks
 *  32 index: nframes x { u16 bank, u16 ptr }
 * Frame record: [n_lo][n_hi][n_lo*16 tile bytes][n_hi*16][20x18 map] and, for colour frames,
 *   [20x18 attributes (palette 0-7)][8 palettes x 4 colours, RGB555 LE]. Palette colour 0 is the lightest,
 *   so a colour ROM still shows a rough grey picture on a DMG.
 * Audio: raw 16 bytes (32 4-bit samples) per 1/256 s timer tick, contiguous across banks, played on the
 *   wave channel at 8192 Hz (same scheme as GB Studio's sfx player). Started with frame 0 on every loop.
 * Video: same double buffer as the GB Studio plugin (A = 8800 mode + map 9800, B = 8000 mode + map 9C00),
 *   flipped by the VBlank handler at each frame's due VBlank; frames are skipped if an upload is late.
 * Audio layout matches AUDIO_FORMAT.md (16 packed bytes per 256 Hz tick, 1024 ticks/bank).
 * See ../AUDIO_HOOK.md for the JS hook (packAudioForRom) and reserved header fields. */
#include <gb/gb.h>
#include <gb/cgb.h>
#include <stdint.h>
#include <string.h>

#define LEAD 4u
#define EARLY 1u      /* a ready frame may flip up to 1 VBlank before its due VBlank, so the occasional 3-VBlank
                         gap in the 15 fps schedule (59.73/15 = 3.98) never leaves the picture behind the sound */
#define rB0 (*(volatile uint8_t *)0x2000)
#define rB1 (*(volatile uint8_t *)0x3000)

uint16_t nframes; uint32_t rate_q16, inv_q16; uint8_t color, audio, cgb, fast;
uint16_t hdr_abank, hdr_aptr; uint32_t hdr_aticks;

volatile uint16_t cur_bank;
volatile uint16_t gbv_ticks, gbv_swaps, gbv_onscreen, gbv_flip_at, gbv_t0, gbv_loops;
volatile uint8_t gbv_pending, gbv_restart;
uint16_t gbv_shown;
uint8_t pal_next[64];

volatile uint16_t a_bank; volatile const uint8_t *a_ptr; volatile uint32_t a_left;

const uint8_t *gbv_src; uint8_t *gbv_dst; uint16_t gbv_pairs;

static void setbank(uint16_t b) {
    __critical { cur_bank = b; rB0 = (uint8_t)b; rB1 = (uint8_t)(b >> 8); }
}

/* 8-byte VRAM bursts synced to the mode 3 -> mode 0 edge, or back to back in VBlank lines 144..151 */
static void gbv_copy8(void) __naked {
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
    .rept 8
    ld a, (de)
    inc de
    ld (hl+), a
    .endm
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
    jr c, 2$
    jr 5$
__endasm;
}

/* GBC double speed: 16-byte bursts. Same sync; the mode 0 + mode 2 window is 142 M-cycles at double speed and a
 * 16-byte burst ends <= ~106 M-cycles after the mode 3 -> 0 edge. gbv_pairs = number of 16-byte bursts here. */
static void gbv_copy16(void) __naked {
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
    .rept 16
    ld a, (de)
    inc de
    ld (hl+), a
    .endm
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
    jr c, 2$
    jr 5$
__endasm;
}

/* DMG: 16 bytes per HBlank with the stack-pop technique of GBDK's hblank_copy_vram (4 bytes preloaded, HALT until the
 * mode 0 STAT interrupt, then 16 writes inside mode 0 + mode 2). Unlike the GBDK routine it clears only the LCD bit of IF,
 * so timer (audio) and VBlank requests raised meanwhile stay pending and run right after; each call is <= 8 lines and
 * ends before line 144, so the VBlank flip is never delayed. gbv_pairs = number of 16-byte chunks (1..8). */
/* Clearing the LCD bit of IF is a read-modify-write, so a timer request landing in that window would be lost. A chunk is
 * far shorter than one 256 Hz tick, so if TIMA wrapped during the chunk and IF.2 is clear, the request is put back. */
uint16_t gbv_sp_save; uint8_t gbv_ie_save, gbv_stat_save, gbv_cnt, gbv_tima0;
static void gbv_hb16(void) __naked {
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

static void hb16(const uint8_t *src, uint8_t *dst, uint16_t n) {
    uint8_t k, ly;
    while (n) {
        do { ly = LY_REG; } while (ly > 133u);      /* 8 lines from here end before line 143 */
        k = n > 8u ? 8u : (uint8_t)n;
        gbv_src = src; gbv_dst = dst; gbv_pairs = k; gbv_hb16();
        src += (uint16_t)k << 4; dst += (uint16_t)k << 4; n -= k;
    }
}

static void vcopy(const uint8_t *src, uint8_t *dst, uint16_t bytes) {
    gbv_src = src; gbv_dst = dst;
    if (fast) { gbv_pairs = (bytes + 15u) >> 4; gbv_copy16(); }
    else { gbv_pairs = (bytes + 7u) >> 3; gbv_copy8(); }
}

static void load_pal(void) __naked {
__asm
    ld a, #0x80
    ldh (0x68), a
    ld hl, #_pal_next
    ld c, #0x69
    ld b, #16
1$:
    .rept 4
    ld a, (hl+)
    ldh (c), a
    .endm
    dec b
    jr nz, 1$
    ret
__endasm;
}

static void vbl(void) {
    gbv_ticks++;
    if (gbv_pending && (uint16_t)(gbv_ticks - gbv_t0 + EARLY) >= gbv_flip_at) {
        if (gbv_pending == 2) LCDC_REG |= (LCDCF_BG8000 | LCDCF_BG9C00);
        else LCDC_REG &= (uint8_t)~(LCDCF_BG8000 | LCDCF_BG9C00);
        if (color && cgb) load_pal();
        gbv_pending = 0;
        gbv_swaps++;
        gbv_onscreen = gbv_shown;
        if (gbv_restart) {
            gbv_restart = 0; gbv_t0 = gbv_ticks;
            if (audio) { a_bank = hdr_abank; a_ptr = (const uint8_t *)hdr_aptr; a_left = hdr_aticks; }
        }
    }
}

static void tim(void) {
    const uint8_t *p;
    if (!a_left) return;
    a_left--;
    rB0 = (uint8_t)a_bank; rB1 = (uint8_t)(a_bank >> 8);
    p = (const uint8_t *)a_ptr;
    /* 256 Hz buzz fix: while the wave channel is off for the reload, binjgb (GB Studio Play) and a disabled channel on
     * hardware output 0 instead of the wave's average level 8 (samples are encoded around 8): a 256 Hz pulse train.
     * The noise channel, held at a constant 8 (see init), is swapped in for exactly that gap. */
    NR44_REG = 0x80;                                   /* retrigger: LFSR reset, never clocked (shift 15) */
    NR51_REG = 0x88;
    NR30_REG = 0;
    {
        volatile uint8_t *w = (volatile uint8_t *)0xFF30;
        w[0] = p[0]; w[1] = p[1]; w[2] = p[2]; w[3] = p[3]; w[4] = p[4]; w[5] = p[5]; w[6] = p[6]; w[7] = p[7];
        w[8] = p[8]; w[9] = p[9]; w[10] = p[10]; w[11] = p[11]; w[12] = p[12]; w[13] = p[13]; w[14] = p[14]; w[15] = p[15];
    }
    NR30_REG = 0x80; NR32_REG = 0x20; NR33_REG = 0x00; NR34_REG = 0x87;   /* length counter off: a late tick
                                                       * must not let the channel time out to 0 */
    NR51_REG = 0xCC;                                   /* wave back in; filler out a few cycles later (the wave */
    NR51_REG = 0x44;                                   /* channel restarts slightly after the trigger write) */
    p += 16;
    if ((uint16_t)p == 0x8000u) { p = (const uint8_t *)0x4000; a_bank++; }
    a_ptr = p;
    rB0 = (uint8_t)cur_bank; rB1 = (uint8_t)(cur_bank >> 8);
}

static uint16_t sched(uint16_t n) { return (uint16_t)(((uint32_t)n * inv_q16 + 65535ul) >> 16); }

static void rows(const uint8_t *p, uint8_t *map) {
    uint8_t r;
    for (r = 0; r != 18; r++) { vcopy(p, map, 20); p += 20; map += 32; }   /* cols 20+ are off screen */
}

static void upload(uint16_t n) {
    const uint8_t *e, *p;
    uint8_t nlo, nhi, odd = (uint8_t)(n & 1);
    uint8_t *map = odd ? (uint8_t *)0x9C00 : (uint8_t *)0x9800;
    setbank(1);
    e = (const uint8_t *)(0x4020u + (n << 2));
    p = (const uint8_t *)(e[2] | ((uint16_t)e[3] << 8));
    setbank(e[0] | ((uint16_t)e[1] << 8));
    nlo = p[0]; nhi = p[1]; p += 2;
    if (fast) vcopy(p, odd ? (uint8_t *)0x8000 : (uint8_t *)0x9000, (uint16_t)nlo << 4);
    else hb16(p, odd ? (uint8_t *)0x8000 : (uint8_t *)0x9000, nlo);
    p += (uint16_t)nlo << 4;
    if (nhi) { if (fast) vcopy(p, odd ? (uint8_t *)0x8C00 : (uint8_t *)0x8800, (uint16_t)nhi << 4);
               else hb16(p, odd ? (uint8_t *)0x8C00 : (uint8_t *)0x8800, nhi); }
    p += (uint16_t)nhi << 4;
    rows(p, map); p += 360;
    if (color && cgb) {
        VBK_REG = 1; rows(p, map); VBK_REG = 0; p += 360;
        memcpy(pal_next, p, 64);
    }
    gbv_pending = odd ? 2 : 1;
}

static const uint16_t grays[4] = { 0x7FFF, 0x56B5, 0x294A, 0x0000 };

void main(void) {
    const uint8_t *h;
    uint16_t target, n;
    uint8_t i;
    cgb = (_cpu == CGB_TYPE);
    DISPLAY_OFF;
    if (cgb) { cpu_fast(); fast = 1; }   /* GBC: double speed for the CPU (LCD, APU and the 8192 Hz sample rate are unchanged) */
    setbank(1);
    h = (const uint8_t *)0x4000;
    nframes = h[4] | ((uint16_t)h[5] << 8);
    rate_q16 = h[6] | ((uint32_t)h[7] << 8) | ((uint32_t)h[8] << 16) | ((uint32_t)h[9] << 24);
    inv_q16 = h[10] | ((uint32_t)h[11] << 8) | ((uint32_t)h[12] << 16) | ((uint32_t)h[13] << 24);
    audio = h[14] & 1; color = (h[14] >> 1) & 1;
    hdr_abank = h[16] | ((uint16_t)h[17] << 8); hdr_aptr = h[18] | ((uint16_t)h[19] << 8);
    hdr_aticks = h[20] | ((uint32_t)h[21] << 8) | ((uint32_t)h[22] << 16) | ((uint32_t)h[23] << 24);
    memset((void *)0x8000, 0, 0x2000);
    if (cgb) {
        VBK_REG = 1; memset((void *)0x9800, 0, 0x800); VBK_REG = 0;
        for (i = 0; i != 8; i++) set_bkg_palette(i, 1, grays);
    }
    BGP_REG = 0xE4; SCX_REG = 0; SCY_REG = 0;
    NR52_REG = 0x80; NR50_REG = 0x77; NR51_REG = 0x44;
    /* noise channel as a constant level-8 filler: a few fast clocks first so mGBA's held sample is 1 x volume, then
     * clock shift 15 (never clocked in binjgb / on hardware; retriggered every tick so mGBA never clocks it either) */
    NR41_REG = 0x00; NR42_REG = 0x80; NR43_REG = 0x00; NR44_REG = 0x80;
    __asm__("nop\n nop\n nop\n nop\n nop\n nop\n nop\n nop");
    NR43_REG = 0xF0; NR44_REG = 0x80;
    if (fast) { TMA_REG = 0xE0; TAC_REG = 0x04; }   /* double speed: 8192 Hz / 32 = 256 Hz */
    else { TMA_REG = 0xF0; TAC_REG = 0x04; }        /* 4096 Hz / 16 = 256 Hz */
    LCDC_REG = LCDCF_ON | LCDCF_BGON;  /* 8800 tiles, map 9800 = buffer A */
    CRITICAL { add_VBL(vbl); add_TIM(tim); }
    set_interrupts(VBL_IFLAG | TIM_IFLAG);
    enable_interrupts();
    gbv_shown = 0; gbv_flip_at = 0; gbv_restart = 1; gbv_t0 = gbv_ticks;
    upload(0);
    while (1) {
        while (gbv_pending) ;
        target = (uint16_t)(((uint32_t)(uint16_t)(gbv_ticks - gbv_t0 + LEAD) * rate_q16) >> 16);
        n = gbv_shown + 1;
        if (target > n) n = target;
        if (!((n ^ gbv_shown) & 1)) n--;
        if (n >= nframes) {
            if (gbv_shown == nframes - 1) {
                gbv_loops++; gbv_shown = 0; gbv_flip_at = sched(nframes); gbv_restart = 1; upload(0);
                continue;
            }
            n = nframes - 1;
            if (!((n ^ gbv_shown) & 1)) n--;
        }
        gbv_shown = n;
        gbv_flip_at = sched(n);
        upload(n);
    }
}
