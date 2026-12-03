// @ts-check
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { zipSync, unzipSync } from "fflate";
import { computeBeatSaverMapHash, sha1ArchiveHex, sha1ArchiveHexCooperative } from "../src/archive.js";
import { createAeroBeatSaverVendorService, normalizeMap } from "../src/index.js";
import { createSyntheticBeatSaverZip, createSyntheticMapPayload } from "./fixture-helpers.js";

const sha1 = (bytes) => createHash("sha1").update(bytes).digest("hex");
async function host(browser, run, firstYield = () => {}) {
  const keys = ["document", "performance", "setTimeout"];
  const saved = keys.map((key) => Object.getOwnPropertyDescriptor(globalThis, key));
  const native = globalThis.setTimeout;
  let now = 0, yields = 0;
  try {
    if (browser) Object.defineProperty(globalThis, "document", { configurable: true, value: {} });
    else Reflect.deleteProperty(globalThis, "document");
    Object.defineProperty(globalThis, "performance", { configurable: true, value: { now: () => (now += 10) } });
    Object.defineProperty(globalThis, "setTimeout", { configurable: true, value: (callback, delay, ...args) => native(() => {
      if (delay === 0) { yields += 1; if (yields === 1) firstYield(); }
      callback(...args);
    }, delay) });
    await run(() => yields);
  } finally {
    keys.forEach((key, i) => { if (saved[i]) Object.defineProperty(globalThis, key, saved[i]); else Reflect.deleteProperty(globalThis, key); });
  }
}
const backing = new Uint8Array(1024 * 1024 + 19);
for (let i = 0; i < backing.length; i++) backing[i] = i % 251;
const view = backing.subarray(7, backing.length - 4);
const expected = sha1(view);
assert.equal(sha1ArchiveHex(view), expected, "synchronous contract remains unchanged");
for (const browser of [false, true]) await host(browser, async (count) => {
  assert.equal(await sha1ArchiveHexCooperative(view), expected);
  assert.equal(browser ? count() > 0 : count() === 0, true, "only document host executes yield callbacks");
  assert.equal(await sha1ArchiveHexCooperative(new Uint8Array()), sha1(new Uint8Array()));
});

// Exact stream order and repeated v4-style references, snapshotted before first yield.
const info = new Uint8Array(70003).fill(1), beatmap = new Uint8Array(150007).fill(2), lightshow = new Uint8Array(70009).fill(3);
const entries = { info, beatmap, lightshow };
const paths = ["beatmap", "lightshow", "beatmap", "lightshow"];
const mapExpected = createHash("sha1").update(info).update(beatmap).update(lightshow).update(beatmap).update(lightshow).digest("hex");
await host(true, async (count) => {
  const result = await computeBeatSaverMapHash({ manifest: { infoPath: "info", hashInputPaths: paths }, readEntry: (path) => entries[path] });
  assert.equal(result, mapExpected);
  assert.ok(count() > 0);
}, () => { info.fill(8); beatmap.fill(9); lightshow.fill(10); paths.reverse(); });

const archiveEntries = unzipSync(createSyntheticBeatSaverZip(2));
archiveEntries["padding.bin"] = new Uint8Array(512 * 1024).fill(7);
const archive = zipSync(archiveEntries, { level: 0 });
const service = createAeroBeatSaverVendorService({ fetch: async () => new Response(archive), maxRetries: 0 });
const baseline = await service.importLocalArchive(archive);
const localInput = archive.slice();
await host(true, async (count) => {
  const imported = await service.importLocalArchive(localInput);
  assert.equal(imported.archiveSha1, sha1(archive));
  assert.equal(imported.sourceHash, baseline.sourceHash);
  assert.deepEqual(imported.source.manifest, baseline.source.manifest);
  assert.ok(count() > 0);
}, () => localInput.fill(0));
await host(true, async (count) => {
  const map = normalizeMap(createSyntheticMapPayload(baseline.sourceHash));
  const result = await service.acquireVersion(map);
  assert.equal(result.archiveSha1, baseline.archiveSha1);
  assert.equal(result.sourceHash, baseline.sourceHash);
  assert.ok(count() > 0);
  const wrongMap = normalizeMap(createSyntheticMapPayload("0".repeat(40)));
  await assert.rejects(() => service.acquireVersion(wrongMap), { code: "integrity" });
});
for (const local of [true, false]) {
  const controller = new AbortController();
  await host(true, async () => {
    const operation = local ? service.importLocalArchive(archive, { signal: controller.signal }) : service.acquireVersion(normalizeMap(createSyntheticMapPayload(baseline.sourceHash)), undefined, { signal: controller.signal });
    await assert.rejects(operation, { code: "aborted" });
    assert.equal(service.snapshot().lastErrorCode, "aborted");
  }, () => controller.abort());
}
console.log("Cooperative SHA-1 passed: exact subviews/empty/large hashes, real browser host yields, zero Node timers, repeated ordered map inputs, local mutation isolation, acquisition integrity and abort refusal.");
