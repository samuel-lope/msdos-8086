# Toolchain 8086 & Adaptações de `microsoft/MS-DOS`

Este diretório contém o montador 8086 de duas passagens (`asm8086.ts`) e os fontes assembly (`toolchain/asm/`) que produzem a imagem FAT12 executável no emulador 8086 do Cloudflare Worker.

## Adaptações em relação ao `microsoft/MS-DOS` original (v1.25 / v2.0)

1. **Sintaxe MASM histórica vs. NASM 16-bit plana**:
   - O código original de `microsoft/MS-DOS` (`MSDOS.ASM`, `IO.SYS`, `COMMAND.COM`) utiliza diretivas proprietárias do Microsoft Macro Assembler (MASM 1.x/2.x), como `SEGMENT`, `ENDS`, `ASSUME`, `GROUP`, `PROC`/`ENDP`, `IFDEF`/`ELSE` e macros de expansão múltipla.
   - Os arquivos em `toolchain/asm/` usam sintaxe NASM/8086 plana (`BITS 16`, `ORG`, `EQU`, `DB`, `DW`, `TIMES`) compatível tanto com `nasm -f bin` quanto com o montador integrado `toolchain/asm8086.ts`, garantindo build reprodutível sem depender de binários externos ou DOSBox.
2. **Ausência de BIOS ROM IBM PC e controladores legados**:
   - Não há chipsets físicos (PIC 8259A, PIT 8253, teclado 8042, FDC NEC 765).
   - O `src/bios.ts` fornece uma camada isolada de HLE (High-Level Emulation) mapeada em `F000:0000..03FF` para `INT 10h` (vídeo TTY/CGA), `INT 12h` (memória convencional), `INT 13h` (disco virtual FAT12), `INT 16h` (fila de teclado), `INT 19h` (reboot) e `INT 1Ah` (relógio).
   - O `doskernel.asm` instala seus próprios vetores reais na IVT (`0000:0080` para `INT 20h` e `0000:0084` para `INT 21h`) em código 8086 nativo, além de um shell interativo com parser FAT12 e carregador de executáveis `.COM`.
3. **Escopo realista do sistema operacional**:
   - `boot.asm`: Setor de boot FAT12 (512 bytes, assinatura `0x55AA`, BPB autêntico de disquete 160 KB) carregado em `0000:7C00`, que lê 16 setores reservados (`LBA 1..16`) para `0060:0000` via `INT 13h` e salta para o kernel.
   - `doskernel.asm`: Núcleo DOS + interpretador de comandos (`HELP`, `VER`, `DIR`, `TYPE`, `CLS`, `MEM`, `ECHO`, `REBOOT` e execução de `.COM` em `1000:0100` com PSP em `1000:0000` contendo `INT 20h`).
   - `hello.asm`: Utilitário `.COM` real que invoca `INT 21h AH=09h` e retorna ao shell via `INT 20h`.

## Mapa de Memória (1 MB / Modo Real 8086)

| Endereço Físico | Segmento:Offset | Conteúdo |
|---|---|---|
| `0x00000 - 0x003FF` | `0000:0000` | IVT (256 vetores × 4 bytes) |
| `0x00400 - 0x004FF` | `0040:0000` | BDA (BIOS Data Area, `0040:0013` = 640 KB) |
| `0x00600 - 0x025FF` | `0060:0000` | `doskernel.bin` (até 16 setores / 8 KB) |
| `0x07C00 - 0x07DFF` | `0000:7C00` | Setor de Boot (`boot.bin`, `0x55AA`) |
| `0x10000 - 0x1FFFF` | `1000:0000` | Área transiente `.COM` (PSP em `:0000`, código em `:0100`) |
| `0xB8000 - 0xBFFFF` | `B800:0000` | VRAM CGA texto 80×25 |
| `0xF0000 - 0xFFFFF` | `F000:0000` | ROM BIOS HLE (somente leitura pela CPU) |

## Geometria FAT12 (Disquete 160 KB)

- Bytes por setor: `512`
- Setores por cluster: `1`
- Setores reservados: `17` (`LBA 0` = boot, `LBA 1..16` = `doskernel.bin`)
- Número de FATs: `2` (`1` setor cada: `LBA 17` e `LBA 18`)
- Entradas no diretório raiz: `64` (`4` setores: `LBA 19..22`)
- Área de dados (cluster 2 em diante): `LBA 23..319`
- Geometria CHS: `8` setores/trilha, `1` cabeça, `40` cilindros (`320` setores = `163.840` bytes)
