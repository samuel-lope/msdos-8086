import { describe, it, expect } from "vitest";
import { Bus8086 } from "../src/bus8086.js";
import { CPU8086 } from "../src/cpu8086.js";

/**
 * Phase C — REP string-op block fast paths. The conformance suite uses
 * small counts, so these tests exercise the >= 16 fast paths directly and
 * pin the fallback behaviour (overlap, offset wrap, ROM destination) to
 * the per-element semantics.
 */
function machine(code: number[]): { bus: Bus8086; cpu: CPU8086 } {
  const bus = new Bus8086();
  const cpu = new CPU8086();
  cpu.cs = 0x1000;
  cpu.ip = 0;
  code.forEach((b, i) => bus.writeRomByte(0x10000 + i, b));
  cpu.ds = 0x2000;
  cpu.es = 0x3000;
  cpu.ss = 0x4000;
  cpu.sp = 0xfffe;
  return { bus, cpu };
}

function fill(bus: Bus8086, phys: number, bytes: number[]): void {
  bytes.forEach((b, i) => bus.writeRomByte(phys + i, b));
}

function read(bus: Bus8086, phys: number, len: number): number[] {
  return Array.from(bus.ram.subarray(phys, phys + len));
}

describe("Phase C string fast paths", () => {
  it("REP MOVSB copies a block forward and zeroes CX", () => {
    const { bus, cpu } = machine([0xf3, 0xa4]); // REP MOVSB
    const src = Array.from({ length: 64 }, (_, i) => (i * 3 + 1) & 0xff);
    fill(bus, 0x20000, src);
    cpu.si = 0;
    cpu.di = 0;
    cpu.cx = 64;
    cpu.step(bus);
    expect(read(bus, 0x30000, 64)).toEqual(src);
    expect(cpu.si).toBe(64);
    expect(cpu.di).toBe(64);
    expect(cpu.cx).toBe(0);
    expect(cpu.halted).toBe(false);
  });

  it("REP MOVSW copies backward with DF=1", () => {
    const { bus, cpu } = machine([0xf3, 0xa5]); // REP MOVSW
    const src = Array.from({ length: 64 }, (_, i) => (i * 5 + 2) & 0xff);
    fill(bus, 0x20000, src);
    cpu.si = 62; // last word starts here
    cpu.di = 62;
    cpu.cx = 32;
    cpu.fDF = true;
    cpu.step(bus);
    expect(read(bus, 0x30000, 64)).toEqual(src);
    expect(cpu.si).toBe(0xfffe); // 62 - 64 wraps
    expect(cpu.di).toBe(0xfffe);
    expect(cpu.cx).toBe(0);
  });

  it("REP STOSW fills with the AX pattern", () => {
    const { bus, cpu } = machine([0xf3, 0xab]); // REP STOSW
    cpu.ax = 0x425a;
    cpu.di = 0x100;
    cpu.cx = 40;
    cpu.step(bus);
    const expected: number[] = [];
    for (let i = 0; i < 40; i++) expected.push(0x5a, 0x42);
    expect(read(bus, 0x30100, 80)).toEqual(expected);
    expect(cpu.di).toBe(0x100 + 80);
    expect(cpu.cx).toBe(0);
  });

  it("REP STOSB with DF=1 fills downward", () => {
    const { bus, cpu } = machine([0xf3, 0xaa]); // REP STOSB
    cpu.al = 0x7e;
    cpu.di = 0x50;
    cpu.cx = 32;
    cpu.fDF = true;
    cpu.step(bus);
    expect(read(bus, 0x30000 + 0x50 - 31, 32)).toEqual(new Array(32).fill(0x7e));
    expect(cpu.di).toBe(0x50 - 32);
    expect(cpu.cx).toBe(0);
  });

  it("overlapping REP MOVSB (dst = src + 1) keeps per-element semantics", () => {
    const { bus, cpu } = machine([0xf3, 0xa4]);
    cpu.es = 0x2000; // same segment as DS: the spans overlap physically
    fill(bus, 0x20000, [0xab]);
    cpu.si = 0;
    cpu.di = 1;
    cpu.cx = 32;
    cpu.step(bus);
    // Per-element forward copy replicates the byte; a snapshot copy would not.
    expect(read(bus, 0x20000, 33)).toEqual(new Array(33).fill(0xab));
    expect(cpu.cx).toBe(0);
  });

  it("REP MOVSB across the segment offset wrap falls back and wraps correctly", () => {
    const { bus, cpu } = machine([0xf3, 0xa4]);
    const src = Array.from({ length: 32 }, (_, i) => 0x80 + i);
    fill(bus, 0x20000 + 0xfff0, src.slice(0, 16));
    fill(bus, 0x20000, src.slice(16));
    cpu.si = 0xfff0;
    cpu.di = 0x8000;
    cpu.cx = 32;
    cpu.step(bus);
    expect(read(bus, 0x30000 + 0x8000, 32)).toEqual(src);
    expect(cpu.si).toBe(0x0010);
    expect(cpu.di).toBe(0x8020);
    expect(cpu.cx).toBe(0);
  });

  it("REP LODSB collapses to the last byte read", () => {
    const { bus, cpu } = machine([0xf3, 0xac]); // REP LODSB
    const src = Array.from({ length: 48 }, (_, i) => (i + 10) & 0xff);
    fill(bus, 0x20000, src);
    cpu.si = 0;
    cpu.cx = 48;
    cpu.step(bus);
    expect(cpu.al).toBe(src[47]);
    expect(cpu.si).toBe(48);
    expect(cpu.cx).toBe(0);
  });

  it("small REP MOVSB (below the fast-path threshold) still works", () => {
    const { bus, cpu } = machine([0xf3, 0xa4]);
    fill(bus, 0x20000, [1, 2, 3, 4]);
    cpu.si = 0;
    cpu.di = 0;
    cpu.cx = 4;
    cpu.step(bus);
    expect(read(bus, 0x30000, 4)).toEqual([1, 2, 3, 4]);
    expect(cpu.cx).toBe(0);
  });
});
