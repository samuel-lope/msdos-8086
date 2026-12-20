; =============================================================================
; MS-DOS 8086 Kernel & Command Interpreter (Loaded at 0060:0000)
; Implements INT 20h, INT 21h, FAT12 DIR/TYPE, and .COM loader at 1000:0100
; =============================================================================
BITS 16
ORG 0x0000

kernel_entry:
    CLI
    MOV AX, 0x0060
    MOV DS, AX
    MOV ES, AX
    MOV SS, AX
    MOV SP, 0x7000
    MOV [shell_sp], SP
    STI

    ; Install INT 20h and INT 21h vectors in IVT (0000:0080 and 0000:0084)
    XOR AX, AX
    MOV ES, AX
    MOV WORD [ES:0x0080], int20_handler
    MOV WORD [ES:0x0082], 0x0060
    MOV WORD [ES:0x0084], int21_handler
    MOV WORD [ES:0x0086], 0x0060

    MOV AX, 0x0060
    MOV ES, AX

    ; Print startup banner
    MOV DX, msg_banner
    MOV AH, 0x09
    INT 0x21

    ; Try running AUTOEXEC.BAT if present, or go straight to prompt
shell_prompt:
    CLI
    MOV AX, 0x0060
    MOV DS, AX
    MOV ES, AX
    MOV SS, AX
    MOV SP, [shell_sp]
    STI

    MOV DX, msg_prompt
    MOV AH, 0x09
    INT 0x21

    CALL read_line
    CALL trim_and_dispatch
    JMP shell_prompt

; =============================================================================
; INT 20h Handler - Program Terminate
; =============================================================================
int20_handler:
    JMP shell_prompt

; =============================================================================
; INT 21h Handler - DOS System Calls
; Supports AH = 00h, 01h, 02h, 09h, 30h, 4Ch
; =============================================================================
int21_handler:
    CMP AH, 0x00
    JE .term
    CMP AH, 0x4C
    JE .term
    CMP AH, 0x01
    JE .read_echo
    CMP AH, 0x02
    JE .write_char
    CMP AH, 0x09
    JE .write_str
    CMP AH, 0x30
    JE .get_ver
    IRET

.term:
    JMP shell_prompt

.read_echo:
    XOR AH, AH
    INT 0x16
    PUSH AX
    MOV AH, 0x0E
    MOV BX, 0x0007
    INT 0x10
    POP AX
    IRET

.write_char:
    PUSH AX
    PUSH BX
    MOV AL, DL
    MOV AH, 0x0E
    MOV BX, 0x0007
    INT 0x10
    POP BX
    POP AX
    IRET

.write_str:
    PUSH AX
    PUSH BX
    PUSH SI
    MOV SI, DX
.ws_loop:
    LODSB
    CMP AL, '$'
    JE .ws_done
    MOV AH, 0x0E
    MOV BX, 0x0007
    INT 0x10
    JMP SHORT .ws_loop
.ws_done:
    POP SI
    POP BX
    POP AX
    IRET

.get_ver:
    MOV AL, 1           ; Major version 1
    MOV AH, 25          ; Minor version 25 (MS-DOS 1.25)
    XOR BX, BX
    XOR CX, CX
    IRET

; =============================================================================
; Line Input (with Backspace, Enter, Ctrl+C)
; =============================================================================
read_line:
    MOV DI, cmd_buf
    XOR CX, CX          ; Length = 0
.rl_loop:
    XOR AH, AH
    INT 0x16            ; Blocking read: AL = ASCII
    CMP AL, 0x03        ; Ctrl+C
    JE .ctrl_c
    CMP AL, 0x0D        ; Enter
    JE .enter
    CMP AL, 0x0A        ; LF treated as Enter
    JE .enter
    CMP AL, 0x08        ; Backspace
    JE .backspace
    CMP AL, 0x7F        ; DEL treated as Backspace
    JE .backspace
    CMP AL, 0x20        ; Ignore other control chars
    JB .rl_loop
    CMP CX, 78          ; Max line length
    JAE .rl_loop

    STOSB
    INC CX
    MOV AH, 0x0E
    MOV BX, 0x0007
    INT 0x10
    JMP SHORT .rl_loop

.backspace:
    OR CX, CX
    JZ .rl_loop
    DEC DI
    DEC CX
    MOV AL, 0x08
    MOV AH, 0x0E
    INT 0x10
    MOV AL, ' '
    MOV AH, 0x0E
    INT 0x10
    MOV AL, 0x08
    MOV AH, 0x0E
    INT 0x10
    JMP SHORT .rl_loop

.ctrl_c:
    MOV DX, msg_ctrlc
    MOV AH, 0x09
    INT 0x21
    XOR CX, CX
    MOV BYTE [cmd_buf], 0
    RET

.enter:
    XOR AL, AL
    STOSB
    CALL print_crlf
    RET

; =============================================================================
; Command Parser & Dispatcher
; =============================================================================
trim_and_dispatch:
    MOV SI, cmd_buf
.skip_sp:
    LODSB
    CMP AL, ' '
    JE .skip_sp
    OR AL, AL
    JNZ .have_cmd
    RET                 ; Empty line

.have_cmd:
    DEC SI              ; SI points to first non-space char
    MOV [cmd_start], SI

    ; Uppercase first token into cmd_upper (up to space or NUL)
    MOV DI, cmd_upper
    XOR CX, CX
.tok_loop:
    LODSB
    OR AL, AL
    JZ .tok_end
    CMP AL, ' '
    JE .tok_arg
    CALL to_upper
    CMP CX, 15
    JAE .tok_loop
    STOSB
    INC CX
    JMP SHORT .tok_loop

.tok_arg:
    ; Skip spaces to find argument pointer
.arg_sp:
    LODSB
    CMP AL, ' '
    JE .arg_sp
    DEC SI
    MOV [arg_ptr], SI
    JMP SHORT .tok_done

.tok_end:
    DEC SI
    MOV [arg_ptr], SI

.tok_done:
    XOR AL, AL
    STOSB               ; NUL-terminate cmd_upper

    ; Match built-ins
    MOV SI, cmd_upper
    MOV DI, str_help
    CALL str_eq
    JNC .not_help
    JMP cmd_help
.not_help:

    MOV SI, cmd_upper
    MOV DI, str_ver
    CALL str_eq
    JNC .not_ver
    JMP cmd_ver
.not_ver:

    MOV SI, cmd_upper
    MOV DI, str_cls
    CALL str_eq
    JNC .not_cls
    JMP cmd_cls
.not_cls:

    MOV SI, cmd_upper
    MOV DI, str_mem
    CALL str_eq
    JNC .not_mem
    JMP cmd_mem
.not_mem:

    MOV SI, cmd_upper
    MOV DI, str_echo
    CALL str_eq
    JNC .not_echo
    JMP cmd_echo
.not_echo:

    MOV SI, cmd_upper
    MOV DI, str_dir
    CALL str_eq
    JNC .not_dir
    JMP cmd_dir
.not_dir:

    MOV SI, cmd_upper
    MOV DI, str_type
    CALL str_eq
    JNC .not_type
    JMP cmd_type
.not_type:

    MOV SI, cmd_upper
    MOV DI, str_reboot
    CALL str_eq
    JNC .not_reboot
    JMP cmd_reboot
.not_reboot:

    ; Otherwise try running <CMD>.COM from FAT12 disk
    JMP try_run_com

; =============================================================================
; Built-in Commands
; =============================================================================
cmd_help:
    MOV DX, msg_help
    MOV AH, 0x09
    INT 0x21
    RET

cmd_ver:
    MOV AH, 0x30
    INT 0x21            ; AL=major, AH=minor
    PUSH AX
    MOV DX, msg_ver_pfx
    MOV AH, 0x09
    INT 0x21
    POP AX
    PUSH AX
    XOR AH, AH
    CALL print_dec
    MOV DL, '.'
    MOV AH, 0x02
    INT 0x21
    POP AX
    MOV AL, AH
    XOR AH, AH
    CALL print_dec
    CALL print_crlf
    RET

cmd_cls:
    MOV AX, 0x0003
    INT 0x10
    RET

cmd_mem:
    MOV DX, msg_mem_1
    MOV AH, 0x09
    INT 0x21
    INT 0x12            ; Returns KB in AX (640)
    CALL print_dec
    MOV DX, msg_mem_2
    MOV AH, 0x09
    INT 0x21
    RET

cmd_echo:
    MOV SI, [arg_ptr]
.ec_loop:
    LODSB
    OR AL, AL
    JZ .ec_done
    MOV DL, AL
    MOV AH, 0x02
    INT 0x21
    JMP SHORT .ec_loop
.ec_done:
    CALL print_crlf
    RET

cmd_reboot:
    INT 0x19
    RET

; =============================================================================
; DIR Command - Reads FAT12 Root Directory (LBA 19..22)
; =============================================================================
cmd_dir:
    CALL load_root_dir
    JC .dir_err

    MOV DX, msg_dir_hdr
    MOV AH, 0x09
    INT 0x21

    MOV SI, dir_buf
    MOV CX, 64          ; 64 root entries
    XOR BX, BX          ; File counter

.dir_loop:
    MOV AL, [SI]
    OR AL, AL
    JZ .dir_done        ; 0x00 = end of directory
    CMP AL, 0xE5
    JE .dir_next        ; 0xE5 = deleted
    MOV AL, [SI + 11]
    TEST AL, 0x08       ; Volume label
    JNZ .dir_next

    PUSH CX
    PUSH BX
    PUSH SI

    ; Print 8-char name
    MOV CX, 8
.n_loop:
    LODSB
    MOV DL, AL
    MOV AH, 0x02
    INT 0x21
    LOOP .n_loop

    MOV DL, ' '
    MOV AH, 0x02
    INT 0x21

    ; Print 3-char extension
    MOV CX, 3
.e_loop:
    LODSB
    MOV DL, AL
    MOV AH, 0x02
    INT 0x21
    LOOP .e_loop

    MOV DL, ' '
    MOV AH, 0x02
    INT 0x21
    MOV DL, ' '
    MOV AH, 0x02
    INT 0x21

    POP SI
    PUSH SI
    MOV AX, [SI + 28]   ; File size low word
    CALL print_dec
    MOV DX, msg_bytes
    MOV AH, 0x09
    INT 0x21

    POP SI
    POP BX
    POP CX
    INC BX

.dir_next:
    ADD SI, 32
    LOOP .dir_loop

.dir_done:
    MOV AX, BX
    CALL print_dec
    MOV DX, msg_dir_ftr
    MOV AH, 0x09
    INT 0x21
    RET

.dir_err:
    MOV DX, msg_disk_err
    MOV AH, 0x09
    INT 0x21
    RET

; =============================================================================
; TYPE <FILE> Command
; =============================================================================
cmd_type:
    MOV SI, [arg_ptr]
    CMP BYTE [SI], 0
    JNZ .has_arg
    MOV DX, msg_syntax
    MOV AH, 0x09
    INT 0x21
    RET

.has_arg:
    CALL format_83_name
    CALL load_root_dir
    JC .type_disk_err
    CALL find_dir_entry
    JC .not_found

    ; DI points to 32-byte dir entry
    MOV AX, [DI + 26]   ; First cluster
    MOV [cur_cluster], AX
    MOV AX, [DI + 28]   ; File size (bytes)
    MOV [rem_bytes], AX

    CALL load_fat1
    JC .type_disk_err

.type_clus:
    MOV AX, [cur_cluster]
    CMP AX, 2
    JB .type_done
    CMP AX, 0x0FF8
    JAE .type_done

    ; LBA = cluster + 21
    ADD AX, 21
    MOV BX, sec_buf
    MOV CX, 0x0060
    MOV ES, CX
    CALL read_lba_sector
    JC .type_disk_err

    ; Print min(512, rem_bytes)
    MOV CX, [rem_bytes]
    OR CX, CX
    JZ .type_done
    CMP CX, 512
    JBE .cnt_ok
    MOV CX, 512
.cnt_ok:
    SUB [rem_bytes], CX
    MOV SI, sec_buf
.out_loop:
    LODSB
    CMP AL, 0x1A        ; EOF marker ^Z
    JE .type_done
    MOV DL, AL
    MOV AH, 0x02
    INT 0x21
    LOOP .out_loop

    MOV AX, [cur_cluster]
    CALL next_fat12_cluster
    MOV [cur_cluster], AX
    JMP SHORT .type_clus

.type_done:
    CALL print_crlf
    RET

.not_found:
    MOV DX, msg_not_found
    MOV AH, 0x09
    INT 0x21
    RET

.type_disk_err:
    MOV DX, msg_disk_err
    MOV AH, 0x09
    INT 0x21
    RET

; =============================================================================
; External .COM Runner (loads to 1000:0100 with PSP at 1000:0000)
; =============================================================================
try_run_com:
    MOV SI, cmd_upper
    CALL format_83_com
    CALL load_root_dir
    JC .bad_cmd
    CALL find_dir_entry
    JC .bad_cmd

    MOV AX, [DI + 26]   ; First cluster
    MOV [cur_cluster], AX
    CALL load_fat1
    JC .bad_cmd

    ; Setup PSP at 1000:0000 (INT 20h = CD 20)
    MOV AX, 0x1000
    MOV ES, AX
    MOV WORD [ES:0x0000], 0x20CD
    MOV BX, 0x0100      ; Load offset 1000:0100

.load_loop:
    MOV AX, [cur_cluster]
    CMP AX, 2
    JB .exec_com
    CMP AX, 0x0FF8
    JAE .exec_com

    ADD AX, 21
    MOV CX, 0x1000
    MOV ES, CX
    CALL read_lba_sector
    JC .bad_cmd

    ADD BX, 512
    MOV AX, [cur_cluster]
    CALL next_fat12_cluster
    MOV [cur_cluster], AX
    JMP SHORT .load_loop

.exec_com:
    MOV AX, 0x0060
    MOV ES, AX
    MOV [shell_sp], SP

    CLI
    MOV AX, 0x1000
    MOV DS, AX
    MOV ES, AX
    MOV SS, AX
    MOV SP, 0xFFFE
    XOR AX, AX
    PUSH AX             ; Return address 0x0000 -> INT 20h in PSP
    STI
    JMP 0x1000:0x0100

.bad_cmd:
    MOV AX, 0x0060
    MOV ES, AX
    MOV DX, msg_bad_cmd
    MOV AH, 0x09
    INT 0x21
    RET

; =============================================================================
; FAT12 & Disk Helpers
; =============================================================================
load_root_dir:
    MOV AX, 0x0060
    MOV ES, AX
    MOV AX, 19          ; LBA 19..22
    MOV BX, dir_buf
    MOV CX, 4
.lrd_loop:
    PUSH AX
    PUSH BX
    PUSH CX
    CALL read_lba_sector
    POP CX
    POP BX
    POP AX
    JC .lrd_err
    INC AX
    ADD BX, 512
    LOOP .lrd_loop
    CLC
    RET
.lrd_err:
    STC
    RET

load_fat1:
    MOV AX, 0x0060
    MOV ES, AX
    MOV AX, 17          ; LBA 17
    MOV BX, fat_buf
    CALL read_lba_sector
    RET

; Input: AX = LBA, ES:BX = dest buffer
read_lba_sector:
    XOR DX, DX
    MOV CX, 8           ; 8 sectors per track, 1 head
    DIV CX              ; AX = cyl, DX = sec (0-based)
    MOV CH, AL
    MOV CL, DL
    INC CL              ; 1-based sector
    XOR DX, DX          ; Head 0, Drive 0
    MOV AX, 0x0201      ; AH=02 read, AL=01 sector
    INT 0x13
    RET

; Input: AX = cluster -> Output: AX = next cluster
next_fat12_cluster:
    PUSH BX
    PUSH CX
    MOV CX, AX
    MOV BX, AX
    SHR BX, 1
    ADD BX, CX          ; BX = cluster * 1.5
    MOV AX, [fat_buf + BX]
    TEST CX, 1
    JZ .even
    SHR AX, 4
    JMP SHORT .done
.even:
    AND AX, 0x0FFF
.done:
    POP CX
    POP BX
    RET

; Format ASCIIZ at SI into 11-byte uppercase space-padded name at name83_buf
format_83_name:
    MOV DI, name83_buf
    MOV AL, ' '
    MOV CX, 11
    REP STOSB

    MOV DI, name83_buf
    MOV CX, 8
.f_name:
    LODSB
    OR AL, AL
    JZ .f_done
    CMP AL, ' '
    JE .f_done
    CMP AL, '.'
    JE .f_ext_prep
    CALL to_upper
    OR CX, CX
    JZ .f_name
    STOSB
    DEC CX
    JMP SHORT .f_name

.f_ext_prep:
    MOV DI, name83_buf + 8
    MOV CX, 3
.f_ext:
    LODSB
    OR AL, AL
    JZ .f_done
    CMP AL, ' '
    JE .f_done
    CALL to_upper
    OR CX, CX
    JZ .f_ext
    STOSB
    DEC CX
    JMP SHORT .f_ext

.f_done:
    RET

; Format command name at SI as <NAME>.COM in name83_buf
format_83_com:
    CALL format_83_name
    MOV BYTE [name83_buf + 8], 'C'
    MOV BYTE [name83_buf + 9], 'O'
    MOV BYTE [name83_buf + 10], 'M'
    RET

; Search name83_buf in dir_buf -> CF=0 and DI=entry, or CF=1 if not found
find_dir_entry:
    MOV BX, dir_buf
    MOV CX, 64
.fde_loop:
    CMP BYTE [BX], 0
    JE .fde_miss
    CMP BYTE [BX], 0xE5
    JE .fde_next
    PUSH CX
    MOV SI, name83_buf
    MOV DI, BX
    MOV CX, 11
    REPE CMPSB
    POP CX
    JE .fde_hit
.fde_next:
    ADD BX, 32
    LOOP .fde_loop
.fde_miss:
    STC
    RET
.fde_hit:
    MOV DI, BX
    CLC
    RET

; =============================================================================
; String & Output Utilities
; =============================================================================
to_upper:
    CMP AL, 'a'
    JB .tu_done
    CMP AL, 'z'
    JA .tu_done
    SUB AL, 32
.tu_done:
    RET

; Compare ASCIIZ SI and DI -> CF=1 if equal
str_eq:
    PUSH SI
    PUSH DI
.se_loop:
    LODSB
    MOV AH, [DI]
    INC DI
    CMP AL, AH
    JNE .se_ne
    OR AL, AL
    JNZ .se_loop
    POP DI
    POP SI
    STC
    RET
.se_ne:
    POP DI
    POP SI
    CLC
    RET

print_crlf:
    MOV DL, 13
    MOV AH, 0x02
    INT 0x21
    MOV DL, 10
    MOV AH, 0x02
    INT 0x21
    RET

; Print unsigned 16-bit integer in AX
print_dec:
    PUSH BX
    PUSH CX
    PUSH DX
    XOR CX, CX
    MOV BX, 10
.pd_div:
    XOR DX, DX
    DIV BX
    PUSH DX
    INC CX
    OR AX, AX
    JNZ .pd_div
.pd_out:
    POP DX
    ADD DL, '0'
    MOV AH, 0x02
    INT 0x21
    LOOP .pd_out
    POP DX
    POP CX
    POP BX
    RET

; =============================================================================
; Data & Buffers
; =============================================================================
msg_banner:
    DB 13, 10
    DB '========================================', 13, 10
    DB '  MS-DOS 8086 Kernel v1.25 (FAT12 HLE)  ', 13, 10
    DB '  Type HELP for available commands.     ', 13, 10
    DB '========================================', 13, 10, '$'

msg_prompt:    DB 13, 10, 'A:\>$'
msg_ctrlc:     DB '^C', 13, 10, '$'
msg_help:
    DB 'Commands: HELP, VER, DIR, TYPE <FILE>, CLS, MEM, ECHO <TEXT>, REBOOT', 13, 10
    DB 'External .COM programs (e.g. HELLO) run at 1000:0100 via INT 21h/20h.', 13, 10, '$'
msg_ver_pfx:   DB 'MS-DOS Version $'
msg_mem_1:     DB 'Conventional Memory: $'
msg_mem_2:     DB ' KB (655360 bytes)', 13, 10, '$'
msg_dir_hdr:   DB ' Volume in drive A is MSDOS-8086', 13, 10, ' Directory of A:\', 13, 10, 13, 10, '$'
msg_bytes:     DB ' bytes', 13, 10, '$'
msg_dir_ftr:   DB ' File(s)', 13, 10, '$'
msg_syntax:    DB 'Required parameter missing', 13, 10, '$'
msg_not_found: DB 'File not found', 13, 10, '$'
msg_disk_err:  DB 'Disk read error', 13, 10, '$'
msg_bad_cmd:   DB 'Bad command or file name', 13, 10, '$'

str_help:   DB 'HELP', 0
str_ver:    DB 'VER', 0
str_cls:    DB 'CLS', 0
str_mem:    DB 'MEM', 0
str_echo:   DB 'ECHO', 0
str_dir:    DB 'DIR', 0
str_type:   DB 'TYPE', 0
str_reboot: DB 'REBOOT', 0

shell_sp:    DW 0x7000
cmd_start:   DW 0
arg_ptr:     DW 0
cur_cluster: DW 0
rem_bytes:   DW 0
name83_buf:  TIMES 12 DB 0
cmd_upper:   TIMES 16 DB 0
cmd_buf:     TIMES 80 DB 0
sec_buf:     TIMES 512 DB 0
fat_buf:     TIMES 512 DB 0
dir_buf:     TIMES 2048 DB 0
