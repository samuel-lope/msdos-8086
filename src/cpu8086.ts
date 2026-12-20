import { Bus8086, ROM_START } from "./bus8086.js";

export const FLAG_CF = 0x0001;
export const FLAG_PF = 0x0004;
export const FLAG_AF = 0x0010;
export const FLAG_ZF = 0x0040;
export const FLAG_SF = 0x0080;
export const FLAG_TF = 0x0100;
export const FLAG_IF = 0x0200;
export const FLAG_DF = 0x0400;
export const FLAG_OF = 0x0800;

const PARITY_TABLE = new Uint8Array(256);
for (let i = 0; i < 256; i++) {
  let bits = 0;
  for (let b = 0; b < 8; b++) {
    if (i & (1 << b)) bits++;
  }
  PARITY_TABLE[i] = bits % 2 === 0 ? 1 : 0;
}

export interface CpuSnapshot {
  ax: number;
  bx: number;
  cx: number;
  dx: number;
  sp: number;
  bp: number;
  si: number;
  di: number;
  ip: number;
  cs: number;
  ds: number;
  es: number;
  ss: number;
  flags: number;
  halted: boolean;
  waitingForInput: boolean;
  cycles: number;
  lastError: string | null;
}

export type BiosTrapHandler = (vector: number, cpu: CPU8086, bus: Bus8086) => boolean;

export class CPU8086 {
  ax = 0;
  bx = 0;
  cx = 0;
  dx = 0;
  sp = 0;
  bp = 0;
  si = 0;
  di = 0;
  ip = 0;
  cs = 0xffff;
  ds = 0;
  es = 0;
  ss = 0;

  // Phase A: flags live as individual fields (one boolean store per flag
  // update, no read-modify-write of a packed word). The packed 8086 flags
  // word is materialized lazily by the `flags` accessor — the only places
  // that need it are PUSHF, LAHF, snapshots/status and interrupt frames.
  fCF = false;
  fPF = false;
  fAF = false;
  fZF = false;
  fSF = false;
  fTF = false;
  fIF = false;
  fDF = false;
  fOF = false;

  get flags(): number {
    return (
      (this.fCF ? FLAG_CF : 0) |
      (this.fPF ? FLAG_PF : 0) |
      (this.fAF ? FLAG_AF : 0) |
      (this.fZF ? FLAG_ZF : 0) |
      (this.fSF ? FLAG_SF : 0) |
      (this.fTF ? FLAG_TF : 0) |
      (this.fIF ? FLAG_IF : 0) |
      (this.fDF ? FLAG_DF : 0) |
      (this.fOF ? FLAG_OF : 0) |
      0x0002
    );
  }

  set flags(v: number) {
    this.fCF = (v & FLAG_CF) !== 0;
    this.fPF = (v & FLAG_PF) !== 0;
    this.fAF = (v & FLAG_AF) !== 0;
    this.fZF = (v & FLAG_ZF) !== 0;
    this.fSF = (v & FLAG_SF) !== 0;
    this.fTF = (v & FLAG_TF) !== 0;
    this.fIF = (v & FLAG_IF) !== 0;
    this.fDF = (v & FLAG_DF) !== 0;
    this.fOF = (v & FLAG_OF) !== 0;
  }

  // Phase A: segment bases cached per step (segments cannot change in the
  // middle of an instruction in any way that affects that same instruction's
  // remaining accesses: LES/LDS/MOV-seg/far transfers all write segments
  // last). Synced at the top of step() from the segment registers.
  private csBase = 0xffff0;
  private dsBase = 0;
  private esBase = 0;
  private ssBase = 0;

  // Phase A: allocation-free ModRM decode — results land in these scratch
  // fields instead of a fresh object per instruction. No call site decodes
  // twice while still using the previous result (audited), so sharing the
  // scratch is safe.
  private mMod = 0;
  private mReg = 0;
  private mRm = 0;
  private mPhys = 0; // physical address of the r/m operand (mod != 3)
  private mOff = 0; // 16-bit offset of the r/m operand
  private mBase = 0; // segment base used for the r/m operand

  halted = false;
  waitingForInput = false;
  cycles = 0;
  lastError: string | null = null;

  onBiosTrap?: BiosTrapHandler;

  reset(): void {
    this.ax = 0;
    this.bx = 0;
    this.cx = 0;
    this.dx = 0;
    this.sp = 0;
    this.bp = 0;
    this.si = 0;
    this.di = 0;
    this.ip = 0x0000;
    this.cs = 0xffff;
    this.ds = 0;
    this.es = 0;
    this.ss = 0;
    this.flags = 0x0002;
    this.halted = false;
    this.waitingForInput = false;
    this.cycles = 0;
    this.lastError = null;
  }

  get al(): number { return this.ax & 0xff; }
  set al(v: number) { this.ax = (this.ax & 0xff00) | (v & 0xff); }
  get ah(): number { return (this.ax >> 8) & 0xff; }
  set ah(v: number) { this.ax = (this.ax & 0x00ff) | ((v & 0xff) << 8); }

  get cl(): number { return this.cx & 0xff; }
  set cl(v: number) { this.cx = (this.cx & 0xff00) | (v & 0xff); }
  get ch(): number { return (this.cx >> 8) & 0xff; }
  set ch(v: number) { this.cx = (this.cx & 0x00ff) | ((v & 0xff) << 8); }

  get dl(): number { return this.dx & 0xff; }
  set dl(v: number) { this.dx = (this.dx & 0xff00) | (v & 0xff); }
  get dh(): number { return (this.dx >> 8) & 0xff; }
  set dh(v: number) { this.dx = (this.dx & 0x00ff) | ((v & 0xff) << 8); }

  get bl(): number { return this.bx & 0xff; }
  set bl(v: number) { this.bx = (this.bx & 0xff00) | (v & 0xff); }
  get bh(): number { return (this.bx >> 8) & 0xff; }
  set bh(v: number) { this.bx = (this.bx & 0x00ff) | ((v & 0xff) << 8); }

  getFlag(mask: number): boolean {
    switch (mask) {
      case FLAG_CF: return this.fCF;
      case FLAG_PF: return this.fPF;
      case FLAG_AF: return this.fAF;
      case FLAG_ZF: return this.fZF;
      case FLAG_SF: return this.fSF;
      case FLAG_TF: return this.fTF;
      case FLAG_IF: return this.fIF;
      case FLAG_DF: return this.fDF;
      case FLAG_OF: return this.fOF;
      default: return false;
    }
  }

  setFlag(mask: number, on: boolean): void {
    switch (mask) {
      case FLAG_CF: this.fCF = on; break;
      case FLAG_PF: this.fPF = on; break;
      case FLAG_AF: this.fAF = on; break;
      case FLAG_ZF: this.fZF = on; break;
      case FLAG_SF: this.fSF = on; break;
      case FLAG_TF: this.fTF = on; break;
      case FLAG_IF: this.fIF = on; break;
      case FLAG_DF: this.fDF = on; break;
      case FLAG_OF: this.fOF = on; break;
    }
  }

  private getReg8(idx: number): number {
    switch (idx & 7) {
      case 0: return this.al;
      case 1: return this.cl;
      case 2: return this.dl;
      case 3: return this.bl;
      case 4: return this.ah;
      case 5: return this.ch;
      case 6: return this.dh;
      case 7: return this.bh;
      default: return 0;
    }
  }

  private setReg8(idx: number, val: number): void {
    const v = val & 0xff;
    switch (idx & 7) {
      case 0: this.al = v; break;
      case 1: this.cl = v; break;
      case 2: this.dl = v; break;
      case 3: this.bl = v; break;
      case 4: this.ah = v; break;
      case 5: this.ch = v; break;
      case 6: this.dh = v; break;
      case 7: this.bh = v; break;
    }
  }

  private getReg16(idx: number): number {
    switch (idx & 7) {
      case 0: return this.ax;
      case 1: return this.cx;
      case 2: return this.dx;
      case 3: return this.bx;
      case 4: return this.sp;
      case 5: return this.bp;
      case 6: return this.si;
      case 7: return this.di;
      default: return 0;
    }
  }

  private setReg16(idx: number, val: number): void {
    const v = val & 0xffff;
    switch (idx & 7) {
      case 0: this.ax = v; break;
      case 1: this.cx = v; break;
      case 2: this.dx = v; break;
      case 3: this.bx = v; break;
      case 4: this.sp = v; break;
      case 5: this.bp = v; break;
      case 6: this.si = v; break;
      case 7: this.di = v; break;
    }
  }

  private getSeg(idx: number): number {
    switch (idx & 3) {
      case 0: return this.es;
      case 1: return this.cs;
      case 2: return this.ss;
      case 3: return this.ds;
      default: return 0;
    }
  }

  private setSeg(idx: number, val: number): void {
    const v = val & 0xffff;
    switch (idx & 3) {
      case 0: this.es = v; break;
      case 1: this.cs = v; break;
      case 2: this.ss = v; break;
      case 3: this.ds = v; break;
    }
  }

  private fetchByte(bus: Bus8086): number {
    const b = bus.ram[(this.csBase + this.ip) & 0xfffff];
    this.ip = (this.ip + 1) & 0xffff;
    return b;
  }

  private fetchSignedByte(bus: Bus8086): number {
    const b = this.fetchByte(bus);
    return b & 0x80 ? b - 256 : b;
  }

  private fetchWord(bus: Bus8086): number {
    const lo = this.fetchByte(bus);
    const hi = this.fetchByte(bus);
    return (lo | (hi << 8)) & 0xffff;
  }

  private fetchSignedWord(bus: Bus8086): number {
    const w = this.fetchWord(bus);
    return w & 0x8000 ? w - 65536 : w;
  }

  push(bus: Bus8086, val: number): void {
    this.sp = (this.sp - 2) & 0xffff;
    const v = val & 0xffff;
    bus.writeByte((this.ssBase + this.sp) & 0xfffff, v & 0xff);
    bus.writeByte((this.ssBase + ((this.sp + 1) & 0xffff)) & 0xfffff, (v >> 8) & 0xff);
  }

  pop(bus: Bus8086): number {
    const lo = bus.ram[(this.ssBase + this.sp) & 0xfffff];
    const hi = bus.ram[(this.ssBase + ((this.sp + 1) & 0xffff)) & 0xfffff];
    this.sp = (this.sp + 2) & 0xffff;
    return lo | (hi << 8);
  }

  irq(bus: Bus8086, vector: number): boolean {
    const vec = vector & 0xff;
    const newIp = bus.readWord(vec * 4);
    const newCs = bus.readWord(vec * 4 + 2);
    if (newCs === 0 && newIp === 0) {
      this.halted = true;
      this.lastError = `Null IVT vector 0x${vec.toString(16).padStart(2, "0").toUpperCase()}`;
      return false;
    }
    this.push(bus, this.flags | 0xf000); // bits 12-15 read as 1 on the 8086
    this.push(bus, this.cs);
    this.push(bus, this.ip);
    this.fIF = false;
    this.fTF = false;
    this.cs = newCs;
    this.ip = newIp;
    this.halted = false;
    return true;
  }

  private decodeModRM(bus: Bus8086, segOverride: number | null): void {
    const modrm = this.fetchByte(bus);
    const mod = (modrm >> 6) & 3;
    const reg = (modrm >> 3) & 7;
    const rm = modrm & 7;
    this.mMod = mod;
    this.mReg = reg;
    this.mRm = rm;

    if (mod === 3) {
      this.mPhys = 0;
      this.mOff = 0;
      this.mBase = 0;
      return;
    }

    let base = this.dsBase;
    let off = 0;

    if (mod === 0 && rm === 6) {
      off = this.fetchWord(bus);
    } else {
      switch (rm) {
        case 0: off = (this.bx + this.si) & 0xffff; break;
        case 1: off = (this.bx + this.di) & 0xffff; break;
        case 2: off = (this.bp + this.si) & 0xffff; base = this.ssBase; break;
        case 3: off = (this.bp + this.di) & 0xffff; base = this.ssBase; break;
        case 4: off = this.si; break;
        case 5: off = this.di; break;
        case 6: off = this.bp; base = this.ssBase; break;
        case 7: off = this.bx; break;
      }
      if (mod === 1) {
        off = (off + this.fetchSignedByte(bus)) & 0xffff;
      } else if (mod === 2) {
        off = (off + this.fetchSignedWord(bus)) & 0xffff;
      }
    }

    if (segOverride !== null) base = (segOverride << 4) & 0xfffff;
    this.mBase = base;
    this.mOff = off;
    this.mPhys = (base + off) & 0xfffff;
  }

  private readRM8(bus: Bus8086): number {
    return this.mMod === 3 ? this.getReg8(this.mRm) : bus.ram[this.mPhys];
  }

  private writeRM8(bus: Bus8086, val: number): void {
    if (this.mMod === 3) this.setReg8(this.mRm, val);
    else bus.writeByte(this.mPhys, val);
  }

  private readRM16(bus: Bus8086): number {
    if (this.mMod === 3) return this.getReg16(this.mRm);
    const lo = bus.ram[this.mPhys];
    const hi = bus.ram[(this.mBase + ((this.mOff + 1) & 0xffff)) & 0xfffff];
    return lo | (hi << 8);
  }

  private writeRM16(bus: Bus8086, val: number): void {
    if (this.mMod === 3) {
      this.setReg16(this.mRm, val);
      return;
    }
    const v = val & 0xffff;
    bus.writeByte(this.mPhys, v & 0xff);
    bus.writeByte((this.mBase + ((this.mOff + 1) & 0xffff)) & 0xfffff, (v >> 8) & 0xff);
  }

  /** Word read at base+off2 (far-pointer second word, offset wraps in-segment). */
  private readRM16AtPlus2(bus: Bus8086): number {
    const base = this.mBase + ((this.mOff + 2) & 0xffff);
    const lo = bus.ram[base & 0xfffff];
    const hi = bus.ram[(this.mBase + ((this.mOff + 3) & 0xffff)) & 0xfffff];
    return lo | (hi << 8);
  }

  private updateSZP8(res: number): void {
    const r = res & 0xff;
    this.fZF = r === 0;
    this.fSF = (r & 0x80) !== 0;
    this.fPF = PARITY_TABLE[r] === 1;
  }

  private updateSZP16(res: number): void {
    const r = res & 0xffff;
    this.fZF = r === 0;
    this.fSF = (r & 0x8000) !== 0;
    this.fPF = PARITY_TABLE[r & 0xff] === 1;
  }

  private alu8(op: number, a: number, b: number): number {
    const carry = this.fCF ? 1 : 0;
    let res = 0;
    switch (op & 7) {
      case 0: // ADD
        res = a + b;
        this.fCF = res > 0xff;
        this.fAF = ((a ^ b ^ res) & 0x10) !== 0;
        this.fOF = (((a ^ res) & (b ^ res)) & 0x80) !== 0;
        this.updateSZP8(res);
        return res & 0xff;
      case 1: // OR
        res = (a | b) & 0xff;
        this.fCF = false;
        this.fOF = false;
        this.fAF = false; // 8086 silicon clears AF on logic ops (Intel docs: "undefined")
        this.updateSZP8(res);
        return res;
      case 2: // ADC
        res = a + b + carry;
        this.fCF = res > 0xff;
        this.fAF = ((a ^ b ^ res) & 0x10) !== 0;
        this.fOF = (((a ^ res) & (b ^ res)) & 0x80) !== 0;
        this.updateSZP8(res);
        return res & 0xff;
      case 3: // SBB
        res = a - b - carry;
        this.fCF = res < 0;
        this.fAF = ((a ^ b ^ res) & 0x10) !== 0;
        this.fOF = (((a ^ b) & (a ^ res)) & 0x80) !== 0;
        this.updateSZP8(res);
        return res & 0xff;
      case 4: // AND
        res = (a & b) & 0xff;
        this.fCF = false;
        this.fOF = false;
        this.fAF = false; // idem OR
        this.updateSZP8(res);
        return res;
      case 5: // SUB
      case 7: // CMP
        res = a - b;
        this.fCF = res < 0;
        this.fAF = ((a ^ b ^ res) & 0x10) !== 0;
        this.fOF = (((a ^ b) & (a ^ res)) & 0x80) !== 0;
        this.updateSZP8(res);
        return op === 7 ? a : res & 0xff;
      case 6: // XOR
        res = (a ^ b) & 0xff;
        this.fCF = false;
        this.fOF = false;
        this.fAF = false; // idem OR
        this.updateSZP8(res);
        return res;
      default:
        return a;
    }
  }

  private alu16(op: number, a: number, b: number): number {
    const carry = this.fCF ? 1 : 0;
    let res = 0;
    switch (op & 7) {
      case 0: // ADD
        res = a + b;
        this.fCF = res > 0xffff;
        this.fAF = ((a ^ b ^ res) & 0x10) !== 0;
        this.fOF = (((a ^ res) & (b ^ res)) & 0x8000) !== 0;
        this.updateSZP16(res);
        return res & 0xffff;
      case 1: // OR
        res = (a | b) & 0xffff;
        this.fCF = false;
        this.fOF = false;
        this.fAF = false; // 8086 silicon clears AF on logic ops
        this.updateSZP16(res);
        return res;
      case 2: // ADC
        res = a + b + carry;
        this.fCF = res > 0xffff;
        this.fAF = ((a ^ b ^ res) & 0x10) !== 0;
        this.fOF = (((a ^ res) & (b ^ res)) & 0x8000) !== 0;
        this.updateSZP16(res);
        return res & 0xffff;
      case 3: // SBB
        res = a - b - carry;
        this.fCF = res < 0;
        this.fAF = ((a ^ b ^ res) & 0x10) !== 0;
        this.fOF = (((a ^ b) & (a ^ res)) & 0x8000) !== 0;
        this.updateSZP16(res);
        return res & 0xffff;
      case 4: // AND
        res = (a & b) & 0xffff;
        this.fCF = false;
        this.fOF = false;
        this.fAF = false; // idem OR
        this.updateSZP16(res);
        return res;
      case 5: // SUB
      case 7: // CMP
        res = a - b;
        this.fCF = res < 0;
        this.fAF = ((a ^ b ^ res) & 0x10) !== 0;
        this.fOF = (((a ^ b) & (a ^ res)) & 0x8000) !== 0;
        this.updateSZP16(res);
        return op === 7 ? a : res & 0xffff;
      case 6: // XOR
        res = (a ^ b) & 0xffff;
        this.fCF = false;
        this.fOF = false;
        this.fAF = false; // idem OR
        this.updateSZP16(res);
        return res;
      default:
        return a;
    }
  }

  // Phase A: shifts/rotates by formula instead of per-bit loops. Every
  // formula reproduces the FINAL flag state of the old per-bit loop exactly
  // (the loop passed SingleStepTests/8088 3,007,000/3,007,000): SZP comes
  // from the final value, OF is the value the last loop iteration computed,
  // and AF is never touched by any shift/rotate.
  private shift8(op: number, val: number, count: number): number {
    const cnt = count & 0xff; // 8086 uses the full count (masking to 5 bits is an 80286+ behavior)
    if (cnt === 0) return val & 0xff;
    // SETMO: on the 8086 the shift group /6 is not SAL — it sets the operand to
    // all ones and reports flags of the all-ones result (CF=0, SF=1, ZF=0, PF=1;
    // AF/OF undefined). Verified against SingleStepTests/8088 (D0-D3 /6).
    if ((op & 7) === 6) {
      this.fCF = false;
      this.updateSZP8(0xff);
      return 0xff;
    }
    const v = val & 0xff;
    switch (op & 7) {
      case 0: { // ROL
        const k = cnt % 8;
        const r = k === 0 ? v : ((v << k) | (v >> (8 - k))) & 0xff;
        this.fCF = (r & 1) === 1;
        this.fOF = (((r >> 7) & 1) ^ (r & 1)) === 1;
        return r;
      }
      case 1: { // ROR
        const k = cnt % 8;
        const r = k === 0 ? v : ((v >> k) | (v << (8 - k))) & 0xff;
        this.fCF = (r & 0x80) !== 0;
        this.fOF = (((r >> 7) ^ (r >> 6)) & 1) === 1;
        return r;
      }
      case 2: { // RCL (ring of 9 bits through CF)
        const ring = ((this.fCF ? 1 : 0) << 8) | v;
        const k = cnt % 9;
        const rot = k === 0 ? ring : ((ring << k) | (ring >> (9 - k))) & 0x1ff;
        this.fCF = ((rot >> 8) & 1) === 1;
        const r = rot & 0xff;
        this.fOF = (((r >> 7) & 1) ^ ((rot >> 8) & 1)) === 1;
        return r;
      }
      case 3: { // RCR (ring of 9 bits through CF)
        const ring = ((this.fCF ? 1 : 0) << 8) | v;
        const k = cnt % 9;
        const rot = k === 0 ? ring : ((ring >> k) | (ring << (9 - k))) & 0x1ff;
        this.fCF = ((rot >> 8) & 1) === 1;
        const r = rot & 0xff;
        this.fOF = (((r >> 7) ^ (r >> 6)) & 1) === 1;
        return r;
      }
      case 4: { // SHL/SAL
        if (cnt > 8) {
          this.fCF = false;
          this.fOF = false;
          this.updateSZP8(0);
          return 0;
        }
        const r = (v << cnt) & 0xff;
        this.fCF = ((v >> (8 - cnt)) & 1) === 1;
        this.fOF = (((r >> 7) & 1) ^ ((v >> (8 - cnt)) & 1)) === 1;
        this.updateSZP8(r);
        return r;
      }
      case 5: { // SHR
        if (cnt > 8) {
          this.fCF = false;
          this.fOF = false;
          this.updateSZP8(0);
          return 0;
        }
        const r = v >> cnt;
        this.fCF = ((v >> (cnt - 1)) & 1) === 1;
        this.fOF = cnt === 1 ? (v & 0x80) !== 0 : false;
        this.updateSZP8(r);
        return r;
      }
      case 7: { // SAR
        const sign = (v & 0x80) !== 0;
        if (cnt > 8) {
          const r = sign ? 0xff : 0;
          this.fCF = sign;
          this.fOF = false;
          this.updateSZP8(r);
          return r;
        }
        const sv = sign ? v - 0x100 : v;
        const r = (sv >> cnt) & 0xff;
        this.fCF = ((v >> (cnt - 1)) & 1) === 1;
        this.fOF = false;
        this.updateSZP8(r);
        return r;
      }
      default:
        return v;
    }
  }

  private shift16(op: number, val: number, count: number): number {
    const cnt = count & 0xff; // 8086 uses the full count (no 5-bit mask)
    if (cnt === 0) return val & 0xffff;
    // SETMO (see shift8): /6 sets the operand to all ones.
    if ((op & 7) === 6) {
      this.fCF = false;
      this.updateSZP16(0xffff);
      return 0xffff;
    }
    const v = val & 0xffff;
    switch (op & 7) {
      case 0: { // ROL
        const k = cnt % 16;
        const r = k === 0 ? v : ((v << k) | (v >> (16 - k))) & 0xffff;
        this.fCF = (r & 1) === 1;
        this.fOF = (((r >> 15) & 1) ^ (r & 1)) === 1;
        return r;
      }
      case 1: { // ROR
        const k = cnt % 16;
        const r = k === 0 ? v : ((v >> k) | (v << (16 - k))) & 0xffff;
        this.fCF = (r & 0x8000) !== 0;
        this.fOF = (((r >> 15) ^ (r >> 14)) & 1) === 1;
        return r;
      }
      case 2: { // RCL (ring of 17 bits through CF)
        const ring = ((this.fCF ? 1 : 0) << 16) | v;
        const k = cnt % 17;
        const rot = k === 0 ? ring : ((ring << k) | (ring >> (17 - k))) & 0x1ffff;
        this.fCF = ((rot >> 16) & 1) === 1;
        const r = rot & 0xffff;
        this.fOF = (((r >> 15) & 1) ^ ((rot >> 16) & 1)) === 1;
        return r;
      }
      case 3: { // RCR (ring of 17 bits through CF)
        const ring = ((this.fCF ? 1 : 0) << 16) | v;
        const k = cnt % 17;
        const rot = k === 0 ? ring : ((ring >> k) | (ring << (17 - k))) & 0x1ffff;
        this.fCF = ((rot >> 16) & 1) === 1;
        const r = rot & 0xffff;
        this.fOF = (((r >> 15) ^ (r >> 14)) & 1) === 1;
        return r;
      }
      case 4: { // SHL/SAL
        if (cnt > 16) {
          this.fCF = false;
          this.fOF = false;
          this.updateSZP16(0);
          return 0;
        }
        const r = (v << cnt) & 0xffff;
        this.fCF = ((v >> (16 - cnt)) & 1) === 1;
        this.fOF = (((r >> 15) & 1) ^ ((v >> (16 - cnt)) & 1)) === 1;
        this.updateSZP16(r);
        return r;
      }
      case 5: { // SHR
        if (cnt > 16) {
          this.fCF = false;
          this.fOF = false;
          this.updateSZP16(0);
          return 0;
        }
        const r = v >> cnt;
        this.fCF = ((v >> (cnt - 1)) & 1) === 1;
        this.fOF = cnt === 1 ? (v & 0x8000) !== 0 : false;
        this.updateSZP16(r);
        return r;
      }
      case 7: { // SAR
        const sign = (v & 0x8000) !== 0;
        if (cnt > 16) {
          const r = sign ? 0xffff : 0;
          this.fCF = sign;
          this.fOF = false;
          this.updateSZP16(r);
          return r;
        }
        const sv = sign ? v - 0x10000 : v;
        const r = (sv >> cnt) & 0xffff;
        this.fCF = ((v >> (cnt - 1)) & 1) === 1;
        this.fOF = false;
        this.updateSZP16(r);
        return r;
      }
      default:
        return v;
    }
  }

  /** REP MOVS as one block copy. Guards (any failure -> per-element loop):
   *  no in-segment offset wrap, no 1 MB physical wrap, destination does not
   *  intersect the ROM area (per-byte writes there are dropped), and the
   *  source/destination spans do not overlap (an overlapping per-element
   *  copy reads bytes it just wrote — different result). */
  private fastMovs(bus: Bus8086, op: number, segOvr: number | null): boolean {
    const size = op & 1 ? 2 : 1;
    const total = this.cx * size;
    const srcBase = segOvr !== null ? (segOvr << 4) & 0xfffff : this.dsBase;
    let srcStart: number;
    let dstStart: number;
    if (!this.fDF) {
      if (this.si + total > 0x10000 || this.di + total > 0x10000) return false;
      srcStart = srcBase + this.si;
      dstStart = this.esBase + this.di;
    } else {
      const span = total - size;
      if (this.si < span || this.di < span) return false;
      srcStart = srcBase + this.si - span;
      dstStart = this.esBase + this.di - span;
    }
    if (srcStart + total > 0x100000 || dstStart + total > 0x100000) return false;
    if (dstStart + total > ROM_START && dstStart < 0x100000) return false;
    if (srcStart < dstStart + total && dstStart < srcStart + total) return false;
    bus.moveBytesPhys(dstStart, srcStart, total);
    const adv = this.fDF ? -total : total;
    this.si = (this.si + adv) & 0xffff;
    this.di = (this.di + adv) & 0xffff;
    this.cx = 0;
    return true;
  }

  /** REP STOS as one block fill. Same wrap/ROM guards as fastMovs. */
  private fastStos(bus: Bus8086, op: number): boolean {
    const word = (op & 1) !== 0;
    const size = word ? 2 : 1;
    const total = this.cx * size;
    let dstStart: number;
    if (!this.fDF) {
      if (this.di + total > 0x10000) return false;
      dstStart = this.esBase + this.di;
    } else {
      const span = total - size;
      if (this.di < span) return false;
      dstStart = this.esBase + this.di - span;
    }
    if (dstStart + total > 0x100000) return false;
    if (dstStart + total > ROM_START && dstStart < 0x100000) return false;
    const pattern = word ? new Uint8Array([this.al, this.ah]) : new Uint8Array([this.al]);
    bus.fillBytesPhys(dstStart, total, pattern);
    this.di = (this.di + (this.fDF ? -total : total)) & 0xffff;
    this.cx = 0;
    return true;
  }

  /** REP LODS: only the last element read survives in AL/AX, so the whole
   *  repetition collapses into one read at the final offset. No writes, so
   *  no guards are needed (offset arithmetic is modular, as in the loop). */
  private fastLods(bus: Bus8086, op: number, segOvr: number | null): void {
    const size = op & 1 ? 2 : 1;
    const step = this.fDF ? -size : size;
    const lastOff = (this.si + (this.cx - 1) * step) & 0xffff;
    if (op & 1) this.ax = bus.readSegWord(segOvr ?? this.ds, lastOff);
    else this.al = bus.readSegByte(segOvr ?? this.ds, lastOff);
    this.si = (this.si + this.cx * step) & 0xffff;
    this.cx = 0;
  }

  private evalCond(cc: number): boolean {
    const cf = this.fCF;
    const pf = this.fPF;
    const zf = this.fZF;
    const sf = this.fSF;
    const of = this.fOF;
    switch (cc & 0x0f) {
      case 0x0: return of;
      case 0x1: return !of;
      case 0x2: return cf;
      case 0x3: return !cf;
      case 0x4: return zf;
      case 0x5: return !zf;
      case 0x6: return cf || zf;
      case 0x7: return !cf && !zf;
      case 0x8: return sf;
      case 0x9: return !sf;
      case 0xa: return pf;
      case 0xb: return !pf;
      case 0xc: return sf !== of;
      case 0xd: return sf === of;
      case 0xe: return zf || sf !== of;
      case 0xf: return !zf && sf === of;
      default: return false;
    }
  }

  step(bus: Bus8086): number {
    if (this.halted) return 0;

    this.csBase = (this.cs << 4) & 0xfffff;
    this.dsBase = (this.ds << 4) & 0xfffff;
    this.esBase = (this.es << 4) & 0xfffff;
    this.ssBase = (this.ss << 4) & 0xfffff;

    // BIOS HLE trap interception at F000:0000..03FF
    if (this.cs === 0xf000 && this.ip < 0x0400 && (this.ip & 3) === 0 && this.onBiosTrap) {
      const vector = this.ip >> 2;
      const done = this.onBiosTrap(vector, this, bus);
      if (!done) {
        return 0;
      }
      // If BIOS handler redirected CS:IP (e.g. INT 19h reboot), don't IRET
      if (this.cs !== 0xf000) {
        this.cycles++;
        return 1;
      }
      const statusMask = FLAG_CF | FLAG_PF | FLAG_AF | FLAG_ZF | FLAG_SF | FLAG_OF;
      const biosStatus = this.flags & statusMask;
      this.ip = this.pop(bus);
      this.cs = this.pop(bus);
      const poppedFlags = this.pop(bus);
      this.flags = ((poppedFlags & ~statusMask) | biosStatus | 0x0002) & 0x0fff;
      this.cycles++;
      return 1;
    }

    // IBM PC Cassette BASIC ROM area (F600:0000 .. FDFF:000F) -> trap via INT 18h
    const physPc = bus.toPhysical(this.cs, this.ip);
    if (physPc >= 0xf6000 && physPc < 0xfe000 && this.onBiosTrap) {
      this.onBiosTrap(0x18, this, bus);
      this.cycles++;
      return 1;
    }

    const trapBefore = this.fTF;

    let segOverride: number | null = null;
    let repMode: 0 | 1 | 2 = 0; // 1 = REP/REPE, 2 = REPNE
    let opcode = 0;

    for (let p = 0; p < 4; p++) {
      opcode = this.fetchByte(bus);
      if (opcode === 0x26) segOverride = this.es;
      else if (opcode === 0x2e) segOverride = this.cs;
      else if (opcode === 0x36) segOverride = this.ss;
      else if (opcode === 0x3e) segOverride = this.ds;
      else if (opcode === 0xf0) { /* LOCK */ }
      else if (opcode === 0xf2) repMode = 2;
      else if (opcode === 0xf3) repMode = 1;
      else break;
      if (p === 3) opcode = this.fetchByte(bus);
    }

    this.execOpcode(bus, opcode, segOverride, repMode);
    this.cycles++;

    if (
      trapBefore &&
      !this.halted &&
      !this.waitingForInput &&
      opcode !== 0x9d && // POPF
      opcode !== 0xcf && // IRET
      opcode !== 0xcd && // INT imm8
      opcode !== 0xcc    // INT 3
    ) {
      this.irq(bus, 1);
    }
    return 1;
  }

  private execOpcode(bus: Bus8086, op: number, segOvr: number | null, repMode: 0 | 1 | 2): void {
    // 8086 decoder aliases (the original decoder ignores these bits; the 80186
    // meanings do not exist on the 8086): 60-6F decode as Jcc 70-7F, and
    // C0/C1/C8/C9 decode as C2/C3/CA/CB (RET/RETF).
    if ((op & 0xf0) === 0x60) op |= 0x10;
    else if (op === 0xc0) op = 0xc2;
    else if (op === 0xc1) op = 0xc3;
    else if (op === 0xc8) op = 0xca;
    else if (op === 0xc9) op = 0xcb;

    // 0x00..0x3F: ALU r/m, reg / imm and segment push/pop
    if ((op & 0xc0) === 0x00) {
      const sub = op & 7;
      if (sub === 6 || sub === 7) {
        const sreg = (op >> 3) & 3;
        if (op < 0x20) {
          if (sub === 6) this.push(bus, this.getSeg(sreg));
          else this.setSeg(sreg, this.pop(bus));
          return;
        }
        // DAA (27), DAS (2F), AAA (37), AAS (3F)
        if (op === 0x27) {
          // DAA — 8086 silicon rule (matches SingleStepTests/8088 100%): the
          // stage-2 test sees oldAL + 6 only when stage 1 was triggered by the
          // low nibble alone (not by AF); stage 2 alone decides outgoing CF.
          const oldAl = this.al;
          const oldCf = this.fCF;
          const nibbleAdj = (oldAl & 0x0f) > 9;
          const afAdj = nibbleAdj || this.fAF;
          const testAl = nibbleAdj && !this.fAF ? oldAl + 6 : oldAl;
          const stage2 = testAl > 0x9f || oldCf;
          if (afAdj) {
            this.al = (oldAl + 6) & 0xff;
            this.fAF = true;
          } else {
            this.fAF = false;
          }
          if (stage2) {
            this.al = (this.al + 0x60) & 0xff;
            this.fCF = true;
          } else {
            this.fCF = false;
          }
          this.updateSZP8(this.al);
          return;
        }
        if (op === 0x2f) {
          // DAS — 8086 silicon rule (matches SingleStepTests/8088 100%): stage 2
          // fires on oldAL > 0x9F, old CF, or oldAL in 0x9A..0x9F when stage 1
          // was triggered by the low nibble alone; it alone decides outgoing CF.
          const oldAl = this.al;
          const oldCf = this.fCF;
          const nibbleAdj = (oldAl & 0x0f) > 9;
          const afAdj = nibbleAdj || this.fAF;
          const stage2 = oldAl > 0x9f || oldCf || (nibbleAdj && !this.fAF && oldAl >= 0x9a);
          if (afAdj) {
            this.al = (oldAl - 6) & 0xff;
            this.fAF = true;
          } else this.fAF = false;
          if (stage2) {
            this.al = (this.al - 0x60) & 0xff;
            this.fCF = true;
          } else {
            this.fCF = false;
          }
          this.updateSZP8(this.al);
          return;
        }
        if (op === 0x37) {
          // AAA — byte-sized steps: AH += 1 and AL += 6 are independent
          // (adding 0x0106 to AX double-counts the carry out of AL).
          if ((this.al & 0x0f) > 9 || this.fAF) {
            this.ah = (this.ah + 1) & 0xff;
            this.al = (this.al + 6) & 0xff;
            this.fAF = true;
            this.fCF = true;
          } else {
            this.fAF = false;
            this.fCF = false;
          }
          this.al &= 0x0f;
          return;
        }
        if (op === 0x3f) {
          // AAS — byte-sized steps (subtracting 6 from AX borrows into AH,
          // then AH -= 1 would count the borrow twice).
          if ((this.al & 0x0f) > 9 || this.fAF) {
            this.ah = (this.ah - 1) & 0xff;
            this.al = (this.al - 6) & 0xff;
            this.fAF = true;
            this.fCF = true;
          } else {
            this.fAF = false;
            this.fCF = false;
          }
          this.al &= 0x0f;
          return;
        }
      }

      const aluOp = (op >> 3) & 7;
      if (sub === 0) {
        this.decodeModRM(bus, segOvr);
        const res = this.alu8(aluOp, this.readRM8(bus), this.getReg8(this.mReg));
        if (aluOp !== 7) this.writeRM8(bus, res);
        return;
      }
      if (sub === 1) {
        this.decodeModRM(bus, segOvr);
        const res = this.alu16(aluOp, this.readRM16(bus), this.getReg16(this.mReg));
        if (aluOp !== 7) this.writeRM16(bus, res);
        return;
      }
      if (sub === 2) {
        this.decodeModRM(bus, segOvr);
        const res = this.alu8(aluOp, this.getReg8(this.mReg), this.readRM8(bus));
        if (aluOp !== 7) this.setReg8(this.mReg, res);
        return;
      }
      if (sub === 3) {
        this.decodeModRM(bus, segOvr);
        const res = this.alu16(aluOp, this.getReg16(this.mReg), this.readRM16(bus));
        if (aluOp !== 7) this.setReg16(this.mReg, res);
        return;
      }
      if (sub === 4) {
        const imm = this.fetchByte(bus);
        const res = this.alu8(aluOp, this.al, imm);
        if (aluOp !== 7) this.al = res;
        return;
      }
      if (sub === 5) {
        const imm = this.fetchWord(bus);
        const res = this.alu16(aluOp, this.ax, imm);
        if (aluOp !== 7) this.ax = res;
        return;
      }
    }

    // 0x40..0x4F: INC / DEC r16
    if (op >= 0x40 && op <= 0x4f) {
      const reg = op & 7;
      const a = this.getReg16(reg);
      const savedCf = this.fCF;
      const res = op < 0x48 ? this.alu16(0, a, 1) : this.alu16(5, a, 1);
      this.fCF = savedCf;
      this.setReg16(reg, res);
      return;
    }

    // 0x50..0x5F: PUSH / POP r16
    if (op >= 0x50 && op <= 0x57) {
      const reg = op & 7;
      // 8086 quirk: PUSH SP pushes the already-decremented SP (80186+ pushes the old value)
      this.push(bus, reg === 4 ? (this.sp - 2) & 0xffff : this.getReg16(reg));
      return;
    }
    if (op >= 0x58 && op <= 0x5f) {
      this.setReg16(op & 7, this.pop(bus));
      return;
    }

    // 0x70..0x7F: Jcc rel8
    if (op >= 0x70 && op <= 0x7f) {
      const rel = this.fetchSignedByte(bus);
      if (this.evalCond(op)) this.ip = (this.ip + rel) & 0xffff;
      return;
    }

    // 0x80..0x83: Grp1 ALU r/m, imm
    if (op >= 0x80 && op <= 0x83) {
      this.decodeModRM(bus, segOvr);
      if (op === 0x80 || op === 0x82) {
        const imm = this.fetchByte(bus);
        const res = this.alu8(this.mReg, this.readRM8(bus), imm);
        if (this.mReg !== 7) this.writeRM8(bus, res);
      } else {
        const imm = op === 0x81 ? this.fetchWord(bus) : (this.fetchSignedByte(bus) & 0xffff);
        const res = this.alu16(this.mReg, this.readRM16(bus), imm);
        if (this.mReg !== 7) this.writeRM16(bus, res);
      }
      return;
    }

    // 0x84..0x85: TEST
    if (op === 0x84) {
      this.decodeModRM(bus, segOvr);
      this.alu8(4, this.readRM8(bus), this.getReg8(this.mReg));
      return;
    }
    if (op === 0x85) {
      this.decodeModRM(bus, segOvr);
      this.alu16(4, this.readRM16(bus), this.getReg16(this.mReg));
      return;
    }

    // 0x86..0x87: XCHG
    if (op === 0x86) {
      this.decodeModRM(bus, segOvr);
      const a = this.readRM8(bus);
      const b = this.getReg8(this.mReg);
      this.writeRM8(bus, b);
      this.setReg8(this.mReg, a);
      return;
    }
    if (op === 0x87) {
      this.decodeModRM(bus, segOvr);
      const a = this.readRM16(bus);
      const b = this.getReg16(this.mReg);
      this.writeRM16(bus, b);
      this.setReg16(this.mReg, a);
      return;
    }

    // 0x88..0x8E: MOV, LEA
    if (op === 0x88) {
      this.decodeModRM(bus, segOvr);
      this.writeRM8(bus, this.getReg8(this.mReg));
      return;
    }
    if (op === 0x89) {
      this.decodeModRM(bus, segOvr);
      this.writeRM16(bus, this.getReg16(this.mReg));
      return;
    }
    if (op === 0x8a) {
      this.decodeModRM(bus, segOvr);
      this.setReg8(this.mReg, this.readRM8(bus));
      return;
    }
    if (op === 0x8b) {
      this.decodeModRM(bus, segOvr);
      this.setReg16(this.mReg, this.readRM16(bus));
      return;
    }
    if (op === 0x8c) {
      this.decodeModRM(bus, segOvr);
      this.writeRM16(bus, this.getSeg(this.mReg));
      return;
    }
    if (op === 0x8d) {
      this.decodeModRM(bus, segOvr);
      this.setReg16(this.mReg, this.mOff);
      return;
    }
    if (op === 0x8e) {
      this.decodeModRM(bus, segOvr);
      this.setSeg(this.mReg, this.readRM16(bus));
      return;
    }
    if (op === 0x8f) {
      this.decodeModRM(bus, segOvr);
      this.writeRM16(bus, this.pop(bus));
      return;
    }

    // 0x90..0x9F
    if (op >= 0x90 && op <= 0x97) {
      const reg = op & 7;
      if (reg !== 0) {
        const tmp = this.ax;
        this.ax = this.getReg16(reg);
        this.setReg16(reg, tmp);
      }
      return;
    }
    if (op === 0x98) { this.ax = (this.al & 0x80 ? 0xff00 : 0) | this.al; return; } // CBW
    if (op === 0x99) { this.dx = this.ax & 0x8000 ? 0xffff : 0x0000; return; } // CWD
    if (op === 0x9a) {
      const newIp = this.fetchWord(bus);
      const newCs = this.fetchWord(bus);
      this.push(bus, this.cs);
      this.push(bus, this.ip);
      this.cs = newCs;
      this.ip = newIp;
      return;
    }
    if (op === 0x9b) return; // WAIT
    if (op === 0x9c) { this.push(bus, this.flags | 0xf000); return; } // PUSHF (bits 12-15 read as 1 on the 8086)
    if (op === 0x9d) { this.flags = (this.pop(bus) & 0x0fff) | 0x0002; return; } // POPF
    if (op === 0x9e) { this.flags = (this.flags & 0xff00) | (this.ah & 0xd5) | 0x0002; return; } // SAHF
    if (op === 0x9f) { this.ah = this.flags & 0xff; return; } // LAHF

    // 0xA0..0xA3: MOV AL/AX, [moffs]
    if (op === 0xa0) {
      const off = this.fetchWord(bus);
      this.al = bus.readSegByte(segOvr ?? this.ds, off);
      return;
    }
    if (op === 0xa1) {
      const off = this.fetchWord(bus);
      this.ax = bus.readSegWord(segOvr ?? this.ds, off);
      return;
    }
    if (op === 0xa2) {
      const off = this.fetchWord(bus);
      bus.writeSegByte(segOvr ?? this.ds, off, this.al);
      return;
    }
    if (op === 0xa3) {
      const off = this.fetchWord(bus);
      bus.writeSegWord(segOvr ?? this.ds, off, this.ax);
      return;
    }

    // 0xA4..0xAF: String ops & TEST AL/AX, imm
    if (op === 0xa8) { this.alu8(4, this.al, this.fetchByte(bus)); return; }
    if (op === 0xa9) { this.alu16(4, this.ax, this.fetchWord(bus)); return; }

    if (op === 0xa4 || op === 0xa5 || op === 0xa6 || op === 0xa7 || (op >= 0xaa && op <= 0xaf)) {
      // Phase C: block fast paths for REP MOVS/STOS/LODS (fall back to the
      // per-element loop whenever a guard fails — see fastMovs/fastStos).
      if (repMode !== 0 && this.cx >= 16) {
        if ((op === 0xa4 || op === 0xa5) && this.fastMovs(bus, op, segOvr)) return;
        if ((op === 0xaa || op === 0xab) && this.fastStos(bus, op)) return;
      }
      if (repMode !== 0 && this.cx > 0 && (op === 0xac || op === 0xad)) {
        this.fastLods(bus, op, segOvr);
        return;
      }
      const delta = (this.fDF ? -1 : 1) * (op & 1 ? 2 : 1);
      const srcSeg = segOvr ?? this.ds;
      const runCount = repMode !== 0 ? this.cx : 1;
      for (let i = 0; i < runCount; i++) {
        if (repMode !== 0 && this.cx === 0) break;
        switch (op) {
          case 0xa4: // MOVSB
            bus.writeSegByte(this.es, this.di, bus.readSegByte(srcSeg, this.si));
            this.si = (this.si + delta) & 0xffff;
            this.di = (this.di + delta) & 0xffff;
            break;
          case 0xa5: // MOVSW
            bus.writeSegWord(this.es, this.di, bus.readSegWord(srcSeg, this.si));
            this.si = (this.si + delta) & 0xffff;
            this.di = (this.di + delta) & 0xffff;
            break;
          case 0xa6: // CMPSB
            this.alu8(7, bus.readSegByte(srcSeg, this.si), bus.readSegByte(this.es, this.di));
            this.si = (this.si + delta) & 0xffff;
            this.di = (this.di + delta) & 0xffff;
            break;
          case 0xa7: // CMPSW
            this.alu16(7, bus.readSegWord(srcSeg, this.si), bus.readSegWord(this.es, this.di));
            this.si = (this.si + delta) & 0xffff;
            this.di = (this.di + delta) & 0xffff;
            break;
          case 0xaa: // STOSB
            bus.writeSegByte(this.es, this.di, this.al);
            this.di = (this.di + delta) & 0xffff;
            break;
          case 0xab: // STOSW
            bus.writeSegWord(this.es, this.di, this.ax);
            this.di = (this.di + delta) & 0xffff;
            break;
          case 0xac: // LODSB
            this.al = bus.readSegByte(srcSeg, this.si);
            this.si = (this.si + delta) & 0xffff;
            break;
          case 0xad: // LODSW
            this.ax = bus.readSegWord(srcSeg, this.si);
            this.si = (this.si + delta) & 0xffff;
            break;
          case 0xae: // SCASB
            this.alu8(7, this.al, bus.readSegByte(this.es, this.di));
            this.di = (this.di + delta) & 0xffff;
            break;
          case 0xaf: // SCASW
            this.alu16(7, this.ax, bus.readSegWord(this.es, this.di));
            this.di = (this.di + delta) & 0xffff;
            break;
        }
        if (repMode !== 0) {
          this.cx = (this.cx - 1) & 0xffff;
          const isCmpOrScas = op === 0xa6 || op === 0xa7 || op === 0xae || op === 0xaf;
          if (isCmpOrScas) {
            if (repMode === 1 && !this.fZF) break;
            if (repMode === 2 && this.fZF) break;
          }
        }
      }
      return;
    }

    // 0xB0..0xBF: MOV reg, imm
    if (op >= 0xb0 && op <= 0xb7) {
      this.setReg8(op & 7, this.fetchByte(bus));
      return;
    }
    if (op >= 0xb8 && op <= 0xbf) {
      this.setReg16(op & 7, this.fetchWord(bus));
      return;
    }

    // 0xC0..0xC1: Shift imm8 (80186 extension)
    if (op === 0xc0) {
      this.decodeModRM(bus, segOvr);
      const cnt = this.fetchByte(bus);
      this.writeRM8(bus, this.shift8(this.mReg, this.readRM8(bus), cnt));
      return;
    }
    if (op === 0xc1) {
      this.decodeModRM(bus, segOvr);
      const cnt = this.fetchByte(bus);
      this.writeRM16(bus, this.shift16(this.mReg, this.readRM16(bus), cnt));
      return;
    }

    // 0xC2..0xC3: RET
    if (op === 0xc2) {
      const imm = this.fetchWord(bus);
      this.ip = this.pop(bus);
      this.sp = (this.sp + imm) & 0xffff;
      return;
    }
    if (op === 0xc3) {
      this.ip = this.pop(bus);
      return;
    }

    // 0xC4..0xC5: LES / LDS
    if (op === 0xc4 || op === 0xc5) {
      this.decodeModRM(bus, segOvr);
      const off = this.readRM16(bus);
      const seg = this.readRM16AtPlus2(bus);
      this.setReg16(this.mReg, off);
      if (op === 0xc4) this.es = seg;
      else this.ds = seg;
      return;
    }

    // 0xC6..0xC7: MOV r/m, imm
    if (op === 0xc6) {
      this.decodeModRM(bus, segOvr);
      this.writeRM8(bus, this.fetchByte(bus));
      return;
    }
    if (op === 0xc7) {
      this.decodeModRM(bus, segOvr);
      this.writeRM16(bus, this.fetchWord(bus));
      return;
    }

    // 0xCA..0xCB: RETF
    if (op === 0xca) {
      const imm = this.fetchWord(bus);
      this.ip = this.pop(bus);
      this.cs = this.pop(bus);
      this.sp = (this.sp + imm) & 0xffff;
      return;
    }
    if (op === 0xcb) {
      this.ip = this.pop(bus);
      this.cs = this.pop(bus);
      return;
    }

    // 0xCC..0xCF: INT, INTO, IRET
    if (op === 0xcc) { this.irq(bus, 3); return; }
    if (op === 0xcd) { this.irq(bus, this.fetchByte(bus)); return; }
    if (op === 0xce) { if (this.fOF) this.irq(bus, 4); return; }
    if (op === 0xcf) {
      this.ip = this.pop(bus);
      this.cs = this.pop(bus);
      this.flags = (this.pop(bus) & 0x0fff) | 0x0002;
      return;
    }

    // 0xD0..0xD3: Shifts
    if (op >= 0xd0 && op <= 0xd3) {
      this.decodeModRM(bus, segOvr);
      const cnt = op & 2 ? this.cl : 1;
      if (op & 1) this.writeRM16(bus, this.shift16(this.mReg, this.readRM16(bus), cnt));
      else this.writeRM8(bus, this.shift8(this.mReg, this.readRM8(bus), cnt));
      return;
    }

    // 0xD4..0xD7: AAM, AAD, XLAT
    if (op === 0xd4) {
      const base = this.fetchByte(bus);
      if (base === 0) { this.irq(bus, 0); return; }
      this.ah = Math.floor(this.al / base);
      this.al = this.al % base;
      this.updateSZP8(this.al);
      return;
    }
    if (op === 0xd5) {
      const base = this.fetchByte(bus);
      this.al = (this.ah * base + this.al) & 0xff;
      this.ah = 0;
      this.updateSZP8(this.al);
      return;
    }
    if (op === 0xd6) {
      this.al = this.fCF ? 0xff : 0x00;
      return;
    }
    if (op === 0xd7) {
      this.al = bus.readSegByte(segOvr ?? this.ds, (this.bx + this.al) & 0xffff);
      return;
    }

    // 0xE0..0xE3: LOOP / JCXZ
    if (op >= 0xe0 && op <= 0xe3) {
      const rel = this.fetchSignedByte(bus);
      if (op === 0xe3) {
        if (this.cx === 0) this.ip = (this.ip + rel) & 0xffff;
        return;
      }
      this.cx = (this.cx - 1) & 0xffff;
      const cond =
        op === 0xe2 ? this.cx !== 0 :
        op === 0xe1 ? this.cx !== 0 && this.fZF :
        this.cx !== 0 && !this.fZF;
      if (cond) this.ip = (this.ip + rel) & 0xffff;
      return;
    }

    // 0xE4..0xE7, 0xEC..0xEF: IN / OUT
    if (op === 0xe4) { this.al = bus.inByte(this.fetchByte(bus)); return; }
    if (op === 0xe5) { this.ax = bus.inWord(this.fetchByte(bus)); return; }
    if (op === 0xe6) { bus.outByte(this.fetchByte(bus), this.al); return; }
    if (op === 0xe7) { bus.outWord(this.fetchByte(bus), this.ax); return; }
    if (op === 0xec) { this.al = bus.inByte(this.dx); return; }
    if (op === 0xed) { this.ax = bus.inWord(this.dx); return; }
    if (op === 0xee) { bus.outByte(this.dx, this.al); return; }
    if (op === 0xef) { bus.outWord(this.dx, this.ax); return; }

    // 0xE8..0xEB: CALL / JMP
    if (op === 0xe8) {
      const rel = this.fetchSignedWord(bus);
      this.push(bus, this.ip);
      this.ip = (this.ip + rel) & 0xffff;
      return;
    }
    if (op === 0xe9) {
      const rel = this.fetchSignedWord(bus);
      this.ip = (this.ip + rel) & 0xffff;
      return;
    }
    if (op === 0xea) {
      const newIp = this.fetchWord(bus);
      const newCs = this.fetchWord(bus);
      this.cs = newCs;
      this.ip = newIp;
      return;
    }
    if (op === 0xeb) {
      const rel = this.fetchSignedByte(bus);
      this.ip = (this.ip + rel) & 0xffff;
      return;
    }

    // 0xF4..0xF5: HLT, CMC
    if (op === 0xf4) { this.halted = true; return; }
    if (op === 0xf5) { this.fCF = !this.fCF; return; }

    // 0xF6..0xF7: Grp3 (TEST, NOT, NEG, MUL, IMUL, DIV, IDIV)
    if (op === 0xf6) {
      this.decodeModRM(bus, segOvr);
      const v = this.readRM8(bus);
      switch (this.mReg) {
        case 0:
        case 1:
          this.alu8(4, v, this.fetchByte(bus));
          break;
        case 2:
          this.writeRM8(bus, ~v & 0xff);
          break;
        case 3:
          this.writeRM8(bus, this.alu8(5, 0, v));
          this.fCF = v !== 0;
          break;
        case 4: { // MUL r/m8
          const res = this.al * v;
          this.ax = res & 0xffff;
          const ov = this.ah !== 0;
          this.fCF = ov;
          this.fOF = ov;
          break;
        }
        case 5: { // IMUL r/m8
          const sa = this.al & 0x80 ? this.al - 256 : this.al;
          const sb = v & 0x80 ? v - 256 : v;
          const res = sa * sb;
          this.ax = res & 0xffff;
          const ov = res < -128 || res > 127;
          this.fCF = ov;
          this.fOF = ov;
          break;
        }
        case 6: { // DIV r/m8
          if (v === 0) { this.irq(bus, 0); return; }
          // Exact integer fix-up: float division can round across the
          // overflow boundary (quotient 0xFF vs 0x100) for large dividends.
          let q = Math.floor(this.ax / v);
          while ((q + 1) * v <= this.ax) q++;
          while (q * v > this.ax) q--;
          if (q > 0xff) { this.irq(bus, 0); return; }
          const r = this.ax - q * v;
          this.al = q;
          this.ah = r;
          break;
        }
        case 7: { // IDIV r/m8
          if (v === 0) { this.irq(bus, 0); return; }
          const sa = this.ax & 0x8000 ? this.ax - 65536 : this.ax;
          const sb = v & 0x80 ? v - 256 : v;
          const av = Math.abs(sb), ad = Math.abs(sa);
          let aq = Math.floor(ad / av);
          while ((aq + 1) * av <= ad) aq++;
          while (aq * av > ad) aq--;
          // 8086 overflow test is on the quotient MAGNITUDE: |q| = 128 traps
          // even though -128 would fit in a signed byte (verified vs the suite).
          if (aq > 127) { this.irq(bus, 0); return; }
          let q = (sa < 0) !== (sb < 0) ? -aq : aq;
          const r = sa - q * sb;
          // 8086 quirk (SingleStepTests/8088): with a REP prefix (F2/F3) the
          // final sign correction of IDIV is inverted — the quotient is negated.
          if (repMode !== 0) q = -q;
          this.al = q & 0xff;
          this.ah = r & 0xff;
          break;
        }
      }
      return;
    }

    if (op === 0xf7) {
      this.decodeModRM(bus, segOvr);
      const v = this.readRM16(bus);
      switch (this.mReg) {
        case 0:
        case 1:
          this.alu16(4, v, this.fetchWord(bus));
          break;
        case 2:
          this.writeRM16(bus, ~v & 0xffff);
          break;
        case 3:
          this.writeRM16(bus, this.alu16(5, 0, v));
          this.fCF = v !== 0;
          break;
        case 4: { // MUL r/m16
          const res = this.ax * v;
          this.ax = res & 0xffff;
          this.dx = (res >>> 16) & 0xffff;
          const ov = this.dx !== 0;
          this.fCF = ov;
          this.fOF = ov;
          break;
        }
        case 5: { // IMUL r/m16
          const sa = this.ax & 0x8000 ? this.ax - 65536 : this.ax;
          const sb = v & 0x8000 ? v - 65536 : v;
          const res = sa * sb;
          this.ax = res & 0xffff;
          this.dx = (res >> 16) & 0xffff;
          const ov = res < -32768 || res > 32767;
          this.fCF = ov;
          this.fOF = ov;
          break;
        }
        case 6: { // DIV r/m16
          if (v === 0) { this.irq(bus, 0); return; }
          const dividend = ((this.dx << 16) >>> 0) + this.ax;
          // Exact integer fix-up around the overflow boundary (see DIV r/m8).
          let q = Math.floor(dividend / v);
          while ((q + 1) * v <= dividend) q++;
          while (q * v > dividend) q--;
          if (q > 0xffff) { this.irq(bus, 0); return; }
          this.ax = q;
          this.dx = dividend - q * v;
          break;
        }
        case 7: { // IDIV r/m16
          if (v === 0) { this.irq(bus, 0); return; }
          const hi = this.dx & 0x8000 ? this.dx - 65536 : this.dx;
          const dividend = hi * 65536 + this.ax;
          const sb = v & 0x8000 ? v - 65536 : v;
          const av = Math.abs(sb), ad = Math.abs(dividend);
          let aq = Math.floor(ad / av);
          while ((aq + 1) * av <= ad) aq++;
          while (aq * av > ad) aq--;
          // Magnitude overflow test, as in IDIV r/m8 (|q| = 32768 traps).
          if (aq > 32767) { this.irq(bus, 0); return; }
          let q = (dividend < 0) !== (sb < 0) ? -aq : aq;
          const r = dividend - q * sb;
          // 8086 REP-prefix quirk: quotient sign is inverted (see IDIV r/m8).
          if (repMode !== 0) q = -q;
          this.ax = q & 0xffff;
          this.dx = r & 0xffff;
          break;
        }
      }
      return;
    }

    // 0xF8..0xFD: Flags
    if (op === 0xf8) { this.fCF = false; return; }
    if (op === 0xf9) { this.fCF = true; return; }
    if (op === 0xfa) { this.fIF = false; return; }
    if (op === 0xfb) { this.fIF = true; return; }
    if (op === 0xfc) { this.fDF = false; return; }
    if (op === 0xfd) { this.fDF = true; return; }

    // 0xFE..0xFF: Grp4/5
    if (op === 0xfe) {
      this.decodeModRM(bus, segOvr);
      const savedCf = this.fCF;
      if (this.mReg === 0) this.writeRM8(bus, this.alu8(0, this.readRM8(bus), 1));
      else if (this.mReg === 1) this.writeRM8(bus, this.alu8(5, this.readRM8(bus), 1));
      this.fCF = savedCf;
      return;
    }
    if (op === 0xff) {
      this.decodeModRM(bus, segOvr);
      switch (this.mReg) {
        case 0: {
          const savedCf = this.fCF;
          this.writeRM16(bus, this.alu16(0, this.readRM16(bus), 1));
          this.fCF = savedCf;
          break;
        }
        case 1: {
          const savedCf = this.fCF;
          this.writeRM16(bus, this.alu16(5, this.readRM16(bus), 1));
          this.fCF = savedCf;
          break;
        }
        case 2: {
          const target = this.readRM16(bus);
          this.push(bus, this.ip);
          this.ip = target;
          break;
        }
        case 3: {
          const off = this.readRM16(bus);
          const seg = this.readRM16AtPlus2(bus);
          this.push(bus, this.cs);
          this.push(bus, this.ip);
          this.cs = seg;
          this.ip = off;
          break;
        }
        case 4:
          this.ip = this.readRM16(bus);
          break;
        case 5: {
          const off = this.readRM16(bus);
          const seg = this.readRM16AtPlus2(bus);
          this.cs = seg;
          this.ip = off;
          break;
        }
        case 6:
        case 7: // 8086 decodes FF /6 and /7 both as PUSH r/m16
          this.push(bus, this.mMod === 3 && this.mRm === 4 ? (this.sp - 2) & 0xffff : this.readRM16(bus));
          break;
      }
      return;
    }

    // 0xD8..0xDF: ESC (x87) — on an FPU-less machine the instruction only
    // fetches its ModR/M (and displacement); no architectural state changes.
    if (op >= 0xd8 && op <= 0xdf) {
      this.decodeModRM(bus, segOvr);
      return;
    }

    this.halted = true;
    this.lastError = `Invalid opcode 0x${op.toString(16).padStart(2, "0").toUpperCase()} at ${this.cs
      .toString(16)
      .padStart(4, "0")}:${((this.ip - 1) & 0xffff).toString(16).padStart(4, "0")}`;
  }

  serializeSnapshot(): CpuSnapshot {
    return {
      ax: this.ax, bx: this.bx, cx: this.cx, dx: this.dx,
      sp: this.sp, bp: this.bp, si: this.si, di: this.di,
      ip: this.ip, cs: this.cs, ds: this.ds, es: this.es, ss: this.ss,
      flags: this.flags,
      halted: this.halted,
      waitingForInput: this.waitingForInput,
      cycles: this.cycles,
      lastError: this.lastError
    };
  }

  deserializeSnapshot(snap: CpuSnapshot): void {
    this.ax = snap.ax; this.bx = snap.bx; this.cx = snap.cx; this.dx = snap.dx;
    this.sp = snap.sp; this.bp = snap.bp; this.si = snap.si; this.di = snap.di;
    this.ip = snap.ip; this.cs = snap.cs; this.ds = snap.ds; this.es = snap.es; this.ss = snap.ss;
    this.flags = snap.flags;
    this.halted = snap.halted;
    this.waitingForInput = snap.waitingForInput;
    this.cycles = snap.cycles;
    this.lastError = snap.lastError;
  }
}
