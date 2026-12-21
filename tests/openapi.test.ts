import fs from "node:fs";
import path from "node:path";
import { describe, it, expect } from "vitest";

describe("OpenAPI 3.0.3 / Swagger Specification", () => {
  it("defines valid OpenAPI 3.0.3 spec with all session endpoints and schemas", () => {
    const raw = fs.readFileSync(path.resolve("public/openapi.json"), "utf8");
    const spec = JSON.parse(raw) as {
      openapi: string;
      info: { title: string; version: string };
      paths: Record<string, Record<string, unknown>>;
      components: { schemas: Record<string, unknown>; parameters: Record<string, unknown> };
    };

    expect(spec.openapi).toBe("3.0.3");
    expect(spec.info.title).toContain("MS-DOS 8086");

    const expectedPaths: Array<[string, string]> = [
      ["/api/session", "post"],
      ["/api/session/{id}/ws", "get"],
      ["/api/session/{id}/input", "post"],
      ["/api/session/{id}/reset", "post"],
      ["/api/session/{id}/flush", "post"],
      ["/api/session/{id}/reset-drive", "post"],
      ["/api/session/{id}/status", "get"]
    ];

    for (const [p, method] of expectedPaths) {
      expect(spec.paths[p]).toBeDefined();
      expect(spec.paths[p][method]).toBeDefined();
    }

    const requiredSchemas = [
      "InputRequest",
      "MachineStatus",
      "DriveCMetrics",
      "InputResponse",
      "ResetResponse",
      "FlushResponse",
      "StatusResponse",
      "ErrorResponse",
      "WsClientMessage",
      "WsServerMessage"
    ];
    for (const s of requiredSchemas) {
      expect(spec.components.schemas[s]).toBeDefined();
    }

    expect(fs.existsSync(path.resolve("public/docs/index.html"))).toBe(true);
  });
});
