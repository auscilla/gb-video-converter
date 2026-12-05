#pragma bank 255
/* GB Studio 4.3.2 sfx_player.c with one addition for gb-video: channel byte 0xFF = "continue in another
 * bank": the next 3 bytes are bank, address lo, address hi; the frame header there is played in the same tick.
 * Also counts played ticks in gbv_atick8 so the video player can follow the sound.
 * This lets a soundtrack longer than one 16 KB bank stream without gaps. Also (buzz fix) while the wave channel is
 * reloaded, the noise channel held at the wave's average level (8, set up by gbvideo.c) fills in. */

#include <gbdk/platform.h>
#include <stdint.h>

#include "sfx_player.h"

volatile uint8_t sfx_play_bank;
const uint8_t * sfx_play_sample;
uint8_t sfx_frame_skip;
volatile uint8_t gbv_atick8;        /* gb-video: +1 per played tick (1/256 s), the clock the picture follows */

uint8_t sfx_play_isr(void) NONBANKED NAKED {
#if defined(__SDCC)
#if defined(NINTENDO)
__asm
.macro copy_reg ?lbl
        sla b
        jr nc, lbl
        ld a, (hl+)
        ldh (c), a
lbl:
        inc c
.endm

        ld hl, #_gbv_atick8         ; gb-video audio clock
        inc (hl)
        ld hl, #_sfx_play_sample
        ld a, (hl+)
        ld e, a
        or (hl)
        ret z                       ; return FALSE
        ld d, (hl)

        ld hl, #_sfx_frame_skip
        xor a
        or (hl)
        jr z, 7$
        dec (hl)
        ret                         ; a != 0 that returns TRUE
7$:
        ld h, d
        ld l, e                     ; HL = current position inside the sample

        ldh a, (__current_bank)     ; save bank and switch
        ld e, a
        ld a, (_sfx_play_bank)
        inc a                       ; SFX_STOP_BANK ?
        ret z                       ; return FALSE
        dec a
        ldh (__current_bank), a
        ld (_rROMB0), a

1$:
        ld d, #0x0f
        ld a, (hl)
        swap a
        and d
        ld (_sfx_frame_skip), a

        ld a, (hl+)
        and d
        ld d, a                     ; d = frame channel count
        jp z, 6$
2$:
        ld a, (hl+)
        ld b, a                     ; a = b = channel no + register mask
        inc a
        jp z, 10$                   ; 0xFF: continue in another bank (gb-video)
        ld a, b

        and #0b00000111
        cp #5
        jr c, 3$
        cp #7
        jr z, 5$                    ; terminator

        ld a, #0x80                 ; gb-video buzz fix: retrigger the held noise channel (level 8, see gbvideo.c)
        ldh (_NR44_REG), a
        ldh a, (_NR51_REG)
        ld c, a
        and #0b10111011             ; wave channel out of the mix while it is reloaded ...
        or #0b10001000              ; ... and the level-8 noise filler in for that gap
        ldh (_NR51_REG), a

        xor a
        ld (_NR30_REG), a

        .irp ofs,0,1,2,3,4,5,6,7,8,9,10,11,12,13,14,15
            ld a, (hl+)
            ldh (__AUD3WAVERAM+ofs), a
        .endm

        ld a, b
        cp #6
        jr nz, 9$                   ; just load waveform, not play

        ld a, #0x80
        ldh (_NR30_REG),a
        ld a, #0xFE                 ; length of wave
        ldh (_NR31_REG),a
        ld a, #0x20                 ; volume
        ldh (_NR32_REG),a
        xor a                       ; low freq bits are zero
        ldh (_NR33_REG),a
        ld a, #0x87                 ; start; length counter OFF (gb-video: a late tick must not let the channel
                                    ; time out and drop to 0 before the retrigger); high freq bits are 111
        ldh (_NR34_REG),a

9$:
        ld a, c
        or #0b10001000              ; wave channel back in (filler still in: the wave channel restarts a few
        ldh (_NR51_REG), a          ; cycles after the trigger write) ...
        and #0b01110111             ; ... then the noise filler out until the next reload gap
        ldh (_NR51_REG), a

        jr 4$
5$:                                 ; terminator
        ld hl, #0
        ld d, l
        jr 0$
3$:
        ld  c, a
        add a
        add a
        add c
        add #_NR10_REG
        ld c, a                     ; c = NR10_REG + (a & 7) * 5

        .rept 5
            copy_reg
        .endm

4$:
        dec d
        jp nz, 2$
6$:
        inc d                       ; return TRUE if still playing
0$:
        ld a, l                     ; save current position
        ld (_sfx_play_sample), a
        ld a, h
        ld (_sfx_play_sample + 1), a

        ld a, e                     ; restore bank
        ldh (__current_bank), a
        ld (_rROMB0), a

        ld a, d                     ; result in a

        ret
10$:
        ld a, (hl+)                 ; new bank
        ld b, a
        ld a, (hl+)                 ; read the new address while the old bank is still mapped
        ld c, a
        ld h, (hl)
        ld l, c
        ld a, b
        ld (_sfx_play_bank), a
        ldh (__current_bank), a
        ld (_rROMB0), a
        jp 1$
__endasm;
#else
__asm
        xor a
        ld l, a
        ret
__endasm;
#endif
#endif
}
