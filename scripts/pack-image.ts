import fs from "node:fs";
import path from "node:path";

const SECTOR_SIZE = 512;
const TOTAL_SECTORS = 320; // 160 KB (40 cyl * 1 head * 8 sec)
const IMAGE_SIZE = SECTOR_SIZE * TOTAL_SECTORS;
const RESERVED_SECTORS = 17; // LBA 0 (boot) + LBA 1..16 (doskernel)
const FAT1_LBA = 17;
const FAT2_LBA = 18;
const ROOT_DIR_LBA = 19; // LBA 19..22 (64 entries * 32B = 2048B)
const DATA_START_LBA = 23; // Cluster 2

const ROOT_DIR = path.resolve(import.meta.dirname, "..");
const BUILD_DIR = path.join(ROOT_DIR, "build");
const OUT_IMG = path.join(BUILD_DIR, "dos-boot.img");
const OUT_TS = path.join(ROOT_DIR, "src", "dos-image.ts");

function setFat12Entry(fat: Uint8Array, cluster: number, value: number) {
  const offset = cluster + (cluster >> 1);
  if (cluster & 1) {
    fat[offset] = (fat[offset] & 0x0f) | ((value & 0x0f) << 4);
    fat[offset + 1] = (value >> 4) & 0xff;
  } else {
    fat[offset] = value & 0xff;
    fat[offset + 1] = (fat[offset + 1] & 0xf0) | ((value >> 8) & 0x0f);
  }
}

function format83(name: string): Uint8Array {
  const out = new Uint8Array(11).fill(0x20);
  const [base, ext = ""] = name.toUpperCase().split(".");
  for (let i = 0; i < Math.min(8, base.length); i++) out[i] = base.charCodeAt(i);
  for (let i = 0; i < Math.min(3, ext.length); i++) out[8 + i] = ext.charCodeAt(i);
  return out;
}

function rleEncode(data: Uint8Array): Uint8Array {
  // Simple byte-pair RLE: 0x00 <count> for zero runs (1..255), literal otherwise (0x00 0x01 for single 0x00)
  // Actually use tag 0xFF? Better: PackBits-style!
  // 0x00..0x7F (n): copy next (n+1) literal bytes
  // 0x80..0xFF (n): repeat next 1 byte (n - 128 + 3) times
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
  return new Uint8Array(out);
}

function main() {
  const boot = fs.readFileSync(path.join(BUILD_DIR, "boot.bin"));
  const kernel = fs.readFileSync(path.join(BUILD_DIR, "doskernel.bin"));
  const helloCom = fs.readFileSync(path.join(BUILD_DIR, "hello.com"));
  const tbasicCom = fs.readFileSync(path.join(BUILD_DIR, "tbasic.com"));
  // The genuine MS-DOS 1.25 command interpreter, vendored under toolchain/bin
  // (see toolchain/bin/README.md). COMMAND.COM reloads its transient part
  // from A:\COMMAND.COM; without it on the floppy it stops at
  // "Insert DOS disk in drive A".
  const commandCom = fs.readFileSync(path.join(ROOT_DIR, "toolchain", "bin", "COMMAND.COM"));

  if (boot.length !== 512) {
    throw new Error(`Invalid boot.bin size: ${boot.length} (expected 512)`);
  }
  if (boot[510] !== 0x55 || boot[511] !== 0xaa) {
    throw new Error(`Invalid boot signature: 0x${boot[510].toString(16)}${boot[511].toString(16)} (expected 0x55AA)`);
  }
  if (kernel.length > (RESERVED_SECTORS - 1) * SECTOR_SIZE) {
    throw new Error(`doskernel.bin too large: ${kernel.length} bytes`);
  }

  const disk = new Uint8Array(IMAGE_SIZE);
  // LBA 0: boot sector
  disk.set(boot, 0);
  // LBA 1..16: doskernel.bin
  disk.set(kernel, SECTOR_SIZE);

  // FAT1 & FAT2
  const fat = new Uint8Array(SECTOR_SIZE);
  fat[0] = 0xfe; // Media descriptor 0xFE
  fat[1] = 0xff;
  fat[2] = 0xff;

  const files: Array<{ name: string; attr: number; data: Uint8Array }> = [
    {
      name: "README.TXT",
      attr: 0x20,
      data: new TextEncoder().encode(
        "MS-DOS 8086 on Cloudflare Workers\r\n" +
        "--------------------------------\r\n" +
        "CPU: Intel 8086 (16-bit real mode, 1 MB segmented bus)\r\n" +
        "Disk: 160 KB FAT12 virtual floppy\r\n" +
        "Try: DIR, VER, MEM, TYPE MSDOS.TXT, HELLO, COMMAND\r\n"
      )
    },
    {
      name: "AUTOEXEC.BAT",
      attr: 0x20,
      data: new TextEncoder().encode("VER\r\nDIR\r\n")
    },
    {
      name: "MSDOS.TXT",
      attr: 0x20,
      data: new TextEncoder().encode(
        "Adapted from microsoft/MS-DOS architecture:\r\n" +
        "- Boot sector at 0000:7C00 loads kernel to 0060:0000\r\n" +
        "- INT 20h (0000:0080) & INT 21h (0000:0084) in IVT\r\n" +
        "- .COM executables load at 1000:0100 with PSP at 1000:0000\r\n"
      )
    },
    {
      name: "HELLO.COM",
      attr: 0x20,
      data: helloCom
    },
    {
      name: "TBASIC.COM",
      attr: 0x20,
      data: tbasicCom
    },
    {
      name: "COMMAND.COM",
      attr: 0x20,
      data: commandCom
    }
  ];

  let nextCluster = 2;
  let dirOffset = ROOT_DIR_LBA * SECTOR_SIZE;

  for (const file of files) {
    const firstCluster = nextCluster;
    const numClusters = Math.max(1, Math.ceil(file.data.length / SECTOR_SIZE));

    for (let c = 0; c < numClusters; c++) {
      const cur = nextCluster++;
      const lba = DATA_START_LBA + (cur - 2);
      const chunk = file.data.subarray(c * SECTOR_SIZE, (c + 1) * SECTOR_SIZE);
      disk.set(chunk, lba * SECTOR_SIZE);

      const nextVal = c + 1 < numClusters ? cur + 1 : 0xfff;
      setFat12Entry(fat, cur, nextVal);
    }

    // Write 32-byte FAT12 directory entry
    disk.set(format83(file.name), dirOffset);
    disk[dirOffset + 11] = file.attr;
    // DOS time/date (1981-08-12 12:00)
    disk[dirOffset + 22] = 0x00;
    disk[dirOffset + 23] = 0x60;
    disk[dirOffset + 24] = 0xac;
    disk[dirOffset + 25] = 0x02;
    // First cluster (LE)
    disk[dirOffset + 26] = firstCluster & 0xff;
    disk[dirOffset + 27] = (firstCluster >> 8) & 0xff;
    // File size (LE 32-bit)
    const sz = file.data.length;
    disk[dirOffset + 28] = sz & 0xff;
    disk[dirOffset + 29] = (sz >> 8) & 0xff;
    disk[dirOffset + 30] = (sz >> 16) & 0xff;
    disk[dirOffset + 31] = (sz >> 24) & 0xff;

    dirOffset += 32;
  }

  // Copy FAT1 and FAT2
  disk.set(fat, FAT1_LBA * SECTOR_SIZE);
  disk.set(fat, FAT2_LBA * SECTOR_SIZE);

  fs.writeFileSync(OUT_IMG, disk);

  const compressed = rleEncode(disk);
  const b64 = Buffer.from(compressed).toString("base64");

  const tsContent = `// Auto-generated by scripts/pack-image.ts — do not edit manually.
// Compatible with Cloudflare Workers V8 runtime (zero Node APIs).

export const DOS_BOOT_IMAGE_META = {
  sizeBytes: ${disk.length},
  sectorSize: ${SECTOR_SIZE},
  totalSectors: ${TOTAL_SECTORS},
  sectorsPerTrack: 8,
  heads: 1,
  cylinders: 40,
  bootSignature: "0x55AA",
  loadAddress: "0000:7C00",
  kernelBytes: ${kernel.length},
  rleBytes: ${compressed.length}
} as const;

const IMAGE_RLE_BASE64 = ${JSON.stringify(b64)};

export function getDosBootImage(): Uint8Array {
  const binStr = atob(IMAGE_RLE_BASE64);
  const src = new Uint8Array(binStr.length);
  for (let i = 0; i < binStr.length; i++) {
    src[i] = binStr.charCodeAt(i);
  }

  const out = new Uint8Array(${disk.length});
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
      out.set(src.subarray(sp, sp + count), dp);
      sp += count;
      dp += count;
    }
  }
  return out;
}
`;

  fs.writeFileSync(OUT_TS, tsContent, "utf8");
  console.log(
    `[pack-image] Generated ${OUT_IMG} (${disk.length}B) and ${OUT_TS} (RLE ${compressed.length}B -> Base64 ${b64.length} chars)`
  );
}

main();
