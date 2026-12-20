export const DRIVE_C_GEOMETRY = {
  sectorSize: 512,
  sectorsPerTrack: 18,
  heads: 2,
  cylinders: 80,
  totalSectors: 2880
} as const;

export const BLOCK_SECTORS = 8; // 8 * 512 B = 4096 B per R2 block
export const BLOCK_BYTES = BLOCK_SECTORS * DRIVE_C_GEOMETRY.sectorSize; // 4096
export const TOTAL_BLOCKS = DRIVE_C_GEOMETRY.totalSectors / BLOCK_SECTORS; // 360

export interface DriveCManifest {
  version: number;
  source: string;
  createdAt: string;
  geometry: {
    sectorSize: number;
    sectorsPerTrack: number;
    heads: number;
    cylinders: number;
    totalSectors: number;
    blockSizeSectors: number;
    blockSizeBytes: number;
    totalBlocks: number;
  };
  files: Array<{ name: string; size: number; firstCluster: number; sha256: string }>;
  blocks: Record<string, string>;
}

export interface R2DriveMetrics {
  cacheHits: number;
  cacheMisses: number;
  sectorsRead: number;
  sectorsWritten: number;
  r2Gets: number;
  r2Puts: number;
  r2LatencyMs: number;
  dirtyBlocks: number;
  generation: number;
  etagConflicts: number;
  lastEtag: string | null;
}

export interface R2DriveSnapshot {
  sessionId: string;
  mode: "overlay" | "shared";
  generation: number;
  metaEtag: string | null;
  metrics: R2DriveMetrics;
  dirtyOverlayBlocks: Array<{ idx: number; b64: string; etag: string | null }>;
}

export class ETagConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ETagConflictError";
  }
}

interface CacheEntry {
  data: Uint8Array;
  dirty: boolean;
  etag: string | null;
  fromOverlay: boolean;
}

function pad4(n: number): string {
  return String(n).padStart(4, "0");
}

function bytesToBase64(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(bin);
}

function base64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export class R2DriveC {
  private bucket: R2Bucket | null;
  private sessionId: string;
  private mode: "overlay" | "shared";
  private lruCapacity: number;
  private cache = new Map<number, CacheEntry>();

  private generation = 0;
  private metaEtag: string | null = null;
  private cacheHits = 0;
  private cacheMisses = 0;
  private sectorsRead = 0;
  private sectorsWritten = 0;
  private r2Gets = 0;
  private r2Puts = 0;
  private r2LatencyMs = 0;
  private etagConflicts = 0;
  private lastEtag: string | null = null;

  constructor(
    bucket: R2Bucket | null,
    sessionId: string,
    options?: { lruCapacity?: number; mode?: "overlay" | "shared" }
  ) {
    this.bucket = bucket;
    this.sessionId = sessionId;
    this.lruCapacity = options?.lruCapacity ?? 64;
    this.mode = options?.mode ?? "overlay";
  }

  setSessionId(sessionId: string): void {
    this.sessionId = sessionId;
  }

  getSessionId(): string {
    return this.sessionId;
  }

  private baseBlockKey(blockIdx: number): string {
    return `drive-c/sectors/${pad4(blockIdx)}.bin`;
  }

  private targetBlockKey(blockIdx: number): string {
    return this.mode === "overlay"
      ? `drive-c/overlay/${this.sessionId}/sectors/${pad4(blockIdx)}.bin`
      : `drive-c/sectors/${pad4(blockIdx)}.bin`;
  }

  private metaKey(): string {
    return this.mode === "overlay"
      ? `drive-c/overlay/${this.sessionId}/meta.json`
      : `drive-c/committed/meta.json`;
  }

  private touchCache(blockIdx: number): CacheEntry | undefined {
    const entry = this.cache.get(blockIdx);
    if (!entry) return undefined;
    // Move to MRU (end of Map iteration order)
    this.cache.delete(blockIdx);
    this.cache.set(blockIdx, entry);
    return entry;
  }

  private insertCache(blockIdx: number, entry: CacheEntry): void {
    if (this.cache.has(blockIdx)) {
      this.cache.delete(blockIdx);
    } else if (this.cache.size >= this.lruCapacity) {
      // Evict oldest clean block; never evict dirty blocks before flush
      for (const [k, v] of this.cache.entries()) {
        if (!v.dirty) {
          this.cache.delete(k);
          break;
        }
      }
    }
    this.cache.set(blockIdx, entry);
  }

  private blockRange(lba: number, count: number): { startBlock: number; endBlock: number } {
    const startBlock = Math.floor(lba / BLOCK_SECTORS);
    const endBlock = Math.floor((lba + Math.max(1, count) - 1) / BLOCK_SECTORS);
    return { startBlock, endBlock };
  }

  hasAllSectorsCached(lba: number, count: number): boolean {
    if (lba < 0 || count <= 0 || lba + count > DRIVE_C_GEOMETRY.totalSectors) return false;
    const { startBlock, endBlock } = this.blockRange(lba, count);
    for (let b = startBlock; b <= endBlock; b++) {
      if (!this.cache.has(b)) return false;
    }
    return true;
  }

  readSectorsSync(lba: number, count: number): Uint8Array | null {
    if (lba < 0 || count <= 0 || lba + count > DRIVE_C_GEOMETRY.totalSectors) return null;
    if (!this.hasAllSectorsCached(lba, count)) return null;

    const out = new Uint8Array(count * DRIVE_C_GEOMETRY.sectorSize);
    for (let i = 0; i < count; i++) {
      const curLba = lba + i;
      const bIdx = Math.floor(curLba / BLOCK_SECTORS);
      const secInBlock = curLba % BLOCK_SECTORS;
      const entry = this.touchCache(bIdx)!;
      const byteOff = secInBlock * DRIVE_C_GEOMETRY.sectorSize;
      out.set(
        entry.data.subarray(byteOff, byteOff + DRIVE_C_GEOMETRY.sectorSize),
        i * DRIVE_C_GEOMETRY.sectorSize
      );
    }
    this.cacheHits++;
    this.sectorsRead += count;
    return out;
  }

  writeSectorsSync(lba: number, count: number, data: Uint8Array): boolean {
    if (lba < 0 || count <= 0 || lba + count > DRIVE_C_GEOMETRY.totalSectors) return false;
    if (!this.hasAllSectorsCached(lba, count)) return false;

    for (let i = 0; i < count; i++) {
      const curLba = lba + i;
      const bIdx = Math.floor(curLba / BLOCK_SECTORS);
      const secInBlock = curLba % BLOCK_SECTORS;
      const entry = this.touchCache(bIdx)!;
      const byteOff = secInBlock * DRIVE_C_GEOMETRY.sectorSize;
      const srcOff = i * DRIVE_C_GEOMETRY.sectorSize;
      entry.data.set(data.subarray(srcOff, srcOff + DRIVE_C_GEOMETRY.sectorSize), byteOff);
      entry.dirty = true;
    }
    this.sectorsWritten += count;
    return true;
  }

  async prefetchSectors(lba: number, count: number): Promise<void> {
    if (lba < 0 || count <= 0 || lba + count > DRIVE_C_GEOMETRY.totalSectors) return;
    const { startBlock, endBlock } = this.blockRange(lba, count);

    for (let b = startBlock; b <= endBlock; b++) {
      if (this.cache.has(b)) {
        this.touchCache(b);
        continue;
      }

      this.cacheMisses++;
      let data = new Uint8Array(BLOCK_BYTES);
      let etag: string | null = null;
      let fromOverlay = false;

      if (this.bucket) {
        const t0 = Date.now();
        let obj: R2ObjectBody | null = null;

        if (this.mode === "overlay") {
          this.r2Gets++;
          obj = await this.bucket.get(this.targetBlockKey(b));
          if (obj) {
            fromOverlay = true;
          }
        }
        if (!obj) {
          this.r2Gets++;
          obj = await this.bucket.get(this.baseBlockKey(b));
          fromOverlay = false;
        }
        this.r2LatencyMs += Date.now() - t0;

        if (obj) {
          const buf = new Uint8Array(await obj.arrayBuffer());
          data.set(buf.subarray(0, BLOCK_BYTES));
          etag = obj.etag;
          this.lastEtag = obj.etag;
        }
      }

      this.insertCache(b, { data, dirty: false, etag, fromOverlay });
    }
  }

  async readSectors(lba: number, count: number): Promise<Uint8Array> {
    await this.prefetchSectors(lba, count);
    return this.readSectorsSync(lba, count) ?? new Uint8Array(count * DRIVE_C_GEOMETRY.sectorSize);
  }

  async writeSectors(lba: number, count: number, data: Uint8Array): Promise<void> {
    await this.prefetchSectors(lba, count);
    this.writeSectorsSync(lba, count, data);
  }

  async flush(): Promise<{ flushedBlocks: number; generation: number; etag: string | null }> {
    const dirtyList: Array<[number, CacheEntry]> = [];
    for (const [idx, entry] of this.cache.entries()) {
      if (entry.dirty) dirtyList.push([idx, entry]);
    }

    if (dirtyList.length === 0) {
      return { flushedBlocks: 0, generation: this.generation, etag: this.metaEtag };
    }

    if (!this.bucket) {
      for (const [, entry] of dirtyList) entry.dirty = false;
      this.generation++;
      return { flushedBlocks: dirtyList.length, generation: this.generation, etag: this.metaEtag };
    }

    // FAT12 corruption mitigation: flush data blocks (idx >= 5) BEFORE FAT/root/boot (idx 0..4).
    dirtyList.sort((a, b) => {
      const aMeta = a[0] <= 4 ? 1 : 0;
      const bMeta = b[0] <= 4 ? 1 : 0;
      if (aMeta !== bMeta) return aMeta - bMeta;
      return a[0] - b[0];
    });

    const t0 = Date.now();
    for (const [idx, entry] of dirtyList) {
      const key = this.targetBlockKey(idx);
      const putOpts: R2PutOptions = {
        httpMetadata: { contentType: "application/octet-stream" }
      };
      if ((this.mode === "shared" || entry.fromOverlay) && entry.etag !== null) {
        putOpts.onlyIf = { etagMatches: entry.etag };
      }

      this.r2Puts++;
      const res = await this.bucket.put(key, entry.data, putOpts);
      if (!res) {
        this.etagConflicts++;
        this.r2LatencyMs += Date.now() - t0;
        throw new ETagConflictError(`ETag conflict flushing block ${idx} (${key})`);
      }
      entry.etag = res.etag;
      entry.dirty = false;
      entry.fromOverlay = this.mode === "overlay";
      this.lastEtag = res.etag;
    }

    // Commit generation metadata with optimistic ETag lock
    const nextGen = this.generation + 1;
    const metaPayload = JSON.stringify({
      sessionId: this.sessionId,
      mode: this.mode,
      generation: nextGen,
      updatedAt: new Date().toISOString()
    });
    const metaOpts: R2PutOptions = {
      httpMetadata: { contentType: "application/json" },
      onlyIf: this.metaEtag ? { etagMatches: this.metaEtag } : { etagDoesNotMatch: "*" }
    };

    this.r2Puts++;
    const metaRes = await this.bucket.put(this.metaKey(), metaPayload, metaOpts);
    this.r2LatencyMs += Date.now() - t0;

    if (!metaRes) {
      this.etagConflicts++;
      throw new ETagConflictError(`ETag conflict committing metadata (${this.metaKey()})`);
    }

    this.generation = nextGen;
    this.metaEtag = metaRes.etag;
    this.lastEtag = metaRes.etag;

    return { flushedBlocks: dirtyList.length, generation: this.generation, etag: this.metaEtag };
  }

  async resetDrive(): Promise<void> {
    if (this.bucket && this.mode === "overlay") {
      const prefix = `drive-c/overlay/${this.sessionId}/`;
      let cursor: string | undefined;
      do {
        const listed = await this.bucket.list({ prefix, cursor });
        if (listed.objects.length > 0) {
          await this.bucket.delete(listed.objects.map((o) => o.key));
        }
        cursor = listed.truncated ? listed.cursor : undefined;
      } while (cursor);
    }
    this.cache.clear();
    this.generation = 0;
    this.metaEtag = null;
    this.lastEtag = null;
  }

  getMetrics(): R2DriveMetrics & {
    storageBackend: "r2-overlay" | "r2-shared";
    sqliteReads: number;
    sqliteWrites: number;
    txCommits: number;
  } {
    let dirtyBlocks = 0;
    for (const entry of this.cache.values()) {
      if (entry.dirty) dirtyBlocks++;
    }
    return {
      storageBackend: this.mode === "overlay" ? "r2-overlay" : "r2-shared",
      cacheHits: this.cacheHits,
      cacheMisses: this.cacheMisses,
      sectorsRead: this.sectorsRead,
      sectorsWritten: this.sectorsWritten,
      r2Gets: this.r2Gets,
      r2Puts: this.r2Puts,
      r2LatencyMs: this.r2LatencyMs,
      dirtyBlocks,
      generation: this.generation,
      etagConflicts: this.etagConflicts,
      lastEtag: this.lastEtag,
      sqliteReads: 0,
      sqliteWrites: 0,
      txCommits: 0
    };
  }

  serializeState(): R2DriveSnapshot {
    const dirtyOverlayBlocks: Array<{ idx: number; b64: string; etag: string | null }> = [];
    for (const [idx, entry] of this.cache.entries()) {
      if (entry.dirty) {
        dirtyOverlayBlocks.push({
          idx,
          b64: bytesToBase64(entry.data),
          etag: entry.etag
        });
      }
    }
    return {
      sessionId: this.sessionId,
      mode: this.mode,
      generation: this.generation,
      metaEtag: this.metaEtag,
      metrics: this.getMetrics(),
      dirtyOverlayBlocks
    };
  }

  deserializeState(snap: R2DriveSnapshot): void {
    this.sessionId = snap.sessionId;
    this.mode = snap.mode;
    this.generation = snap.generation;
    this.metaEtag = snap.metaEtag;
    this.cacheHits = snap.metrics.cacheHits;
    this.cacheMisses = snap.metrics.cacheMisses;
    this.sectorsRead = snap.metrics.sectorsRead;
    this.sectorsWritten = snap.metrics.sectorsWritten;
    this.r2Gets = snap.metrics.r2Gets;
    this.r2Puts = snap.metrics.r2Puts;
    this.r2LatencyMs = snap.metrics.r2LatencyMs;
    this.etagConflicts = snap.metrics.etagConflicts;
    this.lastEtag = snap.metrics.lastEtag;

    this.cache.clear();
    for (const blk of snap.dirtyOverlayBlocks) {
      this.cache.set(blk.idx, {
        data: base64ToBytes(blk.b64),
        dirty: true,
        etag: blk.etag,
        fromOverlay: this.mode === "overlay"
      });
    }
  }
}
