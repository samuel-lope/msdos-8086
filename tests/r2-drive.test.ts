import fs from "node:fs";
import path from "node:path";
import { describe, it, expect } from "vitest";
import { Bus8086 } from "../src/bus8086.js";
import { CPU8086 } from "../src/cpu8086.js";
import { BiosHLE } from "../src/bios.js";
import { getDosBootImage } from "../src/dos-image.js";
import { ETagConflictError, R2DriveC } from "../src/r2-drive.js";
import { normalize83Name, seedDriveCToR2Bucket } from "../scripts/seed-drive-c.js";

interface StoredObj {
  data: Uint8Array;
  etag: string;
}

class MockR2Bucket {
  private store = new Map<string, StoredObj>();
  private seq = 1;

  async get(key: string): Promise<R2ObjectBody | null> {
    const item = this.store.get(key);
    if (!item) return null;
    const copy = new Uint8Array(item.data);
    return {
      key,
      etag: item.etag,
      size: copy.byteLength,
      arrayBuffer: async () => copy.buffer,
      json: async <T>() => JSON.parse(new TextDecoder().decode(copy)) as T,
      text: async () => new TextDecoder().decode(copy)
    } as unknown as R2ObjectBody;
  }

  async put(
    key: string,
    value: ArrayBuffer | ArrayBufferView | string | ReadableStream | Blob | null,
    options?: R2PutOptions
  ): Promise<R2Object | null> {
    const existing = this.store.get(key);
    const cond = options?.onlyIf as R2Conditional | undefined;
    if (cond?.etagMatches !== undefined) {
      if (!existing || existing.etag !== cond.etagMatches) return null;
    }
    if (cond?.etagDoesNotMatch !== undefined) {
      if (existing && (cond.etagDoesNotMatch === "*" || existing.etag === cond.etagDoesNotMatch)) {
        return null;
      }
    }

    let bytes: Uint8Array;
    if (typeof value === "string") {
      bytes = new TextEncoder().encode(value);
    } else if (value instanceof Uint8Array) {
      bytes = new Uint8Array(value);
    } else if (ArrayBuffer.isView(value)) {
      bytes = new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
    } else if (value instanceof ArrayBuffer) {
      bytes = new Uint8Array(value);
    } else {
      bytes = new Uint8Array(0);
    }

    const etag = `etag-${this.seq++}`;
    this.store.set(key, { data: bytes, etag });
    return { key, etag, size: bytes.byteLength } as unknown as R2Object;
  }

  async delete(keys: string | string[]): Promise<void> {
    const list = Array.isArray(keys) ? keys : [keys];
    for (const k of list) this.store.delete(k);
  }

  async list(options?: R2ListOptions): Promise<R2Objects> {
    const prefix = options?.prefix ?? "";
    const objects = [...this.store.entries()]
      .filter(([k]) => k.startsWith(prefix))
      .map(([key, v]) => ({ key, etag: v.etag, size: v.data.byteLength }) as unknown as R2Object);
    return { objects, truncated: false, delimitedPrefixes: [] } as unknown as R2Objects;
  }

  hasKey(key: string): boolean {
    return this.store.has(key);
  }
}

async function runDosWithR2(
  cpu: CPU8086,
  bus: Bus8086,
  bios: BiosHLE,
  driveC: R2DriveC,
  maxSteps = 250_000
): Promise<string> {
  for (let i = 0; i < maxSteps; i++) {
    if (cpu.halted) break;
    if (cpu.waitingForInput && !bios.hasPendingKeys()) break;
    cpu.step(bus);
    if (bios.pendingDiskPrefetch) {
      const req = bios.pendingDiskPrefetch;
      bios.pendingDiskPrefetch = null;
      await driveC.prefetchSectors(req.lba, req.count);
    }
  }
  return bios.drainOutput();
}

describe("R2DriveC & MS-DOS Drive C: Integration", () => {
  it("normalizes 8.3 filenames and seeds v1.25/bin idempotently into R2", async () => {
    expect(normalize83Name("command.com").displayName).toBe("COMMAND.COM");
    expect(normalize83Name("my long script.batch").displayName).toBe("MY_LONG_.BAT");

    const bucket = new MockR2Bucket();
    const helloCom = fs.readFileSync(path.resolve("build/hello.com"));
    const sampleFiles = [
      { name: "HELLO.COM", data: new Uint8Array(helloCom) },
      { name: "README.TXT", data: new TextEncoder().encode("MS-DOS v1.25 R2\r\n") }
    ];

    const first = await seedDriveCToR2Bucket(bucket as unknown as R2Bucket, sampleFiles);
    expect(first.uploadedBlocks).toBeGreaterThan(0);
    expect(first.manifest.geometry.totalSectors).toBe(2880);
    expect(bucket.hasKey("drive-c/manifest.json")).toBe(true);
    expect(bucket.hasKey("drive-c/images/c-base.img")).toBe(true);

    // Second seed with identical files skips all blocks (idempotent)
    const second = await seedDriveCToR2Bucket(bucket as unknown as R2Bucket, sampleFiles);
    expect(second.uploadedBlocks).toBe(0);
    expect(second.skippedBlocks).toBe(first.uploadedBlocks);
  });

  it("tracks LRU cache hits/misses and returns zeroes for missing R2 blocks", async () => {
    const bucket = new MockR2Bucket();
    const drive = new R2DriveC(bucket as unknown as R2Bucket, "lru-test");

    // Missing block returns zeroed 512B sector safely
    const sec = await drive.readSectors(100, 1);
    expect(sec.length).toBe(512);
    expect(sec.every((b) => b === 0)).toBe(true);
    expect(drive.getMetrics().cacheMisses).toBe(1);
    expect(drive.getMetrics().cacheHits).toBe(1);

    // Second read of same block hits LRU cache without R2 GET
    await drive.readSectors(101, 1);
    expect(drive.getMetrics().cacheMisses).toBe(1);
    expect(drive.getMetrics().cacheHits).toBe(2);
  });

  it("boots MS-DOS on Drive C:, runs HELLO.COM, persists WRITE/COPY/DEL across DO restart", async () => {
    const bucket = new MockR2Bucket();
    const helloCom = fs.readFileSync(path.resolve("build/hello.com"));
    await seedDriveCToR2Bucket(bucket as unknown as R2Bucket, [
      { name: "HELLO.COM", data: new Uint8Array(helloCom) },
      { name: "README.TXT", data: new TextEncoder().encode("Drive C: Base File\r\n") }
    ]);

    // Session 1
    const drive1 = new R2DriveC(bucket as unknown as R2Bucket, "sess-persist");
    const bus1 = new Bus8086();
    const cpu1 = new CPU8086();
    const bios1 = new BiosHLE();
    cpu1.onBiosTrap = (v, c, b) => bios1.handleInterrupt(v, c, b);
    bus1.loadDisk(getDosBootImage());
    bus1.attachDriveC(drive1);
    bios1.boot(cpu1, bus1);

    const bootOut = await runDosWithR2(cpu1, bus1, bios1, drive1);
    expect(bootOut).toContain("C:\\>");

    bios1.enqueueAscii("HELLO\r");
    const helloOut = await runDosWithR2(cpu1, bus1, bios1, drive1);
    expect(helloOut).toContain("Hello from HELLO.COM");

    bios1.enqueueAscii("WRITE NOTES.TXT HELLO R2\r");
    await runDosWithR2(cpu1, bus1, bios1, drive1);

    bios1.enqueueAscii("COPY NOTES.TXT COPY.TXT\r");
    await runDosWithR2(cpu1, bus1, bios1, drive1);

    bios1.enqueueAscii("DEL NOTES.TXT\r");
    await runDosWithR2(cpu1, bus1, bios1, drive1);

    const flushed = await drive1.flush();
    expect(flushed.flushedBlocks).toBeGreaterThan(0);
    expect(flushed.generation).toBe(1);

    // Session 2: brand new VM + DO instance reading from same R2 bucket & sessionId
    const drive2 = new R2DriveC(bucket as unknown as R2Bucket, "sess-persist");
    const bus2 = new Bus8086();
    const cpu2 = new CPU8086();
    const bios2 = new BiosHLE();
    cpu2.onBiosTrap = (v, c, b) => bios2.handleInterrupt(v, c, b);
    bus2.loadDisk(getDosBootImage());
    bus2.attachDriveC(drive2);
    bios2.boot(cpu2, bus2);
    await runDosWithR2(cpu2, bus2, bios2, drive2);

    bios2.enqueueAscii("TYPE COPY.TXT\r");
    const typeOut = await runDosWithR2(cpu2, bus2, bios2, drive2);
    expect(typeOut).toContain("HELLO R2");

    bios2.enqueueAscii("TYPE NOTES.TXT\r");
    const deletedOut = await runDosWithR2(cpu2, bus2, bios2, drive2);
    expect(deletedOut).toContain("File not found");

    // Reset Drive C: overlay restores original base files
    await drive2.resetDrive();
    const bus3 = new Bus8086();
    const cpu3 = new CPU8086();
    const bios3 = new BiosHLE();
    cpu3.onBiosTrap = (v, c, b) => bios3.handleInterrupt(v, c, b);
    bus3.loadDisk(getDosBootImage());
    bus3.attachDriveC(drive2);
    bios3.boot(cpu3, bus3);
    await runDosWithR2(cpu3, bus3, bios3, drive2);

    bios3.enqueueAscii("TYPE COPY.TXT\r");
    const afterReset = await runDosWithR2(cpu3, bus3, bios3, drive2);
    expect(afterReset).toContain("File not found");
  });

  it("detects optimistic ETag conflicts on concurrent flushes", async () => {
    const bucket = new MockR2Bucket();
    const d1 = new R2DriveC(bucket as unknown as R2Bucket, "conflict-sess");
    const d2 = new R2DriveC(bucket as unknown as R2Bucket, "conflict-sess");

    await d1.writeSectors(40, 1, new Uint8Array(512).fill(0xaa));
    await d2.writeSectors(40, 1, new Uint8Array(512).fill(0xbb));

    // First writer wins
    await d1.flush();

    // Second writer hits ETag conflict on meta.json / overlay block
    await expect(d2.flush()).rejects.toThrow(ETagConflictError);
    expect(d2.getMetrics().etagConflicts).toBe(1);
  });
});
