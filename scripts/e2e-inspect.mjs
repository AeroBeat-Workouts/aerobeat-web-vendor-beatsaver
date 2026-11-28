// Machine-readable intake probe used by aerobeat-e2e-testing.
// Prints one JSON line: either the manifest on success, or {code,message} on failure.
import { readFileSync } from "node:fs";
import { inspectBeatSaverArchive } from "../src/archive.js";

const path = process.argv[2];
try {
  const bytes = new Uint8Array(readFileSync(path));
  const r = await inspectBeatSaverArchive(bytes);
  const m = r.manifest ?? r;
  process.stdout.write(JSON.stringify({
    songName: m.songName,
    audioPath: m.audioPath,
    coverPath: m.coverPath,
    infoPath: m.infoPath,
    bpm: m.bpm,
    difficulties: (m.difficulties ?? []).map((d) => (typeof d === "object" ? (d.difficulty ?? d.key) : d)),
  }));
} catch (e) {
  process.stdout.write(JSON.stringify({ code: e.code ?? "provider_payload", message: e.message ?? String(e) }));
  process.exitCode = 1;
}
