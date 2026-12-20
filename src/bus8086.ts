import { DRIVE_C_GEOMETRY } from "./r2-drive.js";
import type { DriveCBackend } from "./sqlite-drive.js";

export const RAM_SIZE = 0x100000; // 1 MB (20-bit address space)
export const CONVENTIONAL_END = 0xa0000; // 640 KB
export const VRAM_START = 0xb8000; // CGA text VRAM
export const VRAM_END = 0xc0000;
export const ROM_START = 0xf0000; // BIOS ROM area (read-only to guest)

/** Persistence granularity: RAM and the A: disk image are stored as 4 KB
 *  pages in the Durable Object's SQLite, one BLOB row per non-zero page.
 *  Only pages written since the last persist are rewritten. */
export const PAGE_SIZE = 4096;
export const RAM_PAGES = RAM_SIZE / PAGE_SIZE; // 256

export interface IoPortHandler {
  inByte?(port: number): number;
  outByte?(port: number, val: number): void;
  inWord?(port: number): number;
  outWord?(port: number, val: number): void;
}

export interface DiskGeometry {
  sectorsPerTrack: number;
  heads: number;
  cylinders: number;
  sectorSize: number;
}

export interface DiskTransferResult {
  ok: boolean;
  status: number; // BIOS INT 13h status (0x00 = OK, 0x04 = sector not found, 0x0C = invalid media/drive)
  sectorsTransferred: number;
  needsPrefetch?: { lba: number; count: number };
}

export interface BusSnapshot {
  ramRleBase64: string;
  diskRleBase64: string | null;
  geometry: DiskGeometry;
  portLatches: Record<string, number>;
}

/** The small, non-page part of the bus state (stored as JSON in the DO). */
export interface BusMeta {
  geometry: DiskGeometry;
  portLatches: Record<string, number>;
}

function rleEncode(data: Uint8Array): string {
  const out: number[] = [];
  let i = 0;
  while (i < data.length) {
    let run = 1;
    while (i + run < data.length && data[i + run] === data[i] && run < 130) {
      run++;
    }
    if (run >= 3) {
      out.push(0x80 | (run - 3), data[i]);
      i += run;
    } else {
      const litStart = i;
      let litLen = 0;
      while (i < data.length && litLen < 128) {
        let ahead = 1;
        while (i + ahead < data.length && data[i + ahead] === data[i] && ahead < 3) {
          ahead++;
        }
        if (ahead >= 3 && litLen > 0) break;
        i++;
        litLen++;
      }
      out.push(litLen - 1);
      for (let k = 0; k < litLen; k++) out.push(data[litStart + k]);
    }
  }
  const bytes = new Uint8Array(out);
  let bin = "";
  for (let idx = 0; idx < bytes.length; idx += 0x8000) {
    bin += String.fromCharCode(...bytes.subarray(idx, idx + 0x8000));
  }
  return btoa(bin);
}

function rleDecode(b64: string, expectedLen: number): Uint8Array {
  const binStr = atob(b64);
  const src = new Uint8Array(binStr.length);
  for (let i = 0; i < binStr.length; i++) {
    src[i] = binStr.charCodeAt(i);
  }
  const out = new Uint8Array(expectedLen);
  let sp = 0;
  let dp = 0;
  while (sp < src.length && dp < out.length) {
    const hdr = src[sp++];
    if (hdr & 0x80) {
      const count = (hdr & 0x7f) + 3;
      const val = src[sp++];
      out.fill(val, dp, Math.min(dp + count, out.length));
      dp += count;
    } else {
      const count = hdr + 1;
      out.set(src.subarray(sp, Math.min(sp + count, src.length)), dp);
      sp += count;
      dp += count;
    }
  }
  return out;
}

export class Bus8086 {
  readonly ram = new Uint8Array(RAM_SIZE);
  /** Machine policy: guest writes at/above ROM_START are ignored (BIOS ROM area).
   *  Conformance harnesses disable this to model flat writable RAM. */
  romWriteProtect = true;
  private portHandlers = new Map<number, IoPortHandler>();
  private portLatches = new Map<number, number>();
  private disk: Uint8Array | null = null;
  private driveC: DriveCBackend | null = null;
  /** Dirty-page bitmaps for incremental persistence (1 = written since the
   *  last successful persist). Plain arrays: marking is one indexed store on
   *  the write path, no allocation and no Set overhead per byte. */
  private ramPageDirty = new Uint8Array(RAM_PAGES);
  private diskPageDirty = new Uint8Array(0);
  private geometry: DiskGeometry = {
    sectorsPerTrack: 8,
    heads: 1,
    cylinders: 40,
    sectorSize: 512
  };

  constructor() {
    this.installDefaultPortStubs();
  }

  private installDefaultPortStubs(): void {
    // 8259A PIC (0x20/0x21), 8253 PIT (0x40..0x43), PPI/Keyboard (0x60/0x61/0x64)
    // CGA CRTC (0x3D4/0x3D5), COM1 (0x3F8..0x3FD)
    const latchPorts = [
      0x20, 0x21,
      0x40, 0x41, 0x42, 0x43,
      0x60, 0x61, 0x64,
      0x3d4, 0x3d5,
      0x3f8, 0x3f9, 0x3fa, 0x3fb, 0x3fc, 0x3fd
    ];
    for (const p of latchPorts) {
      this.portLatches.set(p, 0);
    }
    // COM1 LSR (0x3FD): transmitter holding register empty (0x20) + shift empty (0x40)
    this.portLatches.set(0x3fd, 0x60);
    // Virtual IDE/ATA status port (0x1F7): RDY (0x40) + DSC (0x10) when Drive C: attached
    this.portHandlers.set(0x1f7, {
      inByte: () => (this.driveC ? 0x50 : 0x00)
    });
  }

  reset(): void {
    this.ram.fill(0);
    this.ramPageDirty.fill(1); // every stored page must be re-evaluated (zeroed)
    this.installDefaultPortStubs();
  }

  toPhysical(segment: number, offset: number): number {
    return (((segment & 0xffff) << 4) + (offset & 0xffff)) & 0xfffff;
  }

  readByte(physAddr: number): number {
    return this.ram[physAddr & 0xfffff];
  }

  writeByte(physAddr: number, val: number): void {
    const addr = physAddr & 0xfffff;
    if (this.romWriteProtect && addr >= ROM_START) return; // ROM area is read-only to guest instructions
    this.ram[addr] = val & 0xff;
    this.ramPageDirty[addr >> 12] = 1;
  }

  writeRomByte(physAddr: number, val: number): void {
    const addr = physAddr & 0xfffff;
    this.ram[addr] = val & 0xff;
    this.ramPageDirty[addr >> 12] = 1;
  }

  writeRomBytes(physAddr: number, data: Uint8Array): void {
    let addr = physAddr & 0xfffff;
    for (let i = 0; i < data.length; i++) {
      const a = (addr + i) & 0xfffff;
      this.ram[a] = data[i];
      this.ramPageDirty[a >> 12] = 1;
    }
  }

  readWord(physAddr: number): number {
    const a0 = physAddr & 0xfffff;
    const a1 = (physAddr + 1) & 0xfffff;
    return (this.ram[a0] | (this.ram[a1] << 8)) & 0xffff;
  }

  writeWord(physAddr: number, val: number): void {
    this.writeByte(physAddr, val & 0xff);
    this.writeByte((physAddr + 1) & 0xfffff, (val >> 8) & 0xff);
  }

  readSegByte(seg: number, off: number): number {
    return this.readByte(this.toPhysical(seg, off));
  }

  writeSegByte(seg: number, off: number, val: number): void {
    this.writeByte(this.toPhysical(seg, off), val);
  }

  readSegWord(seg: number, off: number): number {
    const lo = this.readSegByte(seg, off);
    const hi = this.readSegByte(seg, (off + 1) & 0xffff);
    return (lo | (hi << 8)) & 0xffff;
  }

  writeSegWord(seg: number, off: number, val: number): void {
    this.writeSegByte(seg, off, val & 0xff);
    this.writeSegByte(seg, (off + 1) & 0xffff, (val >> 8) & 0xff);
  }

  registerPort(port: number, handler: IoPortHandler): void {
    this.portHandlers.set(port & 0xffff, handler);
  }

  inByte(port: number): number {
    const p = port & 0xffff;
    const handler = this.portHandlers.get(p);
    if (handler?.inByte) return handler.inByte(p) & 0xff;
    return this.portLatches.get(p) ?? 0xff;
  }

  outByte(port: number, val: number): void {
    const p = port & 0xffff;
    const v = val & 0xff;
    const handler = this.portHandlers.get(p);
    if (handler?.outByte) {
      handler.outByte(p, v);
      return;
    }
    this.portLatches.set(p, v);
  }

  inWord(port: number): number {
    const p = port & 0xffff;
    const handler = this.portHandlers.get(p);
    if (handler?.inWord) return handler.inWord(p) & 0xffff;
    return (this.inByte(p) | (this.inByte((p + 1) & 0xffff) << 8)) & 0xffff;
  }

  outWord(port: number, val: number): void {
    const p = port & 0xffff;
    const v = val & 0xffff;
    const handler = this.portHandlers.get(p);
    if (handler?.outWord) {
      handler.outWord(p, v);
      return;
    }
    this.outByte(p, v & 0xff);
    this.outByte((p + 1) & 0xffff, (v >> 8) & 0xff);
  }

  loadDisk(image: Uint8Array, geometry?: Partial<DiskGeometry>): void {
    this.disk = new Uint8Array(image);
    this.diskPageDirty = new Uint8Array(Math.ceil(this.disk.length / PAGE_SIZE)).fill(1);
    if (geometry) {
      this.geometry = { ...this.geometry, ...geometry };
    }
  }

  getDisk(): Uint8Array | null {
    return this.disk;
  }

  /** Write bytes into the A: disk image, marking the affected pages dirty.
   *  Direct writes to the array returned by getDisk() bypass persistence
   *  tracking — use this instead. */
  writeDiskBytes(offset: number, data: Uint8Array): void {
    if (!this.disk) return;
    if (offset < 0 || offset + data.length > this.disk.length) return;
    this.disk.set(data, offset);
    const first = Math.floor(offset / PAGE_SIZE);
    const last = Math.floor((offset + data.length - 1) / PAGE_SIZE);
    for (let p = first; p <= last; p++) this.diskPageDirty[p] = 1;
  }

  attachDriveC(driveC: DriveCBackend | null): void {
    this.driveC = driveC;
  }

  getDriveC(): DriveCBackend | null {
    return this.driveC;
  }

  getGeometry(drive = 0): DiskGeometry {
    if (drive === 0x80) {
      return {
        sectorsPerTrack: DRIVE_C_GEOMETRY.sectorsPerTrack,
        heads: DRIVE_C_GEOMETRY.heads,
        cylinders: DRIVE_C_GEOMETRY.cylinders,
        sectorSize: DRIVE_C_GEOMETRY.sectorSize
      };
    }
    return { ...this.geometry };
  }

  chsToLba(cylinder: number, head: number, sector: number, drive = 0): number {
    const geom = this.getGeometry(drive);
    return (cylinder * geom.heads + head) * geom.sectorsPerTrack + (sector - 1);
  }

  readSectors(
    drive: number,
    cylinder: number,
    head: number,
    sector: number,
    count: number,
    destSeg: number,
    destOff: number
  ): DiskTransferResult {
    if (drive === 0x80) {
      if (!this.driveC) {
        return { ok: false, status: 0x01, sectorsTransferred: 0 };
      }
      if (
        sector < 1 ||
        sector > DRIVE_C_GEOMETRY.sectorsPerTrack ||
        head >= DRIVE_C_GEOMETRY.heads ||
        cylinder >= DRIVE_C_GEOMETRY.cylinders
      ) {
        return { ok: false, status: 0x04, sectorsTransferred: 0 };
      }
      const lbaStart = this.chsToLba(cylinder, head, sector, 0x80);
      if (lbaStart < 0 || lbaStart + count > DRIVE_C_GEOMETRY.totalSectors) {
        return { ok: false, status: 0x04, sectorsTransferred: 0 };
      }
      const data = this.driveC.readSectorsSync(lbaStart, count);
      if (!data) {
        return {
          ok: false,
          status: 0x00,
          sectorsTransferred: 0,
          needsPrefetch: { lba: lbaStart, count }
        };
      }
      this.writeBytesSeg(destSeg, destOff, data);
      return { ok: true, status: 0x00, sectorsTransferred: count };
    }

    if (drive !== 0 || !this.disk) {
      return { ok: false, status: 0x01, sectorsTransferred: 0 };
    }
    if (sector < 1 || sector > this.geometry.sectorsPerTrack || head >= this.geometry.heads) {
      return { ok: false, status: 0x04, sectorsTransferred: 0 };
    }
    const lbaStart = this.chsToLba(cylinder, head, sector, 0);
    const secSize = this.geometry.sectorSize;
    let valid = 0;
    while (valid < count) {
      const byteStart = (lbaStart + valid) * secSize;
      if (byteStart < 0 || byteStart + secSize > this.disk.length) break;
      valid++;
    }
    if (valid > 0) {
      this.writeBytesSeg(destSeg, destOff, this.disk.subarray(lbaStart * secSize, (lbaStart + valid) * secSize));
    }
    if (valid < count) {
      return { ok: false, status: 0x04, sectorsTransferred: valid };
    }
    return { ok: true, status: 0x00, sectorsTransferred: valid };
  }

  writeSectors(
    drive: number,
    cylinder: number,
    head: number,
    sector: number,
    count: number,
    srcSeg: number,
    srcOff: number
  ): DiskTransferResult {
    if (drive === 0x80) {
      if (!this.driveC) {
        return { ok: false, status: 0x01, sectorsTransferred: 0 };
      }
      if (
        sector < 1 ||
        sector > DRIVE_C_GEOMETRY.sectorsPerTrack ||
        head >= DRIVE_C_GEOMETRY.heads ||
        cylinder >= DRIVE_C_GEOMETRY.cylinders
      ) {
        return { ok: false, status: 0x04, sectorsTransferred: 0 };
      }
      const lbaStart = this.chsToLba(cylinder, head, sector, 0x80);
      if (lbaStart < 0 || lbaStart + count > DRIVE_C_GEOMETRY.totalSectors) {
        return { ok: false, status: 0x04, sectorsTransferred: 0 };
      }
      if (!this.driveC.hasAllSectorsCached(lbaStart, count)) {
        return {
          ok: false,
          status: 0x00,
          sectorsTransferred: 0,
          needsPrefetch: { lba: lbaStart, count }
        };
      }
      const buf = this.readBytesSeg(srcSeg, srcOff, count * DRIVE_C_GEOMETRY.sectorSize);
      this.driveC.writeSectorsSync(lbaStart, count, buf);
      return { ok: true, status: 0x00, sectorsTransferred: count };
    }

    if (drive !== 0 || !this.disk) {
      return { ok: false, status: 0x01, sectorsTransferred: 0 };
    }
    if (sector < 1 || sector > this.geometry.sectorsPerTrack || head >= this.geometry.heads) {
      return { ok: false, status: 0x04, sectorsTransferred: 0 };
    }
    const lbaStart = this.chsToLba(cylinder, head, sector, 0);
    const secSize = this.geometry.sectorSize;
    let valid = 0;
    while (valid < count) {
      const byteStart = (lbaStart + valid) * secSize;
      if (byteStart < 0 || byteStart + secSize > this.disk.length) break;
      valid++;
    }
    if (valid > 0) {
      const buf = this.readBytesSeg(srcSeg, srcOff, valid * secSize);
      this.writeDiskBytes(lbaStart * secSize, buf);
    }
    if (valid < count) {
      return { ok: false, status: 0x04, sectorsTransferred: valid };
    }
    return { ok: true, status: 0x00, sectorsTransferred: valid };
  }

  serializeBus(): BusSnapshot {
    const latches: Record<string, number> = {};
    for (const [k, v] of this.portLatches.entries()) {
      latches[String(k)] = v;
    }
    return {
      ramRleBase64: rleEncode(this.ram),
      diskRleBase64: this.disk ? rleEncode(this.disk) : null,
      geometry: { ...this.geometry },
      portLatches: latches
    };
  }

  deserializeBus(snap: BusSnapshot): void {
    const ramDecoded = rleDecode(snap.ramRleBase64, RAM_SIZE);
    this.ram.set(ramDecoded);
    this.geometry = { ...snap.geometry };
    if (snap.diskRleBase64) {
      const totalBytes =
        snap.geometry.cylinders * snap.geometry.heads * snap.geometry.sectorsPerTrack * snap.geometry.sectorSize;
      this.disk = rleDecode(snap.diskRleBase64, totalBytes);
    } else {
      this.disk = null;
    }
    this.diskPageDirty = new Uint8Array(this.disk ? Math.ceil(this.disk.length / PAGE_SIZE) : 0);
    this.portLatches.clear();
    for (const [k, v] of Object.entries(snap.portLatches)) {
      this.portLatches.set(Number(k), v);
    }
  }

  // --- Incremental page persistence (used by the Durable Object) ---

  serializeBusMeta(): BusMeta {
    const latches: Record<string, number> = {};
    for (const [k, v] of this.portLatches.entries()) {
      latches[String(k)] = v;
    }
    return { geometry: { ...this.geometry }, portLatches: latches };
  }

  restoreBusMeta(meta: BusMeta): void {
    this.geometry = { ...meta.geometry };
    this.portLatches.clear();
    for (const [k, v] of Object.entries(meta.portLatches)) {
      this.portLatches.set(Number(k), v);
    }
  }

  hasDirtyPages(): boolean {
    for (let i = 0; i < this.ramPageDirty.length; i++) if (this.ramPageDirty[i]) return true;
    for (let i = 0; i < this.diskPageDirty.length; i++) if (this.diskPageDirty[i]) return true;
    return false;
  }

  /** Page indices written since the last clearDirtyPages(). */
  peekDirtyPages(): { ram: number[]; disk: number[] } {
    const ram: number[] = [];
    const disk: number[] = [];
    for (let i = 0; i < this.ramPageDirty.length; i++) if (this.ramPageDirty[i]) ram.push(i);
    for (let i = 0; i < this.diskPageDirty.length; i++) if (this.diskPageDirty[i]) disk.push(i);
    return { ram, disk };
  }

  clearDirtyPages(ram: number[], disk: number[]): void {
    for (const p of ram) this.ramPageDirty[p] = 0;
    for (const p of disk) this.diskPageDirty[p] = 0;
  }

  markAllPagesDirty(): void {
    this.ramPageDirty.fill(1);
    this.diskPageDirty.fill(1);
  }

  /** Copy of a RAM page (safe to hand to storage; not a live view). */
  readRamPage(page: number): Uint8Array {
    const start = page * PAGE_SIZE;
    return this.ram.slice(start, start + PAGE_SIZE);
  }

  readDiskPage(page: number): Uint8Array | null {
    if (!this.disk) return null;
    const start = page * PAGE_SIZE;
    if (start >= this.disk.length) return null;
    return this.disk.slice(start, Math.min(start + PAGE_SIZE, this.disk.length));
  }

  ramPageIsZero(page: number): boolean {
    const start = page * PAGE_SIZE;
    for (let i = start; i < start + PAGE_SIZE; i++) if (this.ram[i] !== 0) return false;
    return true;
  }

  diskPageIsZero(page: number): boolean {
    if (!this.disk) return true;
    const start = page * PAGE_SIZE;
    const end = Math.min(start + PAGE_SIZE, this.disk.length);
    for (let i = start; i < end; i++) if (this.disk[i] !== 0) return false;
    return true;
  }

  // --- Block transfers (Phase C) ---
  // These reproduce the per-byte semantics of readByte/writeByte exactly:
  // 20-bit physical wrap, ROM-area write drops (when romWriteProtect is on),
  // in-segment offset wrap for the Seg variants, and dirty-page marking.

  private markRamRange(phys: number, len: number): void {
    if (len <= 0) return;
    const first = phys >> 12;
    const last = (phys + len - 1) >> 12;
    for (let p = first; p <= last; p++) this.ramPageDirty[p & 0xff] = 1;
  }

  /** Copy of len bytes at a physical address (wraps at 1 MB). */
  readBytesPhys(phys: number, len: number): Uint8Array {
    const out = new Uint8Array(len);
    let done = 0;
    let p = phys & 0xfffff;
    while (done < len) {
      const chunk = Math.min(len - done, RAM_SIZE - p);
      out.set(this.ram.subarray(p, p + chunk), done);
      done += chunk;
      p = 0;
    }
    return out;
  }

  /** Write data at a physical address (wraps at 1 MB, ROM drops per range). */
  writeBytesPhys(phys: number, data: Uint8Array): void {
    let done = 0;
    let p = phys & 0xfffff;
    while (done < data.length) {
      const chunk = Math.min(data.length - done, RAM_SIZE - p);
      if (!this.romWriteProtect || p >= ROM_START) {
        if (!this.romWriteProtect) {
          this.ram.set(data.subarray(done, done + chunk), p);
          this.markRamRange(p, chunk);
        }
        // romWriteProtect && p >= ROM_START: bytes are dropped, like writeByte
      } else {
        const writable = Math.min(chunk, ROM_START - p);
        this.ram.set(data.subarray(done, done + writable), p);
        this.markRamRange(p, writable);
      }
      done += chunk;
      p = 0;
    }
  }

  /** Block read at seg:off; the offset wraps inside the segment (64 KB). */
  readBytesSeg(seg: number, off: number, len: number): Uint8Array {
    const out = new Uint8Array(len);
    const base = (seg & 0xffff) << 4;
    let done = 0;
    let o = off & 0xffff;
    while (done < len) {
      const chunk = Math.min(len - done, 0x10000 - o);
      out.set(this.readBytesPhys(base + o, chunk), done);
      done += chunk;
      o = 0;
    }
    return out;
  }

  /** Block write at seg:off; the offset wraps inside the segment (64 KB). */
  writeBytesSeg(seg: number, off: number, data: Uint8Array): void {
    const base = (seg & 0xffff) << 4;
    let done = 0;
    let o = off & 0xffff;
    while (done < data.length) {
      const chunk = Math.min(data.length - done, 0x10000 - o);
      this.writeBytesPhys(base + o, data.subarray(done, done + chunk));
      done += chunk;
      o = 0;
    }
  }

  /** Fill len bytes at a physical address with a repeating 1- or 2-byte
   *  pattern (pattern phase is relative to the fill start). Caller must
   *  guarantee the range does not intersect the ROM area. */
  /** Move len bytes inside RAM (memmove semantics — overlap-safe), marking
   *  the destination pages dirty. Caller guarantees no 1 MB wrap and no ROM
   *  destination. */
  moveBytesPhys(dst: number, src: number, len: number): void {
    this.ram.copyWithin(dst, src, src + len);
    this.markRamRange(dst, len);
  }

  fillBytesPhys(phys: number, len: number, pattern: Uint8Array): void {
    let p = phys & 0xfffff;
    let done = 0;
    while (done < len) {
      const chunk = Math.min(len - done, RAM_SIZE - p);
      if (pattern.length === 1) {
        this.ram.fill(pattern[0], p, p + chunk);
      } else {
        // 2-byte pattern (STOSW): phase follows the fill-relative index.
        let i = 0;
        if ((done & 1) === 1 && chunk > 0) {
          this.ram[p] = pattern[1];
          i = 1;
        }
        for (; i + 1 < chunk; i += 2) {
          this.ram[p + i] = pattern[0];
          this.ram[p + i + 1] = pattern[1];
        }
        if (i < chunk) this.ram[p + i] = pattern[0];
      }
      this.markRamRange(p, chunk);
      done += chunk;
      p = 0;
    }
  }

  /** Restore RAM and the A: disk from stored pages. Pages absent from the
   *  maps read back as zeros (they were never stored). Bus meta (geometry,
   *  port latches) must be restored first: the disk size derives from it. */
  loadPages(ramPages: Map<number, Uint8Array>, diskPages: Map<number, Uint8Array> | null): void {
    this.ram.fill(0);
    for (const [page, data] of ramPages) {
      this.ram.set(data.subarray(0, PAGE_SIZE), page * PAGE_SIZE);
    }
    this.ramPageDirty.fill(0);
    if (diskPages) {
      const totalBytes =
        this.geometry.cylinders * this.geometry.heads * this.geometry.sectorsPerTrack * this.geometry.sectorSize;
      this.disk = new Uint8Array(totalBytes);
      for (const [page, data] of diskPages) {
        this.disk.set(data, page * PAGE_SIZE);
      }
      this.diskPageDirty = new Uint8Array(Math.ceil(totalBytes / PAGE_SIZE));
    } else {
      this.disk = null;
      this.diskPageDirty = new Uint8Array(0);
    }
  }
}
