import fs from "node:fs";
import path from "node:path";
import { describe, it, expect } from "vitest";
import { Bus8086 } from "../src/bus8086.js";
import { CPU8086 } from "../src/cpu8086.js";
import { BiosHLE } from "../src/bios.js";
import { getDosBootImage } from "../src/dos-image.js";
import { SqliteDriveC } from "../src/sqlite-drive.js";
import { buildFat12DriveCImage } from "../scripts/seed-drive-c.js";
import { assemble8086 } from "../toolchain/asm8086.js";
import { MockSqlStorage } from "./sqlite-drive.test.js";

function runSync(cpu: CPU8086, bus: Bus8086, bios: BiosHLE, maxSteps = 250_000): string {
  for (let i = 0; i < maxSteps; i++) {
    if (cpu.halted) break;
    if (cpu.waitingForInput && !bios.hasPendingKeys()) break;
    cpu.step(bus);
  }
  return bios.drainOutput();
}

describe("MS-DOS v1.25/bin & INT 21h FCB/0Ah Compatibility", () => {
  it("supports INT 21h AH=0Ah buffered input and FCB file lifecycle", async () => {
    const fcbTestCom = assemble8086(`
      BITS 16
      ORG 0x0100
      ; Create FCBTEST.TXT via AH=16h
      MOV DX, fcb
      MOV AH, 0x16
      INT 0x21
      OR AL, AL
      JNZ fail

      ; Write 128 bytes via AH=15h (sequential write from DTA)
      MOV BYTE [0x0080], 'O'
      MOV BYTE [0x0081], 'K'
      MOV BYTE [0x0082], '!'
      MOV BYTE [0x0083], '$'
      MOV DX, fcb
      MOV AH, 0x15
      INT 0x21
      OR AL, AL
      JNZ fail

      ; Close FCB (AH=10h)
      MOV DX, fcb
      MOV AH, 0x10
      INT 0x21

      ; Re-open FCB (AH=0Fh) and read via AH=14h
      MOV WORD [fcb + 0x0C], 0
      MOV BYTE [fcb + 0x20], 0
      MOV DX, fcb
      MOV AH, 0x0F
      INT 0x21
      OR AL, AL
      JNZ fail

      MOV DX, fcb
      MOV AH, 0x14
      INT 0x21

      MOV DX, 0x0080
      MOV AH, 0x09
      INT 0x21
      INT 0x20
    fail:
      MOV DX, msg_fail
      MOV AH, 0x09
      INT 0x21
      INT 0x20
    fcb:
      DB 0, 'FCBTEST TXT'
      TIMES 25 DB 0
    msg_fail:
      DB 'FCB_FAIL$'
    `);

    const { image } = buildFat12DriveCImage([
      { name: "FCBTEST.COM", data: fcbTestCom }
    ]);
    const sql = new MockSqlStorage();
    const driveC = new SqliteDriveC(sql, (fn) => sql.transactionSync(fn), {
      get: async () => ({ arrayBuffer: async () => image.buffer })
    } as unknown as R2Bucket, "fcb-test");
    await driveC.ensureSeededFromR2();

    const bus = new Bus8086();
    const cpu = new CPU8086();
    const bios = new BiosHLE();
    cpu.onBiosTrap = (v, c, b) => bios.handleInterrupt(v, c, b);
    bus.loadDisk(getDosBootImage());
    bus.attachDriveC(driveC);
    bios.boot(cpu, bus);

    const bootOut = runSync(cpu, bus, bios);
    expect(bootOut).toContain("C:\\>");

    bios.enqueueAscii("FCBTEST\r");
    const out = runSync(cpu, bus, bios);
    expect(out).toContain("OK!");
    expect(out).not.toContain("FCB_FAIL");
    expect(out).toContain("C:\\>");
  });

  it("runs real microsoft/MS-DOS v1.25 DEBUG.COM and EDLIN.COM on SqliteDriveC", async () => {
    const binDir = path.resolve("build/v1.25-bin");
    const debugPath = path.join(binDir, "DEBUG.COM");
    const edlinPath = path.join(binDir, "EDLIN.COM");
    if (!fs.existsSync(debugPath) || !fs.existsSync(edlinPath)) {
      return;
    }

    const { image } = buildFat12DriveCImage([
      { name: "DEBUG.COM", data: new Uint8Array(fs.readFileSync(debugPath)) },
      { name: "EDLIN.COM", data: new Uint8Array(fs.readFileSync(edlinPath)) },
      { name: "README.TXT", data: new TextEncoder().encode("Line 1 from Drive C\r\nLine 2\r\n") }
    ]);

    const sql = new MockSqlStorage();
    const driveC = new SqliteDriveC(sql, (fn) => sql.transactionSync(fn), {
      get: async () => ({ arrayBuffer: async () => image.buffer })
    } as unknown as R2Bucket, "v125-apps");
    await driveC.ensureSeededFromR2();

    const bus = new Bus8086();
    const cpu = new CPU8086();
    const bios = new BiosHLE();
    cpu.onBiosTrap = (v, c, b) => bios.handleInterrupt(v, c, b);
    bus.loadDisk(getDosBootImage());
    bus.attachDriveC(driveC);
    bios.boot(cpu, bus);
    runSync(cpu, bus, bios);

    // 1. Run DEBUG.COM: dump registers ('r') and quit ('q')
    bios.enqueueAscii("DEBUG\r");
    const dbgPrompt = runSync(cpu, bus, bios);
    expect(dbgPrompt).toContain("-");

    bios.enqueueAscii("r\r");
    const regOut = runSync(cpu, bus, bios);
    expect(regOut).toContain("AX=");
    expect(regOut).toContain("CS=");
    expect(regOut).toContain("IP=");

    bios.enqueueAscii("q\r");
    const dbgExit = runSync(cpu, bus, bios);
    expect(dbgExit).toContain("C:\\>");

    // 2. Run EDLIN.COM README.TXT: list ('1l') and quit ('q')
    bios.enqueueAscii("EDLIN README.TXT\r");
    const edlinStart = runSync(cpu, bus, bios);
    expect(edlinStart).toContain("End of input file");
    expect(edlinStart).toContain("*");

    bios.enqueueAscii("1l\r");
    const edlinList = runSync(cpu, bus, bios);
    expect(edlinList).toContain("Line 1 from Drive C");

    bios.enqueueAscii("q\r");
    runSync(cpu, bus, bios);
    bios.enqueueAscii("y\r");
    const edlinExit = runSync(cpu, bus, bios);
    expect(edlinExit).toContain("C:\\>");
  });

  it("runs CHKDSK.COM to completion, LINK.EXE to its prompt and SETCLOCK.COM without halting (Phase D)", async () => {
    const binDir = path.resolve("build/v1.25-bin");
    const names = ["CHKDSK.COM", "LINK.EXE", "SETCLOCK.COM", "COMMAND.COM"];
    if (names.some((n) => !fs.existsSync(path.join(binDir, n)))) {
      return;
    }
    const allFiles = fs.readdirSync(binDir).sort().map((f) => ({
      name: f,
      data: new Uint8Array(fs.readFileSync(path.join(binDir, f)))
    }));

    async function freshMachine() {
      const { image } = buildFat12DriveCImage(allFiles);
      const sql = new MockSqlStorage();
      const driveC = new SqliteDriveC(sql, (fn) => sql.transactionSync(fn), {
        get: async () => ({ arrayBuffer: async () => image.buffer })
      } as unknown as R2Bucket, "v125-phase-d");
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
      return { cpu, bus, bios };
    }

    // CHKDSK: used to die on an invalid opcode, then wandered off following
    // a fake FAT pointer from INT 21h AH=1Bh. It must print its full report
    // and return to the prompt.
    {
      const { cpu, bus, bios } = await freshMachine();
      bios.enqueueAscii("CHKDSK\r");
      const out = runSync(cpu, bus, bios, 1_000_000);
      expect(cpu.halted).toBe(false);
      expect(out).toContain("bytes total disk space");
      expect(out).toContain("bytes total memory");
      expect(out).toContain("C:\\>");
    }

    // LINK: its 39,280-byte MZ image exceeds the kernel loader's old fixed
    // 32KB copy, which truncated its entry point. It must reach the
    // "Object Modules [.OBJ]:" prompt and wait for input.
    {
      const { cpu, bus, bios } = await freshMachine();
      bios.enqueueAscii("LINK\r");
      const out = runSync(cpu, bus, bios, 1_000_000);
      expect(cpu.halted).toBe(false);
      expect(out).toContain("Linker");
      expect(out).toContain("Object Modules [.OBJ]:");
      expect(cpu.waitingForInput).toBe(true);
    }

    // SETCLOCK: used to die on an invalid opcode. It must load its resident
    // processors and return to the prompt without halting.
    {
      const { cpu, bus, bios } = await freshMachine();
      bios.enqueueAscii("SETCLOCK\r");
      const out = runSync(cpu, bus, bios, 1_000_000);
      expect(cpu.halted).toBe(false);
      expect(out).toContain("resident DATE/TIME processors loaded");
      expect(out).toContain("C:\\>");
    }

    // COMMAND.COM as a nested shell: the resident part reloads its
    // transient portion from A:\COMMAND.COM. Since the floppy gained the
    // genuine COMMAND.COM (vendored in toolchain/bin), the real MS-DOS 1.25
    // interpreter now starts: it runs A:\AUTOEXEC.BAT (VER fails — VER is
    // not an internal command in DOS 1.25 — then DIR lists drive C:) and
    // settles on its own "C>" prompt.
    {
      const { cpu, bus, bios } = await freshMachine();
      bios.enqueueAscii("COMMAND\r");
      const out = runSync(cpu, bus, bios, 1_000_000);
      expect(cpu.halted).toBe(false);
      expect(out).not.toContain("Insert DOS disk in drive A");
      expect(out).toContain("Bad command or file name"); // VER from AUTOEXEC.BAT
      expect(out).toContain("28 File(s)"); // DIR from AUTOEXEC.BAT, listing C:
      expect(out).toContain("C>");
      expect(cpu.waitingForInput).toBe(true);

      // The nested shell is fully operational: its internal DIR works.
      bios.enqueueAscii("DIR\r");
      const out2 = runSync(cpu, bus, bios, 1_000_000);
      expect(cpu.halted).toBe(false);
      expect(out2).toContain("COMMAND  COM");
      expect(out2).toContain("28 File(s)");
      expect(cpu.waitingForInput).toBe(true);
    }
  });

  it("traps BASIC.COM IBM F600 ROM jump cleanly and runs standalone TBASIC.COM", async () => {
    const binDir = path.resolve("build/v1.25-bin");
    const basicPath = path.join(binDir, "BASIC.COM");
    const files: Array<{ name: string; data: Uint8Array }> = [
      { name: "README.TXT", data: new TextEncoder().encode("BASIC test\r\n") }
    ];
    if (fs.existsSync(basicPath)) {
      files.push({ name: "BASIC.COM", data: new Uint8Array(fs.readFileSync(basicPath)) });
    }

    const { image } = buildFat12DriveCImage(files);
    const sql = new MockSqlStorage();
    const driveC = new SqliteDriveC(sql, (fn) => sql.transactionSync(fn), {
      get: async () => ({ arrayBuffer: async () => image.buffer })
    } as unknown as R2Bucket, "basic-test");
    await driveC.ensureSeededFromR2();

    const bus = new Bus8086();
    const cpu = new CPU8086();
    const bios = new BiosHLE();
    cpu.onBiosTrap = (v, c, b) => bios.handleInterrupt(v, c, b);
    bus.loadDisk(getDosBootImage());
    bus.attachDriveC(driveC);
    bios.boot(cpu, bus);
    runSync(cpu, bus, bios);

    if (fs.existsSync(basicPath)) {
      bios.enqueueAscii("BASIC\r");
      const basicOut = runSync(cpu, bus, bios);
      expect(cpu.halted).toBe(false);
      expect(cpu.lastError).toBeNull();
      expect(basicOut).toContain("IBM PC Cassette BASIC ROM (F600:0000) not present");
      expect(basicOut).toContain("TBASIC");
      expect(basicOut).toContain("C:\\>");
    }

    // Run standalone TBASIC.COM (resolved via symmetric C: -> A: fallback)
    bios.enqueueAscii("TBASIC\r");
    const tbBanner = runSync(cpu, bus, bios);
    expect(tbBanner).toContain("Tiny BASIC 8086");

    bios.enqueueAscii("10 LET A = 6 * 7\r");
    runSync(cpu, bus, bios);
    bios.enqueueAscii('20 PRINT "ANS=", A\r');
    runSync(cpu, bus, bios);
    bios.enqueueAscii("LIST\r");
    const listOut = runSync(cpu, bus, bios);
    expect(listOut).toContain("10 LET A = 6 * 7");

    bios.enqueueAscii("RUN\r");
    const runOut = runSync(cpu, bus, bios);
    expect(runOut).toContain("ANS= 42");

    bios.enqueueAscii("BYE\r");
    const byeOut = runSync(cpu, bus, bios);
    expect(byeOut).toContain("C:\\>");
  });

  it("seeded BASIC.COM (TBASIC binary under the BASIC name) opens Tiny BASIC", async () => {
    // Mirrors scripts/seed-drive-c.ts: on the seeded Drive C: image the
    // name BASIC.COM carries the standalone TBASIC binary (owner decision
    // 2026-12-20), because the genuine 1.25 BASIC.COM needs the absent
    // IBM Cassette BASIC ROM.
    const tbasicPath = path.resolve("build/tbasic.com");
    if (!fs.existsSync(tbasicPath)) return;
    const files = [
      { name: "BASIC.COM", data: new Uint8Array(fs.readFileSync(tbasicPath)) }
    ];
    const { image } = buildFat12DriveCImage(files);
    const sql = new MockSqlStorage();
    const driveC = new SqliteDriveC(sql, (fn) => sql.transactionSync(fn), {
      get: async () => ({ arrayBuffer: async () => image.buffer })
    } as unknown as R2Bucket, "basic-alias-test");
    await driveC.ensureSeededFromR2();

    const bus = new Bus8086();
    const cpu = new CPU8086();
    const bios = new BiosHLE();
    cpu.onBiosTrap = (v, c, b) => bios.handleInterrupt(v, c, b);
    bus.loadDisk(getDosBootImage());
    bus.attachDriveC(driveC);
    bios.boot(cpu, bus);
    runSync(cpu, bus, bios);

    bios.enqueueAscii("BASIC\r");
    const banner = runSync(cpu, bus, bios);
    expect(cpu.halted).toBe(false);
    expect(banner).toContain("Tiny BASIC 8086");
    expect(banner).not.toContain("Cassette BASIC ROM");

    bios.enqueueAscii("PRINT 6*7\r");
    const out = runSync(cpu, bus, bios);
    expect(out).toContain("42");

    bios.enqueueAscii("BYE\r");
    const byeOut = runSync(cpu, bus, bios);
    expect(byeOut).toContain("C:\\>");
  });
});
