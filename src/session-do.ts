import { DurableObject } from "cloudflare:workers";
import { Bus8086, type BusSnapshot } from "./bus8086.js";
import { CPU8086, type CpuSnapshot } from "./cpu8086.js";
import { BiosHLE, type BiosSnapshot } from "./bios.js";
import { getDosBootImage } from "./dos-image.js";

export const MAX_STEPS_PER_SLICE = 50_000;
const MAX_TERM_HISTORY = 16_384;

export interface Env {
  DOS_TERMINAL: DurableObjectNamespace<DosTerminalDO>;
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
}

interface PersistedSnapshot {
  cpu: CpuSnapshot;
  bus: BusSnapshot;
  bios: BiosSnapshot;
}

function hex4(n: number): string {
  return (n & 0xffff).toString(16).toUpperCase().padStart(4, "0");
}

export class DosTerminalDO extends DurableObject<Env> {
  private bus = new Bus8086();
  private cpu = new CPU8086();
  private bios = new BiosHLE();
  private termHistory = "";

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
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
        this.cpu.deserializeSnapshot(parsed.cpu);
        this.bus.deserializeBus(parsed.bus);
        this.bios.deserializeBios(parsed.bios);
        this.termHistory = rows[0].term_history;
      } else {
        this.bootFresh();
        this.runSlice();
        this.persistState();
      }
    });
  }

  private bootFresh(): void {
    this.termHistory = "";
    this.bus.loadDisk(getDosBootImage());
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

  private runSlice(): string {
    for (let i = 0; i < MAX_STEPS_PER_SLICE; i++) {
      if (this.cpu.halted) break;
      if (this.cpu.waitingForInput && !this.bios.hasPendingKeys()) break;
      this.cpu.step(this.bus);
    }
    const output = this.bios.drainOutput();
    this.appendHistory(output);
    return output;
  }

  private persistState(): void {
    const snap: PersistedSnapshot = {
      cpu: this.cpu.serializeSnapshot(),
      bus: this.bus.serializeBus(),
      bios: this.bios.serializeBios()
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
      lastError: this.cpu.lastError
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

  async sendInput(text: string, ascii?: number, scancode?: number): Promise<{ output: string; status: MachineStatus }> {
    if (typeof ascii === "number") {
      this.bios.enqueueKey(ascii, scancode);
    } else if (text.length > 0) {
      this.bios.enqueueAscii(text);
    }

    const output = this.runSlice();
    this.persistState();
    await this.maybeScheduleAlarm();

    const status = this.getStatusPayload();
    this.broadcast({ type: "output", output, status });
    return { output, status };
  }

  async resetMachine(): Promise<{ output: string; status: MachineStatus }> {
    this.bootFresh();
    const output = this.runSlice();
    this.persistState();
    await this.maybeScheduleAlarm();

    const status = this.getStatusPayload();
    this.broadcast({ type: "reset", output: this.termHistory, status });
    return { output, status };
  }

  async getStatus(): Promise<MachineStatus> {
    return this.getStatusPayload();
  }

  override async fetch(request: Request): Promise<Response> {
    const upgrade = request.headers.get("Upgrade");
    if (upgrade?.toLowerCase() !== "websocket") {
      return new Response("Expected WebSocket upgrade", { status: 426 });
    }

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

  override async webSocketMessage(_ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    const raw = typeof message === "string" ? message : new TextDecoder().decode(message);
    try {
      const parsed = JSON.parse(raw) as {
        type?: string;
        data?: string;
        ascii?: number;
        scancode?: number;
      };
      if (parsed.type === "reset") {
        await this.resetMachine();
        return;
      }
      if (parsed.type === "key" && typeof parsed.ascii === "number") {
        await this.sendInput("", parsed.ascii, parsed.scancode);
        return;
      }
      if (parsed.type === "input" && typeof parsed.data === "string") {
        await this.sendInput(parsed.data);
        return;
      }
      if (parsed.type === "ping") {
        _ws.send(JSON.stringify({ type: "pong", status: this.getStatusPayload() }));
        return;
      }
    } catch {
      await this.sendInput(raw);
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
    const output = this.runSlice();
    this.persistState();
    const status = this.getStatusPayload();
    if (output || this.cpu.halted || this.cpu.waitingForInput) {
      this.broadcast({ type: "output", output, status });
    }
    await this.maybeScheduleAlarm();
  }
}
