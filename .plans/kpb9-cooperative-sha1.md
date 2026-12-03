# Cooperative BeatSaver acquisition hashing

Parent scope: AeroBeat freeze fix `aerobeat-web-assembly-kpb9`. Approved isolated vendor SDK slice; base commit `4c5d08d71d261e1eff6d8e26dd8bd1785da603ae`.

## Goal

Remove the observed synchronous archive/map SHA-1 portion of the pre-decode main-thread stall without changing integrity, provider identity, transport, source schema, ZIP checks or privacy. Do not change inflation or CRC until a real residual trace establishes that next scope.

## Implementation

- Keep the synchronous archive-hash API unchanged.
- Use the existing public incremental `Sha1` in 64 KiB pieces for acquisition and local import.
- Browser document hosts yield through an actual timer task after an approximately 8 ms work budget. Node and Worker hosts do not schedule hash-yield timers.
- Preserve exact Info.dat and metadata-ordered hash inputs, including repeated references. Snapshot the ordered map input before the first asynchronous gap. Local archive input is already copied by the existing input conversion before hashing.
- Propagate typed cancellation through hashing and check again before acquisition publication. Never bypass provider-version comparison.

## Source-only validation

Focused `scripts/validate-cooperative-sha1.js` passes exact large/subview/empty digest parity, actual host timer callbacks, zero Node yield timers, duplicate ordered map hashing, first-yield local-input mutation isolation, successful acquisition, wrong selected-version rejection and local/acquisition abort rejection. Existing full `npm test` passes type, JSDoc, import, component and public-contract checks, plus security, cached source, metadata policy, palette and jump-speed matrices. The focused script is now part of `test:unit`.

README describes scheduling and its limits. No hash SDK, inflation, CRC, cache, runtime, browser or live SDK source was changed. Dependency access is a gitignored link to existing SDK node_modules; no installation.

## Handoff and acceptance

Parent owns exact source integration, commits, build and real browser traces. Source-only success is not responsiveness acceptance. Build this SDK into the assembly and compare the exact pre-decode boundary, full frame gap, song readiness and normal visuals. Inflation remains synchronous and may be the next residual; report the measured stack before changing it.
