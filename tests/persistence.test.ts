import { describe, it, expect } from "vitest";
import { Bus8086, PAGE_SIZE } from "../src/bus8086.js";
import { CPU8086 } from "../src/cpu8086.js";
import { BiosHLE } from "../src/bios.js";
import { getDosBootImage } from "../src/dos-image.js";

/**
 * Phase B — incremental page persistence.
 *
 * The store below replicates the Durable Object's rule exactly: on persist,
 * each dirty page is stored as a raw copy unless it is all zeros (then its
 * row is deleted); on load, absent pages read back as zeros.
 */
class PageStore {
  ram = new Map<number, Uint8Array>();
  disk = new Map<number, Uint8Array>();
  writes = 0;

  persist(bus: Bus8086): { ram: number[]; disk: number[] } {
    const { ram, disk } = bus.peekDirtyPages();
    for (const page of ram) {
      this.writes++;
      if (bus.ramPageIsZero(page)) this.ram.delete(page);
      else this.ram.set(page, bus.readRamPage(page));
    }
    for (const page of disk) {
      this.writes++;
      const data = bus.readDiskPage(page);
      if (data === null || bus.diskPageIsZero(page)) this.disk.delete(page);
      else this.disk.set(page, data);
    }
    bus.clearDirtyPages(ram, disk);
    return { ram, disk };
  }
}

function runUntilIdle(cpu: CPU8086, bus: Bus8086, bios: BiosHLE, maxSteps = 200_000): string {
  let out = "";
  for (let i = 0; i < maxSteps; i++) {
    if (cpu.halted) break;
    if (cpu.waitingForInput && !bios.hasPendingKeys()) break;
    cpu.step(bus);
  }
  out += bios.drainOutput();
  return out;
}

describe("Phase B page persistence", () => {
  it("tracks dirty pages per write, including page-boundary word writes", () => {
    const bus = new Bus8086();
    expect(bus.hasDirtyPages()).toBe(false);

    bus.writeByte(0x1234, 0xaa);
    let dirty = bus.peekDirtyPages();
    expect(dirty.ram).toEqual([0x1]);
    expect(dirty.disk).toEqual([]);

    // Word write straddling the page boundary at 0x2000 dirties both pages.
    bus.writeWord(0x1fff, 0xbeef);
    dirty = bus.peekDirtyPages();
    expect(dirty.ram).toEqual([0x1, 0x2]);

    bus.clearDirtyPages([0x1], []);
    expect(bus.peekDirtyPages().ram).toEqual([0x2]);
    bus.clearDirtyPages([0x2], []);
    expect(bus.hasDirtyPages()).toBe(false);

    // ROM-area guest writes are dropped and must not dirty the page.
    bus.writeByte(0xf0000, 0x55);
    expect(bus.hasDirtyPages()).toBe(false);
    // Host-side ROM writes do dirty it (they are part of the machine state).
    bus.writeRomByte(0xf0000, 0x55);
    expect(bus.peekDirtyPages().ram).toEqual([0xf0]);
  });

  it("persists only dirty pages and restores a byte-identical machine", () => {    const bus = new Bus8086();
    const cpu = new CPU8086();
    const bios = new BiosHLE();
    cpu.onBiosTrap = (vec, c, b) => bios.handleInterrupt(vec, c, b);
    bus.loadDisk(getDosBootImage());
    bios.boot(cpu, bus);
    runUntilIdle(cpu, bus, bios);

    const store = new PageStore();
    const first = store.persist(bus);
    expect(first.ram.length).toBeGreaterThan(0);
    expect(first.ram.length).toBeLessThan(256); // sparse: not the whole 1 MB
    expect(first.disk.length).toBeGreaterThan(0);
    expect(bus.hasDirtyPages()).toBe(false);

    // An idle machine persists nothing.
    const writesBefore = store.writes;
    const idle = store.persist(bus);
    expect(idle.ram).toEqual([]);
    expect(idle.disk).toEqual([]);
    expect(store.writes).toBe(writesBefore);

    // Run a command, then persist again: only the pages it touched move.
    bios.enqueueAscii("DIR\r");
    runUntilIdle(cpu, bus, bios);
    const second = store.persist(bus);
    expect(second.ram.length).toBeGreaterThan(0);
    expect(second.ram.length).toBeLessThan(first.ram.length);

    // Restore into a fresh bus and compare the full address space + disk.
    const bus2 = new Bus8086();
    bus2.restoreBusMeta(bus.serializeBusMeta());
    bus2.loadPages(new Map(store.ram), new Map(store.disk));
    let firstDiff = -1;
    for (let i = 0; i < bus.ram.length; i++) {
      if (bus2.ram[i] !== bus.ram[i]) { firstDiff = i; break; }
    }
    expect(firstDiff).toBe(-1);
    const disk1 = bus.getDisk()!;
    const disk2 = bus2.getDisk()!;
    expect(disk2.length).toBe(disk1.length);
    let firstDiskDiff = -1;
    for (let i = 0; i < disk1.length; i++) {
      if (disk2[i] !== disk1[i]) { firstDiskDiff = i; break; }
    }
    expect(firstDiskDiff).toBe(-1);
    expect(bus2.hasDirtyPages()).toBe(false);

    // The restored machine keeps executing: CPU/BIOS state round-trip too.
    const cpu2 = new CPU8086();
    const bios2 = new BiosHLE();
    cpu2.onBiosTrap = (vec, c, b) => bios2.handleInterrupt(vec, c, b);
    cpu2.deserializeSnapshot(cpu.serializeSnapshot());
    bios2.deserializeBios(bios.serializeBios());
    bios2.enqueueAscii("VER\r");
    const out = runUntilIdle(cpu2, bus2, bios2);
    expect(out).toContain("MS-DOS Version 1.25");
  }, 30_000);

  it("deletes pages that return to all-zero instead of storing them", () => {
    const bus = new Bus8086();
    const store = new PageStore();

    bus.writeByte(0x4000, 0x7f);
    store.persist(bus);
    expect(store.ram.has(0x4)).toBe(true);

    bus.writeByte(0x4000, 0x00);
    store.persist(bus);
    expect(store.ram.has(0x4)).toBe(false);

    const bus2 = new Bus8086();
    bus2.loadPages(new Map(store.ram), null);
    expect(bus2.readByte(0x4000)).toBe(0);
  });

  it("tracks A: disk writes through writeDiskBytes and INT 13h writes", () => {
    const bus = new Bus8086();
    bus.loadDisk(getDosBootImage());
    bus.clearDirtyPages(bus.peekDirtyPages().ram, bus.peekDirtyPages().disk);
    expect(bus.hasDirtyPages()).toBe(false);

    // FCB-layer write path (dos-fcb writeLba): one 512 B sector at LBA 3.
    bus.writeDiskBytes(3 * 512, new Uint8Array(512).fill(0x41));
    expect(bus.peekDirtyPages().disk).toEqual([0]);

    // A write near the end of the image lands on the last page only.
    const lastByte = bus.getDisk()!.length - 1;
    bus.writeDiskBytes(lastByte, new Uint8Array([0x42]));
    const diskDirty = bus.peekDirtyPages().disk;
    expect(diskDirty).toEqual([0, Math.floor(lastByte / PAGE_SIZE)]);

    // INT 13h write path (drive 0): read a byte into RAM first, then write
    // sector 5 back out; only its disk page is newly dirty.
    bus.clearDirtyPages([], diskDirty);
    const res = bus.writeSectors(0, 0, 0, 5, 1, 0x1000, 0x0000);
    expect(res.ok).toBe(true);
    expect(bus.peekDirtyPages().disk).toEqual([Math.floor((4 * 512) / PAGE_SIZE)]);
  });
});
