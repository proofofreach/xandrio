# Release asset provenance

This inventory covers non-code binary and generated-media assets in the Git
release archive. An entry marked **owner review required** blocks a public
release. Do not infer permission from the fact that an asset is already in Git.

The project owner selected Cadence Amber for Xandrio on 2026-12-27. Codex drew the original vector art for this project. [The icon builder](../scripts/build-icons.mjs) renders the [Cadence source](../public/icon-xandrio-ankh.svg) and a separate 16px Ankh using Playwright Chromium. The icon exports use only these sources under the [project licence](../LICENSE). The README pairs the same mark with outlined Manrope lettering. Neither wordmark embeds or loads a font.

| Asset | SHA-256 / identity | Current evidence | Release status |
| --- | --- | --- | --- |
| `docs/brand/xandrio-on-dark.svg` | `ee52d2ced59e83f074b40c644149b636e713169fe4105c27aa63d197048bb3d9` | Amber symbol and off-white lettering for the dark README | **Project-generated artwork — 2026-12-27** |
| `docs/brand/xandrio-on-light.svg` | `6fd05545baf610124ae4fc58b56ab6398dc038dc61eb1872818d5d70101fd527` | Graphite symbol and lettering for the light README | **Project-generated artwork — 2026-12-27** |
| `public/icon-xandrio-ankh.svg` | `5afdab7bac53f14539806ff96a70e3f11f707cb1e95ad2a490582b9455dfc1dc` | Cadence source used by the app and icon builder | **Project-generated artwork — 2026-12-27** |
| `public/fonts/inter-latin.woff2` | `c940764593d0fe5d596be327ca7558855e018039fb78509aa21921fd3644c3e4` | Byte-for-byte match for the Google Fonts Inter v20 Latin variable WOFF2; exact URL, retrieval date, upstream project, and bundled OFL 1.1 text are recorded in `public/fonts/README.md` and `public/fonts/OFL.txt` | **Approved — verified 2026-07-15** |
| `public/icon.png` | `679c2e6b4ee13237a7d419c1d0e30f69a7cfab13a3559ffacdab73ecd0a0b2df` | 1024px master | **Project-generated artwork — 2026-12-27** |
| `public/icon-192.png` | `b2654140a19ea701ffeb95adc91dd74ccd2236af668373b7c287221c3e845304` | 192px install, shortcut and Calibre toolbar icon | **Project-generated artwork — 2026-12-27** |
| `public/icon-512.png` | `cf478a79c4169d1d0cbf2302ad93b7a3bc589148506b6a2dad6893c50ec9c317` | 512px install icon | **Project-generated artwork — 2026-12-27** |
| `public/icon-maskable-192.png` | `c2cc23bab26711312e50f785b3998a5c25dff68c18d1cd8ae9c992ca9d19507d` | 192px maskable icon | **Project-generated artwork — 2026-12-27** |
| `public/icon-maskable-512.png` | `eef5acb72fdaaae372033c2fc54229d3e892909a3d340973e0da629c1392f161` | 512px maskable icon | **Project-generated artwork — 2026-12-27** |
| `public/icon-xandrio-ankh.png` | `8d2f3959608ff0563f0a639aca771f6862baed39cc31c6efa3d8a4242676d6b4` | Transparent notification icon and badge | **Project-generated artwork — 2026-12-27** |
| `public/apple-touch-icon.png` | `010b3f48086c1be12297e65715a94fa18f49a45fc6bcd69d8ecf1f6b5649e70c` | 180px home screen icon | **Project-generated artwork — 2026-12-27** |
| `public/favicon.ico` | `36b5d51aadd63ab33c4af0380bc3b78c91be57b2429c6c6ec0b255a7297ed050` | Plain Ankh at 16px, Cadence at 32px and 48px | **Project-generated artwork — 2026-12-27** |
| `public/tts-comparison.html`, `public/tts-comparison-moss.html` | Generated HTML containing twelve embedded audio data URIs; current files are about 1.3 MB and 3.1 MB | Introduced by project commit `4798f41`; the project owner confirmed the embedded comparison assets are cleared for public distribution during release review on 2026-07-15. | **Approved by project owner — 2026-07-15** |
| `tts-benchmark-samples/chatterbox-original.wav`, `tts-benchmark-samples/edge-andrew-reference.mp3`, `tts-benchmark-samples/kokoro-af-heart.wav` | Three tracked calibration/reference samples | Introduced by project commit `4798f41`; generated locally by the project's own Chatterbox, Edge, and Kokoro engine paths as calibration fixtures; the project owner reviewed the group and authorized public distribution on 2026-07-23 | **Approved by project owner — 2026-07-23** |
| `public/downloads/Xandrio-Calibre.zip` | `235fff36ec047db20c20f571db3602a956ea186c1b690ff1183cbb26af4e7219` | Reproducible archive of the Calibre plugin source, README, import marker, project `LICENSE` and 192px icon. `test-calibre-plugin-package.js` verifies the icon and repeatable builds. | **Project-generated MIT code and artwork — 2026-12-27** |

Before changing a status to approved, record the creator or upstream URL and
version, applicable licence/terms, who confirmed the rights, and the date. If
an asset cannot be cleared, prepare a removal and Git-history rewrite proposal;
execute it only with project-owner approval because it changes existing clones
and tags.
