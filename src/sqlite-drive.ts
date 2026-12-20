import {
  BLOCK_BYTES,
  BLOCK_SECTORS,
  DRIVE_C_GEOMETRY,
  TOTAL_BLOCKS,
  type R2DriveMetrics
} from "./r2-drive.js";

export type StorageBackendKind = "sqlite+r2-base" | "r2-overlay" | "r2-shared";

export interface DriveCMetrics extends R2DriveMetrics {
  storageBackend: StorageBackendKind;
  sqliteReads: number;
  sqliteWrites: number;
  txCommits: number;
}

export interface DriveCBackend {
  setSessionId(sessionId: string): void;
  hasAllSectorsCached(lba: number, count: number): boolean;
  readSectorsSync(lba: number, count: number): Uint8Array | null;
  writeSectorsSync(lba: number, count: number, data: Uint8Array): boolean;
  prefetchSectors(lba: number, count: number): Promise<void>;
  flush(): Promise<{ flushedBlocks: number; generation: number; etag: string | null }>;
  resetDrive(): Promise<void>;
  getMetrics(): DriveCMetrics;
}

export interface SqlStorageLike {
  exec(query: string, ...bindings: unknown[]): { toArray(): Record<string, unknown>[] };
}

export interface SqliteDriveSnapshot {
  sessionId: string;
  generation: number;
  metrics: DriveCMetrics;
}

interface CacheEntry {
  data: Uint8Array;
  dirty: boolean;
}

function createEmptyFat12Image(): Uint8Array {
  const img = new Uint8Array(DRIVE_C_GEOMETRY.totalSectors * DRIVE_C_GEOMETRY.sectorSize);
  img[0] = 0xeb;
  img[1] = 0x3c;
  img[2] = 0x90;
  const dv = new DataView(img.buffer);
  dv.setUint16(11, 512, true);
  img[13] = 1;
  dv.setUint16(14, 1, true);
  img[16] = 2;
  dv.setUint16(17, 224, true);
  dv.setUint16(19, 2880, true);
  img[21] = 0xf8;
  dv.setUint16(22, 9, true);
  dv.setUint16(24, 18, true);
  dv.setUint16(26, 2, true);
  img[510] = 0x55;
  img[511] = 0xaa;
  // FAT1 & FAT2 headers
  img[512] = 0xf8;
  img[513] = 0xff;
  img[514] = 0xff;
  img[10 * 512] = 0xf8;
  img[10 * 512 + 1] = 0xff;
  img[10 * 512 + 2] = 0xff;
  return img;
}

export class SqliteDriveC implements DriveCBackend {
  private sql: SqlStorageLike;
  private txSync: <T>(fn: () => T) => T;
  private baseBucket: R2Bucket | null;
  private sessionId: string;
  private lruCapacity: number;
  private cache = new Map<number, CacheEntry>();

  private generation = 0;
  private cacheHits = 0;
  private cacheMisses = 0;
  private sectorsRead = 0;
  private sectorsWritten = 0;
  private r2Gets = 0;
  private r2LatencyMs = 0;
  private sqliteReads = 0;
  private sqliteWrites = 0;
  private txCommits = 0;

  constructor(
    sql: SqlStorageLike,
    transactionSync: <T>(fn: () => T) => T,
    baseBucket: R2Bucket | null,
    sessionId: string,
    options?: { lruCapacity?: number }
  ) {
    this.sql = sql;
    this.txSync = transactionSync;
    this.baseBucket = baseBucket;
    this.sessionId = sessionId;
    this.lruCapacity = options?.lruCapacity ?? 64;

    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS drive_c_blocks (
        block_idx INTEGER PRIMARY KEY,
        data BLOB NOT NULL
      )
    `);
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS drive_c_meta (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        seeded INTEGER NOT NULL,
        generation INTEGER NOT NULL,
        source TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      )
    `);
  }

  setSessionId(sessionId: string): void {
    this.sessionId = sessionId;
  }

  async ensureSeededFromR2(): Promise<{ seededFromR2: boolean; blocksWritten: number }> {
    const metaRows = this.sql
      .exec("SELECT seeded, generation FROM drive_c_meta WHERE id = 1")
      .toArray() as Array<{ seeded: number; generation: number }>;
    if (metaRows.length > 0 && metaRows[0].seeded === 1) {
      this.generation = metaRows[0].generation;
      return { seededFromR2: false, blocksWritten: 0 };
    }

    let image: Uint8Array | null = null;
    let source = "empty-fat12";
    if (this.baseBucket) {
      const t0 = Date.now();
      this.r2Gets++;
      const obj = await this.baseBucket.get("drive-c/images/c-base.img");
      this.r2LatencyMs += Date.now() - t0;
      if (obj) {
        image = new Uint8Array(await obj.arrayBuffer());
        source = "r2:drive-c/images/c-base.img";
      }
    }
    if (!image) {
      image = createEmptyFat12Image();
    }

    let blocksWritten = 0;
    this.txSync(() => {
      for (let b = 0; b < TOTAL_BLOCKS; b++) {
        const start = b * BLOCK_BYTES;
        const slice = image!.subarray(start, start + BLOCK_BYTES);
        let nonZero = false;
        for (let i = 0; i < slice.length; i++) {
          if (slice[i] !== 0) {
            nonZero = true;
            break;
          }
        }
        if (nonZero) {
          this.sql.exec(
            "INSERT OR REPLACE INTO drive_c_blocks (block_idx, data) VALUES (?, ?)",
            b,
            new Uint8Array(slice)
          );
          blocksWritten++;
        }
      }
      this.sql.exec(
        `INSERT OR REPLACE INTO drive_c_meta (id, seeded, generation, source, updated_at)
         VALUES (1, 1, 1, ?, ?)`,
        source,
        Date.now()
      );
    });

    this.generation = 1;
    this.sqliteWrites += blocksWritten;
    this.txCommits++;
    return { seededFromR2: source.startsWith("r2:"), blocksWritten };
  }

  private touchCache(blockIdx: number): CacheEntry | undefined {
    const entry = this.cache.get(blockIdx);
    if (!entry) return undefined;
    this.cache.delete(blockIdx);
    this.cache.set(blockIdx, entry);
    return entry;
  }

  private insertCache(blockIdx: number, entry: CacheEntry): void {
    if (this.cache.has(blockIdx)) {
      this.cache.delete(blockIdx);
    } else if (this.cache.size >= this.lruCapacity) {
      for (const [k, v] of this.cache.entries()) {
        if (!v.dirty) {
          this.cache.delete(k);
          break;
        }
      }
    }
    this.cache.set(blockIdx, entry);
  }

  private loadBlockSync(blockIdx: number): CacheEntry {
    const cached = this.touchCache(blockIdx);
    if (cached) {
      this.cacheHits++;
      return cached;
    }

    this.cacheMisses++;
    this.sqliteReads++;
    const rows = this.sql
      .exec("SELECT data FROM drive_c_blocks WHERE block_idx = ?", blockIdx)
      .toArray() as Array<{ data: ArrayBuffer | Uint8Array }>;

    const data = new Uint8Array(BLOCK_BYTES);
    if (rows.length > 0 && rows[0].data) {
      const raw = rows[0].data instanceof Uint8Array ? rows[0].data : new Uint8Array(rows[0].data);
      data.set(raw.subarray(0, BLOCK_BYTES));
    }
    const entry: CacheEntry = { data, dirty: false };
    this.insertCache(blockIdx, entry);
    return entry;
  }

  hasAllSectorsCached(lba: number, count: number): boolean {
    return lba >= 0 && count > 0 && lba + count <= DRIVE_C_GEOMETRY.totalSectors;
  }

  readSectorsSync(lba: number, count: number): Uint8Array | null {
    if (!this.hasAllSectorsCached(lba, count)) return null;
    const out = new Uint8Array(count * DRIVE_C_GEOMETRY.sectorSize);
    for (let i = 0; i < count; i++) {
      const curLba = lba + i;
      const bIdx = Math.floor(curLba / BLOCK_SECTORS);
      const secInBlock = curLba % BLOCK_SECTORS;
      const entry = this.loadBlockSync(bIdx);
      const byteOff = secInBlock * DRIVE_C_GEOMETRY.sectorSize;
      out.set(
        entry.data.subarray(byteOff, byteOff + DRIVE_C_GEOMETRY.sectorSize),
        i * DRIVE_C_GEOMETRY.sectorSize
      );
    }
    this.sectorsRead += count;
    return out;
  }

  writeSectorsSync(lba: number, count: number, data: Uint8Array): boolean {
    if (!this.hasAllSectorsCached(lba, count)) return false;
    for (let i = 0; i < count; i++) {
      const curLba = lba + i;
      const bIdx = Math.floor(curLba / BLOCK_SECTORS);
      const secInBlock = curLba % BLOCK_SECTORS;
      const entry = this.loadBlockSync(bIdx);
      const byteOff = secInBlock * DRIVE_C_GEOMETRY.sectorSize;
      const srcOff = i * DRIVE_C_GEOMETRY.sectorSize;
      entry.data.set(data.subarray(srcOff, srcOff + DRIVE_C_GEOMETRY.sectorSize), byteOff);
      entry.dirty = true;
    }
    this.sectorsWritten += count;
    return true;
  }

  async prefetchSectors(_lba: number, _count: number): Promise<void> {
    // Synchronous SQLite reads never require async prefetch
  }

  async flush(): Promise<{ flushedBlocks: number; generation: number; etag: string | null }> {
    const dirtyList: Array<[number, CacheEntry]> = [];
    for (const [idx, entry] of this.cache.entries()) {
      if (entry.dirty) dirtyList.push([idx, entry]);
    }
    if (dirtyList.length === 0) {
      return { flushedBlocks: 0, generation: this.generation, etag: null };
    }

    const nextGen = this.generation + 1;
    this.txSync(() => {
      for (const [idx, entry] of dirtyList) {
        this.sql.exec(
          "INSERT OR REPLACE INTO drive_c_blocks (block_idx, data) VALUES (?, ?)",
          idx,
          new Uint8Array(entry.data)
        );
      }
      this.sql.exec(
        "UPDATE drive_c_meta SET generation = ?, updated_at = ? WHERE id = 1",
        nextGen,
        Date.now()
      );
    });

    for (const [, entry] of dirtyList) {
      entry.dirty = false;
    }
    this.generation = nextGen;
    this.sqliteWrites += dirtyList.length;
    this.txCommits++;

    return { flushedBlocks: dirtyList.length, generation: this.generation, etag: null };
  }

  async resetDrive(): Promise<void> {
    this.txSync(() => {
      this.sql.exec("DELETE FROM drive_c_blocks");
      this.sql.exec("DELETE FROM drive_c_meta");
    });
    this.cache.clear();
    this.generation = 0;
    await this.ensureSeededFromR2();
  }

  getMetrics(): DriveCMetrics {
    let dirtyBlocks = 0;
    for (const entry of this.cache.values()) {
      if (entry.dirty) dirtyBlocks++;
    }
    return {
      storageBackend: "sqlite+r2-base",
      cacheHits: this.cacheHits,
      cacheMisses: this.cacheMisses,
      sectorsRead: this.sectorsRead,
      sectorsWritten: this.sectorsWritten,
      r2Gets: this.r2Gets,
      r2Puts: 0,
      r2LatencyMs: this.r2LatencyMs,
      dirtyBlocks,
      generation: this.generation,
      etagConflicts: 0,
      lastEtag: null,
      sqliteReads: this.sqliteReads,
      sqliteWrites: this.sqliteWrites,
      txCommits: this.txCommits
    };
  }

  serializeState(): SqliteDriveSnapshot {
    return {
      sessionId: this.sessionId,
      generation: this.generation,
      metrics: this.getMetrics()
    };
  }

  deserializeState(snap: SqliteDriveSnapshot): void {
    this.sessionId = snap.sessionId;
    this.generation = snap.generation;
    this.cacheHits = snap.metrics.cacheHits;
    this.cacheMisses = snap.metrics.cacheMisses;
    this.sectorsRead = snap.metrics.sectorsRead;
    this.sectorsWritten = snap.metrics.sectorsWritten;
    this.r2Gets = snap.metrics.r2Gets;
    this.r2LatencyMs = snap.metrics.r2LatencyMs;
    this.sqliteReads = snap.metrics.sqliteReads;
    this.sqliteWrites = snap.metrics.sqliteWrites;
    this.txCommits = snap.metrics.txCommits;
  }
}
