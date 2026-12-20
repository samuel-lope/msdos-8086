# MS-DOS 8086 no Cloudflare Workers (CPU 8086 + Durable Objects + R2 Drive C:)

Emulador completo de processador **Intel 8086** em TypeScript estrito (runtime V8), executando MS-DOS montado a partir de código-fonte assembly (`boot.asm`, `doskernel.asm`, `hello.asm`) com unidade **A:** (disquete 160 KB) e unidade **C:** persistente em **Cloudflare R2** (`DOS_DRIVE_C`, FAT12 1.44 MB) pré-populada com os binários de `microsoft/MS-DOS/tree/main/v1.25/bin`.

## Arquitetura & Geometria da Unidade C: (R2)

| Parâmetro | Unidade A: (RAM) | Unidade C: (Cloudflare R2) |
|---|---|---|
| Geometria CHS | `40` cil × `1` cab × `8` set/trilha | `80` cil × `2` cab × `18` set/trilha |
| Total de Setores | `320` (`160 KB`) | `2.880` (`1.44 MB`) |
| Tamanho do Bloco R2 | — | `8` setores = `4.096 bytes` (`360` blocos) |
| FAT1 / FAT2 / Root Dir | `LBA 17` / `18` / `19..22` | `LBA 1..9` / `10..18` / `19..32` (`224` entradas) |
| Área de Dados (Cluster 2) | `LBA 23..319` | `LBA 33..2879` |

### Layout de Chaves no R2 e Isolamento por Sessão
- `drive-c/manifest.json`: metadados, geometria CHS e hashes SHA-256 dos blocos base.
- `drive-c/images/c-base.img`: imagem FAT12 completa de 1.44 MB gerada a partir de `v1.25/bin`.
- `drive-c/sectors/<0000..0359>.bin`: blocos base de 4 KB sob demanda (blocos zerados não são gravados e retornam zeros no fallback).
- `drive-c/overlay/<sessionId>/sectors/<blockIndex>.bin` + `meta.json`: **escrita isolada por sessão** via overlay (cada sessão lê o overlay primeiro e faz fallback para `drive-c/sectors/`), evitando que `DEL`/`WRITE`/`COPY` de um usuário corrompa a imagem base compartilhada.

### Mitigação de Corrupção FAT12 e Limites R2/DO
- **Ordenação de `flush()`**: `R2DriveC.flush()` grava primeiro os blocos de dados (`idx >= 5`) e só depois os blocos de metadados FAT1/FAT2/Root Dir (`idx 0..4`), impedindo ponteiros órfãos na tabela FAT em caso de falha parcial.
- **Concorrência otimista (`ETag`)**: blocos e `meta.json` usam `onlyIf: { etagMatches }` / `etagDoesNotMatch: "*"`. Conflitos lançam `ETagConflictError` e incrementam `etagConflicts` sem sobrescrever dados silenciosamente.
- **Limites**: cache LRU padrão de `64` blocos (`256 KB`) dentro do `DosTerminalDO`; máximo de `50.000` instruções e `64` prefetches R2 por turno (`MAX_STEPS_PER_SLICE`) para respeitar os limites de CPU do Worker.

## Como Rodar Localmente e em Produção

```bash
# 1. Instalar dependências e montar boot/kernel/COM
npm install
npm run build:dos

# 2. Baixar e validar microsoft/MS-DOS v1.25/bin (dry-run)
npm run seed:drive-c:dry

# 3. Popular o R2 local (para wrangler dev --local)
npm run seed:drive-c:local

# 4. Rodar testes (CPU 8086, boot MS-DOS e R2DriveC) e typecheck
npm test
npm run typecheck

# 5. Iniciar Worker + Durable Object + R2 local
npx wrangler dev --local
```

### Deploy em Produção
```bash
# Criar bucket R2 na conta Cloudflare (uma única vez)
npx wrangler r2 bucket create msdos-8086-drive-c

# Enviar imagem base de v1.25/bin para o R2 remoto
npm run seed:drive-c:remote

# Publicar Worker + Durable Object + Assets
npm run deploy
```

## Endpoints da API
- `GET /api/session/:id/ws`: WebSocket bidirecional (mensagens `input`, `key`, `flush`, `reset`, `reset-drive`).
- `POST /api/session/:id/input` | `POST /api/session/:id/reset`: fallback HTTP.
- `POST /api/session/:id/flush`: força gravação dos blocos pendentes no R2.
- `POST /api/session/:id/reset-drive`: apaga o overlay da sessão no R2 e restaura `C:` para a base `v1.25/bin`.
- `GET /api/session/:id/status`: telemetria da CPU (`CS:IP`, `SS:SP`, `cycles`) e métricas do R2 (`cacheHits`, `cacheMisses`, `sectorsRead`, `sectorsWritten`, `dirtyBlocks`, `generation`, `r2LatencyMs`).

## Diagnóstico de Falhas
- **`CS:IP` travado / `CYCLES` subindo**: loop infinito no guest; use **Ctrl+C** ou **Reset**.
- **`ERR: ETag conflict`**: duas instâncias gravaram no mesmo overlay simultaneamente; execute **Reset C:** ou **Flush R2**.
- **`ERR: Null IVT vector 0xXX`** / **`Invalid opcode`**: salto inválido ou pilha desbalanceada (`SS:SP`).
