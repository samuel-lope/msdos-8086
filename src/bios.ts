import { Bus8086, VRAM_START } from "./bus8086.js";
import { CPU8086, FLAG_CF, FLAG_IF, FLAG_ZF } from "./cpu8086.js";
import { DosFcbBridge, type DosFcbSnapshot } from "./dos-fcb.js";

export interface KeyEvent {
  ascii: number;
  scancode: number;
}

export interface BiosSnapshot {
  keyboardQueue: KeyEvent[];
  outputBuffer: string;
  cursorRow: number;
  cursorCol: number;
  videoMode: number;
  fcb?: DosFcbSnapshot;
}

const ASCII_TO_SCANCODE: Record<number, number> = {
  0x03: 0x2e, // Ctrl+C
  0x08: 0x0e, // Backspace
  0x09: 0x0f, // Tab
  0x0d: 0x1c, // Enter
  0x1b: 0x01, // Esc
  0x20: 0x39  // Space
};

export class BiosHLE {
  private keyboardQueue: KeyEvent[] = [];
  private outputBuffer = "";
  private cursorRow = 0;
  private cursorCol = 0;
  private videoMode = 0x03;
  pendingDiskPrefetch: { lba: number; count: number } | null = null;
  readonly fcb = new DosFcbBridge();

  reset(bus: Bus8086): void {
    this.keyboardQueue = [];
    this.outputBuffer = "";
    this.cursorRow = 0;
    this.cursorCol = 0;
    this.videoMode = 0x03;
    this.pendingDiskPrefetch = null;

    // Install IVT entries 0x00..0xFF pointing to F000:(vec * 4)
    for (let vec = 0; vec < 256; vec++) {
      const trapOff = vec * 4;
      bus.writeWord(vec * 4, trapOff);
      bus.writeWord(vec * 4 + 2, 0xf000);
      // Write IRET stub at F000:trapOff in ROM
      bus.writeRomByte(0xf0000 + trapOff, 0xcf);
    }

    // BIOS Data Area (0040:0000)
    bus.writeSegWord(0x0040, 0x0013, 640); // Conventional memory = 640 KB
    bus.writeSegByte(0x0040, 0x0049, this.videoMode);
    bus.writeSegWord(0x0040, 0x004a, 80); // 80 columns

    this.clearCgaVram(bus);
  }

  private clearCgaVram(bus: Bus8086): void {
    for (let i = 0; i < 80 * 25; i++) {
      bus.writeByte(VRAM_START + i * 2, 0x20);
      bus.writeByte(VRAM_START + i * 2 + 1, 0x07);
    }
    this.cursorRow = 0;
    this.cursorCol = 0;
  }

  private scrollUp(bus: Bus8086): void {
    for (let r = 1; r < 25; r++) {
      for (let c = 0; c < 80; c++) {
        const src = VRAM_START + (r * 80 + c) * 2;
        const dst = VRAM_START + ((r - 1) * 80 + c) * 2;
        bus.writeByte(dst, bus.readByte(src));
        bus.writeByte(dst + 1, bus.readByte(src + 1));
      }
    }
    for (let c = 0; c < 80; c++) {
      const dst = VRAM_START + (24 * 80 + c) * 2;
      bus.writeByte(dst, 0x20);
      bus.writeByte(dst + 1, 0x07);
    }
    this.cursorRow = 24;
  }

  private putTtyChar(bus: Bus8086, chCode: number): void {
    const code = chCode & 0xff;
    this.outputBuffer += String.fromCharCode(code);

    if (code === 0x0d) {
      this.cursorCol = 0;
      return;
    }
    if (code === 0x0a) {
      this.cursorRow++;
      if (this.cursorRow >= 25) this.scrollUp(bus);
      return;
    }
    if (code === 0x08) {
      if (this.cursorCol > 0) this.cursorCol--;
      return;
    }
    const cell = VRAM_START + (this.cursorRow * 80 + this.cursorCol) * 2;
    bus.writeByte(cell, code);
    bus.writeByte(cell + 1, 0x07);
    this.cursorCol++;
    if (this.cursorCol >= 80) {
      this.cursorCol = 0;
      this.cursorRow++;
      if (this.cursorRow >= 25) this.scrollUp(bus);
    }
  }

  boot(cpu: CPU8086, bus: Bus8086): boolean {
    cpu.reset();
    this.reset(bus);

    const res = bus.readSectors(0, 0, 0, 1, 1, 0x0000, 0x7c00);
    if (!res.ok) {
      cpu.halted = true;
      cpu.lastError = "Boot failed: unable to read LBA 0";
      return false;
    }
    const sig = bus.readWord(0x7c00 + 510);
    if (sig !== 0xaa55) {
      cpu.halted = true;
      cpu.lastError = `Invalid boot signature 0x${sig.toString(16).padStart(4, "0").toUpperCase()} (expected 0xAA55)`;
      return false;
    }

    cpu.cs = 0x0000;
    cpu.ip = 0x7c00;
    cpu.ds = 0x0000;
    cpu.es = 0x0000;
    cpu.ss = 0x0000;
    cpu.sp = 0x7c00;
    cpu.dl = 0x00;
    cpu.setFlag(FLAG_IF, true);
    cpu.halted = false;
    cpu.waitingForInput = false;
    return true;
  }

  enqueueKey(ascii: number, scancode?: number): void {
    const a = ascii & 0xff;
    const sc = scancode ?? ASCII_TO_SCANCODE[a] ?? 0x1e;
    this.keyboardQueue.push({ ascii: a, scancode: sc & 0xff });
  }

  enqueueAscii(text: string): void {
    for (let i = 0; i < text.length; i++) {
      const code = text.charCodeAt(i);
      this.enqueueKey(code === 0x0a ? 0x0d : code);
    }
  }

  clearInputQueue(): void {
    this.keyboardQueue = [];
  }

  hasPendingKeys(): boolean {
    return this.keyboardQueue.length > 0;
  }

  drainOutput(): string {
    const out = this.outputBuffer;
    this.outputBuffer = "";
    return out;
  }

  handleInterrupt(vector: number, cpu: CPU8086, bus: Bus8086): boolean {
    switch (vector & 0xff) {
      case 0x10:
        return this.handleInt10(cpu, bus);
      case 0x12:
        cpu.ax = 640;
        return true;
      case 0x13:
        return this.handleInt13(cpu, bus);
      case 0x16:
        return this.handleInt16(cpu);
      case 0x18: {
        const msg =
          "\r\nIBM PC Cassette BASIC ROM (F600:0000) not present.\r\nRun TBASIC for standalone 8086 BASIC.\r\n";
        for (let i = 0; i < msg.length; i++) {
          this.putTtyChar(bus, msg.charCodeAt(i));
        }
        cpu.irq(bus, 0x20);
        return true;
      }
      case 0x19:
        this.boot(cpu, bus);
        return true;
      case 0x1a:
        if (cpu.ah === 0x00) {
          // Timer ticks since midnight at 18.2065 Hz (PIT 1193182/65536),
          // from the real wall clock — matches INT 21h AH=2Ah/2Ch.
          const now = new Date();
          const msSinceMidnight =
            ((now.getHours() * 60 + now.getMinutes()) * 60 + now.getSeconds()) * 1000 +
            now.getMilliseconds();
          const ticks = Math.floor((msSinceMidnight * 1193182) / 65536000) & 0xffffffff;
          cpu.cx = (ticks >>> 16) & 0xffff;
          cpu.dx = ticks & 0xffff;
          cpu.al = 0;
        }
        return true;
      case 0x21:
        return this.handleInt21Bridge(cpu, bus);
      case 0x2e:
        this.fcb.handleExtendedInt21(cpu, bus);
        return true;
      default:
        // Unhandled BIOS vector: clean IRET
        return true;
    }
  }

  private handleInt10(cpu: CPU8086, bus: Bus8086): boolean {
    switch (cpu.ah) {
      case 0x00: // Set video mode / clear screen
        this.videoMode = cpu.al & 0x7f;
        this.clearCgaVram(bus);
        this.outputBuffer += "\x1b[2J\x1b[H";
        break;
      case 0x02: // Set cursor position
        this.cursorRow = Math.min(24, cpu.dh);
        this.cursorCol = Math.min(79, cpu.dl);
        break;
      case 0x03: // Get cursor position
        cpu.dh = this.cursorRow;
        cpu.dl = this.cursorCol;
        cpu.cx = 0x0607;
        break;
      case 0x06: // Scroll up
        if (cpu.al === 0) this.clearCgaVram(bus);
        else this.scrollUp(bus);
        break;
      case 0x0e: // Teletype output
        this.putTtyChar(bus, cpu.al);
        break;
      case 0x0f: // Get video mode
        cpu.al = this.videoMode;
        cpu.ah = 80;
        cpu.bh = 0;
        break;
    }
    return true;
  }

  private handleInt13(cpu: CPU8086, bus: Bus8086): boolean {
    const drive = cpu.dl;
    switch (cpu.ah) {
      case 0x00: // Reset disk
        if (drive === 0x80 && !bus.getDriveC()) {
          cpu.ah = 0x01;
          cpu.setFlag(FLAG_CF, true);
        } else {
          cpu.ah = 0;
          cpu.setFlag(FLAG_CF, false);
        }
        break;
      case 0x02: { // Read sectors
        const count = cpu.al;
        const cyl = cpu.ch | ((cpu.cl & 0xc0) << 2);
        const sec = cpu.cl & 0x3f;
        const head = cpu.dh;
        const res = bus.readSectors(drive, cyl, head, sec, count, cpu.es, cpu.bx);
        if (res.needsPrefetch) {
          this.pendingDiskPrefetch = res.needsPrefetch;
          return false; // Pause at INT 13h trap until R2 prefetch completes
        }
        cpu.ah = res.status;
        cpu.al = res.sectorsTransferred;
        cpu.setFlag(FLAG_CF, !res.ok);
        break;
      }
      case 0x03: { // Write sectors
        const count = cpu.al;
        const cyl = cpu.ch | ((cpu.cl & 0xc0) << 2);
        const sec = cpu.cl & 0x3f;
        const head = cpu.dh;
        const res = bus.writeSectors(drive, cyl, head, sec, count, cpu.es, cpu.bx);
        if (res.needsPrefetch) {
          this.pendingDiskPrefetch = res.needsPrefetch;
          return false; // Pause at INT 13h trap until R2 prefetch completes
        }
        cpu.ah = res.status;
        cpu.al = res.sectorsTransferred;
        cpu.setFlag(FLAG_CF, !res.ok);
        break;
      }
      case 0x08: { // Get drive parameters
        if (drive !== 0 && !(drive === 0x80 && bus.getDriveC())) {
          cpu.ah = 0x07;
          cpu.setFlag(FLAG_CF, true);
          break;
        }
        const geom = bus.getGeometry(drive);
        cpu.ah = 0;
        cpu.ch = (geom.cylinders - 1) & 0xff;
        cpu.cl = geom.sectorsPerTrack & 0x3f;
        cpu.dh = (geom.heads - 1) & 0xff;
        cpu.dl = 1;
        cpu.setFlag(FLAG_CF, false);
        break;
      }
      default:
        cpu.ah = 0x01;
        cpu.setFlag(FLAG_CF, true);
        break;
    }
    return true;
  }

  private handleInt16(cpu: CPU8086): boolean {
    const fn = cpu.ah;
    if (fn === 0x00 || fn === 0x10) {
      if (this.keyboardQueue.length === 0) {
        cpu.waitingForInput = true;
        return false; // Pause at F000:0058 until a key arrives
      }
      const ev = this.keyboardQueue.shift()!;
      cpu.al = ev.ascii;
      cpu.ah = ev.scancode;
      cpu.waitingForInput = false;
      return true;
    }
    if (fn === 0x01 || fn === 0x11) {
      if (this.keyboardQueue.length === 0) {
        cpu.setFlag(FLAG_ZF, true);
      } else {
        const ev = this.keyboardQueue[0];
        cpu.al = ev.ascii;
        cpu.ah = ev.scancode;
        cpu.setFlag(FLAG_ZF, false);
      }
      return true;
    }
    return true;
  }

  private handleInt21Bridge(cpu: CPU8086, bus: Bus8086): boolean {
    // Diagnostic fallback if guest kernel hasn't installed INT 21h yet
    switch (cpu.ah) {
      case 0x02:
        this.putTtyChar(bus, cpu.dl);
        break;
      case 0x09: {
        let off = cpu.dx;
        for (let i = 0; i < 4096; i++) {
          const ch = bus.readSegByte(cpu.ds, off);
          if (ch === 0x24) break; // '$'
          this.putTtyChar(bus, ch);
          off = (off + 1) & 0xffff;
        }
        break;
      }
      case 0x30:
        cpu.al = 1;
        cpu.ah = 25;
        cpu.bx = 0;
        cpu.cx = 0;
        break;
      default:
        this.fcb.handleExtendedInt21(cpu, bus);
        break;
    }
    return true;
  }

  serializeBios(): BiosSnapshot {
    return {
      keyboardQueue: this.keyboardQueue.map((k) => ({ ...k })),
      outputBuffer: this.outputBuffer,
      cursorRow: this.cursorRow,
      cursorCol: this.cursorCol,
      videoMode: this.videoMode,
      fcb: this.fcb.serializeState()
    };
  }

  deserializeBios(snap: BiosSnapshot): void {
    this.keyboardQueue = snap.keyboardQueue.map((k) => ({ ...k }));
    this.outputBuffer = snap.outputBuffer;
    this.cursorRow = snap.cursorRow;
    this.cursorCol = snap.cursorCol;
    this.videoMode = snap.videoMode;
    if (snap.fcb) {
      this.fcb.deserializeState(snap.fcb);
    }
  }
}
