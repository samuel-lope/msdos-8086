# Toolchain 8086, Fontes ASM & Pipeline FAT12

Este diretório contém o montador 8086 de duas passagens (`asm8086.ts`) e os fontes assembly (`toolchain/asm/`) que geram a imagem de boot (`src/dos-image.ts`), além dos scripts de ingestão de `microsoft/MS-DOS/tree/main/v1.25/bin` (`scripts/seed-drive-c.ts` e `scripts/verify-bin.sh`).

## Fontes Assembly (`toolchain/asm/`)

| Arquivo | Endereço | Tamanho | Função |
|---|---|---|---|
| `boot.asm` | `0000:7C00` | `512` B (`0x55AA`) | Setor de boot FAT12 (160 KB); carrega `LBA 1..16` para `0060:0000` via `INT 13h`. |
| `doskernel.asm` | `0060:0000` | `~4.1` KB (<= `8` KB) | Kernel DOS + shell (`A:`, `C:`, `DIR`, `TYPE`, `WRITE`, `COPY`, `DEL`, `.COM`/MZ `.EXE` com fallback simétrico `C:` ↔ `A:`). Buffers BSS mapeados via `EQU` a partir de `0060:2200` (`SP = 0x9000`). |
| `hello.asm` | `1000:0100` | `81` B | Executável `.COM` de teste (`INT 21h AH=09h` + `INT 20h`). |
| `tbasic.asm` | `1000:0100` | `~3.6` KB | Interpretador Tiny BASIC 8086 standalone (`PRINT`, `LET`, `INPUT`, `GOTO`, `IF..THEN`, `LIST`, `RUN`, `NEW`, `CLS`, `BYE`). |

## Adaptações em relação ao `microsoft/MS-DOS` original

1. **Sintaxe MASM → NASM plana**: diretivas históricas (`SEGMENT`, `ASSUME`, `GROUP`, `MACRO`) foram substituídas por sintaxe NASM 16-bit plana compatível com `nasm -f bin` e `toolchain/asm8086.ts`.
2. **HLE de BIOS & FCBs**:
   - BIOS HLE em `src/bios.ts` (`F000:0000..03FF`): `INT 10h`, `12h`, `13h`, `16h`, `18h` (trap ROM BASIC `F600:0000`), `19h`, `1Ah`.
   - `INT 21h` em `doskernel.asm` trata console (`01h..0Ch`) e delega FCBs/DTA/PSP (`0Dh..2Fh`) via `INT 2Eh` para `src/dos-fcb.ts` (`DosFcbBridge`).
   - `write_psp_tail` preenche PSP completo em `1000:0000` (`CD 20`, FCB1 `005Ch`, FCB2 `006Ch`, tail `0080h`).

## Scripts de Build & Seed
- `scripts/build-dos.sh`: monta `boot.asm`, `doskernel.asm`, `hello.asm` e `tbasic.asm`; valida `boot.bin == 512` B e `doskernel.bin <= 8192` B.
- `scripts/pack-image.ts`: empacota a unidade A: (`163.840` B) em `src/dos-image.ts` (RLE + Base64 V8); inclui o `COMMAND.COM` genuíno do MS-DOS 1.25 a partir de `toolchain/bin/` (ver `toolchain/bin/README.md`).
- `scripts/seed-drive-c.ts` & `scripts/verify-bin.sh`: baixam `v1.25/bin`, normalizam nomes 8.3, validam SHA-256 e geram/enviam a imagem FAT12 1.44 MB da unidade C: (`drive-c/images/c-base.img`) para o R2.
