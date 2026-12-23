# Release asset provenance

This inventory covers non-code binary and generated-media assets in the Git
release archive. An entry marked **owner review required** blocks a public
release. Do not infer permission from the fact that an asset is already in Git.

| Asset | SHA-256 / identity | Current evidence | Release status |
| --- | --- | --- | --- |
| `public/fonts/inter-latin.woff2` | `c940764593d0fe5d596be327ca7558855e018039fb78509aa21921fd3644c3e4` | Byte-for-byte match for the Google Fonts Inter v20 Latin variable WOFF2; exact URL, retrieval date, upstream project, and bundled OFL 1.1 text are recorded in `public/fonts/README.md` and `public/fonts/OFL.txt` | **Approved — verified 2026-07-15** |
| `public/icon-512.png` | `9ce859593a8ac51b67081a61bf335c826ae8de64654501b09b0247b7fe8593b4` | Same project-owned Xandrio artwork; introduced by project commit `342628e`. The project owner confirmed ownership and authorized public distribution during release review on 2026-07-15. The Umbrel copy was removed with Umbrel packaging on 2026-08-29. | **Approved by project owner — 2026-07-15** |
| `public/icon.png` | `a9209f05156199d9b28da94d0a92a16b7d4d53401f918aa40380bedaf4d31f64` | Project-owned “Alexandrio logo V3”, introduced by project commit `1834e37`; ownership and public-distribution authority confirmed by the project owner on 2026-07-15. | **Approved by project owner — 2026-07-15** |
| `public/icon-xandrio-ankh.png` | `0d8d8266418e6d0ce1e3193e1e6fa874e8c315cb7eba344389df930985c63c2e` | Project-owned Xandrio artwork introduced by project commit `4798f41`; ownership and public-distribution authority confirmed by the project owner on 2026-07-15. | **Approved by project owner — 2026-07-15** |
| `public/icon-192.png` | `1a8acdc695e64eb0ab3aef716f9619253ff15d0661fd8b1c11b54b805daf4a73` | Project-owned Xandrio icon derivative introduced by project commit `4798f41`; ownership and public-distribution authority confirmed by the project owner on 2026-07-15. | **Approved by project owner — 2026-07-15** |
| `public/apple-touch-icon.png` | `dfeb49b3b955096f7aad09fe741d646e124852e1fec61d27b4a4ff72bb2bd6a1` | Project-owned Xandrio icon derivative introduced by project commit `4798f41`; ownership and public-distribution authority confirmed by the project owner on 2026-07-15. | **Approved by project owner — 2026-07-15** |
| `public/tts-comparison.html`, `public/tts-comparison-moss.html` | Generated HTML containing twelve embedded audio data URIs; current files are about 1.3 MB and 3.1 MB | Introduced by project commit `4798f41`; the project owner confirmed the embedded comparison assets are cleared for public distribution during release review on 2026-07-15. | **Approved by project owner — 2026-07-15** |
| `tts-benchmark-samples/chatterbox-original.wav`, `tts-benchmark-samples/edge-andrew-reference.mp3`, `tts-benchmark-samples/kokoro-af-heart.wav` | Three tracked calibration/reference samples | Introduced by project commit `4798f41`; generated locally by the project's own Chatterbox, Edge, and Kokoro engine paths as calibration fixtures; the project owner reviewed the group and authorized public distribution on 2026-07-23 | **Approved by project owner — 2026-07-23** |
| `public/downloads/Xandrio-Calibre.zip` | `da7c233b2917dc1c457d5b53de32f807a59a8c3b2b7801ef120560b46a78e613` | Reproducible archive generated only from the repository's MIT-licensed Calibre plugin source, README, import marker, and bundled project `LICENSE`; fixed ZIP timestamps are verified by `test-calibre-plugin-package.js` | **Project-generated MIT code — 2026-08-16** |

Before changing a status to approved, record the creator or upstream URL and
version, applicable licence/terms, who confirmed the rights, and the date. If
an asset cannot be cleared, prepare a removal and Git-history rewrite proposal;
execute it only with project-owner approval because it changes existing clones
and tags.
