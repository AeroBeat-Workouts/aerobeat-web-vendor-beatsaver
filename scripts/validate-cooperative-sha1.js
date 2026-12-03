// @ts-check
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { zipSync, unzipSync } from "fflate";
import { computeBeatSaverMapHash, sha1ArchiveHex, sha1ArchiveHexCooperative } from "../src/archive.js";
import { createAeroBeatSaverVendorService, normalizeMap, inspectBeatSaverArchive, rebuildSourceFromEntries } from "../src/index.js";
import { Sha256 } from "@aerobeat/web-hash";
import { createSyntheticBeatSaverZip, createSyntheticMapPayload } from "./fixture-helpers.js";

const sha1 = (bytes) => createHash("sha1").update(bytes).digest("hex");
async function host(browser, run, firstYield = () => {}, eachYield = () => {}) {
  const keys = ["document", "performance", "setTimeout"];
  const saved = keys.map((key) => Object.getOwnPropertyDescriptor(globalThis, key));
  const native = globalThis.setTimeout;
  let now = 0, yields = 0;
  try {
    if (browser) Object.defineProperty(globalThis, "document", { configurable: true, value: {} });
    else Reflect.deleteProperty(globalThis, "document");
    Object.defineProperty(globalThis, "performance", { configurable: true, value: { now: () => (now += 10) } });
    Object.defineProperty(globalThis, "setTimeout", { configurable: true, value: (callback, delay, ...args) => native(() => {
      if (delay === 0) { yields += 1; if (yields === 1) firstYield(); eachYield(yields); }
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
  const reads = [];
  const result = await computeBeatSaverMapHash({ manifest: { infoPath: "info", hashInputPaths: paths }, readEntry: (path) => { reads.push(path); return entries[path]; } });
  assert.deepEqual(reads, ["info", "beatmap", "lightshow"], "retain one owned snapshot per unique path, while hashing each repeated reference");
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
// Exercise the actual inspector with multi-chunk DEFLATE and metadata hashing.
let randomState = 123456789;
const randomByte = () => { randomState ^= randomState << 13; randomState ^= randomState >>> 17; randomState ^= randomState << 5; return randomState & 255; };
const randomText = () => Array.from({ length: 160000 }, () => String.fromCharCode(65 + randomByte() % 26)).join("");
const inspectionEntries = unzipSync(createSyntheticBeatSaverZip(2));
for (const path of [baseline.source.manifest.infoPath, baseline.source.manifest.difficulties[0].path]) {
  const json = JSON.parse(new TextDecoder().decode(inspectionEntries[path]));
  json.cooperativePadding = randomText();
  inspectionEntries[path] = new TextEncoder().encode(JSON.stringify(json));
}
inspectionEntries["padding.bin"] = Uint8Array.from({ length: 256 * 1024 }, randomByte);
const deflated = zipSync(inspectionEntries, { level: 6 });
const inspectionBaseline = await inspectBeatSaverArchive(deflated);
const update = Sha256.prototype.update;
let metadataUpdates = 0;
try {
  Sha256.prototype.update = function (bytes) { assert.ok(bytes.byteLength <= 64 * 1024, "metadata SHA256 updates must be bounded"); metadataUpdates += 1; return update.call(this, bytes); };
  const before = deflated.slice();
  let yieldedDuringMetadata = false;
  await host(true, async (count) => {
    const inspected = await inspectBeatSaverArchive(before);
    assert.deepEqual(inspected.manifest, inspectionBaseline.manifest);
    for (const path of inspected.listEntryPaths()) assert.deepEqual(inspected.readEntry(path), inspectionBaseline.readEntry(path));
    assert.ok(count() > 25, "inflate/copy/CRC work must yield, not just the six metadata hash chunks");
    assert.ok(yieldedDuringMetadata, "metadata hashing must also return to the host");
  }, () => before.fill(0), () => { if (metadataUpdates > 0) yieldedDuringMetadata = true; });
  await host(false, async (count) => { await inspectBeatSaverArchive(deflated); assert.equal(count(), 0, "Node/Worker-style inspector schedules no host timers"); });
  const cached = inspectionBaseline.listEntryPaths().map((path) => ({ path, bytes: inspectionBaseline.readEntry(path) }));
  const rebuiltBaseline = await rebuildSourceFromEntries(cached);
  await host(true, async (count) => {
    const rebuilt = await rebuildSourceFromEntries(cached);
    assert.deepEqual(rebuilt.manifest, rebuiltBaseline.manifest);
    for (const path of rebuilt.listEntryPaths()) assert.deepEqual(rebuilt.readEntry(path), rebuiltBaseline.readEntry(path));
    assert.ok(count() > 0);
  }, () => { for (const entry of cached) entry.bytes.fill(0); cached.length = 0; });
  const inspectAbort = new AbortController();
  await host(true, async () => {
    await assert.rejects(inspectBeatSaverArchive(deflated, { signal: inspectAbort.signal }), { code: "aborted" });
  }, () => {}, (count) => { if (count === 3) inspectAbort.abort(); });
  for (const local of [true, false]) {
    const controller = new AbortController();
    metadataUpdates = 0;
    const hash = await computeBeatSaverMapHash(inspectionBaseline);
    const facade = createAeroBeatSaverVendorService({ fetch: async () => new Response(deflated), maxRetries: 0 });
    await host(true, async () => {
      const operation = local ? facade.importLocalArchive(deflated, { signal: controller.signal }) : facade.acquireVersion(normalizeMap(createSyntheticMapPayload(hash)), undefined, { signal: controller.signal });
      await assert.rejects(operation, { code: "aborted" });
      assert.equal(facade.snapshot().lastErrorCode, "aborted");
    }, () => {}, () => { if (metadataUpdates > 0) controller.abort(); });
  }
  const cachedAbort = new AbortController();
  const facade = createAeroBeatSaverVendorService();
  const freshCache = inspectionBaseline.listEntryPaths().map((path) => ({ path, bytes: inspectionBaseline.readEntry(path) }));
  await host(true, async () => {
    await assert.rejects(facade.rebuildSourceFromEntries(freshCache, { signal: cachedAbort.signal }), { code: "aborted" });
  }, () => cachedAbort.abort());
} finally { Sha256.prototype.update = update; }
const corrupt = zipSync(inspectionEntries, { level: 0 });
const header = new DataView(corrupt.buffer);
corrupt[30 + header.getUint16(26, true) + header.getUint16(28, true)] ^= 1;
await host(true, async () => { await assert.rejects(inspectBeatSaverArchive(corrupt), (error) => error.code === "archive" && /CRC-32/u.test(error.message)); });
console.log("Cooperative acquisition passed: exact SHA1 streams, bounded metadata SHA256, DEFLATE/CRC host yields, zero Node timers, archive/cache mutation isolation, integrity and in-inspector cancellation.");
