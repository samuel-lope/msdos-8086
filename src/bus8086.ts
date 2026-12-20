import { DRIVE_C_GEOMETRY } from "./r2-drive.js";
import type { DriveCBackend } from "./sqlite-drive.js";

export const RAM_SIZE = 0x100000; // 1 MB (20-bit address space)
export const CONVENTIONAL_END = 0xa0000; // 640 KB
export const VRAM_START = 0xb8000; // CGA text VRAM
export const VRAM_END = 0xc0000;
export const ROM_START = 0xf0000; // BIOS ROM area (read-only to guest)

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
  }

  writeRomByte(physAddr: number, val: number): void {
    this.ram[physAddr & 0xfffff] = val & 0xff;
  }

  writeRomBytes(physAddr: number, data: Uint8Array): void {
    let addr = physAddr & 0xfffff;
    for (let i = 0; i < data.length; i++) {
      this.ram[(addr + i) & 0xfffff] = data[i];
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
    if (geometry) {
      this.geometry = { ...this.geometry, ...geometry };
    }
  }

  getDisk(): Uint8Array | null {
    return this.disk;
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
      let off = destOff & 0xffff;
      for (let i = 0; i < data.length; i++) {
        this.writeSegByte(destSeg, (off + i) & 0xffff, data[i]);
      }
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
    let transferred = 0;
    let off = destOff & 0xffff;

    for (let i = 0; i < count; i++) {
      const byteStart = (lbaStart + i) * secSize;
      if (byteStart < 0 || byteStart + secSize > this.disk.length) {
        return { ok: false, status: 0x04, sectorsTransferred: transferred };
      }
      for (let b = 0; b < secSize; b++) {
        this.writeSegByte(destSeg, (off + b) & 0xffff, this.disk[byteStart + b]);
      }
      off = (off + secSize) & 0xffff;
      transferred++;
    }
    return { ok: true, status: 0x00, sectorsTransferred: transferred };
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
      const buf = new Uint8Array(count * DRIVE_C_GEOMETRY.sectorSize);
      const off = srcOff & 0xffff;
      for (let i = 0; i < buf.length; i++) {
        buf[i] = this.readSegByte(srcSeg, (off + i) & 0xffff);
      }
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
    let transferred = 0;
    let off = srcOff & 0xffff;

    for (let i = 0; i < count; i++) {
      const byteStart = (lbaStart + i) * secSize;
      if (byteStart < 0 || byteStart + secSize > this.disk.length) {
        return { ok: false, status: 0x04, sectorsTransferred: transferred };
      }
      for (let b = 0; b < secSize; b++) {
        this.disk[byteStart + b] = this.readSegByte(srcSeg, (off + b) & 0xffff);
      }
      off = (off + secSize) & 0xffff;
      transferred++;
    }
    return { ok: true, status: 0x00, sectorsTransferred: transferred };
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
    this.portLatches.clear();
    for (const [k, v] of Object.entries(snap.portLatches)) {
      this.portLatches.set(Number(k), v);
    }
  }
}
