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
#define rB0 (*(volatile uint8_t *)0x2000)
#define rB1 (*(volatile uint8_t *)0x3000)

uint16_t nframes; uint32_t rate_q16, inv_q16; uint8_t color, audio, cgb;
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
    if (gbv_pending && (uint16_t)(gbv_ticks - gbv_t0) >= gbv_flip_at) {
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
    NR30_REG = 0;
    {
        volatile uint8_t *w = (volatile uint8_t *)0xFF30;
        w[0] = p[0]; w[1] = p[1]; w[2] = p[2]; w[3] = p[3]; w[4] = p[4]; w[5] = p[5]; w[6] = p[6]; w[7] = p[7];
        w[8] = p[8]; w[9] = p[9]; w[10] = p[10]; w[11] = p[11]; w[12] = p[12]; w[13] = p[13]; w[14] = p[14]; w[15] = p[15];
    }
    NR30_REG = 0x80; NR31_REG = 0xFE; NR32_REG = 0x20; NR33_REG = 0x00; NR34_REG = 0xC7;
    p += 16;
    if ((uint16_t)p == 0x8000u) { p = (const uint8_t *)0x4000; a_bank++; }
    a_ptr = p;
    rB0 = (uint8_t)cur_bank; rB1 = (uint8_t)(cur_bank >> 8);
}

static uint16_t sched(uint16_t n) { return (uint16_t)(((uint32_t)n * inv_q16 + 65535ul) >> 16); }

static void rows(const uint8_t *p, uint8_t *map) {
    uint8_t r;
    for (r = 0; r != 18; r++) { gbv_src = p; gbv_dst = map; gbv_pairs = 3; gbv_copy8(); p += 20; map += 32; }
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
    gbv_src = p; gbv_dst = odd ? (uint8_t *)0x8000 : (uint8_t *)0x9000; gbv_pairs = (uint16_t)nlo << 1; gbv_copy8();
    p += (uint16_t)nlo << 4;
    if (nhi) { gbv_src = p; gbv_dst = odd ? (uint8_t *)0x8C00 : (uint8_t *)0x8800; gbv_pairs = (uint16_t)nhi << 1; gbv_copy8(); }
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
    TMA_REG = 0xF0; TAC_REG = 0x04;    /* 4096 Hz / 16 = 256 Hz */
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
