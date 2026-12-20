import { Bus8086 } from "./bus8086.js";
import { CPU8086 } from "./cpu8086.js";

export interface DosFcbSnapshot {
  dtaSeg: number;
  dtaOff: number;
  defaultDrive: number;
  findNextIndex: number;
  findDrive: number;
  findPattern: string;
}

interface Fat12Layout {
  driveNum: number; // 0x00 (A:) or 0x80 (C:)
  fatLba: number;
  fatSectors: number;
  rootLba: number;
  rootSectors: number;
  rootEntries: number;
  dataLba: number;
  maxCluster: number;
  mediaByte: number;
}

const LAYOUT_A: Fat12Layout = {
  driveNum: 0x00,
  fatLba: 17,
  fatSectors: 1,
  rootLba: 19,
  rootSectors: 4,
  rootEntries: 64,
  dataLba: 23,
  maxCluster: 298,
  mediaByte: 0xfe
};

const LAYOUT_C: Fat12Layout = {
  driveNum: 0x80,
  fatLba: 1,
  fatSectors: 9,
  rootLba: 19,
  rootSectors: 14,
  rootEntries: 224,
  dataLba: 33,
  maxCluster: 2848,
  mediaByte: 0xf8
};

const SEPARATORS = new Set([
  0x00, 0x09, 0x0a, 0x0d, 0x20, // NUL, TAB, LF, CR, SPACE
  0x22, 0x2b, 0x2c, 0x2e, 0x2f, // " + , . /
  0x3a, 0x3b, 0x3c, 0x3d, 0x3e, // : ; < = >
  0x5b, 0x5c, 0x5d, 0x7c        // [ \ ] |
]);

export class DosFcbBridge {
  dtaSeg = 0x1000;
  dtaOff = 0x0080;
  defaultDrive = 2; // 0=A:, 2=C:
  findNextIndex = 0;
  findDrive = 0x80;
  findPattern = "???????????";

  private getLayout(bus: Bus8086, fcbDriveByte: number): Fat12Layout | null {
    const drv = fcbDriveByte === 0 ? this.defaultDrive + 1 : fcbDriveByte;
    if (drv === 1) return bus.getDisk() ? LAYOUT_A : null;
    if (drv === 3) return bus.getDriveC() ? LAYOUT_C : null;
    return null;
  }

  private readLba(bus: Bus8086, layout: Fat12Layout, lba: number, count: number): Uint8Array | null {
    if (layout.driveNum === 0x80) {
      const dc = bus.getDriveC();
      return dc ? dc.readSectorsSync(lba, count) : null;
    }
    const disk = bus.getDisk();
    if (!disk) return null;
    const start = lba * 512;
    const len = count * 512;
    if (start < 0 || start + len > disk.length) return null;
    return new Uint8Array(disk.subarray(start, start + len));
  }

  private writeLba(bus: Bus8086, layout: Fat12Layout, lba: number, count: number, data: Uint8Array): boolean {
    if (layout.driveNum === 0x80) {
      const dc = bus.getDriveC();
      return dc ? dc.writeSectorsSync(lba, count, data) : false;
    }
    const disk = bus.getDisk();
    if (!disk) return false;
    const start = lba * 512;
    if (start < 0 || start + count * 512 > disk.length) return false;
    bus.writeDiskBytes(start, data.subarray(0, count * 512));
    return true;
  }

  private getFatEntry(fat: Uint8Array, cluster: number): number {
    const off = cluster + (cluster >> 1);
    const w = fat[off] | (fat[off + 1] << 8);
    return cluster & 1 ? (w >> 4) & 0x0fff : w & 0x0fff;
  }

  private setFatEntry(fat: Uint8Array, cluster: number, val: number): void {
    const off = cluster + (cluster >> 1);
    if (cluster & 1) {
      fat[off] = (fat[off] & 0x0f) | ((val & 0x0f) << 4);
      fat[off + 1] = (val >> 4) & 0xff;
    } else {
      fat[off] = val & 0xff;
      fat[off + 1] = (fat[off + 1] & 0xf0) | ((val >> 8) & 0x0f);
    }
  }

  private allocCluster(fat: Uint8Array, layout: Fat12Layout): number {
    for (let c = 2; c < layout.maxCluster; c++) {
      if (this.getFatEntry(fat, c) === 0) {
        this.setFatEntry(fat, c, 0xfff);
        return c;
      }
    }
    return 0;
  }

  private freeChain(fat: Uint8Array, firstCluster: number): void {
    let cur = firstCluster;
    let guard = 0;
    while (cur >= 2 && cur < 0x0ff8 && guard++ < 4096) {
      const next = this.getFatEntry(fat, cur);
      this.setFatEntry(fat, cur, 0);
      cur = next;
    }
  }

  private saveFat(bus: Bus8086, layout: Fat12Layout, fat: Uint8Array): void {
    this.writeLba(bus, layout, layout.fatLba, layout.fatSectors, fat);
    this.writeLba(bus, layout, layout.fatLba + layout.fatSectors, layout.fatSectors, fat);
  }

  private readFcbName11(bus: Bus8086, seg: number, off: number): string {
    let s = "";
    for (let i = 0; i < 11; i++) {
      s += String.fromCharCode(bus.readSegByte(seg, (off + 1 + i) & 0xffff)).toUpperCase();
    }
    return s;
  }

  private matchPattern(entryBytes: Uint8Array, offset: number, pattern11: string): boolean {
    for (let i = 0; i < 11; i++) {
      const p = pattern11.charCodeAt(i);
      if (p === 0x3f) continue; // '?'
      if (entryBytes[offset + i] !== p) return false;
    }
    return true;
  }

  private findDirEntry(dir: Uint8Array, layout: Fat12Layout, pattern11: string, startIdx = 0): number {
    for (let idx = startIdx; idx < layout.rootEntries; idx++) {
      const off = idx * 32;
      const first = dir[off];
      if (first === 0x00) break;
      if (first === 0xe5) continue;
      if (dir[off + 11] & 0x08) continue; // Volume label
      if (this.matchPattern(dir, off, pattern11)) return idx;
    }
    return -1;
  }

  private readFileBytes(
    bus: Bus8086,
    layout: Fat12Layout,
    fat: Uint8Array,
    firstCluster: number,
    byteOffset: number,
    length: number
  ): Uint8Array {
    const out = new Uint8Array(length);
    if (firstCluster < 2 || length <= 0) return out;

    let clus = firstCluster;
    const startClusIdx = Math.floor(byteOffset / 512);
    for (let i = 0; i < startClusIdx && clus >= 2 && clus < 0x0ff8; i++) {
      clus = this.getFatEntry(fat, clus);
    }

    let outPos = 0;
    let curOffInSec = byteOffset % 512;
    while (outPos < length && clus >= 2 && clus < 0x0ff8) {
      const sec = this.readLba(bus, layout, layout.dataLba + (clus - 2), 1);
      if (!sec) break;
      const take = Math.min(512 - curOffInSec, length - outPos);
      out.set(sec.subarray(curOffInSec, curOffInSec + take), outPos);
      outPos += take;
      curOffInSec = 0;
      clus = this.getFatEntry(fat, clus);
    }
    return out;
  }

  private writeFileBytes(
    bus: Bus8086,
    layout: Fat12Layout,
    fat: Uint8Array,
    firstCluster: number,
    byteOffset: number,
    data: Uint8Array
  ): { firstCluster: number; bytesWritten: number } {
    let head = firstCluster;
    if (head < 2) {
      head = this.allocCluster(fat, layout);
      if (head === 0) return { firstCluster: 0, bytesWritten: 0 };
    }

    const endByte = byteOffset + data.length;
    const neededClusters = Math.max(1, Math.ceil(endByte / 512));

    let cur = head;
    const chain: number[] = [head];
    for (let idx = 1; idx < neededClusters; idx++) {
      let next = this.getFatEntry(fat, cur);
      if (next < 2 || next >= 0x0ff8) {
        next = this.allocCluster(fat, layout);
        if (next === 0) break;
        this.setFatEntry(fat, cur, next);
      }
      chain.push(next);
      cur = next;
    }

    let inPos = 0;
    let clusIdx = Math.floor(byteOffset / 512);
    let secOff = byteOffset % 512;

    while (inPos < data.length && clusIdx < chain.length) {
      const clus = chain[clusIdx];
      const lba = layout.dataLba + (clus - 2);
      const sec = this.readLba(bus, layout, lba, 1) ?? new Uint8Array(512);
      const put = Math.min(512 - secOff, data.length - inPos);
      sec.set(data.subarray(inPos, inPos + put), secOff);
      this.writeLba(bus, layout, lba, 1, sec);
      inPos += put;
      secOff = 0;
      clusIdx++;
    }

    return { firstCluster: head, bytesWritten: inPos };
  }

  private getFcbRecSize(bus: Bus8086, seg: number, off: number): number {
    const rs = bus.readSegWord(seg, (off + 0x0e) & 0xffff);
    return rs === 0 ? 128 : rs;
  }

  private getFcbRandomRec(bus: Bus8086, seg: number, off: number, recSize: number): number {
    const b0 = bus.readSegByte(seg, (off + 0x21) & 0xffff);
    const b1 = bus.readSegByte(seg, (off + 0x22) & 0xffff);
    const b2 = bus.readSegByte(seg, (off + 0x23) & 0xffff);
    const b3 = recSize < 64 ? bus.readSegByte(seg, (off + 0x24) & 0xffff) : 0;
    return (b0 | (b1 << 8) | (b2 << 16) | (b3 << 24)) >>> 0;
  }

  private setFcbRandomRec(bus: Bus8086, seg: number, off: number, recSize: number, val: number): void {
    bus.writeSegByte(seg, (off + 0x21) & 0xffff, val & 0xff);
    bus.writeSegByte(seg, (off + 0x22) & 0xffff, (val >> 8) & 0xff);
    bus.writeSegByte(seg, (off + 0x23) & 0xffff, (val >> 16) & 0xff);
    if (recSize < 64) {
      bus.writeSegByte(seg, (off + 0x24) & 0xffff, (val >>> 24) & 0xff);
    }
  }

  handleExtendedInt21(cpu: CPU8086, bus: Bus8086): boolean {
    const ah = cpu.ah;
    switch (ah) {
      case 0x0d: // Disk reset
        return true;

      case 0x0e: // Select default drive
        if (cpu.dl === 2 && bus.getDriveC()) this.defaultDrive = 2;
        else if (cpu.dl === 0) this.defaultDrive = 0;
        cpu.al = 3;
        return true;

      case 0x19: // Get default drive
        cpu.al = this.defaultDrive;
        return true;

      case 0x1a: // Set DTA
        this.dtaSeg = cpu.ds;
        this.dtaOff = cpu.dx;
        return true;

      case 0x2f: // Get DTA
        cpu.es = this.dtaSeg;
        cpu.bx = this.dtaOff;
        return true;

      case 0x1b:
      case 0x1c: { // Get allocation info
        const drvByte = ah === 0x1b ? 0 : cpu.dl;
        const layout = this.getLayout(bus, drvByte);
        if (!layout) {
          cpu.al = 0xff;
          return true;
        }
        // DOS 1.x contract: DS:BX points at the FAT itself in memory (the
        // media ID byte is FAT[0]) and callers like CHKDSK walk the cluster
        // chains straight from there. Publish a real copy of the drive's FAT
        // in a scratch page at 0800:0100 (free RAM between the kernel
        // buffers and the program load segment at 1000:0000). The offset is
        // non-zero on purpose: CHKDSK rejects a null BX as an invalid drive.
        const fat = this.readLba(bus, layout, layout.fatLba, layout.fatSectors);
        if (!fat) {
          cpu.al = 0xff;
          return true;
        }
        for (let i = 0; i < fat.length; i++) bus.writeSegByte(0x0800, 0x0100 + i, fat[i]);
        cpu.ds = 0x0800;
        cpu.bx = 0x0100;
        cpu.al = 1; // 1 sector/cluster
        cpu.cx = 512;
        cpu.dx = layout.maxCluster - 1; // clusters are numbered 2..maxCluster
        return true;
      }

      case 0x0f: { // Open FCB
        const drvByte = bus.readSegByte(cpu.ds, cpu.dx);
        const layout = this.getLayout(bus, drvByte);
        if (!layout) { cpu.al = 0xff; return true; }
        const dir = this.readLba(bus, layout, layout.rootLba, layout.rootSectors);
        if (!dir) { cpu.al = 0xff; return true; }

        const name11 = this.readFcbName11(bus, cpu.ds, cpu.dx);
        const idx = this.findDirEntry(dir, layout, name11);
        if (idx < 0) { cpu.al = 0xff; return true; }

        const off = idx * 32;
        const firstClus = dir[off + 26] | (dir[off + 27] << 8);
        const fileSize =
          (dir[off + 28] | (dir[off + 29] << 8) | (dir[off + 30] << 16) | (dir[off + 31] << 24)) >>> 0;

        if (drvByte === 0) {
          bus.writeSegByte(cpu.ds, cpu.dx, this.defaultDrive + 1);
        }
        bus.writeSegWord(cpu.ds, (cpu.dx + 0x0c) & 0xffff, 0); // cur block
        bus.writeSegWord(cpu.ds, (cpu.dx + 0x0e) & 0xffff, 128); // rec size
        bus.writeSegWord(cpu.ds, (cpu.dx + 0x10) & 0xffff, fileSize & 0xffff);
        bus.writeSegWord(cpu.ds, (cpu.dx + 0x12) & 0xffff, (fileSize >>> 16) & 0xffff);
        bus.writeSegWord(cpu.ds, (cpu.dx + 0x1a) & 0xffff, firstClus);
        bus.writeSegByte(cpu.ds, (cpu.dx + 0x20) & 0xffff, 0); // cur rec
        cpu.al = 0x00;
        return true;
      }

      case 0x10: { // Close FCB
        const drvByte = bus.readSegByte(cpu.ds, cpu.dx);
        const layout = this.getLayout(bus, drvByte);
        if (!layout) { cpu.al = 0xff; return true; }
        const dir = this.readLba(bus, layout, layout.rootLba, layout.rootSectors);
        if (!dir) { cpu.al = 0xff; return true; }

        const name11 = this.readFcbName11(bus, cpu.ds, cpu.dx);
        const idx = this.findDirEntry(dir, layout, name11);
        if (idx < 0) { cpu.al = 0xff; return true; }

        const off = idx * 32;
        const fcbSize =
          (bus.readSegWord(cpu.ds, (cpu.dx + 0x10) & 0xffff) |
            (bus.readSegWord(cpu.ds, (cpu.dx + 0x12) & 0xffff) << 16)) >>>
          0;
        const fcbClus = bus.readSegWord(cpu.ds, (cpu.dx + 0x1a) & 0xffff);
        dir[off + 26] = fcbClus & 0xff;
        dir[off + 27] = (fcbClus >> 8) & 0xff;
        dir[off + 28] = fcbSize & 0xff;
        dir[off + 29] = (fcbSize >> 8) & 0xff;
        dir[off + 30] = (fcbSize >> 16) & 0xff;
        dir[off + 31] = (fcbSize >> 24) & 0xff;
        this.writeLba(bus, layout, layout.rootLba, layout.rootSectors, dir);
        cpu.al = 0x00;
        return true;
      }

      case 0x11:
      case 0x12: { // Find First / Find Next FCB
        if (ah === 0x11) {
          const drvByte = bus.readSegByte(cpu.ds, cpu.dx);
          const layout = this.getLayout(bus, drvByte);
          if (!layout) { cpu.al = 0xff; return true; }
          this.findDrive = drvByte === 0 ? this.defaultDrive + 1 : drvByte;
          this.findPattern = this.readFcbName11(bus, cpu.ds, cpu.dx);
          this.findNextIndex = 0;
        }
        const layout = this.getLayout(bus, this.findDrive);
        if (!layout) { cpu.al = 0xff; return true; }
        const dir = this.readLba(bus, layout, layout.rootLba, layout.rootSectors);
        if (!dir) { cpu.al = 0xff; return true; }

        const idx = this.findDirEntry(dir, layout, this.findPattern, this.findNextIndex);
        if (idx < 0) { cpu.al = 0xff; return true; }

        this.findNextIndex = idx + 1;
        bus.writeSegByte(this.dtaSeg, this.dtaOff, this.findDrive);
        const off = idx * 32;
        for (let i = 0; i < 32; i++) {
          bus.writeSegByte(this.dtaSeg, (this.dtaOff + 1 + i) & 0xffff, dir[off + i]);
        }
        cpu.al = 0x00;
        return true;
      }

      case 0x13: { // Delete FCB
        const drvByte = bus.readSegByte(cpu.ds, cpu.dx);
        const layout = this.getLayout(bus, drvByte);
        if (!layout) { cpu.al = 0xff; return true; }
        const dir = this.readLba(bus, layout, layout.rootLba, layout.rootSectors);
        const fat = this.readLba(bus, layout, layout.fatLba, layout.fatSectors);
        if (!dir || !fat) { cpu.al = 0xff; return true; }

        const pat = this.readFcbName11(bus, cpu.ds, cpu.dx);
        let deleted = 0;
        let idx = 0;
        while ((idx = this.findDirEntry(dir, layout, pat, idx)) >= 0) {
          const off = idx * 32;
          const clus = dir[off + 26] | (dir[off + 27] << 8);
          dir[off] = 0xe5;
          this.freeChain(fat, clus);
          deleted++;
          idx++;
        }
        if (deleted === 0) { cpu.al = 0xff; return true; }
        this.saveFat(bus, layout, fat);
        this.writeLba(bus, layout, layout.rootLba, layout.rootSectors, dir);
        cpu.al = 0x00;
        return true;
      }

      case 0x16: { // Create FCB
        const drvByte = bus.readSegByte(cpu.ds, cpu.dx);
        const layout = this.getLayout(bus, drvByte);
        if (!layout) { cpu.al = 0xff; return true; }
        const dir = this.readLba(bus, layout, layout.rootLba, layout.rootSectors);
        const fat = this.readLba(bus, layout, layout.fatLba, layout.fatSectors);
        if (!dir || !fat) { cpu.al = 0xff; return true; }

        const name11 = this.readFcbName11(bus, cpu.ds, cpu.dx);
        let idx = this.findDirEntry(dir, layout, name11);
        if (idx >= 0) {
          const clus = dir[idx * 32 + 26] | (dir[idx * 32 + 27] << 8);
          this.freeChain(fat, clus);
          this.saveFat(bus, layout, fat);
        } else {
          for (let i = 0; i < layout.rootEntries; i++) {
            const b = dir[i * 32];
            if (b === 0x00 || b === 0xe5) {
              idx = i;
              break;
            }
          }
          if (idx < 0) { cpu.al = 0xff; return true; }
        }

        const off = idx * 32;
        dir.fill(0, off, off + 32);
        for (let i = 0; i < 11; i++) dir[off + i] = name11.charCodeAt(i);
        dir[off + 11] = 0x20;
        this.writeLba(bus, layout, layout.rootLba, layout.rootSectors, dir);

        if (drvByte === 0) bus.writeSegByte(cpu.ds, cpu.dx, this.defaultDrive + 1);
        bus.writeSegWord(cpu.ds, (cpu.dx + 0x0c) & 0xffff, 0);
        bus.writeSegWord(cpu.ds, (cpu.dx + 0x0e) & 0xffff, 128);
        bus.writeSegWord(cpu.ds, (cpu.dx + 0x10) & 0xffff, 0);
        bus.writeSegWord(cpu.ds, (cpu.dx + 0x12) & 0xffff, 0);
        bus.writeSegWord(cpu.ds, (cpu.dx + 0x1a) & 0xffff, 0);
        bus.writeSegByte(cpu.ds, (cpu.dx + 0x20) & 0xffff, 0);
        cpu.al = 0x00;
        return true;
      }

      case 0x17: { // Rename FCB
        const drvByte = bus.readSegByte(cpu.ds, cpu.dx);
        const layout = this.getLayout(bus, drvByte);
        if (!layout) { cpu.al = 0xff; return true; }
        const dir = this.readLba(bus, layout, layout.rootLba, layout.rootSectors);
        if (!dir) { cpu.al = 0xff; return true; }

        const oldPat = this.readFcbName11(bus, cpu.ds, cpu.dx);
        const newPat = this.readFcbName11(bus, cpu.ds, (cpu.dx + 0x10) & 0xffff);
        let renamed = 0;
        let idx = 0;
        while ((idx = this.findDirEntry(dir, layout, oldPat, idx)) >= 0) {
          const off = idx * 32;
          for (let i = 0; i < 11; i++) {
            const c = newPat.charCodeAt(i);
            if (c !== 0x3f) dir[off + i] = c;
          }
          renamed++;
          idx++;
        }
        if (renamed === 0) { cpu.al = 0xff; return true; }
        this.writeLba(bus, layout, layout.rootLba, layout.rootSectors, dir);
        cpu.al = 0x00;
        return true;
      }

      case 0x14:
      case 0x15: { // Sequential Read / Write
        const recSize = this.getFcbRecSize(bus, cpu.ds, cpu.dx);
        const curBlock = bus.readSegWord(cpu.ds, (cpu.dx + 0x0c) & 0xffff);
        const curRec = bus.readSegByte(cpu.ds, (cpu.dx + 0x20) & 0xffff);
        const recNum = curBlock * 128 + curRec;
        const res = ah === 0x14
          ? this.readRecords(bus, cpu.ds, cpu.dx, recNum, 1, recSize)
          : this.writeRecords(bus, cpu.ds, cpu.dx, recNum, 1, recSize);
        if (res.status === 0 || res.status === 3) {
          const nextRec = curRec + 1;
          if (nextRec >= 128) {
            bus.writeSegByte(cpu.ds, (cpu.dx + 0x20) & 0xffff, 0);
            bus.writeSegWord(cpu.ds, (cpu.dx + 0x0c) & 0xffff, (curBlock + 1) & 0xffff);
          } else {
            bus.writeSegByte(cpu.ds, (cpu.dx + 0x20) & 0xffff, nextRec);
          }
        }
        cpu.al = res.status;
        return true;
      }

      case 0x21:
      case 0x22: { // Random Read / Write (1 record)
        const recSize = this.getFcbRecSize(bus, cpu.ds, cpu.dx);
        const recNum = this.getFcbRandomRec(bus, cpu.ds, cpu.dx, recSize);
        const res = ah === 0x21
          ? this.readRecords(bus, cpu.ds, cpu.dx, recNum, 1, recSize)
          : this.writeRecords(bus, cpu.ds, cpu.dx, recNum, 1, recSize);
        cpu.al = res.status;
        return true;
      }

      case 0x23: { // Get File Size
        const drvByte = bus.readSegByte(cpu.ds, cpu.dx);
        const layout = this.getLayout(bus, drvByte);
        if (!layout) { cpu.al = 0xff; return true; }
        const dir = this.readLba(bus, layout, layout.rootLba, layout.rootSectors);
        if (!dir) { cpu.al = 0xff; return true; }
        const idx = this.findDirEntry(dir, layout, this.readFcbName11(bus, cpu.ds, cpu.dx));
        if (idx < 0) { cpu.al = 0xff; return true; }
        const off = idx * 32;
        const size = (dir[off + 28] | (dir[off + 29] << 8) | (dir[off + 30] << 16) | (dir[off + 31] << 24)) >>> 0;
        const recSize = this.getFcbRecSize(bus, cpu.ds, cpu.dx);
        this.setFcbRandomRec(bus, cpu.ds, cpu.dx, recSize, Math.ceil(size / recSize));
        cpu.al = 0x00;
        return true;
      }

      case 0x24: { // Set Relative Record
        const recSize = this.getFcbRecSize(bus, cpu.ds, cpu.dx);
        const curBlock = bus.readSegWord(cpu.ds, (cpu.dx + 0x0c) & 0xffff);
        const curRec = bus.readSegByte(cpu.ds, (cpu.dx + 0x20) & 0xffff);
        this.setFcbRandomRec(bus, cpu.ds, cpu.dx, recSize, curBlock * 128 + curRec);
        return true;
      }

      case 0x26: { // Create New PSP at DX
        const srcSeg = cpu.cs;
        const dstSeg = cpu.dx;
        for (let i = 0; i < 256; i++) {
          bus.writeSegByte(dstSeg, i, bus.readSegByte(srcSeg, i));
        }
        bus.writeSegWord(dstSeg, 0x0000, 0x20cd);
        bus.writeSegWord(dstSeg, 0x0002, 0x9fff);
        return true;
      }

      case 0x27:
      case 0x28: { // Random Block Read / Write
        const recSize = this.getFcbRecSize(bus, cpu.ds, cpu.dx);
        const recNum = this.getFcbRandomRec(bus, cpu.ds, cpu.dx, recSize);
        const res = ah === 0x27
          ? this.readRecords(bus, cpu.ds, cpu.dx, recNum, cpu.cx, recSize)
          : this.writeRecords(bus, cpu.ds, cpu.dx, recNum, cpu.cx, recSize);
        cpu.cx = res.recordsDone;
        const nextRec = recNum + res.recordsDone;
        this.setFcbRandomRec(bus, cpu.ds, cpu.dx, recSize, nextRec);
        bus.writeSegWord(cpu.ds, (cpu.dx + 0x0c) & 0xffff, Math.floor(nextRec / 128) & 0xffff);
        bus.writeSegByte(cpu.ds, (cpu.dx + 0x20) & 0xffff, nextRec % 128);
        cpu.al = res.status;
        return true;
      }

      case 0x29: { // Parse Filename DS:SI -> ES:DI
        const flags = cpu.al;
        let si = cpu.si;
        const di = cpu.di;

        const peek = (offset: number) => bus.readSegByte(cpu.ds, (si + offset) & 0xffff);
        if (flags & 0x01) {
          while (peek(0) === 0x20 || peek(0) === 0x09) si = (si + 1) & 0xffff;
        }

        let drvByte = 0;
        let hasWildcard = false;
        let ch0 = peek(0);
        if (peek(1) === 0x3a) {
          const upper = String.fromCharCode(ch0).toUpperCase().charCodeAt(0);
          if (upper === 0x41) drvByte = 1; // A:
          else if (upper === 0x43) drvByte = 3; // C:
          else if (upper >= 0x42 && upper <= 0x5a) drvByte = upper - 0x40;
          else {
            cpu.al = 0xff;
            return true;
          }
          si = (si + 2) & 0xffff;
        }

        if (!(flags & 0x02) || drvByte !== 0) {
          bus.writeSegByte(cpu.es, di, drvByte);
        }

        const nameBytes = new Uint8Array(8).fill(0x20);
        const extBytes = new Uint8Array(3).fill(0x20);
        let nameLen = 0;
        while (!SEPARATORS.has(peek(0))) {
          let c = peek(0);
          si = (si + 1) & 0xffff;
          if (c === 0x2a) { // '*'
            hasWildcard = true;
            while (nameLen < 8) nameBytes[nameLen++] = 0x3f;
          } else {
            if (c === 0x3f) hasWildcard = true;
            if (c >= 0x61 && c <= 0x7a) c -= 32;
            if (nameLen < 8) nameBytes[nameLen++] = c;
          }
        }

        let extLen = 0;
        if (peek(0) === 0x2e) {
          si = (si + 1) & 0xffff;
          while (!SEPARATORS.has(peek(0))) {
            let c = peek(0);
            si = (si + 1) & 0xffff;
            if (c === 0x2a) {
              hasWildcard = true;
              while (extLen < 3) extBytes[extLen++] = 0x3f;
            } else {
              if (c === 0x3f) hasWildcard = true;
              if (c >= 0x61 && c <= 0x7a) c -= 32;
              if (extLen < 3) extBytes[extLen++] = c;
            }
          }
        }

        if (!(flags & 0x04) || nameLen > 0) {
          for (let i = 0; i < 8; i++) bus.writeSegByte(cpu.es, (di + 1 + i) & 0xffff, nameBytes[i]);
        }
        if (!(flags & 0x08) || extLen > 0) {
          for (let i = 0; i < 3; i++) bus.writeSegByte(cpu.es, (di + 9 + i) & 0xffff, extBytes[i]);
        }

        cpu.si = si;
        cpu.al = hasWildcard ? 1 : 0;
        return true;
      }

      case 0x2a: { // Get Date — real wall clock
        const now = new Date();
        cpu.cx = now.getFullYear();
        cpu.dh = now.getMonth() + 1;
        cpu.dl = now.getDate();
        cpu.al = now.getDay(); // 0 = Sunday
        return true;
      }

      case 0x2c: { // Get Time — real wall clock
        const now = new Date();
        cpu.ch = now.getHours();
        cpu.cl = now.getMinutes();
        cpu.dh = now.getSeconds();
        cpu.dl = Math.floor(now.getMilliseconds() / 10);
        return true;
      }

      default:
        return false;
    }
  }

  private readRecords(
    bus: Bus8086,
    seg: number,
    off: number,
    startRec: number,
    count: number,
    recSize: number
  ): { status: number; recordsDone: number } {
    if (count === 0) return { status: 0, recordsDone: 0 };
    const drvByte = bus.readSegByte(seg, off);
    const layout = this.getLayout(bus, drvByte);
    if (!layout) return { status: 1, recordsDone: 0 };
    const fat = this.readLba(bus, layout, layout.fatLba, layout.fatSectors);
    if (!fat) return { status: 1, recordsDone: 0 };

    const fileSize =
      (bus.readSegWord(seg, (off + 0x10) & 0xffff) |
        (bus.readSegWord(seg, (off + 0x12) & 0xffff) << 16)) >>>
      0;
    const firstClus = bus.readSegWord(seg, (off + 0x1a) & 0xffff);
    const byteStart = startRec * recSize;
    if (byteStart >= fileSize) return { status: 1, recordsDone: 0 };

    const avail = Math.min(count * recSize, fileSize - byteStart);
    const data = this.readFileBytes(bus, layout, fat, firstClus, byteStart, avail);

    const fullRecords = Math.floor(avail / recSize);
    const rem = avail % recSize;
    const totalBytes = rem > 0 ? (fullRecords + 1) * recSize : fullRecords * recSize;

    for (let i = 0; i < totalBytes; i++) {
      const b = i < data.length ? data[i] : 0x00;
      bus.writeSegByte(this.dtaSeg, (this.dtaOff + i) & 0xffff, b);
    }

    if (avail < count * recSize) {
      return { status: rem > 0 ? 3 : 1, recordsDone: rem > 0 ? fullRecords + 1 : fullRecords };
    }
    return { status: 0, recordsDone: count };
  }

  private writeRecords(
    bus: Bus8086,
    seg: number,
    off: number,
    startRec: number,
    count: number,
    recSize: number
  ): { status: number; recordsDone: number } {
    const drvByte = bus.readSegByte(seg, off);
    const layout = this.getLayout(bus, drvByte);
    if (!layout) return { status: 1, recordsDone: 0 };
    const fat = this.readLba(bus, layout, layout.fatLba, layout.fatSectors);
    const dir = this.readLba(bus, layout, layout.rootLba, layout.rootSectors);
    if (!fat || !dir) return { status: 1, recordsDone: 0 };

    const firstClus = bus.readSegWord(seg, (off + 0x1a) & 0xffff);
    const oldSize =
      (bus.readSegWord(seg, (off + 0x10) & 0xffff) |
        (bus.readSegWord(seg, (off + 0x12) & 0xffff) << 16)) >>>
      0;

    if (count === 0) {
      const newSize = startRec * recSize;
      bus.writeSegWord(seg, (off + 0x10) & 0xffff, newSize & 0xffff);
      bus.writeSegWord(seg, (off + 0x12) & 0xffff, (newSize >>> 16) & 0xffff);
      return { status: 0, recordsDone: 0 };
    }

    const totalBytes = count * recSize;
    const buf = new Uint8Array(totalBytes);
    for (let i = 0; i < totalBytes; i++) {
      buf[i] = bus.readSegByte(this.dtaSeg, (this.dtaOff + i) & 0xffff);
    }

    const byteStart = startRec * recSize;
    const res = this.writeFileBytes(bus, layout, fat, firstClus, byteStart, buf);
    if (res.bytesWritten < totalBytes) return { status: 1, recordsDone: Math.floor(res.bytesWritten / recSize) };

    const newSize = Math.max(oldSize, byteStart + totalBytes);
    bus.writeSegWord(seg, (off + 0x10) & 0xffff, newSize & 0xffff);
    bus.writeSegWord(seg, (off + 0x12) & 0xffff, (newSize >>> 16) & 0xffff);
    bus.writeSegWord(seg, (off + 0x1a) & 0xffff, res.firstCluster);

    this.saveFat(bus, layout, fat);

    // Sync directory entry immediately so DIR/TYPE reflect changes before Close FCB
    const idx = this.findDirEntry(dir, layout, this.readFcbName11(bus, seg, off));
    if (idx >= 0) {
      const dOff = idx * 32;
      dir[dOff + 26] = res.firstCluster & 0xff;
      dir[dOff + 27] = (res.firstCluster >> 8) & 0xff;
      dir[dOff + 28] = newSize & 0xff;
      dir[dOff + 29] = (newSize >> 8) & 0xff;
      dir[dOff + 30] = (newSize >> 16) & 0xff;
      dir[dOff + 31] = (newSize >> 24) & 0xff;
      this.writeLba(bus, layout, layout.rootLba, layout.rootSectors, dir);
    }

    return { status: 0, recordsDone: count };
  }

  serializeState(): DosFcbSnapshot {
    return {
      dtaSeg: this.dtaSeg,
      dtaOff: this.dtaOff,
      defaultDrive: this.defaultDrive,
      findNextIndex: this.findNextIndex,
      findDrive: this.findDrive,
      findPattern: this.findPattern
    };
  }

  deserializeState(snap: DosFcbSnapshot): void {
    this.dtaSeg = snap.dtaSeg;
    this.dtaOff = snap.dtaOff;
    this.defaultDrive = snap.defaultDrive;
    this.findNextIndex = snap.findNextIndex;
    this.findDrive = snap.findDrive;
    this.findPattern = snap.findPattern;
  }
}
