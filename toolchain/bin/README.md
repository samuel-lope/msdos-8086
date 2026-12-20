# Binários vendored

## COMMAND.COM (4.959 bytes)

O interpretador de comandos original do **MS-DOS 1.25**, incluído na unidade
A: (disquete de boot) para que o próprio COMMAND.COM consiga carregar sua
parte transiente de `A:\COMMAND.COM` — sem o arquivo no disquete, ele para em
"Insert DOS disk in drive A" (comportamento fiel da época).

- Origem: `microsoft/MS-DOS`, diretório `v1.25/bin` (release open source, MIT).
- SHA-256: `84034261608f7b9d…` (prefixo; o arquivo é idêntico ao baixado por
  `scripts/seed-drive-c.ts` para a unidade C:).
- Uso: `scripts/pack-image.ts` lê este arquivo ao gerar `src/dos-image.ts`.
