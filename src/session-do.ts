import { DurableObject } from "cloudflare:workers";
import { Bus8086, type BusMeta, type BusSnapshot } from "./bus8086.js";
import { CPU8086, type CpuSnapshot } from "./cpu8086.js";
import { BiosHLE, type BiosSnapshot } from "./bios.js";
import { getDosBootImage } from "./dos-image.js";
import {
  SqliteDriveC,
  type DriveCMetrics,
  type SqliteDriveSnapshot
} from "./sqlite-drive.js";

/** Hard step ceiling per slice (safety net). The effective limit is the
 *  wall-clock budget below: a slice runs until the machine halts, waits for
 *  input, or the budget elapses — so long programs no longer advance in
 *  fixed 50k-step quanta separated by a 25 ms alarm. */
export const MAX_STEPS_PER_SLICE = 2_000_000;
export const SLICE_BUDGET_MS = 8;
const ALARM_CONTINUATION_MS = 5;
const MAX_PREFETCHES_PER_SLICE = 64;
const MAX_TERM_HISTORY = 16_384;

export interface Env {
  DOS_TERMINAL: DurableObjectNamespace<DosTerminalDO>;
  DOS_DRIVE_C: R2Bucket;
  ASSETS: Fetcher;
}

export interface MachineStatus {
  cs: string;
  ip: string;
  ss: string;
  sp: string;
  ax: string;
  bx: string;
  cx: string;
  dx: string;
  flags: string;
  cycles: number;
  halted: boolean;
  waitingForInput: boolean;
  lastError: string | null;
  driveC: DriveCMetrics;
}

/** Legacy whole-snapshot format (pre Phase B). Read once for migration. */
interface PersistedSnapshot {
  sessionId: string;
  cpu: CpuSnapshot;
  bus: BusSnapshot;
  bios: BiosSnapshot;
  driveC: SqliteDriveSnapshot;
}

/** Phase B format: small JSON meta in machine_meta + memory as 4 KB BLOB
 *  pages in mem_pages (kind 0 = RAM, kind 1 = A: disk). Only pages written
 *  since the previous persist are rewritten; all-zero pages are not stored. */
interface PersistedMeta {
  sessionId: string;
  cpu: CpuSnapshot;
  bios: BiosSnapshot;
  driveC: SqliteDriveSnapshot;
  busMeta: BusMeta;
  hasDisk: boolean;
}

function hex4(n: number): string {
  return (n & 0xffff).toString(16).toUpperCase().padStart(4, "0");
}

export class DosTerminalDO extends DurableObject<Env> {
  private bus = new Bus8086();
  private cpu = new CPU8086();
  private bios = new BiosHLE();
  private driveC: SqliteDriveC;
  private sessionId: string;
  private termHistory = "";
  private initialized = false;
  /** Set whenever CPU/BIOS/bus-meta state moved since the last persist. */
  private metaDirty = false;
  /** A legacy machine_state row exists and must be dropped after the first
   *  successful new-format persist. */
  private legacySnapshotPending = false;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sessionId = ctx.id.toString();
    this.driveC = new SqliteDriveC(
      ctx.storage.sql,
      <T>(fn: () => T) => ctx.storage.transactionSync(fn),
      env.DOS_DRIVE_C,
      this.sessionId
    );
    this.bus.attachDriveC(this.driveC);
    this.cpu.onBiosTrap = (vec, c, b) => this.bios.handleInterrupt(vec, c, b);

    ctx.blockConcurrencyWhile(async () => {
      this.ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS machine_state (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          snapshot TEXT NOT NULL,
          term_history TEXT NOT NULL,
          updated_at INTEGER NOT NULL
        )
      `);
      this.ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS machine_meta (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          state TEXT NOT NULL,
          term_history TEXT NOT NULL,
          updated_at INTEGER NOT NULL
        )
      `);
      this.ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS mem_pages (
          kind INTEGER NOT NULL,
          page INTEGER NOT NULL,
          data BLOB NOT NULL,
          PRIMARY KEY (kind, page)
        )
      `);

      const metaRows = this.ctx.storage.sql
        .exec<{ state: string; term_history: string }>(
          "SELECT state, term_history FROM machine_meta WHERE id = 1"
        )
        .toArray();

      if (metaRows.length > 0) {
        const parsed = JSON.parse(metaRows[0].state) as PersistedMeta;
        this.sessionId = parsed.sessionId || this.sessionId;
        this.driveC.setSessionId(this.sessionId);
        this.cpu.deserializeSnapshot(parsed.cpu);
        this.bios.deserializeBios(parsed.bios);
        if (parsed.driveC) {
          this.driveC.deserializeState(parsed.driveC);
        }
        this.bus.restoreBusMeta(parsed.busMeta);
        const ramPages = new Map<number, Uint8Array>();
        const diskPages = new Map<number, Uint8Array>();
        const pageRows = this.ctx.storage.sql
          .exec<{ kind: number; page: number; data: ArrayBuffer }>(
            "SELECT kind, page, data FROM mem_pages"
          )
          .toArray();
        for (const row of pageRows) {
          (row.kind === 0 ? ramPages : diskPages).set(row.page, new Uint8Array(row.data));
        }
        this.bus.loadPages(ramPages, parsed.hasDisk ? diskPages : null);
        this.bus.attachDriveC(this.driveC);
        this.termHistory = metaRows[0].term_history;
        this.initialized = true;
        return;
      }

      const rows = this.ctx.storage.sql
        .exec<{ snapshot: string; term_history: string }>(
          "SELECT snapshot, term_history FROM machine_state WHERE id = 1"
        )
        .toArray();

      if (rows.length > 0) {
        // Legacy whole-snapshot row: restore it, then let the first
        // new-format persist rewrite everything as pages and drop the row.
        const parsed = JSON.parse(rows[0].snapshot) as PersistedSnapshot;
        this.sessionId = parsed.sessionId || this.sessionId;
        this.driveC.setSessionId(this.sessionId);
        this.cpu.deserializeSnapshot(parsed.cpu);
        this.bus.deserializeBus(parsed.bus);
        this.bios.deserializeBios(parsed.bios);
        if (parsed.driveC) {
          this.driveC.deserializeState(parsed.driveC);
        }
        this.bus.attachDriveC(this.driveC);
        this.termHistory = rows[0].term_history;
        this.bus.markAllPagesDirty();
        this.metaDirty = true;
        this.legacySnapshotPending = true;
        this.initialized = true;
      }
    });
  }

  private async ensureInitialized(sessionId?: string): Promise<void> {
    if (sessionId && sessionId !== this.sessionId) {
      this.sessionId = sessionId;
      this.driveC.setSessionId(sessionId);
    }
    if (!this.initialized) {
      this.initialized = true;
      await this.driveC.ensureSeededFromR2();
      this.bootFresh();
      await this.runSliceAsync();
      this.persistState();
    }
  }

  private bootFresh(): void {
    this.termHistory = "";
    this.bus.loadDisk(getDosBootImage());
    this.bus.attachDriveC(this.driveC);
    this.bios.boot(this.cpu, this.bus);
  }

  private appendHistory(chunk: string): void {
    if (!chunk) return;
    if (chunk.includes("\x1b[2J")) {
      const idx = chunk.lastIndexOf("\x1b[2J");
      const after = chunk.slice(idx).replace(/^\x1b\[2J(?:\x1b\[H)?/, "");
      this.termHistory = after;
    } else {
      this.termHistory += chunk;
    }
    if (this.termHistory.length > MAX_TERM_HISTORY) {
      this.termHistory = this.termHistory.slice(-MAX_TERM_HISTORY);
    }
  }

  private async runSliceAsync(): Promise<string> {
    let prefetches = 0;
    let steps = 0;
    const startedAt = performance.now();
    for (let i = 0; i < MAX_STEPS_PER_SLICE; i++) {
      if (this.cpu.halted) break;
      if (this.cpu.waitingForInput && !this.bios.hasPendingKeys()) break;

      this.cpu.step(this.bus);
      steps++;

      // Time-boxed slices: check the wall clock every 1024 steps so the
      // per-step overhead stays negligible.
      if ((steps & 1023) === 0 && performance.now() - startedAt >= SLICE_BUDGET_MS) break;

      if (this.bios.pendingDiskPrefetch) {
        if (prefetches >= MAX_PREFETCHES_PER_SLICE) break;
        const req = this.bios.pendingDiskPrefetch;
        this.bios.pendingDiskPrefetch = null;
        await this.driveC.prefetchSectors(req.lba, req.count);
        prefetches++;
      }
    }
    if (steps > 0) this.metaDirty = true;

    const output = this.bios.drainOutput();
    this.appendHistory(output);
    await this.driveC.flush();

    const m = this.driveC.getMetrics();
    console.log(
      JSON.stringify({
        event: "dos_slice",
        sessionId: this.sessionId,
        cycles: this.cpu.cycles,
        backend: m.storageBackend,
        cacheHits: m.cacheHits,
        cacheMisses: m.cacheMisses,
        sqliteReads: m.sqliteReads,
        sqliteWrites: m.sqliteWrites,
        txCommits: m.txCommits
      })
    );

    return output;
  }

  /** Incremental persist: rewrites only the memory pages the guest wrote
   *  since the previous persist (raw 4 KB BLOBs — no RLE, no base64, no
   *  whole-RAM JSON), plus the small JSON meta when the machine state moved.
   *  All-zero pages are deleted instead of stored. When nothing changed the
   *  call is a no-op, which makes idle alarm cycles free. */
  private persistState(): void {
    const { ram, disk } = this.bus.peekDirtyPages();
    if (!this.metaDirty && ram.length === 0 && disk.length === 0) return;

    const sql = this.ctx.storage.sql;
    this.ctx.storage.transactionSync(() => {
      if (this.metaDirty) {
        const meta: PersistedMeta = {
          sessionId: this.sessionId,
          cpu: this.cpu.serializeSnapshot(),
          bios: this.bios.serializeBios(),
          driveC: this.driveC.serializeState(),
          busMeta: this.bus.serializeBusMeta(),
          hasDisk: this.bus.getDisk() !== null
        };
        sql.exec(
          `INSERT INTO machine_meta (id, state, term_history, updated_at)
           VALUES (1, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET
             state = excluded.state,
             term_history = excluded.term_history,
             updated_at = excluded.updated_at`,
          JSON.stringify(meta),
          this.termHistory,
          Date.now()
        );
      }
      for (const page of ram) {
        if (this.bus.ramPageIsZero(page)) {
          sql.exec("DELETE FROM mem_pages WHERE kind = 0 AND page = ?", page);
        } else {
          sql.exec(
            "INSERT OR REPLACE INTO mem_pages (kind, page, data) VALUES (0, ?, ?)",
            page,
            this.bus.readRamPage(page)
          );
        }
      }
      for (const page of disk) {
        const data = this.bus.readDiskPage(page);
        if (data === null || this.bus.diskPageIsZero(page)) {
          sql.exec("DELETE FROM mem_pages WHERE kind = 1 AND page = ?", page);
        } else {
          sql.exec(
            "INSERT OR REPLACE INTO mem_pages (kind, page, data) VALUES (1, ?, ?)",
            page,
            data
          );
        }
      }
      if (this.legacySnapshotPending) {
        sql.exec("DELETE FROM machine_state WHERE id = 1");
        this.legacySnapshotPending = false;
      }
    });

    this.bus.clearDirtyPages(ram, disk);
    this.metaDirty = false;
  }

  private async maybeScheduleAlarm(): Promise<void> {
    if (!this.cpu.halted && (!this.cpu.waitingForInput || this.bios.hasPendingKeys())) {
      await this.ctx.storage.setAlarm(Date.now() + ALARM_CONTINUATION_MS);
    }
  }

  getStatusPayload(): MachineStatus {
    return {
      cs: hex4(this.cpu.cs),
      ip: hex4(this.cpu.ip),
      ss: hex4(this.cpu.ss),
      sp: hex4(this.cpu.sp),
      ax: hex4(this.cpu.ax),
      bx: hex4(this.cpu.bx),
      cx: hex4(this.cpu.cx),
      dx: hex4(this.cpu.dx),
      flags: hex4(this.cpu.flags),
      cycles: this.cpu.cycles,
      halted: this.cpu.halted,
      waitingForInput: this.cpu.waitingForInput,
      lastError: this.cpu.lastError,
      driveC: this.driveC.getMetrics()
    };
  }

  private broadcast(payload: unknown): void {
    const msg = JSON.stringify(payload);
    for (const ws of this.ctx.getWebSockets()) {
      try {
        ws.send(msg);
      } catch {
        // Ignore closed socket
      }
    }
  }

  async sendInput(
    sessionId: string,
    text: string,
    ascii?: number,
    scancode?: number
  ): Promise<{ output: string; status: MachineStatus }> {
    await this.ensureInitialized(sessionId);

    if (typeof ascii === "number") {
      this.bios.enqueueKey(ascii, scancode);
    } else if (text.length > 0) {
      this.bios.enqueueAscii(text);
    }

    const output = await this.runSliceAsync();
    this.persistState();
    await this.maybeScheduleAlarm();

    const status = this.getStatusPayload();
    this.broadcast({ type: "output", output, status });
    return { output, status };
  }

  async resetMachine(sessionId: string): Promise<{ output: string; status: MachineStatus }> {
    this.sessionId = sessionId;
    this.driveC.setSessionId(sessionId);
    this.initialized = true;
    await this.driveC.ensureSeededFromR2();
    this.bootFresh();

    const output = await this.runSliceAsync();
    this.persistState();
    await this.maybeScheduleAlarm();

    const status = this.getStatusPayload();
    this.broadcast({ type: "reset", output: this.termHistory, status });
    return { output, status };
  }

  async flushDrive(
    sessionId: string
  ): Promise<{ flushedBlocks: number; generation: number; etag: string | null; status: MachineStatus }> {
    await this.ensureInitialized(sessionId);
    const res = await this.driveC.flush();
    this.persistState();
    const status = this.getStatusPayload();
    this.broadcast({ type: "status", status });
    return { ...res, status };
  }

  async resetDrive(sessionId: string): Promise<{ output: string; status: MachineStatus }> {
    this.sessionId = sessionId;
    this.driveC.setSessionId(sessionId);
    await this.driveC.resetDrive();
    this.initialized = true;
    this.bootFresh();

    const output = await this.runSliceAsync();
    this.persistState();
    await this.maybeScheduleAlarm();

    const status = this.getStatusPayload();
    this.broadcast({ type: "reset", output: this.termHistory, status });
    return { output, status };
  }

  async getStatus(sessionId: string): Promise<MachineStatus> {
    await this.ensureInitialized(sessionId);
    return this.getStatusPayload();
  }

  override async fetch(request: Request): Promise<Response> {
    const upgrade = request.headers.get("Upgrade");
    if (upgrade?.toLowerCase() !== "websocket") {
      return new Response("Expected WebSocket upgrade", { status: 426 });
    }

    const reqSession = request.headers.get("X-Session-Id") || undefined;
    await this.ensureInitialized(reqSession);

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    this.ctx.acceptWebSocket(server);

    server.send(
      JSON.stringify({
        type: "init",
        output: this.termHistory,
        status: this.getStatusPayload()
      })
    );

    return new Response(null, { status: 101, webSocket: client });
  }

  override async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    const raw = typeof message === "string" ? message : new TextDecoder().decode(message);
    try {
      const parsed = JSON.parse(raw) as {
        type?: string;
        data?: string;
        ascii?: number;
        scancode?: number;
        name?: string;
      };
      // Protocolo uniterm: acoes da maquina chegam como
      // {type:"control", name:"reset"|"flush"|"reset-drive"}.
      // Os tipos legados abaixo continuam aceitos.
      if (parsed.type === "control") {
        if (parsed.name === "reset") {
          await this.resetMachine(this.sessionId);
          return;
        }
        if (parsed.name === "flush") {
          await this.flushDrive(this.sessionId);
          return;
        }
        if (parsed.name === "reset-drive") {
          await this.resetDrive(this.sessionId);
          return;
        }
        return;
      }
      if (parsed.type === "reset") {
        await this.resetMachine(this.sessionId);
        return;
      }
      if (parsed.type === "flush") {
        await this.flushDrive(this.sessionId);
        return;
      }
      if (parsed.type === "reset-drive") {
        await this.resetDrive(this.sessionId);
        return;
      }
      if (parsed.type === "key" && typeof parsed.ascii === "number") {
        await this.sendInput(this.sessionId, "", parsed.ascii, parsed.scancode);
        return;
      }
      if (parsed.type === "input" && typeof parsed.data === "string") {
        await this.sendInput(this.sessionId, parsed.data);
        return;
      }
      if (parsed.type === "ping") {
        ws.send(JSON.stringify({ type: "pong", status: this.getStatusPayload() }));
        return;
      }
    } catch {
      await this.sendInput(this.sessionId, raw);
    }
  }

  override async webSocketClose(ws: WebSocket, code: number, reason: string): Promise<void> {
    try {
      ws.close(code, reason);
    } catch {
      // Already closed
    }
  }

  override async webSocketError(ws: WebSocket): Promise<void> {
    try {
      ws.close(1011, "WebSocket error");
    } catch {
      // Already closed
    }
  }

  override async alarm(): Promise<void> {
    const output = await this.runSliceAsync();
    this.persistState();
    const status = this.getStatusPayload();
    if (output || this.cpu.halted || this.cpu.waitingForInput) {
      this.broadcast({ type: "output", output, status });
    }
    await this.maybeScheduleAlarm();
  }
}
