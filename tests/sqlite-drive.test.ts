import { describe, it, expect } from "vitest";
import { SqliteDriveC, type SqlStorageLike } from "../src/sqlite-drive.js";
import { buildFat12DriveCImage } from "../scripts/seed-drive-c.js";

export class MockSqlStorage implements SqlStorageLike {
  blocks = new Map<number, Uint8Array>();
  meta: { seeded: number; generation: number; source: string; updated_at: number } | null = null;

  transactionSync<T>(fn: () => T): T {
    return fn();
  }

  exec<T extends Record<string, unknown>>(
    query: string,
    ...bindings: unknown[]
  ): { toArray(): T[] } {
    const q = query.trim().replace(/\s+/g, " ").toUpperCase();
    if (q.startsWith("CREATE TABLE")) {
      return { toArray: () => [] };
    }
    if (q.startsWith("SELECT SEEDED, GENERATION FROM DRIVE_C_META")) {
      return {
        toArray: () =>
          this.meta ? ([{ seeded: this.meta.seeded, generation: this.meta.generation }] as unknown as T[]) : []
      };
    }
    if (q.startsWith("INSERT OR REPLACE INTO DRIVE_C_BLOCKS")) {
      const idx = bindings[0] as number;
      const raw = bindings[1] as Uint8Array;
      this.blocks.set(idx, new Uint8Array(raw));
      return { toArray: () => [] };
    }
    if (q.startsWith("INSERT OR REPLACE INTO DRIVE_C_META")) {
      this.meta = {
        seeded: 1,
        generation: 1,
        source: bindings[0] as string,
        updated_at: bindings[1] as number
      };
      return { toArray: () => [] };
    }
    if (q.startsWith("SELECT DATA FROM DRIVE_C_BLOCKS")) {
      const idx = bindings[0] as number;
      const b = this.blocks.get(idx);
      return {
        toArray: () => (b ? ([{ data: new Uint8Array(b).buffer }] as unknown as T[]) : [])
      };
    }
    if (q.startsWith("UPDATE DRIVE_C_META SET GENERATION")) {
      if (this.meta) {
        this.meta.generation = bindings[0] as number;
        this.meta.updated_at = bindings[1] as number;
      }
      return { toArray: () => [] };
    }
    if (q.startsWith("DELETE FROM DRIVE_C_BLOCKS")) {
      this.blocks.clear();
      return { toArray: () => [] };
    }
    if (q.startsWith("DELETE FROM DRIVE_C_META")) {
      this.meta = null;
      return { toArray: () => [] };
    }
    throw new Error(`Unsupported mock SQL: ${query}`);
  }
}

class MockBaseR2 {
  getCount = 0;
  private image: Uint8Array;

  constructor(image: Uint8Array) {
    this.image = image;
  }

  async get(key: string): Promise<R2ObjectBody | null> {
    if (key !== "drive-c/images/c-base.img") return null;
    this.getCount++;
    const copy = new Uint8Array(this.image);
    return {
      key,
      etag: "base-1",
      size: copy.byteLength,
      arrayBuffer: async () => copy.buffer
    } as unknown as R2ObjectBody;
  }
}

describe("SqliteDriveC Hybrid Storage (DO SQLite + R2 Base Seed)", () => {
  it("cold-seeds from R2 c-base.img once, serves synchronous reads/writes, and resets cleanly", async () => {
    const { image } = buildFat12DriveCImage([
      { name: "README.TXT", data: new TextEncoder().encode("SQLite Hybrid Drive C\r\n") }
    ]);
    const r2 = new MockBaseR2(image);
    const sql = new MockSqlStorage();

    // 1. Cold start: 1 R2 GET seeds SQLite
    const d1 = new SqliteDriveC(sql, (fn) => sql.transactionSync(fn), r2 as unknown as R2Bucket, "s1");
    const seedRes = await d1.ensureSeededFromR2();
    expect(seedRes.seededFromR2).toBe(true);
    expect(seedRes.blocksWritten).toBeGreaterThan(0);
    expect(r2.getCount).toBe(1);

    // 2. Synchronous sector read & write + atomic flush
    const bootSec = d1.readSectorsSync(0, 1);
    expect(bootSec).not.toBeNull();
    expect(bootSec![510]).toBe(0x55);
    expect(bootSec![511]).toBe(0xaa);

    const payload = new Uint8Array(512).fill(0x5a);
    expect(d1.writeSectorsSync(50, 1, payload)).toBe(true);
    const flushed = await d1.flush();
    expect(flushed.flushedBlocks).toBe(1);
    expect(flushed.generation).toBe(2);
    expect(d1.getMetrics().txCommits).toBe(2); // 1 seed + 1 flush

    // 3. Re-open on same DO SQLite: 0 R2 calls, written sector persists
    const d2 = new SqliteDriveC(sql, (fn) => sql.transactionSync(fn), r2 as unknown as R2Bucket, "s1");
    const seed2 = await d2.ensureSeededFromR2();
    expect(seed2.seededFromR2).toBe(false);
    expect(r2.getCount).toBe(1);

    const readBack = d2.readSectorsSync(50, 1);
    expect(readBack![0]).toBe(0x5a);
    expect(readBack![511]).toBe(0x5a);

    // 4. Reset Drive wipes overlay and re-seeds from R2
    await d2.resetDrive();
    expect(r2.getCount).toBe(2);
    const afterReset = d2.readSectorsSync(50, 1);
    expect(afterReset![0]).toBe(0x00);
  });
});
