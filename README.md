# MS-DOS 8086 no Cloudflare Workers (CPU 8086 + Durable Objects + WebSocket)

Emulador completo de processador **Intel 8086** em TypeScript estrito (runtime V8), executando um binário MS-DOS montado a partir de código-fonte assembly (`boot.asm`, `doskernel.asm`, `hello.asm`) em imagem de disquete **FAT12 (160 KB)** dentro de um **Cloudflare Durable Object** com terminal interativo via WebSocket.

## Arquitetura

- **Fase 1 (`toolchain/`, `scripts/`)**:
  - `toolchain/asm8086.ts`: montador 8086 de duas passagens (compatível com sintaxe NASM 16-bit).
  - `toolchain/asm/boot.asm`: setor de boot FAT12 (`0000:7C00`, assinatura `0x55AA`) que carrega 16 setores reservados (`LBA 1..16`) para `0060:0000` via `INT 13h`.
  - `toolchain/asm/doskernel.asm`: núcleo MS-DOS + shell (`HELP`, `VER`, `DIR`, `TYPE`, `CLS`, `MEM`, `ECHO`, `REBOOT`), instalando `INT 20h` (`0000:0080`) e `INT 21h` (`0000:0084`) e executando binários `.COM` em `1000:0100` (com PSP em `1000:0000`).
  - `scripts/build-dos.sh` + `scripts/pack-image.ts`: montam os `.asm`, validam tamanhos/`0x55AA`, geram `build/dos-boot.img` e empacotam em `src/dos-image.ts` (RLE + Base64 decodificados via `atob`, sem APIs Node).
- **Fase 2 (`src/cpu8086.ts`, `src/bus8086.ts`, `src/bios.ts`)**:
  - `Bus8086`: barramento de 20 bits (`((seg << 4) + off) & 0xFFFFF`), 640 KB RAM convencional, VRAM CGA (`0xB8000`), ROM BIOS protegida contra escrita (`0xF0000..0xFFFFF`), portas I/O e disco FAT12 em memória.
  - `CPU8086`: registradores, flags, prefixos (`REP`/`REPE`/`REPNE`, overrides de segmento, `LOCK`), ModR/M 16-bit, aritmética (`MUL`/`IMUL`/`DIV`/`IDIV` com `INT 0`), strings, saltos, `CALL`/`RET`/`INT`/`IRET`, `serializeSnapshot()` / `deserializeSnapshot()`.
  - `BiosHLE`: camada isolada de HLE para `INT 10h`, `INT 12h`, `INT 13h`, `INT 16h`, `INT 19h`, `INT 1Ah` e ponte `INT 21h`.
- **Fase 3 (`src/session-do.ts`, `src/index.ts`, `public/index.html`, `wrangler.toml`)**:
  - `DosTerminalDO`: Durable Object com SQLite (`new_sqlite_classes`) e WebSocket Hibernation API. Executa lotes limitados (`MAX_STEPS_PER_SLICE = 50_000`), agenda `alarm()` quando ativo e persiste snapshot completo para hibernar sem corromper `CS:IP` ou `SS:SP`.
  - Endpoints: `GET /api/session/:id/ws`, `POST /api/session/:id/input`, `POST /api/session/:id/reset`, `GET /api/session/:id/status`.

## Como Rodar Localmente

```bash
# 1. Instalar dependências
npm install

# 2. Montar os binários .asm e empacotar a imagem FAT12 em src/dos-image.ts
npm run build:dos

# 3. Rodar testes da CPU 8086, barramento, BIOS e boot completo do MS-DOS
npm test

# 4. Validar TypeScript estrito (V8 Worker)
npm run typecheck

# 5. Iniciar servidor local do Cloudflare Worker + terminal web
npm run dev
```

Abra `http://localhost:8787` e interaja com o prompt `A:\>` (`HELP`, `VER`, `DIR`, `TYPE README.TXT`, `HELLO`).

## Diagnóstico de Falhas de Boot e Loops Infinitos

O terminal exibe telemetria em tempo real (`CS:IP`, `SS:SP`, registradores, `FLAGS`, `CYCLES` e estado da VM) e também via `GET /api/session/:id/status`:

1. **`CS:IP` travado / `CYCLES` subindo sem saída**:
   - Indica loop infinito no código guest sem chamada a `INT 16h AH=00h` (que coloca `waitingForInput: true`).
   - Use **Ctrl+C** ou **Reset** (`POST /api/session/:id/reset`). Em produção, `MAX_STEPS_PER_SLICE = 50_000` impede que um loop infinito estoure o limite de CPU do Worker.
2. **`ERR: Null IVT vector 0xXX`**:
   - O código executou `INT XX` cujo vetor na IVT (`0000:(XX*4)`) era `0000:0000`. Verifique se `BiosHLE.reset()` foi executado antes do boot ou se o kernel sobrescreveu a IVT incorretamente.
3. **`Disk read error! Halted.` / `CF=1` em `INT 13h`**:
   - O setor CHS solicitado está fora da geometria (`40` cilindros, `1` cabeça, `8` setores/trilha) ou `bus.loadDisk()` não foi carregado.
4. **`ERR: Invalid boot signature ... (expected 0xAA55)`**:
   - O setor LBA 0 não termina com `0x55 0xAA` nos bytes `510..511`. Reexecute `npm run build:dos`.
5. **`ERR: Invalid opcode 0xXX at CS:IP`**:
   - A CPU saltou para área de dados ou memória zerada (`0x0000`). Inspecione `CS:IP` e `SS:SP` na barra de telemetria para identificar desbalanceamento de `PUSH`/`POP` ou `RET`.
