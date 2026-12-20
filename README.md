# MS-DOS 8086 no Cloudflare Workers (CPU 8086 + DO SQLite + R2 Seed)

Emulador completo de processador **Intel 8086** em TypeScript estrito (runtime V8), executando MS-DOS montado a partir de código-fonte assembly (`boot.asm`, `doskernel.asm`, `hello.asm`) com unidade **A:** (disquete 160 KB) e unidade **C:** persistente (FAT12 1.44 MB) usando **arquitetura híbrida DO SQLite + R2**, pré-populada com os binários de `microsoft/MS-DOS/tree/main/v1.25/bin`.

## Arquitetura de Armazenamento Híbrido (DO SQLite + R2)

| Camada | Papel | Benefício |
|---|---|---|
| **DO SQLite (`drive_c_blocks`)** | Disco primário síncrono ACID da sessão (blocos 4 KB) | Leitura/escrita **síncrona** (`< 1 ms`), transação atômica `transactionSync()` para Dados + FAT1 + FAT2 + Root Dir (zero corrupção FAT12 parcial). |
| **RAM LRU Cache** | Cache quente em memória (`64` blocos = `256 KB`) | Acesso `O(1)` direto no `Bus8086`. |
| **Cloudflare R2 (`DOS_DRIVE_C`)** | Imagem base imutável (`drive-c/images/c-base.img`) | **1 único `GET`** no cold start da sessão ou `reset-drive`. |

### Geometria da Unidade C:
- `80` cilindros × `2` cabeças × `18` setores/trilha = `2.880` setores (`1.474.560` bytes / `360` blocos de `4.096` B).
- FAT1 (`LBA 1..9`), FAT2 (`LBA 10..18`), Root Dir (`LBA 19..32`, `224` entradas), Dados (`LBA 33..2879`).

## Compatibilidade com `v1.25/bin` (`INT 21h` + Trap Flag)
- `CPU8086`: suporte ao **Trap Flag (`TF` / `INT 01h`)** para debug passo-a-passo (`DEBUG.COM`).
- `DosFcbBridge` + `doskernel.asm`: `INT 21h AH=0Ah` (entrada bufferizada), `0Ch` (flush), FCBs `0Fh..29h`, DTA `1Ah`/`2Fh`, PSP `005Ch`/`006Ch`, e loader `.COM` / MZ `.EXE`.
- **Nota sobre `BASIC.COM` / `BASICA.COM`**: os binários `v1.25/bin/BASIC.COM` e `BASICA.COM` fazem **46 chamadas far para `F600:xxxx`** (IBM PC 5150 Cassette BASIC ROM proprietária), não incluída no ambiente; utilize `DEBUG.COM`, `EDLIN.COM`, `CHKDSK.COM`, `COMP.COM`, etc.

## Como Rodar Localmente e em Produção

```bash
npm install
npm run build:dos
npm run seed:drive-c:dry
npm run seed:drive-c:local
npm test
npm run typecheck
npx wrangler dev --local
```

### Deploy em Produção
```bash
npx wrangler r2 bucket create msdos-8086-drive-c
npm run seed:drive-c:remote
npm run deploy
```
