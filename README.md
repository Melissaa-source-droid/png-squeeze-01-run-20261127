# png-squeeze — smallest lossless PNG re-encoder

[![make.fun · png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/Melissaa-source-droid/png-squeeze-01-run-20261127/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/Melissaa-source-droid/png-squeeze-01-run-20261127/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)

Entry for [png-squeeze-01-run-20261127](https://make.fun/bounty/png-squeeze-01-run-20261127)
($100 USDC, 50 places): one program that re-encodes a set of eight 1280×720
RGBA screenshots as the smallest possible lossless PNGs.

## How it works

`main.ts` (Node 22, built-ins only, no dependencies) reads each
`/input/<id>/image.png`, decodes the stored PNG, and writes
`/output/<id>/image.png`. Everything is deterministic — fixed candidate
lists, no clock, no randomness — so two runs write identical bytes.

1. **Colour-type reduction.** The image is scanned once: if it holds at most
   256 distinct RGBA colours it becomes a palette image (colour type 3, with
   `tRNS` when any entry is transparent); else grey → type 0, grey+alpha →
   type 4, opaque RGB → type 2, otherwise RGBA → type 6. Transparent pixels
   keep their exact RGB, so decoding is bit-exact.
2. **Palette ordering.** Both orderings are tried: most-frequent-first (small
   indices for common pixels) and value-sorted (neighbouring similar colours
   get neighbouring indices, so filters see small residuals on gradients).
   Value ordering is the big win on grey gradients — it cut one practice
   image from ~193 KB to ~113 KB.
3. **Filter search.** For every representation, five filter strategies are
   tried and the smallest deflated result kept: per-row minimum signed-sum,
   per-row minimum log-cost (zero bytes nearly free, other bytes cost
   ~log₂ of their magnitude — a better model of the deflater's real cost),
   fixed Paeth, fixed Sub, and fixed None. They complement each other:
   minimum-sum wins on flat art, log-cost on gradients and photo-like
   patches, Paeth on rich screenshots, Sub on transparent captures, None on
   long constant runs.
4. **Deflate.** Level 9, default and filtered strategies, smallest kept.
   Only `IHDR`, `PLTE`, `tRNS`, `IDAT`, `IEND` are emitted, bit depth 8,
   no interlace, correct CRCs — exactly what the contest checker reads.

## Measured results (practice set, kit scorer)

| instance | theme | bytes | points (of 1000) |
|----------|-------|------:|-----------------:|
| i001 | flat  |  12,496 | 718 |
| i002 | rich  |  51,852 | 706 |
| i003 | alpha | 106,935 | 673 |
| i004 | grey  | 113,070 | 651 |
| i005 | flat  |  16,552 | 742 |
| i006 | rich  | 178,980 | 689 |
| i007 | alpha |  60,935 | 701 |
| i008 | grey  |  25,465 | 700 |

**Practice score: 697,606 / 1,000,000** (all 8 exact, passed). The house
baseline (fixed-Paeth RGBA, zlib 9) scores ≈ 420,000 on the same set.
One run over the whole set takes ~16 s locally, inside the 60 s wall budget.

## Run locally

```sh
mkdir -p out
MAKEFUN_INPUT_DIR=practice/input MAKEFUN_OUTPUT_DIR=out node main.ts
```

## Licence

MIT — see [LICENSE](LICENSE).
