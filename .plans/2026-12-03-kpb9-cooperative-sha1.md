# Cooperative BeatSaver acquisition and inspection

Parent scope: AeroBeat freeze fix `aerobeat-web-assembly-kpb9`. Isolated vendor SDK. Initial base `4c5d08d71d261e1eff6d8e26dd8bd1785da603ae`; this combined candidate continues `6caf9152a3209bb156931687a0217c08354785b4` under the parent's 2026-12-03 02:00 approval.

## Actual result motivating this slice

The SHA-1-only candidate was not accepted. The real sequential short-pair trace reduced the largest transition frame from 1707.3 to 1096.3 ms, but end-to-ready grew from 31.1413 to 37.5233 seconds. The remaining 1033 ms main task was archive inspection: existing DEFLATE pushes, CRC-32, and source metadata SHA-256. The combined candidate must be judged as a whole, not claimed successful from the earlier SHA-1 result.

## Approved product change

Preserve every ZIP, CRC, hash, schema, provider-version, transport, privacy and source-bundle check. Reuse the existing checkpoint and shared hash owner. No new Worker, RPC, hash SDK, authoring SDK or live-runtime changes.

- Keep the synchronous archive-hash API unchanged. Acquisition/local import still use incremental SHA-1 in 64 KiB pieces.
- Share the approximately 8 ms inspection budget across existing 16 KiB compressed DEFLATE feeds, 64 KiB stored/output copies and CRC updates, and 64 KiB incremental Info/difficulty SHA-256 updates.
- Only browser document hosts use real timer task yields. Node and Worker hosts schedule no work-yield timers.
- Retain one owned snapshot per unique provider-hash input path, while feeding every ordered metadata reference, including duplicates, into SHA-1.
- Snapshot archive and cached-rebuild bytes before any host yield. Add optional abort signals to inspector and cached-rebuild paths and pass service signals through inspection. Typed cancellation never publishes a successful source.
- Keep public source manifests, palette provenance, map identity and defensive readEntry behavior intact.

## Validation

`npm test` includes the expanded existing cooperative regression and all existing SDK gates. Focused checks cover actual host callbacks during multi-feed DEFLATE/CRC work and metadata SHA-256; updates bounded to 64 KiB; exact manifests/entry bytes; no Node work timers; source/cache mutation at the first host yield; one snapshot per unique path without digest-stream deduplication; wrong provider version and corrupted CRC rejection; and cancellation inside inspection/metadata hashing through direct and service APIs. Existing gates cover types, JSDoc, public imports, component/public contract, 24 archive security cases, cached source identity, 11 accepted/53 rejected metadata cases, palette authority, and 45 jump-speed cases.

README describes the change and limitations. Parent owns commits, build, integration with assembly prefetch and real browser proof. Source-only checks are not performance acceptance.

## Limitations and next check

A single synchronous library DEFLATE push, JSON parse, descriptor validation or allocation is not preempted. Timer yielding can add elapsed time; no hard 250 ms guarantee is claimed. Parent must measure the combined product's full overlapping frame interval, predecode interval and end-to-ready time, plus normal visual state and existing identity checks. Read actual residual callers before expanding scope again. No browsers or installs ran in this SDK task; the existing ignored dependency link was reused.
