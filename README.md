# MS-DOS 8086 no Cloudflare Workers (CPU 8086 + DO SQLite + R2 Seed + Swagger)

Emulador completo de processador **Intel 8086** em TypeScript estrito (runtime V8), executando MS-DOS montado a partir de código-fonte assembly (`boot.asm`, `doskernel.asm`, `hello.asm`, `tbasic.asm`) com unidade **A:** (disquete 160 KB em RAM) e unidade **C:** persistente (FAT12 1.44 MB) em **Cloudflare Durable Object SQLite + R2**, pré-populada com os binários de `microsoft/MS-DOS/tree/main/v1.25/bin`.

- **Terminal Web**: `https://uniterm.samuellopes.com.br/msdos/` (o terminal vive no uniterm; esta aplicação é só API + documentação)
- **Swagger UI (OpenAPI 3.0.3)**: `https://msdos.samuellopes.com.br/docs/` (ou `/swagger`, `/openapi.json`)

---

## 1. Arquitetura do Sistema

### Núcleo 8086, Barramento e BIOS HLE
- **`src/cpu8086.ts`**: decodificação 16-bit completa (registradores `AX..DX`, `SP/BP/SI/DI`, `CS/DS/ES/SS`, `IP`, `FLAGS`), prefixos (`REP`/`REPE`/`REPNE`, overrides de segmento, `LOCK`), ModR/M, `MUL`/`IMUL`/`DIV`/`IDIV` (`INT 0` em divisão por zero), **Trap Flag (`TF` / `INT 01h`)** para debug passo-a-passo, trap de ROM BASIC (`0xF6000..0xFDFFF` → `INT 18h`), `serializeSnapshot()` / `deserializeSnapshot()`.
- **`src/bus8086.ts`**: barramento de 20 bits (`((seg << 4) + off) & 0xFFFFF`), 640 KB de RAM convencional, VRAM CGA (`0xB8000`), ROM protegida (`0xF0000..0xFFFFF`), portas I/O e roteamento de disco (`0x00` = A:, `0x80` = C:).
- **`src/bios.ts` & `src/dos-fcb.ts`**: camada HLE isolada (`INT 10h` vídeo TTY/CGA, `INT 12h` 640 KB, `INT 13h` disco, `INT 16h` teclado, `INT 18h` trap ROM BASIC, `INT 19h` reboot, `INT 1Ah` relógio) + `DosFcbBridge` (`INT 21h` FCBs `0Fh..29h`, DTA `1Ah`/`2Fh`, PSP `26h`, data/hora `2Ah`/`2Ch`).

### Armazenamento Híbrido: DO SQLite + Cloudflare R2
| Camada | Papel | Benefício |
|---|---|---|
| **DO SQLite (`drive_c_blocks`)** | Disco primário síncrono ACID da sessão (blocos 4 KB) | Leitura/escrita **síncrona** (`< 1 ms`), transação atômica `transactionSync()` para Dados + FAT1 + FAT2 + Root Dir (zero corrupção FAT12 parcial). |
| **RAM LRU Cache** | Cache quente em memória (`64` blocos = `256 KB`) | Acesso `O(1)` direto no `Bus8086`. |
| **Cloudflare R2 (`DOS_DRIVE_C`)** | Imagem base imutável (`drive-c/images/c-base.img`) | **1 único `GET`** no cold start da sessão ou em `POST /reset-drive`. |

#### Geometria dos Discos FAT12
| Parâmetro | Unidade A: (RAM) | Unidade C: (DO SQLite + R2) |
|---|---|---|
| Geometria CHS | `40` cil × `1` cab × `8` set/trilha | `80` cil × `2` cab × `18` set/trilha |
| Total de Setores | `320` (`160 KB`) | `2.880` (`1.44 MB` / `360` blocos de `4 KB`) |
| FAT1 / FAT2 / Root Dir | `LBA 17` / `18` / `19..22` (`64` entradas) | `LBA 1..9` / `10..18` / `19..32` (`224` entradas) |
| Área de Dados (Cluster 2) | `LBA 23..319` | `LBA 33..2879` |

---

## 2. Comandos DOS & Compatibilidade `v1.25/bin`

### Comandos do Shell (`doskernel.asm`)
- **Navegação e arquivos**: `A:`, `C:`, `DIR [A:|C:]`, `TYPE <ARQ>`, `WRITE <ARQ> <TEXTO>`, `COPY <ORIG> <DEST>`, `DEL <ARQ>`
- **Sistema**: `HELP`, `VER`, `MEM`, `CLS`, `ECHO <TEXTO>`, `REBOOT`
- **Execução**: carrega `.COM` em `1000:0100` (PSP em `1000:0000` com FCB1 `005Ch`, FCB2 `006Ch`, DTA `0080h`) e MZ `.EXE` em `1010:0000` com relocação, com **fallback simétrico `C:` ↔ `A:`**.

### Matriz de Aplicações (`v1.25/bin` + Utilitários Inclusos)
| Binário | Origem | Status | Observações |
|---|---|---|---|
| `DEBUG.COM` | `v1.25/bin` | Compatível | Suporta `r`, `d`, `u`, `t` (`FLAG_TF`/`INT 01h`), `q` |
| `EDLIN.COM` | `v1.25/bin` | Compatível | Edição via FCB + `INT 21h AH=0Ah` (`1l`, `i`, `e`, `q`) |
| `CHKDSK.COM`, `COMP.COM` | `v1.25/bin` | Compatível | FCBs `0Fh..28h` e `AH=1Bh/1Ch` |
| `TBASIC.COM` | `toolchain/asm/tbasic.asm` | Compatível | Tiny BASIC 8086 standalone (`PRINT`, `LET`, `INPUT`, `GOTO`, `IF..THEN`, `LIST`, `RUN`, `BYE`) |
| `HELLO.COM` | `toolchain/asm/hello.asm` | Compatível | Exemplo `.COM` via `INT 21h AH=09h` / `INT 20h` |
| `BASIC.COM`, `BASICA.COM` | `v1.25/bin` | Trap `INT 18h` | Fazem 46 chamadas far para a ROM proprietária IBM `F600:xxxx`; interceptados com aviso e retorno limpo para `C:\>` |

---

## 3. Documentação Swagger / OpenAPI 3.0.3

A especificação completa da API está disponível em:
- **Swagger UI interativo**: `/docs/` (redirecionado também de `/swagger` e `/api/docs`)
- **Especificação JSON**: `/openapi.json`

### Resumo dos Endpoints

| Método | Rota | Descrição |
|---|---|---|
| `POST` | `/api/session` | Cria uma sessão nova e devolve o `sessionId` (slug de 16 caracteres) |
| `GET` | `/api/session/:id/ws` | WebSocket bidirecional (Hibernation API) para terminal em tempo real |
| `POST` | `/api/session/:id/input` | Envia texto ASCII (`data`) ou tecla (`ascii`, `scancode`) via HTTP |
| `POST` | `/api/session/:id/reset` | Reinicia CPU, RAM e BIOS preservando a Unidade C: |
| `POST` | `/api/session/:id/flush` | Força commit atômico (`transactionSync`) dos blocos sujos de C: |
| `POST` | `/api/session/:id/reset-drive` | Apaga o SQLite da sessão, rebaixa `c-base.img` do R2 e reinicia |
| `GET` | `/api/session/:id/status` | Retorna registradores (`CS:IP`, `SS:SP`, `AX..DX`, `FLAGS`) e métricas do disco |

### Exemplos `curl`
```bash
# Consultar status e métricas da sua sessão (troque "minha-sessao" pela chave da sua sessão)
curl -s https://msdos.samuellopes.com.br/api/session/minha-sessao/status | jq

# Executar comando via HTTP fallback
curl -s -X POST https://msdos.samuellopes.com.br/api/session/minha-sessao/input \
  -H 'content-type: application/json' \
  -d '{"data":"VER\r"}' | jq

# Forçar flush atômico da Unidade C:
curl -s -X POST https://msdos.samuellopes.com.br/api/session/minha-sessao/flush | jq
```

---

## 4. Build, Seed, Testes e Deploy

```bash
# 1. Instalar dependências e montar boot/kernel/COM
npm install
npm run build:dos

# 2. Baixar e validar microsoft/MS-DOS v1.25/bin (dry-run)
npm run seed:drive-c:dry

# 3. Popular R2 local (para wrangler dev --local)
npm run seed:drive-c:local

# 4. Rodar suíte completa (CPU 8086, boot, R2, SQLite, v1.25/bin, OpenAPI) e typecheck
npm test
npm run typecheck

# 5. Subir Worker local
npx wrangler dev --local
```

### Deploy em Produção
```bash
npx wrangler r2 bucket create msdos-8086-drive-c
npm run seed:drive-c:remote
npm run deploy
```

---

## 5. Diagnóstico de Falhas
- **`CS:IP` travado / `CYCLES` subindo**: loop infinito no guest; use **Ctrl+C** ou **Reset** (`MAX_STEPS_PER_SLICE = 50_000` protege o orçamento de CPU do Worker).
- **`ERR: Null IVT vector 0xXX`** / **`Invalid opcode`**: salto inválido ou pilha `SS:SP` desbalanceada.
- **Sessão antiga sem `TBASIC`**: clique em **Reset** no terminal para recarregar o `doskernel.bin` atualizado com fallback `C:` → `A:`.
