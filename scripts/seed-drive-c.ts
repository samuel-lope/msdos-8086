import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";

export const DRIVE_C_SECTOR_SIZE = 512;
export const DRIVE_C_SECTORS_PER_TRACK = 18;
export const DRIVE_C_HEADS = 2;
export const DRIVE_C_CYLINDERS = 80;
export const DRIVE_C_TOTAL_SECTORS = 2880; // 1,474,560 bytes
export const DRIVE_C_IMAGE_SIZE = DRIVE_C_TOTAL_SECTORS * DRIVE_C_SECTOR_SIZE;
export const DRIVE_C_BLOCK_SECTORS = 8; // 4096 bytes per R2 block
export const DRIVE_C_BLOCK_BYTES = DRIVE_C_BLOCK_SECTORS * DRIVE_C_SECTOR_SIZE;
export const DRIVE_C_TOTAL_BLOCKS = DRIVE_C_TOTAL_SECTORS / DRIVE_C_BLOCK_SECTORS; // 360

const FAT1_LBA = 1;
const FAT2_LBA = 10;
const FAT_SECTORS = 9;
const ROOT_DIR_LBA = 19;
const ROOT_DIR_SECTORS = 14;
const ROOT_DIR_ENTRIES = 224;
const DATA_START_LBA = 33;

export interface DriveCManifestFile {
  name: string;
  size: number;
  firstCluster: number;
  sha256: string;
}

export interface DriveCManifest {
  version: number;
  source: string;
  createdAt: string;
  geometry: {
    sectorSize: number;
    sectorsPerTrack: number;
    heads: number;
    cylinders: number;
    totalSectors: number;
    blockSizeSectors: number;
    blockSizeBytes: number;
    totalBlocks: number;
  };
  files: DriveCManifestFile[];
  blocks: Record<string, string>; // blockIndex (4-digit) -> sha256
}

export function normalize83Name(
  rawName: string,
  usedNames?: Set<string>
): { displayName: string; raw11: Uint8Array } {
  const cleanChar = (ch: string) => {
    const up = ch.toUpperCase();
    return /^[A-Z0-9!#$%&'()\-\@^_{}~]$/.test(up) ? up : "_";
  };

  const dotIdx = rawName.lastIndexOf(".");
  const rawBase = dotIdx >= 0 ? rawName.slice(0, dotIdx) : rawName;
  const rawExt = dotIdx >= 0 ? rawName.slice(dotIdx + 1) : "";

  let base = [...rawBase].map(cleanChar).join("").slice(0, 8) || "FILE";
  const ext = [...rawExt].map(cleanChar).join("").slice(0, 3);

  let displayName = ext ? `${base}.${ext}` : base;
  if (usedNames) {
    let suffix = 1;
    while (usedNames.has(displayName)) {
      const tag = `~${suffix++}`;
      base = (base.slice(0, 8 - tag.length) || "F") + tag;
      displayName = ext ? `${base}.${ext}` : base;
    }
    usedNames.add(displayName);
  }

  const raw11 = new Uint8Array(11).fill(0x20);
  for (let i = 0; i < Math.min(8, base.length); i++) raw11[i] = base.charCodeAt(i);
  for (let i = 0; i < Math.min(3, ext.length); i++) raw11[8 + i] = ext.charCodeAt(i);
  return { displayName, raw11 };
}

function setFat12Entry(fat: Uint8Array, cluster: number, value: number): void {
  const offset = cluster + (cluster >> 1);
  if (cluster & 1) {
    fat[offset] = (fat[offset] & 0x0f) | ((value & 0x0f) << 4);
    fat[offset + 1] = (value >> 4) & 0xff;
  } else {
    fat[offset] = value & 0xff;
    fat[offset + 1] = (fat[offset + 1] & 0xf0) | ((value >> 8) & 0x0f);
  }
}

function sha256Hex(data: Uint8Array): string {
  return crypto.createHash("sha256").update(data).digest("hex");
}

function writeBootSector(disk: Uint8Array): void {
  // Minimal FAT12 1.44 MB BPB at LBA 0
  disk[0] = 0xeb;
  disk[1] = 0x3c;
  disk[2] = 0x90;
  disk.set(new TextEncoder().encode("MSDOS1.2"), 3);
  const dv = new DataView(disk.buffer, disk.byteOffset, DRIVE_C_SECTOR_SIZE);
  dv.setUint16(11, DRIVE_C_SECTOR_SIZE, true); // BytesPerSec
  disk[13] = 1; // SecPerClus
  dv.setUint16(14, 1, true); // RsvdSecCnt
  disk[16] = 2; // NumFATs
  dv.setUint16(17, ROOT_DIR_ENTRIES, true); // RootEntCnt
  dv.setUint16(19, DRIVE_C_TOTAL_SECTORS, true); // TotSec16
  disk[21] = 0xf8; // Media (fixed/hard disk C:)
  dv.setUint16(22, FAT_SECTORS, true); // FATSz16
  dv.setUint16(24, DRIVE_C_SECTORS_PER_TRACK, true); // SecPerTrk
  dv.setUint16(26, DRIVE_C_HEADS, true); // NumHeads
  disk[38] = 0x29; // BootSig
  dv.setUint32(39, 0x19820812, true);
  disk.set(new TextEncoder().encode("MSDOS-C    "), 43);
  disk.set(new TextEncoder().encode("FAT12   "), 54);
  // Non-bootable data disk stub: INT 18h / CLI; HLT
  disk[62] = 0xfa;
  disk[63] = 0xf4;
  disk[510] = 0x55;
  disk[511] = 0xaa;
}

export function splitImageIntoBlocks(image: Uint8Array): Map<number, Uint8Array> {
  const blocks = new Map<number, Uint8Array>();
  for (let b = 0; b < DRIVE_C_TOTAL_BLOCKS; b++) {
    const start = b * DRIVE_C_BLOCK_BYTES;
    const slice = image.subarray(start, start + DRIVE_C_BLOCK_BYTES);
    let nonZero = false;
    for (let i = 0; i < slice.length; i++) {
      if (slice[i] !== 0) {
        nonZero = true;
        break;
      }
    }
    if (nonZero) {
      blocks.set(b, new Uint8Array(slice));
    }
  }
  return blocks;
}

export function buildFat12DriveCImage(
  files: Array<{ name: string; data: Uint8Array }>,
  source = "https://github.com/microsoft/MS-DOS/tree/main/v1.25/bin"
): { image: Uint8Array; manifest: DriveCManifest; blocks: Map<number, Uint8Array> } {
  const disk = new Uint8Array(DRIVE_C_IMAGE_SIZE);
  writeBootSector(disk);

  const fat = new Uint8Array(FAT_SECTORS * DRIVE_C_SECTOR_SIZE);
  fat[0] = 0xf8;
  fat[1] = 0xff;
  fat[2] = 0xff;

  const usedNames = new Set<string>();
  const manifestFiles: DriveCManifestFile[] = [];
  let nextCluster = 2;
  let dirOffset = ROOT_DIR_LBA * DRIVE_C_SECTOR_SIZE;

  for (const file of files) {
    if (manifestFiles.length >= ROOT_DIR_ENTRIES) {
      throw new Error(`Exceeded FAT12 root directory capacity (${ROOT_DIR_ENTRIES})`);
    }
    const { displayName, raw11 } = normalize83Name(file.name, usedNames);
    const numClusters = Math.max(1, Math.ceil(file.data.length / DRIVE_C_SECTOR_SIZE));
    const firstCluster = file.data.length === 0 ? 0 : nextCluster;

    if (file.data.length > 0) {
      for (let c = 0; c < numClusters; c++) {
        const cur = nextCluster++;
        const lba = DATA_START_LBA + (cur - 2);
        if (lba >= DRIVE_C_TOTAL_SECTORS) {
          throw new Error(`Drive C: image full while writing ${displayName}`);
        }
        const chunk = file.data.subarray(c * DRIVE_C_SECTOR_SIZE, (c + 1) * DRIVE_C_SECTOR_SIZE);
        disk.set(chunk, lba * DRIVE_C_SECTOR_SIZE);
        setFat12Entry(fat, cur, c + 1 < numClusters ? cur + 1 : 0xfff);
      }
    }

    disk.set(raw11, dirOffset);
    disk[dirOffset + 11] = 0x20; // Archive attribute
    disk[dirOffset + 22] = 0x00;
    disk[dirOffset + 23] = 0x60;
    disk[dirOffset + 24] = 0xac;
    disk[dirOffset + 25] = 0x02;
    disk[dirOffset + 26] = firstCluster & 0xff;
    disk[dirOffset + 27] = (firstCluster >> 8) & 0xff;
    const sz = file.data.length;
    disk[dirOffset + 28] = sz & 0xff;
    disk[dirOffset + 29] = (sz >> 8) & 0xff;
    disk[dirOffset + 30] = (sz >> 16) & 0xff;
    disk[dirOffset + 31] = (sz >> 24) & 0xff;

    manifestFiles.push({
      name: displayName,
      size: sz,
      firstCluster,
      sha256: sha256Hex(file.data)
    });
    dirOffset += 32;
  }

  disk.set(fat, FAT1_LBA * DRIVE_C_SECTOR_SIZE);
  disk.set(fat, FAT2_LBA * DRIVE_C_SECTOR_SIZE);

  const blocks = splitImageIntoBlocks(disk);
  const blockHashes: Record<string, string> = {};
  for (const [idx, data] of blocks.entries()) {
    blockHashes[String(idx).padStart(4, "0")] = sha256Hex(data);
  }

  const manifest: DriveCManifest = {
    version: 1,
    source,
    createdAt: new Date().toISOString(),
    geometry: {
      sectorSize: DRIVE_C_SECTOR_SIZE,
      sectorsPerTrack: DRIVE_C_SECTORS_PER_TRACK,
      heads: DRIVE_C_HEADS,
      cylinders: DRIVE_C_CYLINDERS,
      totalSectors: DRIVE_C_TOTAL_SECTORS,
      blockSizeSectors: DRIVE_C_BLOCK_SECTORS,
      blockSizeBytes: DRIVE_C_BLOCK_BYTES,
      totalBlocks: DRIVE_C_TOTAL_BLOCKS
    },
    files: manifestFiles,
    blocks: blockHashes
  };

  return { image: disk, manifest, blocks };
}

export async function seedDriveCToR2Bucket(
  bucket: R2Bucket,
  files: Array<{ name: string; data: Uint8Array }>,
  options?: { force?: boolean; source?: string }
): Promise<{ uploadedBlocks: number; skippedBlocks: number; manifest: DriveCManifest }> {
  const { image, manifest, blocks } = buildFat12DriveCImage(files, options?.source);

  let prevBlocks: Record<string, string> = {};
  if (!options?.force) {
    const existing = await bucket.get("drive-c/manifest.json");
    if (existing) {
      try {
        const parsed = (await existing.json()) as DriveCManifest;
        prevBlocks = parsed.blocks ?? {};
      } catch {
        prevBlocks = {};
      }
    }
  }

  let uploadedBlocks = 0;
  let skippedBlocks = 0;

  for (const [idx, data] of blocks.entries()) {
    const keyIdx = String(idx).padStart(4, "0");
    if (!options?.force && prevBlocks[keyIdx] === manifest.blocks[keyIdx]) {
      skippedBlocks++;
      continue;
    }
    await bucket.put(`drive-c/sectors/${keyIdx}.bin`, data, {
      httpMetadata: { contentType: "application/octet-stream" }
    });
    uploadedBlocks++;
  }

  await bucket.put("drive-c/images/c-base.img", image, {
    httpMetadata: { contentType: "application/octet-stream" }
  });

  await bucket.put("drive-c/manifest.json", JSON.stringify(manifest, null, 2), {
    httpMetadata: { contentType: "application/json" }
  });

  return { uploadedBlocks, skippedBlocks, manifest };
}

async function downloadV125Bin(destDir: string): Promise<Array<{ name: string; data: Uint8Array }>> {
  fs.mkdirSync(destDir, { recursive: true });
  const apiUrl = "https://api.github.com/repos/microsoft/MS-DOS/contents/v1.25/bin?ref=main";
  const res = await fetch(apiUrl, {
    headers: { "User-Agent": "msdos-8086-seeder", Accept: "application/vnd.github+json" }
  });
  if (!res.ok) {
    throw new Error(`GitHub API error ${res.status}: ${await res.text()}`);
  }
  const entries = (await res.json()) as Array<{
    name: string;
    type: string;
    size: number;
    download_url: string | null;
  }>;

  const files: Array<{ name: string; data: Uint8Array }> = [];
  const used = new Set<string>();

  for (const entry of entries) {
    if (entry.type !== "file" || !entry.download_url) continue;
    const { displayName } = normalize83Name(entry.name, used);
    const localPath = path.join(destDir, displayName);

    let data: Uint8Array;
    if (fs.existsSync(localPath) && fs.statSync(localPath).size === entry.size) {
      data = new Uint8Array(fs.readFileSync(localPath));
    } else {
      const binRes = await fetch(entry.download_url, {
        headers: { "User-Agent": "msdos-8086-seeder" }
      });
      if (!binRes.ok) {
        throw new Error(`Failed to download ${entry.name}: ${binRes.status}`);
      }
      data = new Uint8Array(await binRes.arrayBuffer());
      fs.writeFileSync(localPath, data);
    }
    files.push({ name: displayName, data });
  }
  return files;
}

function loadLocalSourceDir(dir: string): Array<{ name: string; data: Uint8Array }> {
  const used = new Set<string>();
  const out: Array<{ name: string; data: Uint8Array }> = [];
  for (const entry of fs.readdirSync(dir).sort()) {
    const full = path.join(dir, entry);
    if (!fs.statSync(full).isFile()) continue;
    const { displayName } = normalize83Name(entry, used);
    out.push({ name: displayName, data: new Uint8Array(fs.readFileSync(full)) });
  }
  return out;
}

async function runCli(): Promise<void> {
  const args = process.argv.slice(2);
  let mode: "dry-run" | "local" | "remote" = "dry-run";
  let bucket = "msdos-8086-drive-c";
  let sourceDir = "";
  let force = false;

  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--dry-run") mode = "dry-run";
    else if (args[i] === "--local") mode = "local";
    else if (args[i] === "--remote") mode = "remote";
    else if (args[i] === "--force") force = true;
    else if (args[i] === "--bucket" && args[i + 1]) bucket = args[++i];
    else if (args[i] === "--source-dir" && args[i + 1]) sourceDir = args[++i];
  }

  const rootDir = path.resolve(import.meta.dirname, "..");
  const binDir = sourceDir ? path.resolve(sourceDir) : path.join(rootDir, "build", "v1.25-bin");
  const outDir = path.join(rootDir, "build", "drive-c");
  const sectorsDir = path.join(outDir, "sectors");
  const imagesDir = path.join(outDir, "images");
  fs.mkdirSync(sectorsDir, { recursive: true });
  fs.mkdirSync(imagesDir, { recursive: true });

  const files = sourceDir
    ? loadLocalSourceDir(binDir)
    : await downloadV125Bin(binDir);

  if (!files.some((f) => f.name === "README.TXT")) {
    const readme = new TextEncoder().encode(
      "MS-DOS v1.25 Drive C: (Cloudflare R2)\r\n" +
      "Populated from microsoft/MS-DOS/tree/main/v1.25/bin\r\n" +
      "Try: DIR, TYPE README.TXT, WRITE TEST.TXT HELLO, COPY TEST.TXT T2.TXT, DEL TEST.TXT\r\n"
    );
    files.push({ name: "README.TXT", data: readme });
    fs.writeFileSync(path.join(binDir, "README.TXT"), readme);
  }

  // BASIC alias (owner decision, 2026-12-20): the genuine MS-DOS 1.25
  // BASIC.COM is only a disk layer over the IBM PC Cassette BASIC ROM
  // (F600:0000), which this machine does not have, so running it just
  // prints the INT 18h "ROM not present" notice. On the seeded Drive C:
  // image, the name BASIC.COM therefore carries the standalone TBASIC
  // binary (toolchain/asm/tbasic.asm, built by `npm run build:dos`), so
  // the BASIC command opens a working BASIC. BASICA.COM stays genuine
  // (and still shows the ROM notice). The genuine BASIC.COM remains in
  // build/v1.25-bin and in the microsoft/MS-DOS source.
  const basicEntry = files.find((f) => f.name === "BASIC.COM");
  if (basicEntry) {
    const tbasicPath = path.join(rootDir, "build", "tbasic.com");
    if (!fs.existsSync(tbasicPath)) {
      throw new Error("build/tbasic.com not found — run `npm run build:dos` before seeding");
    }
    basicEntry.data = new Uint8Array(fs.readFileSync(tbasicPath));
    console.log(
      `[seed-drive-c] BASIC.COM aliased to TBASIC (${basicEntry.data.length}B) on the Drive C: image`
    );
  }

  const { image, manifest, blocks } = buildFat12DriveCImage(files);
  const baseImgPath = path.join(imagesDir, "c-base.img");
  const manifestPath = path.join(outDir, "manifest.json");
  fs.writeFileSync(baseImgPath, image);
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));

  for (const [idx, data] of blocks.entries()) {
    const keyIdx = String(idx).padStart(4, "0");
    fs.writeFileSync(path.join(sectorsDir, `${keyIdx}.bin`), data);
  }

  console.log(
    `[seed-drive-c] Built Drive C: image (${image.length}B), ${files.length} file(s), ${blocks.size} non-zero 4KB blocks`
  );

  if (mode === "dry-run") {
    console.log(`[seed-drive-c] Dry-run complete. Artifacts in ${outDir}`);
    return;
  }

  const stateFile = path.join(outDir, `.uploaded-${mode}.json`);
  let prevState: Record<string, string> = {};
  if (!force && fs.existsSync(stateFile)) {
    prevState = JSON.parse(fs.readFileSync(stateFile, "utf8")) as Record<string, string>;
  }

  const flag = mode === "remote" ? "--remote" : "--local";
  let uploaded = 0;
  let skipped = 0;

  const putObj = (key: string, filePath: string) => {
    execFileSync(
      "npx",
      ["wrangler", "r2", "object", "put", `${bucket}/${key}`, "--file", filePath, flag],
      { cwd: rootDir, stdio: "inherit", env: { ...process.env, HOME: mode === "local" ? "/tmp" : process.env.HOME } }
    );
  };

  for (const [idx] of blocks.entries()) {
    const keyIdx = String(idx).padStart(4, "0");
    const r2Key = `drive-c/sectors/${keyIdx}.bin`;
    if (!force && prevState[keyIdx] === manifest.blocks[keyIdx]) {
      skipped++;
      continue;
    }
    putObj(r2Key, path.join(sectorsDir, `${keyIdx}.bin`));
    uploaded++;
  }

  putObj("drive-c/images/c-base.img", baseImgPath);
  putObj("drive-c/manifest.json", manifestPath);
  fs.writeFileSync(stateFile, JSON.stringify(manifest.blocks, null, 2));

  console.log(`[seed-drive-c] R2 (${mode}) upload complete: ${uploaded} uploaded, ${skipped} skipped.`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(import.meta.filename)) {
  runCli().catch((err) => {
    console.error("[seed-drive-c] ERROR:", err);
    process.exit(1);
  });
}
