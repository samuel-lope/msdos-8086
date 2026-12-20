import { DurableObject } from "cloudflare:workers";
import { Bus8086, type BusSnapshot } from "./bus8086.js";
import { CPU8086, type CpuSnapshot } from "./cpu8086.js";
import { BiosHLE, type BiosSnapshot } from "./bios.js";
import { getDosBootImage } from "./dos-image.js";
import {
  SqliteDriveC,
  type DriveCMetrics,
  type SqliteDriveSnapshot
} from "./sqlite-drive.js";

export const MAX_STEPS_PER_SLICE = 50_000;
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

interface PersistedSnapshot {
  sessionId: string;
  cpu: CpuSnapshot;
  bus: BusSnapshot;
  bios: BiosSnapshot;
  driveC: SqliteDriveSnapshot;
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

      const rows = this.ctx.storage.sql
        .exec<{ snapshot: string; term_history: string }>(
          "SELECT snapshot, term_history FROM machine_state WHERE id = 1"
        )
        .toArray();

      if (rows.length > 0) {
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
    for (let i = 0; i < MAX_STEPS_PER_SLICE; i++) {
      if (this.cpu.halted) break;
      if (this.cpu.waitingForInput && !this.bios.hasPendingKeys()) break;

      this.cpu.step(this.bus);

      if (this.bios.pendingDiskPrefetch) {
        if (prefetches >= MAX_PREFETCHES_PER_SLICE) break;
        const req = this.bios.pendingDiskPrefetch;
        this.bios.pendingDiskPrefetch = null;
        await this.driveC.prefetchSectors(req.lba, req.count);
        prefetches++;
      }
    }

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

  private persistState(): void {
    const snap: PersistedSnapshot = {
      sessionId: this.sessionId,
      cpu: this.cpu.serializeSnapshot(),
      bus: this.bus.serializeBus(),
      bios: this.bios.serializeBios(),
      driveC: this.driveC.serializeState()
    };
    this.ctx.storage.sql.exec(
      `INSERT INTO machine_state (id, snapshot, term_history, updated_at)
       VALUES (1, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         snapshot = excluded.snapshot,
         term_history = excluded.term_history,
         updated_at = excluded.updated_at`,
      JSON.stringify(snap),
      this.termHistory,
      Date.now()
    );
  }

  private async maybeScheduleAlarm(): Promise<void> {
    if (!this.cpu.halted && (!this.cpu.waitingForInput || this.bios.hasPendingKeys())) {
      await this.ctx.storage.setAlarm(Date.now() + 25);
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
      };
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
