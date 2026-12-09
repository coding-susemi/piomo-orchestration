# stable-500 launcher (captured)

**Current (R27, 2026-11-23):** omo-ai 5.1.81 / senpi 2026.11.19-5. `omo.cmd` sha256 `a39a6cf78f703d82b7e128b10de97ffd621d8eb9c512b5d42294208fe3104cdd`, `omo-memory-selector-entry-r27.mjs` `d5ca3a0c3640a15a99c4552aeeb6377e931580d639f4d0c6816539312d23f380`, overlay `manifest.json` `09ff35c12734f4db7540a595b84eacc63cefe7ad27436f151de312450a082d14` (generation `memory-rollback-5.1.81-r1`). The table below is the older R22 record; the r22/r23/r25 entry copies are kept as history.

Reference copies of the files that select the live omo/senpi pair and the memory
overlay generation. Captured 2026-10-21 (R21), re-captured 2026-10-22 after the R22 cutover. Before the first capture the launcher existed only
in the lane (`docs/current-state.md` listed it as metadata-only).

| Captured here | Live path | sha256 |
| --- | --- | --- |
| `omo.cmd` | `C:/Users/USER/.omo-stable-500/omo.cmd` (wrapper R27) | `a39a6cf78f703d82b7e128b10de97ffd621d8eb9c512b5d42294208fe3104cdd` |
| `omo-memory-selector-entry-r27.mjs` | `C:/Users/USER/.omo-stable-500/staging/omo-memory-selector-entry-r27.mjs` (reentry) | `d5ca3a0c3640a15a99c4552aeeb6377e931580d639f4d0c6816539312d23f380` |
| `manifest.json` | `C:/Users/USER/.omo-stable-500/staging/memory-rollback-5.1.81-r1/manifest.json` | `09ff35c12734f4db7540a595b84eacc63cefe7ad27436f151de312450a082d14` |

The generation's `gate.mjs` is captured as `../memory-overlay/build/src/gate.mjs`.

Pins in these files: omo-ai `5.1.81`, senpi `2026.11.19-5` (`OMO_STABLE_PINNED_*` in
`omo.cmd`, `PINNED_*` in the reentry, `omo`/`senpi` in the manifest).
`check-patches.mjs --only stable-500-launcher` compares the live files with these hashes
and checks that all three pins equal the installed global omo-ai, senpi and overlay
package versions. A global package update that leaves these pins behind shows up as
`pin-consistency` drift.

These are copies for preservation and review. Do not run them from this folder and do not
copy them back over the lane: a launcher change is an installation step that needs its
own approval, a new generation and a launch probe in a new process.
