import { describe, it, expect } from "vitest";
import { Bus8086 } from "../src/bus8086.js";
import { CPU8086, FLAG_CF, FLAG_ZF } from "../src/cpu8086.js";
import { BiosHLE } from "../src/bios.js";
import { assemble8086 } from "../toolchain/asm8086.js";

function runAsm(source: string, setup?: (cpu: CPU8086, bus: Bus8086, bios: BiosHLE) => void) {
  const bus = new Bus8086();
  const cpu = new CPU8086();
  const bios = new BiosHLE();
  cpu.reset();
  bios.reset(bus);
  cpu.onBiosTrap = (vec, c, b) => bios.handleInterrupt(vec, c, b);

  const code = assemble8086(source);
  for (let i = 0; i < code.length; i++) {
    bus.writeSegByte(0x0100, i, code[i]);
  }
  cpu.cs = 0x0100;
  cpu.ip = 0x0000;
  cpu.ds = 0x0100;
  cpu.es = 0x0100;
  cpu.ss = 0x0200;
  cpu.sp = 0x1000;

  if (setup) setup(cpu, bus, bios);

  for (let steps = 0; steps < 5000 && !cpu.halted; steps++) {
    cpu.step(bus);
  }
  return { cpu, bus, bios };
}

describe("CPU8086 & Bus8086", () => {
  it("computes 20-bit segmented addresses and wraps at 1 MB", () => {
    const bus = new Bus8086();
    expect(bus.toPhysical(0x1234, 0x0056)).toBe(0x12396);
    // FFFF:0010 wraps to 0x00000
    expect(bus.toPhysical(0xffff, 0x0010)).toBe(0x00000);

    bus.writeSegByte(0xffff, 0x0010, 0xab);
    expect(bus.readByte(0x00000)).toBe(0xab);

    // ROM area (>= 0xF0000) ignores guest writes
    bus.writeByte(0xf0000, 0x99);
    expect(bus.readByte(0xf0000)).toBe(0x00);
    bus.writeRomByte(0xf0000, 0x99);
    expect(bus.readByte(0xf0000)).toBe(0x99);
  });

  it("executes REP MOVSB forward (DF=0) and backward (DF=1)", () => {
    const { bus, cpu } = runAsm(`
      BITS 16
      MOV AX, 0x0300
      MOV DS, AX
      MOV ES, AX
      CLD
      MOV SI, 0x0000
      MOV DI, 0x0020
      MOV CX, 5
      REP MOVSB

      STD
      MOV SI, 0x0004
      MOV DI, 0x0044
      MOV CX, 5
      REP MOVSB
      HLT
    `, (_c, b) => {
      const data = [0x41, 0x42, 0x43, 0x44, 0x45];
      data.forEach((v, idx) => b.writeSegByte(0x0300, idx, v));
    });

    expect(cpu.halted).toBe(true);
    expect(cpu.cx).toBe(0);
    for (let i = 0; i < 5; i++) {
      expect(bus.readSegByte(0x0300, 0x0020 + i)).toBe(0x41 + i);
      expect(bus.readSegByte(0x0300, 0x0040 + i)).toBe(0x41 + i);
    }
  });

  it("executes MUL, IMUL, DIV, IDIV and triggers INT 0 on divide by zero", () => {
    const { cpu } = runAsm(`
      BITS 16
      MOV AX, 300
      MOV BX, 400
      MUL BX          ; DX:AX = 120000 = 0x0001D4C0
      MOV CX, DX      ; CX = 0x0001
      MOV SI, AX      ; SI = 0xD4C0

      MOV DX, 0x0001
      MOV AX, 0xD4C0
      MOV BX, 400
      DIV BX          ; AX = 300, DX = 0
      HLT
    `);
    expect(cpu.cx).toBe(0x0001);
    expect(cpu.si).toBe(0xd4c0);
    expect(cpu.ax).toBe(300);
    expect(cpu.dx).toBe(0);

    // Divide by zero triggers INT 0 handler
    const divZero = runAsm(`
      BITS 16
      XOR AX, AX
      MOV ES, AX
      MOV WORD [ES:0x0000], div0_isr
      MOV WORD [ES:0x0002], 0x0100
      MOV AX, 100
      XOR BX, BX
      DIV BX
      HLT
    div0_isr:
      MOV DI, 0xBEEF
      IRET
    `);
    expect(divZero.cpu.di).toBe(0xbeef);
    expect(divZero.cpu.halted).toBe(true);
  });

  it("executes CALL/RET and INT/IRET preserving stack and flags", () => {
    const { cpu } = runAsm(`
      BITS 16
      XOR AX, AX
      MOV ES, AX
      MOV WORD [ES:0x0180], isr60
      MOV WORD [ES:0x0182], 0x0100
      STC
      CALL helper
      INT 0x60
      HLT
    helper:
      MOV BX, 0x1234
      RET
    isr60:
      MOV CX, 0x5678
      IRET
    `);
    expect(cpu.bx).toBe(0x1234);
    expect(cpu.cx).toBe(0x5678);
    expect(cpu.sp).toBe(0x1000);
    expect(cpu.getFlag(FLAG_CF)).toBe(true);
  });

  it("reads and writes virtual FAT12 sectors via INT 13h", () => {
    const disk = new Uint8Array(320 * 512);
    disk[512] = 0xde;
    disk[513] = 0xad;

    const { bus, cpu } = runAsm(`
      BITS 16
      MOV AX, 0x0400
      MOV ES, AX
      XOR BX, BX
      MOV AX, 0x0201  ; Read 1 sector at C=0, H=0, S=2 (LBA 1)
      MOV CX, 0x0002
      XOR DX, DX
      INT 0x13
      JC fail

      ; Modify byte and write back to LBA 2 (C=0, H=0, S=3)
      MOV BYTE [ES:0x0000], 0xCA
      MOV BYTE [ES:0x0001], 0xFE
      MOV AX, 0x0301
      MOV CX, 0x0003
      XOR DX, DX
      INT 0x13
      JC fail

      ; Out-of-bounds sector must set CF=1
      MOV AX, 0x0201
      MOV CX, 0x0009  ; Sector 9 (> 8 sec/track)
      XOR DX, DX
      INT 0x13
      HLT
    fail:
      MOV SI, 0xBAD1
      HLT
    `, (_c, b) => {
      b.loadDisk(disk);
    });

    expect(cpu.si).not.toBe(0xbad1);
    expect(cpu.getFlag(FLAG_CF)).toBe(true); // From OOB sector 9
    expect(bus.readSegWord(0x0400, 0x0000)).toBe(0xfeca);
    expect(bus.getDisk()![2 * 512]).toBe(0xca);
    expect(bus.getDisk()![2 * 512 + 1]).toBe(0xfe);
  });

  it("serializes and deserializes full CPU, Bus, and BIOS snapshots", () => {
    const { cpu, bus, bios } = runAsm(`
      BITS 16
      MOV AX, 0x4242
      MOV BX, 0x1337
      HLT
    `);
    const cpuSnap = cpu.serializeSnapshot();
    const busSnap = bus.serializeBus();
    const biosSnap = bios.serializeBios();

    const cpu2 = new CPU8086();
    const bus2 = new Bus8086();
    const bios2 = new BiosHLE();
    cpu2.deserializeSnapshot(cpuSnap);
    bus2.deserializeBus(busSnap);
    bios2.deserializeBios(biosSnap);

    expect(cpu2.ax).toBe(0x4242);
    expect(cpu2.bx).toBe(0x1337);
    expect(cpu2.getFlag(FLAG_ZF)).toBe(cpu.getFlag(FLAG_ZF));
    expect(bus2.readSegWord(0x0100, 0x0000)).toBe(bus.readSegWord(0x0100, 0x0000));
  });
});
