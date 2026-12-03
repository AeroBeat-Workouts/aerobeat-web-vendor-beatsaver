// @ts-check

import { Sha1, Sha256, sha1Hex as sharedSha1Hex } from "@aerobeat/web-hash";
import { Inflate } from "fflate";
import { BeatSaverVendorError } from "./errors.js";
import { finiteNumber, optionalArray, optionalRecord, optionalString, requireRecord } from "./normalize.js";
import { resolveDifficultyNotePalette } from "./note-palette.js";

/** @typedef {Readonly<{maxArchiveBytes: number, maxEntries: number, maxEntryBytes: number, maxExpandedBytes: number, maxCompressionRatio: number, maxInfoBytes: number}>} BeatSaverArchiveLimits */
/** @typedef {Readonly<{path: string, basename: string, extension: string, directory: boolean, compressedBytes: number, expandedBytes: number, compressionMethod: number, infoDat: boolean, audioCandidate: boolean, coverCandidate: boolean, difficultyCandidate: boolean}>} BeatSaverArchiveEntry */
/** @typedef {Readonly<{characteristic: "Standard", difficulty: string, difficultyRank: number, path: string, beatMapFormatMajor: 2 | 3 | 4, beatMapFormat: "v2" | "v3" | "v4", beatMapVersion: string | null, notePalette: import("@aerobeat/web-contracts/note-palette-contracts").AeroSourceNotePalette | null, noteJumpMovementSpeed: number, noteJumpStartBeatOffset: number}>} BeatSaverSourceDifficulty */
/** @typedef {Readonly<{schemaId: "aerobeat.beatsaver-source-manifest.v2", infoFormatMajor: 2 | 4, infoFormat: "v2" | "v4", infoVersion: string | null, infoPath: string, hashInputPaths: readonly string[], songName: string, songSubName: string, songAuthorName: string, levelAuthorName: string, audioPath: string, coverPath: string, bpm: number, previewStartSeconds: number, previewDurationSeconds: number, difficulties: readonly BeatSaverSourceDifficulty[], entries: readonly BeatSaverArchiveEntry[], archiveBytes: number, expandedBytes: number}>} BeatSaverSourceManifest */
// `hashInputPaths` is an ordered provider-hash sequence, not a set. Duplicate
// entries are significant for v4 maps that share one lightshow across difficulties.
/** @typedef {Readonly<{manifest: BeatSaverSourceManifest, listEntryPaths: () => readonly string[], readEntry: (path: string) => Uint8Array}>} BeatSaverSourceBundle */

/** @type {BeatSaverArchiveLimits} */
export const defaultBeatSaverArchiveLimits = Object.freeze({
  maxArchiveBytes: 128 * 1024 * 1024,
  maxEntries: 2048,
  maxEntryBytes: 64 * 1024 * 1024,
  maxExpandedBytes: 512 * 1024 * 1024,
  maxCompressionRatio: 200,
  maxInfoBytes: 2 * 1024 * 1024
});

/** Canonical playable order for exact Standard characteristic entries. */
const standardDifficultyOrder = Object.freeze(["Easy", "Normal", "Hard", "Expert", "ExpertPlus"]);
const standardDifficultyByToken = Object.freeze({ easy: "Easy", normal: "Normal", hard: "Hard", expert: "Expert", expertplus: "ExpertPlus" });

/**
 * Inspect untrusted BeatSaver ZIP bytes and expose provider-neutral source data.
 *
 * @param {Blob | ArrayBuffer | Uint8Array} input Archive input.
 * @param {{limits?: Partial<BeatSaverArchiveLimits>, signal?: AbortSignal}} [options] Limits and cancellation.
 * @returns {Promise<BeatSaverSourceBundle>} Safe source bundle.
 */
export async function inspectBeatSaverArchive(input, options = {}) {
  const limits = normalizeLimits(options.limits);
  const archiveBytes = await readInput(input);
  if (archiveBytes.byteLength > limits.maxArchiveBytes) failArchive("Archive exceeds byte limit", { size: archiveBytes.byteLength, maximum: limits.maxArchiveBytes });
  const checkpoint = createHashCheckpoint(options.signal);
  await checkpoint();
  const centralEntries = parseCentralDirectory(archiveBytes, limits);
  /** @type {Map<string, Uint8Array>} */
  const dataByPath = new Map();
  let actualExpandedTotal = 0;
  for (const entry of centralEntries) {
    if (entry.directory) continue;
    const bytes = await inflateArchiveEntry(archiveBytes, entry, limits, checkpoint);
    actualExpandedTotal += bytes.byteLength;
    if (actualExpandedTotal > limits.maxExpandedBytes) failArchive("Archive exceeds actual expanded byte limit", { size: actualExpandedTotal });
    if (await crc32(bytes, checkpoint) !== entry.crc32) failArchive("ZIP entry CRC-32 does not match central directory", { path: entry.path });
    dataByPath.set(pathKey(entry.path), bytes);
  }
  const infoEntries = centralEntries.filter((entry) => entry.infoDat && !entry.directory);
  if (infoEntries.length !== 1) failArchive("Archive must contain exactly one Info.dat", { candidates: infoEntries.length });
  const infoEntry = /** @type {InternalArchiveEntry} */ (infoEntries[0]);
  if (infoEntry.expandedBytes > limits.maxInfoBytes) failArchive("Info.dat exceeds byte limit", { size: infoEntry.expandedBytes });
  const infoBytes = dataByPath.get(pathKey(infoEntry.path));
  if (infoBytes === undefined) failArchive("Info.dat could not be read");
  const info = parseJson(infoBytes, "Info.dat");
  const manifest = await buildSourceManifest(info, infoBytes, infoEntry.path, centralEntries, dataByPath, archiveBytes.byteLength, false, checkpoint);
  await checkpoint();
  const availablePaths = Object.freeze(centralEntries.filter((entry) => !entry.directory).map((entry) => entry.path));
  return Object.freeze({
    manifest,
    listEntryPaths: () => availablePaths,
    readEntry: (path) => {
      const normalized = pathKey(normalizeEntryPath(path));
      const bytes = dataByPath.get(normalized);
      if (bytes === undefined) throw new BeatSaverVendorError("invalid_request", "Archive entry does not exist", { details: { path } });
      return bytes.slice();
    }
  });
}

/**
 * Hash one bounded byte value through the shared owner's production `auto`
 * backend. The helper snapshots the exact visible view before native hashing.
 *
 * @param {Uint8Array} bytes Bytes.
 * @returns {Promise<string>} Lowercase SHA-1.
 */
export async function sha1Hex(bytes) {
  try {
    return await sharedSha1Hex(bytes);
  } catch (error) {
    throw hashFailure(error);
  }
}

/**
 * Hash one potentially large archive without an additional full-input copy.
 *
 * @param {Uint8Array} bytes Archive bytes.
 * @returns {string} Lowercase SHA-1.
 */
export function sha1ArchiveHex(bytes) {
  try {
    return new Sha1().update(bytes).digestHex();
  } catch (error) {
    throw hashFailure(error);
  }
}

/** Internal asynchronous acquisition path; the synchronous archive API stays unchanged.
 * @param {Uint8Array} bytes Owned archive bytes.
 * @param {{signal?: AbortSignal}} [options]
 */
export async function sha1ArchiveHexCooperative(bytes, options = {}) {
  try {
    const hasher = new Sha1();
    await updateHashChunks(hasher, bytes, createHashCheckpoint(options.signal));
    return hasher.digestHex();
  } catch (error) { if (error instanceof BeatSaverVendorError) throw error; throw hashFailure(error); }
}

/** @param {AbortSignal | undefined} signal */
function createHashCheckpoint(signal) {
  let resumedAt = typeof document === "undefined" ? 0 : performance.now();
  return async () => {
    if (signal?.aborted) throw new BeatSaverVendorError("aborted", "BeatSaver operation was cancelled");
    if (typeof document !== "undefined" && performance.now() - resumedAt >= 8) {
      await new Promise((resolve) => setTimeout(resolve, 0));
      resumedAt = performance.now();
      if (signal?.aborted) throw new BeatSaverVendorError("aborted", "BeatSaver operation was cancelled");
    }
  };
}
/** @param {Sha1 | Sha256} hasher @param {Uint8Array} bytes @param {() => Promise<void>} checkpoint */
async function updateHashChunks(hasher, bytes, checkpoint) {
  for (let offset = 0; offset < bytes.byteLength; offset += 64 * 1024) {
    hasher.update(bytes.subarray(offset, offset + 64 * 1024));
    await checkpoint();
  }
  await checkpoint();
}

/**
 * Compute the BeatSaver/SongCore map hash. The stream starts with the raw
 * downloaded Info.dat bytes. For v4 it then contains audioDataFilename bytes,
 * followed by each difficulty's beatmap and lightshow bytes in metadata order,
 * including repeated shared references. Legacy v2/v3 sequencing is unchanged.
 *
 * @param {BeatSaverSourceBundle} source Safe source bundle.
 * @param {{signal?: AbortSignal}} [options]
 * @returns {Promise<string>} Lowercase provider map hash.
 */
export async function computeBeatSaverMapHash(source, options = {}) {
  try {
    const hasher = new Sha1();
    // Snapshot the entire ordered stream before the first host gap. In particular,
    // v4 shared lightshow references remain repeated, never deduplicated.
    const paths = [source.manifest.infoPath, ...source.manifest.hashInputPaths];
    /** @type {Map<string, Uint8Array>} */
    const owned = new Map();
    const inputs = paths.map((path) => {
      let bytes = owned.get(path);
      if (bytes === undefined) { bytes = source.readEntry(path).slice(); owned.set(path, bytes); }
      return bytes;
    });
    const checkpoint = createHashCheckpoint(options.signal);
    for (const bytes of inputs) await updateHashChunks(hasher, bytes, checkpoint);
    return hasher.digestHex();
  } catch (error) {
    if (error instanceof BeatSaverVendorError) throw error;
    throw hashFailure(error);
  }
}

/** @param {unknown} cause @returns {BeatSaverVendorError} */
function hashFailure(cause) {
  return new BeatSaverVendorError("integrity", "BeatSaver integrity verification failed", { cause });
}

/** @typedef {BeatSaverArchiveEntry & Readonly<{originalPath: string, flags: number, crc32: number, localHeaderOffset: number, dataOffset: number, dataEnd: number, recordEnd: number}>} InternalArchiveEntry */

/**
 * @param {Uint8Array} bytes ZIP bytes.
 * @param {BeatSaverArchiveLimits} limits Limits.
 * @returns {readonly InternalArchiveEntry[]} Entries.
 */
function parseCentralDirectory(bytes, limits) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const eocdOffset = findEndOfCentralDirectory(view);
  const diskNumber = view.getUint16(eocdOffset + 4, true);
  const centralDisk = view.getUint16(eocdOffset + 6, true);
  const entriesOnDisk = view.getUint16(eocdOffset + 8, true);
  const entryCount = view.getUint16(eocdOffset + 10, true);
  const centralSize = view.getUint32(eocdOffset + 12, true);
  const centralOffset = view.getUint32(eocdOffset + 16, true);
  if (diskNumber !== 0 || centralDisk !== 0 || entriesOnDisk !== entryCount) failArchive("Multi-disk ZIP archives are unsupported");
  if (entryCount === 0xffff || centralOffset === 0xffffffff || centralSize === 0xffffffff) failArchive("ZIP64 archives are unsupported");
  if (entryCount > limits.maxEntries) failArchive("Archive entry count exceeds limit", { count: entryCount, maximum: limits.maxEntries });
  if (centralOffset + centralSize > eocdOffset) failArchive("Central directory range is invalid");
  /** @type {InternalArchiveEntry[]} */
  const entries = [];
  const seen = new Set();
  let expandedTotal = 0;
  let cursor = centralOffset;
  for (let index = 0; index < entryCount; index += 1) {
    if (cursor + 46 > bytes.byteLength || view.getUint32(cursor, true) !== 0x02014b50) failArchive("Central directory entry is malformed", { index });
    const madeBy = view.getUint16(cursor + 4, true);
    const flags = view.getUint16(cursor + 8, true);
    const method = view.getUint16(cursor + 10, true);
    const crc = view.getUint32(cursor + 16, true);
    const compressedBytes = view.getUint32(cursor + 20, true);
    const expandedBytes = view.getUint32(cursor + 24, true);
    const nameLength = view.getUint16(cursor + 28, true);
    const extraLength = view.getUint16(cursor + 30, true);
    const commentLength = view.getUint16(cursor + 32, true);
    const diskStart = view.getUint16(cursor + 34, true);
    const externalAttributes = view.getUint32(cursor + 38, true);
    const localHeaderOffset = view.getUint32(cursor + 42, true);
    const end = cursor + 46 + nameLength + extraLength + commentLength;
    if (end > bytes.byteLength) failArchive("Central directory entry extends beyond archive", { index });
    if ((flags & 0x0001) !== 0 || (flags & 0x0040) !== 0) failArchive("Encrypted ZIP entries are unsupported", { index });
    if (method !== 0 && method !== 8) failArchive("ZIP compression method is unsupported", { index, method });
    if (diskStart !== 0) failArchive("Multi-disk ZIP entries are unsupported", { index });
    if (compressedBytes === 0xffffffff || expandedBytes === 0xffffffff || localHeaderOffset === 0xffffffff) failArchive("ZIP64 entries are unsupported", { index });
    validateExtraFields(bytes.subarray(cursor + 46 + nameLength, cursor + 46 + nameLength + extraLength), index);
    const originalPath = decodeName(bytes.subarray(cursor + 46, cursor + 46 + nameLength));
    const path = normalizeEntryPath(originalPath);
    const directory = path.endsWith("/");
    const unixHost = (madeBy >>> 8) === 3;
    const unixMode = (externalAttributes >>> 16) & 0xffff;
    const unixType = unixMode & 0xf000;
    if (unixHost && unixType === 0xa000) failArchive("Symbolic links are unsupported", { path });
    if (unixHost && unixType !== 0 && unixType !== 0x4000 && unixType !== 0x8000) failArchive("Special ZIP filesystem entries are unsupported", { path });
    if (unixHost && ((directory && unixType === 0x8000) || (!directory && unixType === 0x4000))) failArchive("ZIP directory mode disagrees with its path", { path });
    if (!directory && (externalAttributes & 0x10) !== 0) failArchive("ZIP directory attributes disagree with its path", { path });
    if (!directory) {
      if (expandedBytes > limits.maxEntryBytes) failArchive("ZIP entry exceeds expanded byte limit", { path, size: expandedBytes });
      const ratio = compressedBytes === 0 ? (expandedBytes === 0 ? 1 : Number.POSITIVE_INFINITY) : expandedBytes / compressedBytes;
      if (ratio > limits.maxCompressionRatio) failArchive("ZIP entry exceeds compression-ratio limit", { path, ratio: Math.round(ratio) });
      expandedTotal += expandedBytes;
      if (expandedTotal > limits.maxExpandedBytes) failArchive("Archive exceeds total expanded byte limit", { size: expandedTotal });
    }
    const caseKey = pathKey(path);
    if (seen.has(caseKey)) failArchive("Archive contains duplicate normalized paths", { path });
    seen.add(caseKey);
    const basename = path.endsWith("/") ? "" : path.slice(path.lastIndexOf("/") + 1);
    const extension = basename.includes(".") ? basename.slice(basename.lastIndexOf(".") + 1).toLowerCase() : "";
    const local = validateLocalEntry(bytes, centralOffset, index, {
      originalPath,
      flags,
      method,
      crc,
      compressedBytes,
      expandedBytes,
      localHeaderOffset
    });
    entries.push(Object.freeze({
      originalPath,
      path,
      basename,
      extension,
      directory,
      compressedBytes,
      expandedBytes,
      compressionMethod: method,
      infoDat: basename.toLowerCase() === "info.dat",
      audioCandidate: ["egg", "ogg", "wav", "mp3"].includes(extension),
      coverCandidate: ["png", "jpg", "jpeg", "webp"].includes(extension),
      difficultyCandidate: ["dat", "json"].includes(extension) && basename.toLowerCase() !== "info.dat",
      flags,
      crc32: crc,
      localHeaderOffset,
      dataOffset: local.dataOffset,
      dataEnd: local.dataEnd,
      recordEnd: local.recordEnd
    }));
    cursor = end;
  }
  if (cursor !== centralOffset + centralSize) failArchive("Central directory size does not match entries");
  const ranges = [...entries].sort((left, right) => left.localHeaderOffset - right.localHeaderOffset);
  for (let index = 1; index < ranges.length; index += 1) {
    if ((ranges[index - 1]?.recordEnd ?? 0) > (ranges[index]?.localHeaderOffset ?? 0)) failArchive("ZIP local entry ranges overlap");
  }
  return Object.freeze(entries);
}

/**
 * @param {Record<string, unknown>} info Parsed Info.dat.
 * @param {Uint8Array} infoBytes Exact Info.dat bytes.
 * @param {string} infoPath Info path.
 * @param {readonly InternalArchiveEntry[]} entries Entries.
 * @param {ReadonlyMap<string, Uint8Array>} dataByPath Expanded entry bytes by normalized path.
 * @param {number} archiveBytes Archive bytes.
 * @param {boolean} missingCoverAllowed Whether a cached source may omit cover bytes.
 * @param {() => Promise<void>} checkpoint Shared operation work budget.
 * @returns {Promise<BeatSaverSourceManifest>} Manifest.
 */
async function buildSourceManifest(info, infoBytes, infoPath, entries, dataByPath, archiveBytes, missingCoverAllowed, checkpoint) {
  const infoDeclaration = detectInfoFormat(info);
  const sourceFormatMajor = infoDeclaration.major;
  const infoFormat = /** @type {"v2" | "v4"} */ (`v${sourceFormatMajor}`);
  const infoHasher = new Sha256();
  await updateHashChunks(infoHasher, infoBytes, checkpoint);
  const infoHash = `sha256:${infoHasher.digestHex()}`;
  const song = optionalRecord(info.song);
  const audio = optionalRecord(info.audio);
  const difficultyPayloads = collectDifficultyPayloads(info);
  /** @type {string[]} */
  const hashInputPaths = [];
  if (sourceFormatMajor === 4) {
    const audioDataPath = optionalString(audio.audioDataFilename);
    if (!audioDataPath) throw new BeatSaverVendorError("provider_payload", "v4 Info.dat does not reference audio data");
    hashInputPaths.push(resolveArchivePath(audioDataPath, entries, "audio data hash input"));
    for (const payload of difficultyPayloads) {
      const beatmapPath = optionalString(payload.beatmapDataFilename);
      const lightshowPath = optionalString(payload.lightshowDataFilename);
      for (const candidate of [beatmapPath, lightshowPath]) {
        if (candidate) hashInputPaths.push(resolveArchivePath(candidate, entries, "hash input"));
      }
    }
  } else {
    const seenHashPaths = new Set();
    for (const payload of difficultyPayloads) {
      const beatmapPath = optionalString(payload.beatmapDataFilename) || optionalString(payload.beatmapFilename) || optionalString(payload._beatmapFilename);
      const lightshowPath = optionalString(payload.lightshowDataFilename);
      for (const candidate of [beatmapPath, lightshowPath]) {
        if (!candidate) continue;
        const resolved = resolveArchivePath(candidate, entries, "hash input");
        const key = pathKey(resolved);
        if (!seenHashPaths.has(key)) { hashInputPaths.push(resolved); seenHashPaths.add(key); }
      }
    }
  }
  /** @type {BeatSaverSourceDifficulty[]} */
  const difficulties = [];
  const seenStandardDifficulties = new Set();
  for (const payload of difficultyPayloads) {
    const characteristic = optionalString(payload.characteristic) || optionalString(payload.beatmapCharacteristicName) || optionalString(payload._beatmapCharacteristicName);
    if (characteristic !== "Standard") continue;
    const difficultyValue = optionalString(payload.difficulty) || optionalString(payload._difficulty);
    const path = optionalString(payload.beatmapDataFilename) || optionalString(payload.beatmapFilename) || optionalString(payload._beatmapFilename);
    if (!difficultyValue || !path) throw new BeatSaverVendorError("provider_payload", "Standard difficulty entry is missing difficulty or path");
    const difficulty = canonicalStandardDifficulty(difficultyValue);
    if (seenStandardDifficulties.has(difficulty)) throw new BeatSaverVendorError("provider_payload", `Standard difficulty ${difficulty} is duplicated`);
    seenStandardDifficulties.add(difficulty);
    const resolvedPath = resolveArchivePath(path, entries, "difficulty");
    const difficultyBytes = dataByPath.get(pathKey(resolvedPath));
    if (difficultyBytes === undefined) throw new BeatSaverVendorError("provider_payload", "Referenced difficulty could not be read");
    const difficultyDocument = parseJson(difficultyBytes, "difficulty beatmap");
    const beatmapDeclaration = detectBeatmapFormat(difficultyDocument);
    if (beatmapDeclaration.major === 4 && hasRelativeNjsEvents(difficultyDocument)) {
      throw new BeatSaverVendorError("relative_njs_events_unsupported", "Beat Saber v4.1 relative NJS events are unsupported");
    }
    if ((sourceFormatMajor === 2 && beatmapDeclaration.major === 4) || (sourceFormatMajor === 4 && beatmapDeclaration.major !== 4)) {
      throw new BeatSaverVendorError("unsupported", "Info.dat and referenced difficulty formats are incompatible");
    }
    const difficultyHasher = new Sha256();
    await updateHashChunks(difficultyHasher, difficultyBytes, checkpoint);
    const difficultyHash = `sha256:${difficultyHasher.digestHex()}`;
    const notePalette = resolveDifficultyNotePalette(info, payload, {
      infoFormat,
      infoVersion: infoDeclaration.version,
      infoHash,
      difficultyHash
    });
    difficulties.push(Object.freeze({
      characteristic: "Standard",
      difficulty,
      difficultyRank: Math.trunc(finiteNumber(payload.difficultyRank ?? payload._difficultyRank)),
      path: resolvedPath,
      beatMapFormatMajor: beatmapDeclaration.major,
      beatMapFormat: /** @type {"v2" | "v3" | "v4"} */ (`v${beatmapDeclaration.major}`),
      beatMapVersion: beatmapDeclaration.version,
      notePalette,
      noteJumpMovementSpeed: resolveNoteJumpMovementSpeed(payload, difficulty),
      noteJumpStartBeatOffset: requiredFiniteAlias(payload, "noteJumpStartBeatOffset", "_noteJumpStartBeatOffset", "note jump start beat offset")
    }));
  }
  if (difficulties.length === 0) throw new BeatSaverVendorError("unsupported", "BeatSaver archive has no supported Standard difficulties");
  difficulties.sort((left, right) => standardDifficultyOrder.indexOf(left.difficulty) - standardDifficultyOrder.indexOf(right.difficulty));
  const audioName = optionalString(audio.songFilename) || optionalString(info.songFilename) || optionalString(info._songFilename);
  if (!audioName) throw new BeatSaverVendorError("provider_payload", "Info.dat does not reference song audio");
  const coverName = optionalString(info.coverImageFilename) || optionalString(info._coverImageFilename);
  const audioPath = resolveArchivePath(audioName, entries, "audio");
  // A source rebuilt from cached entries has no cover: the cover is not a conversion input
  // and is never cached, so an absent cover resolves to an empty path instead of failing.
  const coverPath = coverName ? resolveCoverPath(coverName, entries, missingCoverAllowed) : "";
  const publicEntries = entries.map(({ originalPath: _originalPath, flags: _flags, crc32: _crc32, localHeaderOffset: _localHeaderOffset, dataOffset: _dataOffset, dataEnd: _dataEnd, recordEnd: _recordEnd, ...entry }) => Object.freeze(entry));
  const expandedBytes = entries.reduce((sum, entry) => sum + (entry.directory ? 0 : entry.expandedBytes), 0);
  return Object.freeze({
    schemaId: "aerobeat.beatsaver-source-manifest.v2",
    infoFormatMajor: sourceFormatMajor,
    infoFormat,
    infoVersion: infoDeclaration.version,
    infoPath,
    hashInputPaths: Object.freeze(hashInputPaths),
    songName: optionalString(song.title) || optionalString(info.songName) || optionalString(info._songName),
    songSubName: optionalString(song.subTitle) || optionalString(info.songSubName) || optionalString(info._songSubName),
    songAuthorName: optionalString(song.author) || optionalString(info.songAuthorName) || optionalString(info._songAuthorName),
    levelAuthorName: optionalString(info.levelAuthorName) || optionalString(info._levelAuthorName),
    audioPath,
    coverPath,
    bpm: requiredPositiveFiniteCandidates([[audio, "bpm"], [info, "beatsPerMinute"], [info, "_beatsPerMinute"]], "beats per minute"),
    previewStartSeconds: finiteNumber(audio.previewStartTime ?? info.previewStartTime ?? info._previewStartTime),
    previewDurationSeconds: finiteNumber(audio.previewDuration ?? info.previewDuration ?? info._previewDuration),
    difficulties: Object.freeze(difficulties),
    entries: Object.freeze(publicEntries),
    archiveBytes,
    expandedBytes
  });
}

/** @param {Record<string, unknown>} record @param {string} modern @param {string} legacy @param {string} label */
function requiredFiniteAlias(record, modern, legacy, label) {
  for (const key of [modern, legacy]) {
    if (!Object.hasOwn(record, key)) continue;
    const descriptor = Object.getOwnPropertyDescriptor(record, key);
    if (descriptor && "value" in descriptor && descriptor.enumerable && typeof descriptor.value === "number" && Number.isFinite(descriptor.value)) return descriptor.value;
  }
  throw new BeatSaverVendorError("provider_payload", `Standard difficulty ${label} must be present and finite`);
}
/** @param {Record<string, unknown>} record @param {string} difficulty */
function resolveNoteJumpMovementSpeed(record, difficulty) {
  // Info v2 (including v3 beatmaps) and v4 share the difficulty-based auto NJS.
  // See docs/decisions/note-jump-speed-defaults.md for pinned format-reader sources.
  const absent = !Object.hasOwn(record, "noteJumpMovementSpeed") && !Object.hasOwn(record, "_noteJumpMovementSpeed");
  const value = absent ? 0 : requiredFiniteAlias(record, "noteJumpMovementSpeed", "_noteJumpMovementSpeed", "note jump movement speed");
  if (value < 0) throw new BeatSaverVendorError("provider_payload", "Standard difficulty note jump movement speed must be positive");
  return value === 0 ? (difficulty === "ExpertPlus" ? 16 : difficulty === "Expert" ? 12 : 10) : value;
}
/** @param {readonly [Record<string, unknown>, string][]} candidates @param {string} label */
function requiredPositiveFiniteCandidates(candidates, label) { for (const [record, key] of candidates) { if (!Object.hasOwn(record, key)) continue; const descriptor = Object.getOwnPropertyDescriptor(record, key); if (descriptor && "value" in descriptor && descriptor.enumerable && typeof descriptor.value === "number" && Number.isFinite(descriptor.value) && descriptor.value > 0) return descriptor.value; } throw new BeatSaverVendorError("provider_payload", `Info.dat ${label} must be present, finite and positive`); }
/** @param {Record<string, unknown>} beatmap */
function hasRelativeNjsEvents(beatmap) { return ["njsEvents", "njsEventData", "_njsEvents"].some((key) => Object.hasOwn(beatmap, key) && Array.isArray(beatmap[key]) && beatmap[key].length > 0); }

/** @param {Record<string, unknown>} info @returns {readonly Record<string, unknown>[]} */
function collectDifficultyPayloads(info) {
  const direct = optionalArray(info.difficultyBeatmaps).map((entry) => requireRecord(entry, "difficultyBeatmaps[]"));
  if (direct.length > 0) return direct;
  const modernSets=optionalArray(info.difficultyBeatmapSets);
  const sets = modernSets.length>0?modernSets:optionalArray(info._difficultyBeatmapSets);
  /** @type {Record<string, unknown>[]} */
  const results = [];
  for (const setValue of sets) {
    const set = requireRecord(setValue, "difficultyBeatmapSets[]");
    const characteristic = optionalString(set.beatmapCharacteristicName) || optionalString(set._beatmapCharacteristicName);
    const modernDifficulties=optionalArray(set.difficultyBeatmaps);
    for (const difficultyValue of (modernDifficulties.length>0?modernDifficulties:optionalArray(set._difficultyBeatmaps))) {
      const difficulty = { ...requireRecord(difficultyValue, "difficultyBeatmaps[]") };
      if (difficulty.characteristic === undefined && difficulty.beatmapCharacteristicName === undefined && difficulty._beatmapCharacteristicName === undefined) difficulty.characteristic = characteristic;
      results.push(difficulty);
    }
  }
  return results;
}

/**
 * Normalize only the five supported Beat Saber Standard difficulty identities.
 * Separators and a literal plus sign are accepted solely to reject aliases as
 * duplicate canonical identities instead of making archive order meaningful.
 *
 * @param {string} value Raw Standard difficulty label.
 * @returns {string} Canonical difficulty.
 */
function canonicalStandardDifficulty(value) {
  const token = value.toLowerCase().replace(/\+/gu, "plus").replace(/[^a-z]/gu, "");
  const difficulty = standardDifficultyByToken[/** @type {keyof typeof standardDifficultyByToken} */ (token)];
  if (!difficulty) throw new BeatSaverVendorError("unsupported", "Standard difficulty label is unsupported");
  return difficulty;
}

/** @typedef {Readonly<{major: 2 | 4, version: string | null}>} InfoFormatDeclaration */
/** @typedef {Readonly<{major: 2 | 3 | 4, version: string | null}>} BeatmapFormatDeclaration */

/** @param {Record<string, unknown>} info @returns {InfoFormatDeclaration} */
function detectInfoFormat(info) {
  const declared = parseVersionDeclarations(info, new Set([2, 4]));
  if (declared !== null) return /** @type {InfoFormatDeclaration} */ (declared);
  if (Object.hasOwn(info, "_difficultyBeatmapSets") || Object.hasOwn(info, "difficultyBeatmapSets")) return Object.freeze({ major: /** @type {const} */ (2), version: null });
  if (Object.hasOwn(info, "song") || Object.hasOwn(info, "audio") || Object.hasOwn(info, "difficultyBeatmaps")) return Object.freeze({ major: /** @type {const} */ (4), version: null });
  throw new BeatSaverVendorError("unsupported", "Unsupported or missing Beat Saber metadata version");
}

/** @param {Record<string, unknown>} beatmap @returns {BeatmapFormatDeclaration} */
function detectBeatmapFormat(beatmap) {
  const declared = parseVersionDeclarations(beatmap, new Set([2, 3, 4]));
  if (declared !== null) return /** @type {BeatmapFormatDeclaration} */ (declared);
  if (Object.hasOwn(beatmap, "_notes") || Object.hasOwn(beatmap, "_obstacles")) return Object.freeze({ major: /** @type {const} */ (2), version: null });
  if (Object.hasOwn(beatmap, "colorNotesData") || Object.hasOwn(beatmap, "obstaclesData")) return Object.freeze({ major: /** @type {const} */ (4), version: null });
  if (Object.hasOwn(beatmap, "colorNotes") || Object.hasOwn(beatmap, "obstacles")) return Object.freeze({ major: /** @type {const} */ (3), version: null });
  throw new BeatSaverVendorError("unsupported", "Unsupported or missing Beat Saber difficulty version");
}

/**
 * @param {Record<string, unknown>} record
 * @param {ReadonlySet<number>} supportedMajors
 * @returns {Readonly<{major: 2 | 3 | 4, version: string}> | null}
 */
function parseVersionDeclarations(record, supportedMajors) {
  const declarationKeys = ["version", "_version"].filter((key) => Object.hasOwn(record, key));
  if (declarationKeys.length === 0) return null;
  /** @type {Set<2 | 3 | 4>} */
  const majors = new Set();
  /** @type {Map<string, string>} */
  const versions = new Map();
  for (const key of declarationKeys) {
    const declaration = record[key];
    if (typeof declaration !== "string") throw unsupportedVersionDeclaration();
    const match = /^(2|3|4)\.[0-9]+\.[0-9]+$/u.exec(declaration);
    if (!match) throw unsupportedVersionDeclaration();
    const major = /** @type {2 | 3 | 4} */ (Number(match[1]));
    if (!supportedMajors.has(major)) throw unsupportedVersionDeclaration();
    majors.add(major);
    versions.set(key, declaration);
  }
  if (majors.size !== 1) throw unsupportedVersionDeclaration();
  const version = versions.get("version") ?? versions.get("_version");
  if (version === undefined) throw unsupportedVersionDeclaration();
  return Object.freeze({ major: /** @type {2 | 3 | 4} */ ([...majors][0]), version });
}

/** @returns {BeatSaverVendorError} */
function unsupportedVersionDeclaration() {
  return new BeatSaverVendorError("unsupported", "Beat Saber metadata version declaration is unsupported or malformed");
}

/** @param {string} requested @param {readonly InternalArchiveEntry[]} entries @param {string} role @returns {string} */
/**
 * Rebuild the source interface from entry bytes that were cached at import time, so a song
 * imported from a local ZIP can be converted again without the original archive and without
 * any extra storage. The cached bytes are byte-identical to the archive entries, and the map
 * hash is computed over Info.dat plus its hash-input paths, so `computeBeatSaverMapHash` on the
 * rebuilt source returns the same provider version hash as the original import.
 *
 * The cover image is not a conversion input and is never cached, so a missing cover resolves to
 * an empty `coverPath`. `archiveBytes` reports the supplied byte total because no archive exists.
 *
 * @param {readonly Readonly<{path: string, bytes: Uint8Array}>[]} input Cached entries.
 * @param {{signal?: AbortSignal}} [options] Cancellation.
 * @returns {Promise<BeatSaverSourceBundle>} Rebuilt source bundle.
 */
export async function rebuildSourceFromEntries(input, options = {}) {
  if (!Array.isArray(input) || input.length === 0) throw new BeatSaverVendorError("invalid_request", "Cached source entries are required");
  /** @type {Map<string, Uint8Array>} */
  const dataByPath = new Map();
  /** @type {Record<string, unknown>[]} */
  const records = [];
  for (const entry of input) {
    if (entry === null || typeof entry !== "object") throw new BeatSaverVendorError("invalid_request", "Cached source entry must be an object");
    const rawPath = /** @type {{path?: unknown, bytes?: unknown}} */ (entry).path;
    const bytes = /** @type {{bytes?: unknown}} */ (entry).bytes;
    if (typeof rawPath !== "string" || rawPath.length === 0 || rawPath.length > 1024) throw new BeatSaverVendorError("invalid_request", "Cached source entry path is invalid");
    if (!(bytes instanceof Uint8Array) || bytes.byteLength === 0) throw new BeatSaverVendorError("invalid_request", "Cached source entry bytes are invalid");
    const path = normalizeEntryPath(rawPath);
    const key = pathKey(path);
    if (dataByPath.has(key)) throw new BeatSaverVendorError("invalid_request", "Cached source entry paths collide after case and Unicode normalization");
    // New asynchronous manifest work must never retain caller-owned cache views.
    dataByPath.set(key, bytes.slice());
    const basename = path.slice(path.lastIndexOf("/") + 1);
    const extension = basename.includes(".") ? basename.slice(basename.lastIndexOf(".") + 1).toLowerCase() : "";
    // Only the descriptor fields the manifest builder reads are needed; no archive offsets exist.
    records.push(Object.freeze({
      path, basename, extension, directory: false,
      compressedBytes: bytes.byteLength, expandedBytes: bytes.byteLength, compressionMethod: 0,
      infoDat: basename.toLowerCase() === "info.dat",
      audioCandidate: ["egg", "ogg", "wav", "mp3"].includes(extension),
      coverCandidate: ["png", "jpg", "jpeg", "webp"].includes(extension),
      difficultyCandidate: ["dat", "json"].includes(extension) && basename.toLowerCase() !== "info.dat"
    }));
  }
  records.sort((left, right) => pathKey(String(left.path)).localeCompare(pathKey(String(right.path))));
  const entries = /** @type {readonly BeatSaverArchiveEntry[]} */ (/** @type {readonly Record<string, unknown>[]} */ (records).map((record) => /** @type {BeatSaverArchiveEntry} */ (/** @type {unknown} */ (record))));
  const infoEntries = records.filter((entry) => entry.infoDat === true);
  if (infoEntries.length !== 1) throw new BeatSaverVendorError("unsupported", "Cached source must contain exactly one Info.dat", { details: { candidates: infoEntries.length } });
  const infoPath = String(infoEntries[0].path);
  const infoBytes = dataByPath.get(pathKey(infoPath));
  if (infoBytes === undefined) throw new BeatSaverVendorError("invalid_request", "Cached source Info.dat could not be read");
  const info = parseJson(infoBytes, "Info.dat");
  const totalBytes = records.reduce((sum, entry) => sum + Number(entry.expandedBytes), 0);
  const checkpoint = createHashCheckpoint(options.signal);
  const manifest = await buildSourceManifest(info, infoBytes, infoPath, /** @type {readonly InternalArchiveEntry[]} */ (/** @type {unknown} */ (entries)), dataByPath, totalBytes, true, checkpoint);
  await checkpoint();
  const availablePaths = Object.freeze(records.map((entry) => String(entry.path)));
  return Object.freeze({
    manifest,
    listEntryPaths: () => availablePaths,
    readEntry: (path) => {
      const normalized = pathKey(normalizeEntryPath(path));
      const bytes = dataByPath.get(normalized);
      if (bytes === undefined) throw new BeatSaverVendorError("invalid_request", "Cached source entry does not exist", { details: { path } });
      return bytes.slice();
    }
  });
}

/** @param {string} requested @param {readonly BeatSaverArchiveEntry[]} entries @param {boolean} missingCoverAllowed */
function resolveCoverPath(requested, entries, missingCoverAllowed) {
  const normalized = pathKey(normalizeEntryPath(requested));
  const match = entries.find((entry) => !entry.directory && pathKey(entry.path) === normalized);
  if (match === undefined) {
    if (missingCoverAllowed) return "";
    throw new BeatSaverVendorError("provider_payload", "Info.dat cover path is absent from archive", { details: { path: requested } });
  }
  return match.path;
}

function resolveArchivePath(requested, entries, role) {
  const normalized = pathKey(normalizeEntryPath(requested));
  const match = entries.find((entry) => !entry.directory && pathKey(entry.path) === normalized);
  if (match === undefined) throw new BeatSaverVendorError("provider_payload", `Info.dat ${role} path is absent from archive`, { details: { path: requested } });
  return match.path;
}

/** @param {string} value @returns {string} */
export function normalizeEntryPath(value) {
  if (typeof value !== "string" || value.length === 0 || /[\p{Cc}\p{Cf}]/u.test(value)) failArchive("ZIP entry path contains forbidden control characters");
  const path = value.replaceAll("\\", "/").normalize("NFC");
  if (path.startsWith("/") || /^[a-zA-Z]:\//u.test(path)) failArchive("Absolute ZIP entry paths are forbidden", { path });
  const directory = path.endsWith("/");
  const parts = path.split("/").filter((part) => part !== "" && part !== ".");
  if (parts.length === 0 && !directory) failArchive("ZIP entry path is empty");
  if (parts.some((part) => part === "..")) failArchive("Parent ZIP entry paths are forbidden", { path });
  const normalized = parts.join("/") + (directory ? "/" : "");
  if (normalized.length > 1024) failArchive("ZIP entry path exceeds length limit");
  return normalized;
}

/** @param {string} path @returns {string} */
function pathKey(path) { return path.normalize("NFC").toLowerCase(); }

/**
 * @param {Uint8Array} bytes Archive bytes.
 * @param {number} centralOffset Central directory offset.
 * @param {number} index Entry index.
 * @param {Readonly<{originalPath: string, flags: number, method: number, crc: number, compressedBytes: number, expandedBytes: number, localHeaderOffset: number}>} entry Central metadata.
 * @returns {Readonly<{dataOffset: number, dataEnd: number, recordEnd: number}>} Validated local range.
 */
function validateLocalEntry(bytes, centralOffset, index, entry) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const offset = entry.localHeaderOffset;
  if (offset + 30 > centralOffset || view.getUint32(offset, true) !== 0x04034b50) failArchive("ZIP local header is malformed", { index });
  const flags = view.getUint16(offset + 6, true);
  const method = view.getUint16(offset + 8, true);
  const localCrc = view.getUint32(offset + 14, true);
  const localCompressed = view.getUint32(offset + 18, true);
  const localExpanded = view.getUint32(offset + 22, true);
  const nameLength = view.getUint16(offset + 26, true);
  const extraLength = view.getUint16(offset + 28, true);
  const dataOffset = offset + 30 + nameLength + extraLength;
  const dataEnd = dataOffset + entry.compressedBytes;
  if (dataOffset > centralOffset || dataEnd > centralOffset) failArchive("ZIP local entry extends into the central directory", { index });
  if (flags !== entry.flags) failArchive("ZIP local and central flags disagree", { index });
  if (method !== entry.method) failArchive("ZIP local and central compression methods disagree", { index });
  const localName = decodeName(bytes.subarray(offset + 30, offset + 30 + nameLength));
  if (localName !== entry.originalPath) failArchive("ZIP local and central filenames disagree", { index });
  validateExtraFields(bytes.subarray(offset + 30 + nameLength, dataOffset), index);
  const descriptor = (flags & 0x0008) !== 0;
  if (!descriptor) {
    if (localCrc !== entry.crc || localCompressed !== entry.compressedBytes || localExpanded !== entry.expandedBytes) failArchive("ZIP local and central sizes or CRC disagree", { index });
    return Object.freeze({ dataOffset, dataEnd, recordEnd: dataEnd });
  }
  if ((localCrc !== 0 && localCrc !== entry.crc) || (localCompressed !== 0 && localCompressed !== entry.compressedBytes) || (localExpanded !== 0 && localExpanded !== entry.expandedBytes)) failArchive("ZIP descriptor entry has conflicting local metadata", { index });
  const recordEnd = validateDataDescriptor(view, dataEnd, centralOffset, entry, index);
  return Object.freeze({ dataOffset, dataEnd, recordEnd });
}

/**
 * @param {DataView} view Archive view.
 * @param {number} offset Descriptor offset.
 * @param {number} centralOffset Central directory offset.
 * @param {Readonly<{crc: number, compressedBytes: number, expandedBytes: number}>} entry Entry metadata.
 * @param {number} index Entry index.
 * @returns {number} Descriptor end.
 */
function validateDataDescriptor(view, offset, centralOffset, entry, index) {
  if (offset + 12 <= centralOffset && view.getUint32(offset, true) === entry.crc && view.getUint32(offset + 4, true) === entry.compressedBytes && view.getUint32(offset + 8, true) === entry.expandedBytes) return offset + 12;
  if (offset + 16 <= centralOffset && view.getUint32(offset, true) === 0x08074b50 && view.getUint32(offset + 4, true) === entry.crc && view.getUint32(offset + 8, true) === entry.compressedBytes && view.getUint32(offset + 12, true) === entry.expandedBytes) return offset + 16;
  failArchive("ZIP data descriptor disagrees with central directory", { index });
}

/** @param {Uint8Array} extra Extra field bytes. @param {number} index Entry index. @returns {void} */
function validateExtraFields(extra, index) {
  const view = new DataView(extra.buffer, extra.byteOffset, extra.byteLength);
  let cursor = 0;
  while (cursor < extra.byteLength) {
    if (cursor + 4 > extra.byteLength) failArchive("ZIP extra field is malformed", { index });
    const id = view.getUint16(cursor, true);
    const length = view.getUint16(cursor + 2, true);
    cursor += 4;
    if (cursor + length > extra.byteLength) failArchive("ZIP extra field extends beyond its record", { index });
    if (id === 0x0001) failArchive("ZIP64 entries are unsupported", { index });
    cursor += length;
  }
}

/** @param {Uint8Array} archive Archive bytes. @param {InternalArchiveEntry} entry Entry. @param {BeatSaverArchiveLimits} limits Limits. @param {() => Promise<void>} checkpoint @returns {Promise<Uint8Array>} Expanded bytes. */
async function inflateArchiveEntry(archive, entry, limits, checkpoint) {
  const compressed = archive.subarray(entry.dataOffset, entry.dataEnd);
  if (entry.compressionMethod === 0) {
    if (compressed.byteLength !== entry.expandedBytes) failArchive("Stored ZIP entry size differs from central directory", { path: entry.path });
    const bytes = new Uint8Array(compressed.byteLength);
    for (let offset = 0; offset < compressed.byteLength; offset += 64 * 1024) {
      bytes.set(compressed.subarray(offset, offset + 64 * 1024), offset);
      await checkpoint();
    }
    return bytes;
  }
  /** @type {Uint8Array[]} */
  const chunks = [];
  let actualBytes = 0;
  const inflater = new Inflate((chunk) => {
    actualBytes += chunk.byteLength;
    if (actualBytes > entry.expandedBytes || actualBytes > limits.maxEntryBytes) failArchive("DEFLATE output exceeds declared or configured size", { path: entry.path, size: actualBytes });
    chunks.push(Uint8Array.from(chunk));
  });
  try {
    const chunkSize = 16 * 1024;
    if (compressed.byteLength === 0) inflater.push(compressed, true);
    for (let offset = 0; offset < compressed.byteLength; offset += chunkSize) {
      inflater.push(compressed.subarray(offset, Math.min(compressed.byteLength, offset + chunkSize)), offset + chunkSize >= compressed.byteLength);
      await checkpoint();
    }
  } catch (error) {
    if (error instanceof BeatSaverVendorError) throw error;
    throw new BeatSaverVendorError("archive", "ZIP DEFLATE decompression failed", { cause: error, details: { path: entry.path } });
  }
  if (actualBytes !== entry.expandedBytes) failArchive("DEFLATE output size differs from central directory", { path: entry.path, size: actualBytes });
  const bytes = new Uint8Array(actualBytes);
  let position = 0;
  for (const chunk of chunks) {
    for (let offset = 0; offset < chunk.byteLength; offset += 64 * 1024) {
      const part = chunk.subarray(offset, offset + 64 * 1024);
      bytes.set(part, position); position += part.byteLength;
      await checkpoint();
    }
  }
  return bytes;
}

const CRC32_TABLE = (() => { const table = new Uint32Array(256); for (let index = 0; index < 256; index += 1) { let value = index; for (let bit = 0; bit < 8; bit += 1) value = (value & 1) !== 0 ? 0xedb88320 ^ (value >>> 1) : value >>> 1; table[index] = value >>> 0; } return table; })();
/** @param {Uint8Array} bytes Bytes. @param {() => Promise<void>} checkpoint @returns {Promise<number>} Unsigned CRC-32. */
async function crc32(bytes, checkpoint) {
  let value = 0xffffffff;
  for (let offset = 0; offset < bytes.byteLength; offset += 64 * 1024) {
    const end = Math.min(bytes.byteLength, offset + 64 * 1024);
    for (let index = offset; index < end; index += 1) value = (CRC32_TABLE[(value ^ bytes[index]) & 0xff] ?? 0) ^ (value >>> 8);
    await checkpoint();
  }
  return (value ^ 0xffffffff) >>> 0;
}

/** @param {DataView} view @returns {number} */
function findEndOfCentralDirectory(view) {
  const minimum = Math.max(0, view.byteLength - 65_557);
  for (let offset = view.byteLength - 22; offset >= minimum; offset -= 1) {
    if (view.getUint32(offset, true) !== 0x06054b50) continue;
    const commentLength = view.getUint16(offset + 20, true);
    if (offset + 22 + commentLength === view.byteLength) {
      if (offset >= 20 && view.getUint32(offset - 20, true) === 0x07064b50) failArchive("ZIP64 archives are unsupported");
      return offset;
    }
  }
  failArchive("ZIP end-of-central-directory record was not found");
}
/** @param {Uint8Array} bytes @returns {string} */
function decodeName(bytes) { try { return new TextDecoder("utf-8", { fatal: true }).decode(bytes); } catch (error) { throw new BeatSaverVendorError("archive", "ZIP entry name is not valid UTF-8", { cause: error }); } }
/** @param {Uint8Array} bytes @param {string} context @returns {Record<string, unknown>} */
function parseJson(bytes, context) { try { return requireRecord(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)), context); } catch (error) { if (error instanceof BeatSaverVendorError) throw error; throw new BeatSaverVendorError("provider_payload", `${context} is not valid UTF-8 JSON`, { cause: error }); } }
/** @param {Blob | ArrayBuffer | Uint8Array} input @returns {Promise<Uint8Array>} */
async function readInput(input) { if (input instanceof Uint8Array) return input.slice(); if (input instanceof ArrayBuffer) return new Uint8Array(input.slice(0)); if (input instanceof Blob) return new Uint8Array(await input.arrayBuffer()); throw new BeatSaverVendorError("invalid_request", "Archive input must be Blob, ArrayBuffer, or Uint8Array"); }
/** @param {Partial<BeatSaverArchiveLimits> | undefined} override @returns {BeatSaverArchiveLimits} */
function normalizeLimits(override) { const merged = { ...defaultBeatSaverArchiveLimits, ...(override ?? {}) }; for (const [key, value] of Object.entries(merged)) if (!Number.isFinite(value) || value <= 0) throw new BeatSaverVendorError("invalid_request", `Archive limit ${key} must be positive`); return Object.freeze(merged); }
/** @param {string} message @param {Record<string, string | number | boolean>} [details] @returns {never} */
function failArchive(message, details = {}) { throw new BeatSaverVendorError("archive", message, { details }); }
