import { describe, it, expect } from "vitest";
import { Bus8086 } from "../src/bus8086.js";
import { CPU8086 } from "../src/cpu8086.js";
import { BiosHLE } from "../src/bios.js";
import { getDosBootImage } from "../src/dos-image.js";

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

describe("MS-DOS 8086 Boot & Interactive Shell Smoke Test", () => {
  it("boots FAT12 image, runs VER, DIR, TYPE, HELLO.COM, Ctrl+C, and survives hibernation", () => {
    const bus = new Bus8086();
    const cpu = new CPU8086();
    const bios = new BiosHLE();
    cpu.onBiosTrap = (vec, c, b) => bios.handleInterrupt(vec, c, b);

    bus.loadDisk(getDosBootImage());
    const booted = bios.boot(cpu, bus);
    expect(booted).toBe(true);

    // 1. Boot to A:\>
    const bootOut = runUntilIdle(cpu, bus, bios);
    expect(bootOut).toContain("MS-DOS 8086 Bootloader");
    expect(bootOut).toContain("MS-DOS 8086 Kernel v1.25");
    expect(bootOut).toContain("A:\\>");
    expect(cpu.waitingForInput).toBe(true);
    expect(cpu.lastError).toBeNull();

    // 2. VER
    bios.enqueueAscii("VER\r");
    const verOut = runUntilIdle(cpu, bus, bios);
    expect(verOut).toContain("MS-DOS Version 1.25");
    expect(verOut).toContain("A:\\>");

    // 3. DIR
    bios.enqueueAscii("DIR\r");
    const dirOut = runUntilIdle(cpu, bus, bios);
    expect(dirOut).toContain("README");
    expect(dirOut).toContain("HELLO");
    expect(dirOut).toContain("TBASIC");
    expect(dirOut).toContain("COMMAND");
    expect(dirOut).toContain("6 File(s)");

    // 4. TYPE README.TXT
    bios.enqueueAscii("TYPE README.TXT\r");
    const typeOut = runUntilIdle(cpu, bus, bios);
    expect(typeOut).toContain("MS-DOS 8086 on Cloudflare Workers");

    // 5. External .COM binary (HELLO.COM at 1000:0100)
    bios.enqueueAscii("HELLO\r");
    const helloOut = runUntilIdle(cpu, bus, bios);
    expect(helloOut).toContain("Hello from HELLO.COM running on emulated Intel 8086");
    expect(helloOut).toContain("A:\\>");

    // 6. Ctrl+C cancels current input line
    bios.enqueueAscii("BADCMD");
    bios.enqueueKey(0x03, 0x2e); // Ctrl+C
    const ctrlCOut = runUntilIdle(cpu, bus, bios);
    expect(ctrlCOut).toContain("^C");
    expect(ctrlCOut).toContain("A:\\>");

    // 7. Hibernate & Restore mid-session
    const cpuSnap = cpu.serializeSnapshot();
    const busSnap = bus.serializeBus();
    const biosSnap = bios.serializeBios();

    const bus2 = new Bus8086();
    const cpu2 = new CPU8086();
    const bios2 = new BiosHLE();
    cpu2.onBiosTrap = (vec, c, b) => bios2.handleInterrupt(vec, c, b);
    cpu2.deserializeSnapshot(cpuSnap);
    bus2.deserializeBus(busSnap);
    bios2.deserializeBios(biosSnap);

    bios2.enqueueAscii("MEM\r");
    const memOut = runUntilIdle(cpu2, bus2, bios2);
    expect(memOut).toContain("640 KB");
    expect(memOut).toContain("A:\\>");
  });
});
