// Written by scripts/make-char-width.mjs; do not edit.
// How characters join others, their width in columns, whether a variation selector (U+FE0E, U+FE0F)
// changes it, and where they are: gaps and lengths of ranges in base 36. The others are of the kind
// `other`, 1 column wide.
export type CharKind = 'other' | 'prepend' | 'regional' | 'spacing' | 'hangulL' | 'hangulV' | 'hangulT' | 'hangulLV' | 'hangulLVT' | 'zwj' | 'zwnj' | 'extend' | 'linker' | 'loneLinker' | 'consonant' | 'emoji' | 'emojiBase' | 'modifier';

export const CHARACTERS: readonly (readonly [CharKind, 0 | 1 | 2, boolean, string])[] = [
  ['other', 0, false, '0 w 2n x 130 1 3jl 1 1ks 1 2 2 o 7 1d g 3ck 1 wwr 1kw 64f 1 4g 1 27 9 119j 4 43z 8 h405 w 2o 3k 6o 2s0'],
  ['other', 1, true, 'z 1 6 1 5 a'],
  ['emoji', 1, true, '4p 1 4 1 68d 1 c 1 60 1 m 1 2i 6 f 2 al 1 4m 1 t 3 1 2 5 3 5j 1 6f 2 a 1 9 1 1m 2 3 5 9 1 2 1 6 1 7 1 1 2 2 1 3 1 3 2 8 3 5 1 1 1 s 2 2 1 1 2 1 1 i 1 2 1 j 1 1 4 1 1 1 2 3 1 6 1 8 2 m 1 6 1 1 1 1 1 l 1 6 2 2 1 2 2 9 1 5 2 5 1 2 1 1 1 1 1 6 1 3 1 h 2 f 1 2 1 r 2 1o 1 b6 2 cv 3 2hrc 2 c 2 bl 1 2 9 9 1 1y 1 o 2 1 3 2 2 19 2 5 c j 1 1 1 1 1 1z 1 1 1 57 1 23 2 10 2 2 1 2 4 d 1 2 4 n 1 2 1 8 2 9 1 5 3 c 3 8 3 2 1 1 1 4 1 6 1 3 1 6 1 5s 1 1 3 g 6 3 1 6 1 2 1'],
  ['extend', 0, false, 'lc 34 7n 7 7b 19 1 1 1 2 1 2 1 3 1y b 1c l g 1 2t 7 2 6 2 2 1 4 z 1 u r 2j b 1m 9 9 1 o 4 1 9 1 3 1 5 17 3 1n 9 16 o 1 w 1j 1 1 1 4 8 8 7 a 2 t 1 1m 1 4 4 t 2 q 1 2 2 1l 1 4 2 4 2 2 3 3 1 u 2 3 1 b 2 1l 1 4 5 1 2 p 2 m 6 1 1 1m 1 2 1 1 4 e 4 b 2 u 1 1p 1 c 1 1e 1 3 1 1j 1 1 3 5 3 1 3 8 2 b 2 t 1 1m 1 2 1 6 1 5 2 k 2 s 2 1l 2 4 4 t 2 t 1 20 1 7 3 1 1 2i 1 2 7 c 8 2q 1 2 9 b 7 21 2 r 1 1 1 1 1 1j e 1 5 1 2 5 b 1 10 9 1 2u 4 1 6 2 1 2 2 p 2 4 3 g 4 d 1 2 2 6 1 f 1 jj 3 qa 3 t 2 u 2 u 2 1s 2 1 7 8 1 2 9 1 1 9 1 19 3 1 1 39 2 y 1 3a 3 4 2 9 1 6 3 63 2 2 1 1m 1 1 7 3 1 2 8 6 a 2 1 1c 1t f 4 1c 1 1 5 1 1 5 1 14 9 c 2 w 4 2 2 2 2 1k 1 1 2 3 1 1 3 1m 8 2 2 48 3 1 d 1 7 4 1 6 1 3 2 5i 1s k0 x 2da 3 3x 1 2o w fe 4 2z 2 n9w 4 1 a w 2 28 2 7k 1 3 1 4 1 p 2 5 1 47 2 q i d 1 12 8 p b 1a 3 1c 1 2 4 2 2 13 1 1v 6 2 2 2 2 c 1 8 1 1b 1 1f 1 1 3 2 2 5 2 1 1 16 2 6v 1 2 1 4 1 fn4 1 kh g g g r1 1 6a 1 45 5 1ae 3 1 2 5 4 14 3 4q 2 fx 4 1t 5 8t 2 u 5 w g 1y b 1d 4 3f 1 1i f 15 1 2 2 a 3 1d 4 2 2 7 1 1p 3 10 5 1 6 1 1 1q 1 c 2 1g 9 a 4 2 1 2n 3 2 1 1 2 6 1 2 1 4d 1 3 8 l 2 1l 2 3 1 11 7 3 5 1y 6 d 1 3 1 e 2 2d 8 2 3 1 1 n 1 2c 6 1 1 4 2 1 2 6m 4 6 2 1 2 r 2 2d 8 2 1 1 2 2y 1 1 1 2 6 1 1 2t 1 1 1 2 4 1 5 77 9 1 2 74 2 6 1 40 4 2 2 4 1 w a 14 6 2 4 i 6 2 3 1a d 1 1 5j 1 1 3 1 1 5l 7 1 6 1 1 2a m 2 7 1 2 1 2 3e 6 3 1 1 2 1 7 1 1 20 2 3 1 1 1 2g 1 76 2 b 2 1g 5 5 1 p 1 44l 1 6 f 8ug c 3 3 1xc 5 1n 7 t4 1 1r 4 29 1 f5k 2 3mp 1a 2 n dc 2 1q 3 h 8 2 7 u 4 44 3 m 2 1ib 1j 4 1e 8 1 e 1 m 5 1 f 11s 7 1 h 2 7 1 2 1 5 2s 1 4g 7 af 1 1p 4 e4 4 72 2 6r 1 2 1 7 2 5 1 d6 7 31 7 gzbp 2o 3k 6o'],
  ['prepend', 1, false, '16o 6 5z 1 1d 1 ao 2 28 1 vf 1 1f8u 1 f 1 6s 2 el 1 12l 1 1 1 8y 6 jg 1 cb 1'],
  ['spacing', 1, false, '1s3 1 1j 1 2 3 8 4 1 2 1e 2 1n 2 6 2 2 2 1i 1 1m 3 1u 1 1m 3 8 1 1 2 1h 2 1o 1 6 2 2 2 36 1 1 2 3 3 1 3 1g 3 1p 4 1p 2 1m 1 2 1 1 2 1a 1 e 2 1n 2 5 3 1 3 1h 2 24 2 6 7 j 2 1r 1 3j 1 3u 2 1r 1 4x 1 9 2 p 2 18 1 1f5 1 7 8 1 2 9m 4 2 3 4 2 1 6 68 2 1m 1 1 1 l 6 41 1 1l 4 1s 1 u 1 4 2 1r 1 2 3 1 1 1h 8 8 2 4r 1 l 1 rhn 2 2 1 2g 2 1e g 3y 1 1c 1 1c 2 4 2 2 2 33 2 2 2 o 1 4d 1 2 2 5 1 6l 2 1 2 1 2 1 1 jrn 1 1 1 3j 1 19 3 4 2 37 1 o 2 1n 1 1c 3 9 1 e 1 2l 3 3 2 4s 3 v 2 1n 1 1 4 2 2 2 2 l 2 2d 2 f 1 1 2 2v 3 8 2 3 1 2z 2 6 1 1 2 1 1 2 1 6m 2 6 4 2 1 35 3 8 2 1 1 31 1 1 2 32 1 7 1 79 3 9 1 6w 5 1 2 7 1 1 1 3y 3 8 4 4 1 2c 1 t 2 1q 1 5l 1 3 1 1 1 5j 1 e 1 2y 1 7 1 2 1 5x 5 4 2 1 1 9q 2 c 1 1c 2 8 2 d0q 3 2sk 1j'],
  ['consonant', 1, false, '1sl 11 u 8 o 8 l k 1 7 1 1 3 4 y 2 1 1 g 2 4j k 1 7 1 2 1 5 1r 1 r k 1 7 1 2 1 5 y 2 1 1 h 1 4j k 1 g u 3 56 12 jp 17 k 1 g 6 4 4 3 1 3 2 7 3 4 d c 1 1dd 1g h8 1h 52 2 6 x h 8 1i u d 2 b 3 s0b 3 3 10 19 5 2 9 a 5 2p g 1 3 6 1 3 2 2o b 5x r ilh 1 f 4 1 3 1 t 1cd 10 t 1 2 1 fs a 1 1 2 1 1 12 11m 7 2 1 2 8 1 2 1 o 5s 1 a 14 t 1 b 14 3q 1 km 1 7m d 1 y'],
  ['linker', 0, false, '1u5 1 3j 1 73 1 3j 1 73 1 73 1 kr 1 1i0 1 i5 1 96 1 say 1 itk 1 1df 1 ik 1 12l 1 7c 1 29 1 x4 1'],
  ['extend', 1, false, '1xa 1 o 1 9y 1 o 1 2u 1 o 1 6g 1 1 1 4 2 1 2 9 2 2v 1 o 1 3b 1 f 1 1th 1 u 1 sg 1 5 1 1 1 5 1 2u 1 1z 2 rxb 1 h1m 2 3kw 1 38 1 7c 1 e 1 9 1 2o 1 9 1 2 1 1 3 5 1 68 1 c 1 6p 1 7a 1 hl 1 c 1 16r 1 z6r 2 6 6 65 3 c 1 w 2'],
  ['hangulL', 2, false, '3cw 2n u0x t'],
  ['hangulL', 0, false, '3fj 1'],
  ['hangulV', 0, false, '3fk 20 1348 n tjw 1 3 4'],
  ['hangulT', 0, false, '3hk 2g 132j 1d'],
  ['linker', 1, false, '5dw 1 s57 1'],
  ['loneLinker', 1, false, '5px 2 1e0z 1'],
  ['zwnj', 0, false, '6bw 1'],
  ['zwj', 0, false, '6bx 1'],
  ['emoji', 2, true, '6xm 2 5p 4 3 1 2 1 eh 2 l 2 1e c 17 1 j 1 d 1 8 2 h 2 5 2 8 1 5 1 l 1 7 2 1 1 4 1 2 1 7 1 y 1 z 1 1 1 4 3 1 1 1p 3 o 1 e 1 nv 2 1f 1 4 1 yi 1 c 1 gp 1 1 1 2fze 1 e5 1 n 1 k 1 7 1 5x 3 5 1 6 1 2j 1 q 1 j 1 4 3 n 1 p 1 c 1 q 1 c 1 9 1 6 1 18 1 15 1 11 1 c 1 2 1 7 1 3 1 b 1 e 1 4 1 4 3 3 4 9 1 1 3 c 1 4 1 4 2 1o o 4o 1 3a 1 5 1 3 1 2 1 3 1 k 1 4 1 6 2 1 1'],
  ['other', 2, false, '6y1 2 lh 8 2a 6 1ii 2 1w q 1 2h c 5y q 1m 7 c 1 1 2 2e 4 2t 5 17 1 1f 1 16 1 2e 9 1c 1 14 8 1z 1 1 1 mib 3 1j gmx e8 ls a m z 1 j 1 4 45 2o 3j 7 m49 4 e 5 9 5p7 10 y 2n 37 d pe e 1f 5y5 4 1 7 1 2 1 89 9 1 t 3 2 1 e 5 7 b0 6bo 2f 9 n 5yv 1 29 1 f a 1 k 1 2 9 1 4 9 n 6 12s 1 1lx 1eke 2 1eke'],
  ['emojiBase', 1, true, '7j1 1 63 1 i 2 2j0d 2 br 2 q 1'],
  ['emojiBase', 2, true, '7pm 2 2j06 1 1 1 5 1 3b 1 3 4 3 2 r 1'],
  ['extend', 2, false, '9im 2 1r5s 2'],
  ['hangulLVT', 2, false, 'xz4 8mc'],
  ['emoji', 1, false, '2q0c 4 2s c f 2 f 1 f 1 11 a 4v 1j t d 18 4 9 7 2 e 6 4a re 2 h 3 d 3 64 4 c 4 s 4 1k 8 a 6 14 8 u 2 c 4 2 e 9 13 9k 8 e 2 d 3 1z 1 1 3 i 1 d 3 c 5 74 se'],
  ['emoji', 2, false, '2q4v 1 5a 1 2 a 2u 1 1c 5 1 3 l 2 4u d 3 5 1 6 1 4 c 9 1 1t 1 4 1 7 1 d d 7 1 4 3 j 3 1 2 2 5 5 d c 1 3 3 1 3 3 5 8 1 c 1 9 1 6 1 o 1 1 3 2 b 2 1 i j 3 2 3 3 1 3 7 1 1 1 h 1 6 1 5 1 2 1 7 1 3 1 b 1 e 1 4 1 4 3 3 4 9 1 1 3 1 2 9 1 4 1 4 2 16 d 4 2d 1 2e l 1 1g 3 3 1h 7 1 5 1 3 1 2 1 3 1 a 1 9 1 4 1 1 3 2 2 1 1 3 1 5 a 3 2 5 2 4 b 2 7 9 6b c 4 1 7w 2 1 8 8 6 1 9 a 1 4 7 1 1c 1 1p 2 1 2 1 1 h 3 1 d y 34 d 3 1v 3 1 1 1 3 i 1 d 3 1'],
  ['regional', 2, false, '2qcm q'],
  ['emojiBase', 2, false, '2qo5 1 1p 1 3 1 3f 1 6 3 2 2 l 4 1 e 3 1 4 3 1 3 7 1 1 1 o 1 5r 1 q 2 4u 3 3 5 2b 1 g 3 9 1 b 1 fz 1 2 1 8 8 6 1 9 a 2 3 1k 1 1p 2 1 2 1 1 h 3 1 d 6d 3 16 b'],
  ['modifier', 2, false, '2qrf 5'],
];
