import fs from "node:fs";
import path from "node:path";
import { describe, it, expect } from "vitest";
import { Bus8086 } from "../src/bus8086.js";
import { CPU8086 } from "../src/cpu8086.js";
import { BiosHLE } from "../src/bios.js";
import { getDosBootImage } from "../src/dos-image.js";
import { SqliteDriveC } from "../src/sqlite-drive.js";
import { buildFat12DriveCImage } from "../scripts/seed-drive-c.js";
import { MockSqlStorage } from "./sqlite-drive.test.js";

// The kernel shell's internal commands (TYPE/WRITE/COPY/DEL) used to ignore
// drive prefixes entirely: they always operated on the current drive's
// geometry, so TYPE A:X from C: said "File not found" and a cross-drive
// COPY printed "1 file(s) written" while creating a garbage entry on the
// current drive. These tests pin the fixed behaviour.
function runSync(cpu: CPU8086, bus: Bus8086, bios: BiosHLE, maxSteps = 2_000_000): string {
  for (let i = 0; i < maxSteps; i++) {
    if (cpu.halted) break;
    if (cpu.waitingForInput && !bios.hasPendingKeys()) break;
    cpu.step(bus);
  }
  return bios.drainOutput();
}

async function machine() {
  const binDir = path.resolve("build/v1.25-bin");
  const allFiles = fs.readdirSync(binDir).sort().map((f) => ({
    name: f,
    data: new Uint8Array(fs.readFileSync(path.join(binDir, f)))
  }));
  const { image } = buildFat12DriveCImage(allFiles);
  const sql = new MockSqlStorage();
  const driveC = new SqliteDriveC(sql, (fn) => sql.transactionSync(fn), {
    get: async () => ({ arrayBuffer: async () => image.buffer })
  } as unknown as R2Bucket, "cross-drive");
  await driveC.ensureSeededFromR2();
  const bus = new Bus8086();
  const cpu = new CPU8086();
  const bios = new BiosHLE();
  cpu.onBiosTrap = (v, c, b) => bios.handleInterrupt(v, c, b);
  bus.loadDisk(getDosBootImage());
  bus.attachDriveC(driveC);
  bios.boot(cpu, bus);
  runSync(cpu, bus, bios);
  bios.drainOutput();
  const type = (cmd: string): string => {
    bios.enqueueAscii(cmd + "\r");
    return runSync(cpu, bus, bios);
  };
  return { cpu, type };
}

const hasBin = ["CHKDSK.COM", "LINK.EXE"].every((n) =>
  fs.existsSync(path.resolve("build/v1.25-bin", n))
);

describe("kernel shell cross-drive file commands", () => {
  it("TYPE/COPY/DEL/WRITE honour A:/C: prefixes", async () => {
    if (!hasBin) return;
    const { cpu, type } = await machine(); // boots to C:\>

    // TYPE of a file on the non-current drive.
    expect(type("TYPE A:README.TXT")).toContain("MS-DOS 8086 on Cloudflare");

    // COPY C: -> A: with a bare drive destination (inherits the name).
    type("COPY CHKDSK.COM A:");
    type("A:");
    expect(type("DIR")).toContain("CHKDSK");
    // The copy is byte-correct: the copied CHKDSK runs from A:.
    expect(type("CHKDSK")).toContain("bytes total disk space");

    // COPY A: -> C: with an explicit destination name, issued from A:.
    type("COPY README.TXT C:LEIA.TXT");
    type("C:");
    expect(type("DIR")).toContain("LEIA");
    expect(type("TYPE LEIA.TXT")).toContain("MS-DOS 8086 on Cloudflare");

    // COPY with prefixes on both operands, issued from C:.
    type("COPY A:MSDOS.TXT C:NOTAS.TXT");
    expect(type("DIR")).toContain("NOTAS");

    // DEL with a prefix removes the file on the other drive.
    type("DEL A:CHKDSK.COM");
    type("A:");
    expect(type("DIR")).not.toContain("CHKDSK");

    // WRITE with a prefix creates the file on the other drive.
    type("C:");
    type("WRITE A:NOTA.TXT OlaDriveA");
    type("A:");
    expect(type("TYPE NOTA.TXT")).toContain("OlaDriveA");

    // Same-drive COPY still works (regression).
    type("C:");
    type("COPY README.TXT COPIA.TXT");
    expect(type("DIR")).toContain("COPIA");
    expect(cpu.halted).toBe(false);
  }, 300_000);

  it("copies a large multi-cluster file across drives intact (LINK.EXE)", async () => {
    if (!hasBin) return;
    const { cpu, type } = await machine();
    type("COPY LINK.EXE A:");
    type("A:");
    const dir = type("DIR");
    expect(dir).toContain("LINK");
    expect(dir).toContain("41856");
    // 82 sectors through the geometry-switching loop: LINK must reach its
    // prompt from the copy on A:.
    const out = type("LINK");
    expect(out).toContain("Object Modules [.OBJ]:");
    expect(cpu.halted).toBe(false);
  }, 300_000);

  it("overwrites an existing file on the other drive", async () => {
    if (!hasBin) return;
    const { type } = await machine();
    type("WRITE A:ALVO.TXT V1");
    type("WRITE NOVO.TXT V2MELHOR");
    type("COPY NOVO.TXT A:ALVO.TXT");
    type("A:");
    const out = type("TYPE ALVO.TXT");
    expect(out).toContain("V2MELHOR");
    expect(out).not.toContain("V1\r\n");
  }, 300_000);
});
