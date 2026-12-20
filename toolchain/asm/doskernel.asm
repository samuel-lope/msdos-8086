; =============================================================================
; MS-DOS 8086 Kernel & Shell (Loaded at 0060:0000, <= 8192 bytes)
; Supports Drive A: (FAT12 160KB) and Drive C: (FAT12 1.44MB on R2)
; Commands: A:, C:, DIR, TYPE, WRITE, COPY, DEL, HELP, VER, CLS, MEM, ECHO, REBOOT
; Runs .COM (1000:0100) and MZ .EXE (1010:0000) binaries from v1.25/bin
; =============================================================================
BITS 16
ORG 0x0000

; --- BSS Buffers in segment 0060h (above 8KB kernel code) ---
shell_sp     EQU 0x2200
cmd_start    EQU 0x2202
arg_ptr      EQU 0x2204
arg2_ptr     EQU 0x2206
cur_cluster  EQU 0x2208
prev_cluster EQU 0x220A
first_clus   EQU 0x220C
rem_bytes    EQU 0x220E
file_size    EQU 0x2210
cur_drive    EQU 0x2212 ; 0x00 = A:, 0x80 = C:
op_drive     EQU 0x2213 ; Temporary drive for DIR A:/C:
drv_spt      EQU 0x2214
drv_heads    EQU 0x2216
drv_fat_lba  EQU 0x2218
drv_fat_cnt  EQU 0x221A
drv_root_lba EQU 0x221C
drv_root_cnt EQU 0x221E
drv_root_ent EQU 0x2220
drv_data_lba EQU 0x2222
max_clus     EQU 0x2224
has_drive_c  EQU 0x2226
exe_cs       EQU 0x2228
exe_ip       EQU 0x222A
exe_ss       EQU 0x222C
exe_sp       EQU 0x222E
exe_hdr_sz   EQU 0x2230
src_drive    EQU 0x2232 ; COPY: drive da origem (0x00=A:, 0x80=C:)
dst_drive    EQU 0x2233 ; COPY: drive do destino
dst_bare     EQU 0x2234 ; COPY: destino era so "X:" (herda o nome da origem)
dst_dir_ptr  EQU 0x2236 ; COPY: ponteiro da entrada de diretorio do destino
dst_name_ptr EQU 0x2238 ; COPY: token do destino apos o prefixo de drive
name83_buf   EQU 0x2240 ; 12 bytes
name83_dst   EQU 0x2250 ; 12 bytes
cmd_upper    EQU 0x2260 ; 16 bytes
cmd_buf      EQU 0x2280 ; 80 bytes
sec_buf      EQU 0x2300 ; 512 bytes
fat_buf      EQU 0x2500 ; 4608 bytes (9 sectors)
dir_buf      EQU 0x3700 ; 7168 bytes (14 sectors = 224 entries)

kernel_entry:
    CLI
    MOV AX, 0x0060
    MOV DS, AX
    MOV ES, AX
    MOV SS, AX
    MOV SP, 0x9000
    MOV [shell_sp], SP
    STI

    ; Install INT 20h (0000:0080) and INT 21h (0000:0084)
    XOR AX, AX
    MOV ES, AX
    MOV WORD [ES:0x0080], int20_handler
    MOV WORD [ES:0x0082], 0x0060
    MOV WORD [ES:0x0084], int21_handler
    MOV WORD [ES:0x0086], 0x0060

    MOV AX, 0x0060
    MOV ES, AX

    ; Probe Drive C: (DL=0x80)
    MOV BYTE [has_drive_c], 0
    MOV BYTE [cur_drive], 0x00
    MOV AH, 0x08
    MOV DL, 0x80
    INT 0x13
    JC .no_c
    ; Read C: LBA 0 (C=0, H=0, S=1) to verify 0xAA55
    MOV AX, 0x0201
    MOV CX, 0x0001
    MOV DX, 0x0080
    MOV BX, sec_buf
    INT 0x13
    JC .no_c
    CMP WORD [sec_buf + 510], 0xAA55
    JNE .no_c
    MOV BYTE [has_drive_c], 1
    MOV BYTE [cur_drive], 0x80

.no_c:
    MOV AL, [cur_drive]
    CALL select_drive_geom

    MOV DX, msg_banner
    MOV AH, 0x09
    INT 0x21

shell_prompt:
    CLI
    MOV AX, 0x0060
    MOV DS, AX
    MOV ES, AX
    MOV SS, AX
    MOV SP, [shell_sp]
    STI

    MOV AL, [cur_drive]
    CALL select_drive_geom

    MOV BYTE [msg_prompt + 2], 'A'
    CMP BYTE [cur_drive], 0x80
    JNE .p_go
    MOV BYTE [msg_prompt + 2], 'C'
.p_go:
    MOV DX, msg_prompt
    MOV AH, 0x09
    INT 0x21

    CALL read_line
    CALL trim_and_dispatch
    JMP shell_prompt

; =============================================================================
; INT 20h & INT 21h Handlers
; =============================================================================
int20_handler:
    JMP shell_prompt

int21_handler:
    CMP AH, 0x00
    JE .term
    CMP AH, 0x4C
    JE .term
    CMP AH, 0x01
    JE .read_echo
    CMP AH, 0x02
    JNE .n02
    JMP .write_char
.n02:
    CMP AH, 0x06
    JNE .n06
    JMP .direct_io
.n06:
    CMP AH, 0x07
    JNE .n07
    JMP .read_raw
.n07:
    CMP AH, 0x08
    JNE .n08
    JMP .read_raw
.n08:
    CMP AH, 0x09
    JNE .n09
    JMP .write_str
.n09:
    CMP AH, 0x0A
    JNE .n0a
    JMP .buf_input
.n0a:
    CMP AH, 0x0B
    JNE .n0b
    JMP .stdin_status
.n0b:
    CMP AH, 0x0C
    JNE .n0c
    JMP .flush_input
.n0c:
    CMP AH, 0x0E
    JNE .n0e
    JMP .set_drv
.n0e:
    CMP AH, 0x19
    JNE .n19
    JMP .get_drv
.n19:
    CMP AH, 0x25
    JNE .n25
    JMP .set_vec
.n25:
    CMP AH, 0x30
    JNE .n30
    JMP .get_ver
.n30:
    CMP AH, 0x35
    JNE .n35
    JMP .get_vec
.n35:
    ; Delegate FCB (0Fh..29h), DTA (1Ah/2Fh), PSP (26h), Date/Time (2Ah/2Ch) to HLE
    INT 0x2E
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

.read_raw:
    XOR AH, AH
    INT 0x16
    IRET

.direct_io:
    CMP DL, 0xFF
    JE .dir_in
    MOV AL, DL
    MOV AH, 0x0E
    MOV BX, 0x0007
    INT 0x10
    IRET
.dir_in:
    MOV AH, 0x01
    INT 0x16
    JZ .dir_empty
    XOR AH, AH
    INT 0x16
    IRET
.dir_empty:
    XOR AL, AL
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

; AH = 0Ah: Buffered Console Input (DS:DX -> [maxLen, count, chars...])
.buf_input:
    PUSH AX
    PUSH BX
    PUSH CX
    PUSH SI
    MOV SI, DX
    MOV BL, [SI]        ; maxLen (including CR)
    OR BL, BL
    JZ .bi_ret
    DEC BL              ; max chars excluding CR
    XOR BH, BH          ; current count = 0
.bi_loop:
    XOR AH, AH
    INT 0x16
    CMP AL, 0x03        ; Ctrl+C
    JE .bi_ctrlc
    CMP AL, 0x0D        ; Enter
    JE .bi_enter
    CMP AL, 0x0A
    JE .bi_enter
    CMP AL, 0x08        ; Backspace
    JE .bi_bs
    CMP AL, 0x7F
    JE .bi_bs
    CMP AL, 0x20
    JB .bi_loop
    CMP BH, BL
    JAE .bi_loop
    PUSH BX
    MOV BL, BH
    XOR BH, BH
    MOV [SI + 2 + BX], AL
    POP BX
    INC BH
    PUSH BX
    MOV AH, 0x0E
    MOV BX, 0x0007
    INT 0x10
    POP BX
    JMP SHORT .bi_loop

.bi_bs:
    OR BH, BH
    JZ .bi_loop
    DEC BH
    PUSH BX
    MOV AH, 0x0E
    MOV BX, 0x0007
    MOV AL, 0x08
    INT 0x10
    MOV AL, ' '
    INT 0x10
    MOV AL, 0x08
    INT 0x10
    POP BX
    JMP SHORT .bi_loop

.bi_ctrlc:
    POP SI
    POP CX
    POP BX
    POP AX
    MOV AX, 0x0060
    MOV DS, AX
    MOV DX, msg_ctrlc
    MOV AH, 0x09
    INT 0x21
    JMP shell_prompt

.bi_enter:
    MOV [SI + 1], BH
    PUSH BX
    MOV BL, BH
    XOR BH, BH
    MOV BYTE [SI + 2 + BX], 0x0D
    MOV AH, 0x0E
    MOV BX, 0x0007
    MOV AL, 0x0D
    INT 0x10
    POP BX
.bi_ret:
    POP SI
    POP CX
    POP BX
    POP AX
    IRET

; AH = 0Ch: Flush Keyboard Buffer and Execute Console Input Function in AL
.flush_input:
    PUSH AX
.fi_drain:
    MOV AH, 0x01
    INT 0x16
    JZ .fi_go
    XOR AH, AH
    INT 0x16
    JMP SHORT .fi_drain
.fi_go:
    POP AX
    MOV AH, AL
    CMP AH, 0x01
    JE .fi_disp
    CMP AH, 0x06
    JE .fi_disp
    CMP AH, 0x07
    JE .fi_disp
    CMP AH, 0x08
    JE .fi_disp
    CMP AH, 0x0A
    JE .fi_disp
    IRET
.fi_disp:
    JMP int21_handler

.stdin_status:
    MOV AH, 0x01
    INT 0x16
    MOV AL, 0x00
    JZ .ss_done
    MOV AL, 0xFF
.ss_done:
    IRET

.set_drv:
    CMP DL, 2
    JNE .sd_a
    CMP BYTE [CS:has_drive_c], 1
    JNE .sd_done
    MOV BYTE [CS:cur_drive], 0x80
    JMP SHORT .sd_done
.sd_a:
    MOV BYTE [CS:cur_drive], 0x00
.sd_done:
    INT 0x2E
    IRET

.get_drv:
    MOV AL, 0
    CMP BYTE [CS:cur_drive], 0x80
    JNE .gd_done
    MOV AL, 2
.gd_done:
    IRET

.set_vec:
    PUSH ES
    PUSH BX
    XOR BX, BX
    MOV ES, BX
    MOV BL, AL
    SHL BX, 1
    SHL BX, 1
    MOV [ES:BX], DX
    MOV [ES:BX + 2], DS
    POP BX
    POP ES
    IRET

.get_vec:
    PUSH AX
    XOR BX, BX
    MOV ES, BX
    MOV BL, AL
    SHL BX, 1
    SHL BX, 1
    MOV AX, [ES:BX + 2]
    MOV BX, [ES:BX]
    MOV ES, AX
    POP AX
    IRET

.get_ver:
    MOV AL, 1
    MOV AH, 25
    XOR BX, BX
    XOR CX, CX
    IRET

; =============================================================================
; Line Input
; =============================================================================
read_line:
    MOV DI, cmd_buf
    XOR CX, CX
.rl_loop:
    XOR AH, AH
    INT 0x16
    CMP AL, 0x03
    JE .ctrl_c
    CMP AL, 0x0D
    JE .enter
    CMP AL, 0x0A
    JE .enter
    CMP AL, 0x08
    JE .backspace
    CMP AL, 0x7F
    JE .backspace
    CMP AL, 0x20
    JB .rl_loop
    CMP CX, 78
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
    RET

.have_cmd:
    DEC SI
    MOV [cmd_start], SI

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
    STOSB

    ; Check drive switch A: or C:
    MOV SI, cmd_upper
    CMP WORD [SI], 0x3A41 ; "A:"
    JNE .chk_c
    CMP BYTE [SI + 2], 0
    JNE .chk_c
    MOV BYTE [cur_drive], 0x00
    RET
.chk_c:
    CMP WORD [SI], 0x3A43 ; "C:"
    JNE .chk_cmds
    CMP BYTE [SI + 2], 0
    JNE .chk_cmds
    CMP BYTE [has_drive_c], 1
    JNE .no_c_drv
    MOV BYTE [cur_drive], 0x80
    RET
.no_c_drv:
    MOV DX, msg_no_c
    MOV AH, 0x09
    INT 0x21
    RET

.chk_cmds:
    MOV SI, cmd_upper
    MOV DI, str_help
    CALL str_eq
    JNC .n1
    JMP cmd_help
.n1:
    MOV SI, cmd_upper
    MOV DI, str_ver
    CALL str_eq
    JNC .n2
    JMP cmd_ver
.n2:
    MOV SI, cmd_upper
    MOV DI, str_cls
    CALL str_eq
    JNC .n3
    JMP cmd_cls
.n3:
    MOV SI, cmd_upper
    MOV DI, str_mem
    CALL str_eq
    JNC .n4
    JMP cmd_mem
.n4:
    MOV SI, cmd_upper
    MOV DI, str_echo
    CALL str_eq
    JNC .n5
    JMP cmd_echo
.n5:
    MOV SI, cmd_upper
    MOV DI, str_dir
    CALL str_eq
    JNC .n6
    JMP cmd_dir
.n6:
    MOV SI, cmd_upper
    MOV DI, str_type
    CALL str_eq
    JNC .n7
    JMP cmd_type
.n7:
    MOV SI, cmd_upper
    MOV DI, str_write
    CALL str_eq
    JNC .n8
    JMP cmd_write
.n8:
    MOV SI, cmd_upper
    MOV DI, str_copy
    CALL str_eq
    JNC .n9
    JMP cmd_copy
.n9:
    MOV SI, cmd_upper
    MOV DI, str_del
    CALL str_eq
    JNC .n10
    JMP cmd_del
.n10:
    MOV SI, cmd_upper
    MOV DI, str_reboot
    CALL str_eq
    JNC .n11
    JMP cmd_reboot
.n11:
    JMP try_run_ext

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
    INT 0x21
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
    INT 0x12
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
; DIR [A:|C:]
; =============================================================================
cmd_dir:
    MOV AL, [cur_drive]
    MOV [op_drive], AL
    MOV SI, [arg_ptr]
    MOV AL, [SI]
    OR AL, AL
    JZ .dir_go
    CALL to_upper
    CMP BYTE [SI + 1], ':'
    JNE .dir_go
    CMP AL, 'A'
    JNE .chk_dc
    MOV BYTE [op_drive], 0x00
    JMP SHORT .dir_go
.chk_dc:
    CMP AL, 'C'
    JNE .dir_go
    CMP BYTE [has_drive_c], 1
    JNE .dir_go
    MOV BYTE [op_drive], 0x80

.dir_go:
    MOV AL, [op_drive]
    CALL select_drive_geom
    CALL load_root_dir
    JNC .dir_ok
    JMP .dir_err
.dir_ok:
    MOV BYTE [msg_dir_ltr], 'A'
    CMP BYTE [op_drive], 0x80
    JNE .hdr
    MOV BYTE [msg_dir_ltr], 'C'
.hdr:
    MOV DX, msg_dir_hdr
    MOV AH, 0x09
    INT 0x21

    MOV SI, dir_buf
    MOV CX, [drv_root_ent]
    XOR BX, BX

.dir_loop:
    MOV AL, [SI]
    OR AL, AL
    JZ .dir_done
    CMP AL, 0xE5
    JE .dir_next
    MOV AL, [SI + 11]
    TEST AL, 0x08
    JNZ .dir_next

    PUSH CX
    PUSH BX
    PUSH SI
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
    MOV AX, [SI + 28]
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
    MOV AL, [cur_drive]
    CALL select_drive_geom
    RET

.dir_err:
    MOV AL, [cur_drive]
    CALL select_drive_geom
    MOV DX, msg_disk_err
    MOV AH, 0x09
    INT 0x21
    RET

; =============================================================================
; TYPE <FILE>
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
    CALL parse_op_drive
    CALL select_drive_geom
    CALL format_83_name
    CALL load_root_dir
    JC .type_disk_err
    CALL find_dir_entry
    JC .not_found

    MOV AX, [DI + 26]
    MOV [cur_cluster], AX
    MOV AX, [DI + 28]
    MOV [rem_bytes], AX
    CALL load_fat
    JC .type_disk_err

.type_clus:
    MOV AX, [cur_cluster]
    CMP AX, 2
    JB .type_done
    CMP AX, 0x0FF8
    JAE .type_done

    ADD AX, [drv_data_lba]
    SUB AX, 2
    MOV BX, sec_buf
    MOV CX, 0x0060
    MOV ES, CX
    CALL read_lba_sector
    JC .type_disk_err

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
    CMP AL, 0x1A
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
    JMP SHORT .type_restore

.not_found:
    MOV DX, msg_not_found
    MOV AH, 0x09
    INT 0x21
    JMP SHORT .type_restore

.type_disk_err:
    MOV DX, msg_disk_err
    MOV AH, 0x09
    INT 0x21
.type_restore:
    MOV AL, [cur_drive]
    CALL select_drive_geom
    RET

; =============================================================================
; WRITE <FILE> <TEXT>
; =============================================================================
cmd_write:
    MOV SI, [arg_ptr]
    CMP BYTE [SI], 0
    JNZ .w_arg1
    MOV DX, msg_syntax
    MOV AH, 0x09
    INT 0x21
    RET

.w_arg1:
    CALL parse_op_drive
    CALL select_drive_geom
    CALL format_83_name
    ; Find second argument after first space
    MOV SI, [arg_ptr]
.w_skip1:
    LODSB
    OR AL, AL
    JZ .w_empty_txt
    CMP AL, ' '
    JNE .w_skip1
.w_skipsp:
    LODSB
    CMP AL, ' '
    JE .w_skipsp
    DEC SI
    JMP SHORT .w_have_txt
.w_empty_txt:
    DEC SI
.w_have_txt:
    MOV [arg2_ptr], SI

    CALL load_root_dir
    JNC .w_dir_ok
    JMP .w_err
.w_dir_ok:
    CALL load_fat
    JNC .w_fat_ok
    JMP .w_err
.w_fat_ok:
    ; If file exists, free old cluster chain
    CALL find_dir_entry
    JC .w_new_entry
    MOV AX, [DI + 26]
    CALL free_cluster_chain
    JMP SHORT .w_alloc

.w_new_entry:
    CALL find_free_dir_entry
    JNC .w_alloc
    MOV DX, msg_disk_err
    MOV AH, 0x09
    INT 0x21
    JMP .w_restore

.w_alloc:
    ; DI = target dir entry
    PUSH DI
    CALL alloc_free_cluster
    POP DI
    JNC .w_clus_ok
    JMP .w_err
.w_clus_ok:
    MOV [cur_cluster], AX
    ; Mark EOC in FAT
    MOV BX, 0x0FFF
    CALL set_fat12_entry

    ; Zero sec_buf and copy text + CRLF
    PUSH DI
    MOV AX, 0x0060
    MOV ES, AX
    MOV DI, sec_buf
    XOR AL, AL
    MOV CX, 512
    REP STOSB

    MOV SI, [arg2_ptr]
    MOV DI, sec_buf
    XOR CX, CX
.w_cp:
    LODSB
    OR AL, AL
    JZ .w_cp_done
    CMP CX, 509
    JAE .w_cp_done
    STOSB
    INC CX
    JMP SHORT .w_cp
.w_cp_done:
    MOV AL, 13
    STOSB
    MOV AL, 10
    STOSB
    ADD CX, 2
    MOV [file_size], CX
    POP DI

    ; Write data sector first (FAT12 safety order)
    MOV AX, [cur_cluster]
    ADD AX, [drv_data_lba]
    SUB AX, 2
    MOV BX, sec_buf
    CALL write_lba_sector
    JC .w_err

    ; Populate 32-byte dir entry at DI
    PUSH DI
    MOV CX, 32
    XOR AL, AL
    REP STOSB
    POP DI

    PUSH DI
    MOV SI, name83_buf
    MOV CX, 11
    REP MOVSB
    POP DI

    MOV BYTE [DI + 11], 0x20
    MOV AX, [cur_cluster]
    MOV [DI + 26], AX
    MOV AX, [file_size]
    MOV [DI + 28], AX

    CALL save_fat
    JC .w_err
    CALL save_root_dir
    JC .w_err

    MOV DX, msg_copied
    MOV AH, 0x09
    INT 0x21
    JMP SHORT .w_restore

.w_err:
    MOV DX, msg_disk_err
    MOV AH, 0x09
    INT 0x21
.w_restore:
    MOV AL, [cur_drive]
    CALL select_drive_geom
    RET

; =============================================================================
; COPY <SRC> <DST> — cada operando pode ter prefixo de drive (A:/C:);
; destino "nu" (so "X:") herda o nome da origem. Origem e destino podem
; estar em drives diferentes: o laco de copia alterna a geometria e recarrega
; a FAT do drive de cada fase (dir_buf/fat_buf sao unicos).
; =============================================================================
cmd_copy:
    MOV SI, [arg_ptr]
    CMP BYTE [SI], 0
    JNE .c_arg1
.c_syn:
    MOV DX, msg_syntax
    MOV AH, 0x09
    INT 0x21
    RET
.c_arg1:
    ; Find second token
    MOV SI, [arg_ptr]
.c_s1:
    LODSB
    OR AL, AL
    JZ .c_syn
    CMP AL, ' '
    JNE .c_s1
.c_s2:
    LODSB
    CMP AL, ' '
    JE .c_s2
    OR AL, AL
    JZ .c_syn
    DEC SI
    MOV [arg2_ptr], SI

    ; Inspeciona o destino: prefixo de drive + destino "nu" (so "X:")
    MOV SI, [arg2_ptr]
    CALL parse_op_drive
    MOV [dst_drive], AL
    MOV [dst_name_ptr], SI
    MOV BYTE [dst_bare], 0
    CMP BYTE [SI], 0
    JE .c_dst_bare
    CMP BYTE [SI], ' '
    JNE .c_dst_named
.c_dst_bare:
    MOV BYTE [dst_bare], 1
.c_dst_named:
    ; Destino nomeado: formata primeiro (name83_buf -> name83_dst)
    CMP BYTE [dst_bare], 1
    JE .c_src_fmt
    MOV SI, [dst_name_ptr]
    CALL format_83_name
    MOV AX, 0x0060
    MOV ES, AX
    MOV SI, name83_buf
    MOV DI, name83_dst
    MOV CX, 11
    REP MOVSB
.c_src_fmt:
    ; Origem: prefixo proprio + format (name83_buf = origem)
    MOV SI, [arg_ptr]
    CALL parse_op_drive
    MOV [src_drive], AL
    CALL format_83_name
    CMP BYTE [dst_bare], 1
    JNE .c_src_ok
    MOV AX, 0x0060
    MOV ES, AX
    MOV SI, name83_buf
    MOV DI, name83_dst
    MOV CX, 11
    REP MOVSB
.c_src_ok:
    ; Fase origem: geometria da origem, localiza a entrada
    MOV AL, [src_drive]
    CALL select_drive_geom
    CALL load_root_dir
    JNC .c_ok_1
    JMP .c_err_restore
.c_ok_1:
    CALL load_fat
    JNC .c_ok_2
    JMP .c_err_restore
.c_ok_2:
    CALL find_dir_entry
    JNC .c_found
    MOV DX, msg_not_found
    MOV AH, 0x09
    INT 0x21
    JMP .c_restore
.c_found:
    MOV AX, [DI + 26]
    MOV [cur_cluster], AX
    MOV AX, [DI + 28]
    MOV [file_size], AX

    ; Fase destino: geometria do destino, localiza/cria a entrada
    MOV AL, [dst_drive]
    CALL select_drive_geom
    CALL load_root_dir
    JNC .c_ok_3
    JMP .c_err_restore
.c_ok_3:
    CALL load_fat
    JNC .c_ok_4
    JMP .c_err_restore
.c_ok_4:
    MOV AX, 0x0060
    MOV ES, AX
    MOV SI, name83_dst
    MOV DI, name83_buf
    MOV CX, 11
    REP MOVSB
    CALL find_dir_entry
    JC .c_new_dst
    MOV [dst_dir_ptr], DI
    MOV AX, [DI + 26]
    CALL free_cluster_chain
    CALL save_fat
    JNC .c_ok_5
    JMP .c_err_restore
.c_ok_5:
    JMP SHORT .c_prep
.c_new_dst:
    CALL find_free_dir_entry
    JNC .c_ok_6
    JMP .c_err_restore
.c_ok_6:
    MOV [dst_dir_ptr], DI
.c_prep:
    MOV WORD [first_clus], 0
    MOV WORD [prev_cluster], 0

.c_loop:
    MOV AX, [cur_cluster]
    CMP AX, 2
    JAE .c_chk2
    JMP .c_done_chain
.c_chk2:
    CMP AX, 0x0FF8
    JB .c_body
    JMP .c_done_chain
.c_body:

    ; Le um setor da origem (geometria + FAT da origem) e avanca a cadeia
    MOV AL, [src_drive]
    CALL select_drive_geom
    CALL load_fat
    JNC .c_ok_7
    JMP .c_err_restore
.c_ok_7:
    MOV AX, [cur_cluster]
    ADD AX, [drv_data_lba]
    SUB AX, 2
    MOV BX, sec_buf
    MOV CX, 0x0060
    MOV ES, CX
    CALL read_lba_sector
    JNC .c_ok_8
    JMP .c_err_restore
.c_ok_8:
    MOV AX, [cur_cluster]
    CALL next_fat12_cluster
    MOV [cur_cluster], AX

    ; Aloca um cluster no destino (geometria + FAT do destino) e escreve
    MOV AL, [dst_drive]
    CALL select_drive_geom
    CALL load_fat
    JNC .c_ok_9
    JMP .c_err_restore
.c_ok_9:
    CALL alloc_free_cluster
    JNC .c_ok_10
    JMP .c_err_restore
.c_ok_10:
    PUSH AX
    MOV BX, 0x0FFF
    CALL set_fat12_entry
    POP AX
    CMP WORD [first_clus], 0
    JNE .c_link_prev
    MOV [first_clus], AX
    JMP SHORT .c_write_sec
.c_link_prev:
    PUSH AX
    MOV BX, AX
    MOV AX, [prev_cluster]
    CALL set_fat12_entry
    POP AX
.c_write_sec:
    MOV [prev_cluster], AX
    ADD AX, [drv_data_lba]
    SUB AX, 2
    MOV BX, sec_buf
    CALL write_lba_sector
    JNC .c_ok_11
    JMP .c_err_restore
.c_ok_11:
    CALL save_fat
    JNC .c_ok_12
    JMP .c_err_restore
.c_ok_12:
    JMP .c_loop

.c_done_chain:
    ; Finaliza a entrada no diretorio do destino
    MOV AL, [dst_drive]
    CALL select_drive_geom
    CALL load_root_dir
    JNC .c_ok_13
    JMP .c_err_restore
.c_ok_13:
    MOV DI, [dst_dir_ptr]
    PUSH DI
    MOV CX, 32
    XOR AL, AL
    REP STOSB
    POP DI
    PUSH DI
    MOV SI, name83_dst
    MOV CX, 11
    REP MOVSB
    POP DI
    MOV BYTE [DI + 11], 0x20
    MOV AX, [first_clus]
    MOV [DI + 26], AX
    MOV AX, [file_size]
    MOV [DI + 28], AX
    CALL save_root_dir
    JNC .c_ok_14
    JMP .c_err_restore
.c_ok_14:
    MOV DX, msg_copied
    MOV AH, 0x09
    INT 0x21
    JMP SHORT .c_restore
.c_err_restore:
    MOV DX, msg_disk_err
    MOV AH, 0x09
    INT 0x21
.c_restore:
    MOV AL, [cur_drive]
    CALL select_drive_geom
    RET

; =============================================================================
; DEL <FILE>
; =============================================================================
cmd_del:
    MOV SI, [arg_ptr]
    CMP BYTE [SI], 0
    JNZ .d_arg
    MOV DX, msg_syntax
    MOV AH, 0x09
    INT 0x21
    RET
.d_arg:
    CALL parse_op_drive
    CALL select_drive_geom
    CALL format_83_name
    CALL load_root_dir
    JC .d_err
    CALL load_fat
    JC .d_err
    CALL find_dir_entry
    JNC .d_found
    MOV DX, msg_not_found
    MOV AH, 0x09
    INT 0x21
    JMP .d_restore

.d_found:
    MOV BYTE [DI], 0xE5
    MOV AX, [DI + 26]
    CALL free_cluster_chain
    CALL save_fat
    JC .d_err
    CALL save_root_dir
    JC .d_err
    MOV DX, msg_deleted
    MOV AH, 0x09
    INT 0x21
    JMP SHORT .d_restore

.d_err:
    MOV DX, msg_disk_err
    MOV AH, 0x09
    INT 0x21
.d_restore:
    MOV AL, [cur_drive]
    CALL select_drive_geom
    RET

; =============================================================================
; External .COM (1000:0100) and MZ .EXE (1010:0000) Runner
; =============================================================================
try_run_ext:
    CALL .try_current_drive
    JNC .ran_ok
    ; Symmetric fallback: A: -> C: (if C: exists), or C: -> A:
    CMP BYTE [cur_drive], 0x00
    JNE .chk_fallback_a
    CMP BYTE [has_drive_c], 1
    JNE .bad_cmd
    MOV AL, 0x80
    CALL select_drive_geom
    CALL .try_current_drive
    JNC .ran_ok
    JMP SHORT .bad_cmd
.chk_fallback_a:
    XOR AL, AL
    CALL select_drive_geom
    CALL .try_current_drive
    JNC .ran_ok
.bad_cmd:
    MOV AL, [cur_drive]
    CALL select_drive_geom
    MOV AX, 0x0060
    MOV ES, AX
    MOV DX, msg_bad_cmd
    MOV AH, 0x09
    INT 0x21
.ran_ok:
    RET

.try_current_drive:
    CALL load_root_dir
    JC .miss
    CALL load_fat
    JC .miss

    ; 1. Try <CMD>.COM
    MOV SI, cmd_upper
    CALL format_83_com
    CALL find_dir_entry
    JC .try_exe

    MOV AX, [DI + 26]
    MOV [cur_cluster], AX
    ; Setup PSP at 1000:0000
    MOV AX, 0x1000
    MOV ES, AX
    MOV WORD [ES:0x0000], 0x20CD
    CALL write_psp_tail
    MOV BX, 0x0100

.load_com:
    MOV AX, [cur_cluster]
    CMP AX, 2
    JB .exec_com
    CMP AX, 0x0FF8
    JAE .exec_com
    ADD AX, [drv_data_lba]
    SUB AX, 2
    MOV CX, 0x1000
    MOV ES, CX
    CALL read_lba_sector
    JC .miss
    ADD BX, 512
    MOV AX, [cur_cluster]
    CALL next_fat12_cluster
    MOV [cur_cluster], AX
    JMP SHORT .load_com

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
    PUSH AX
    STI
    JMP 0x1000:0x0100

.try_exe:
    MOV SI, cmd_upper
    CALL format_83_exe
    CALL find_dir_entry
    JNC .found_exe
.miss:
    STC
    RET

.found_exe:
    MOV AX, [DI + 26]
    MOV [cur_cluster], AX
    ; Load entire .EXE into 2000:0000 temp buffer first
    XOR BX, BX
.load_exe_raw:
    MOV AX, [cur_cluster]
    CMP AX, 2
    JB .parse_mz
    CMP AX, 0x0FF8
    JAE .parse_mz
    ADD AX, [drv_data_lba]
    SUB AX, 2
    MOV CX, 0x2000
    MOV ES, CX
    CALL read_lba_sector
    JC .miss
    ADD BX, 512
    MOV AX, [cur_cluster]
    CALL next_fat12_cluster
    MOV [cur_cluster], AX
    JMP SHORT .load_exe_raw

.parse_mz:
    MOV AX, 0x2000
    MOV DS, AX
    CMP WORD [0x0000], 0x5A4D ; 'MZ'
    JE .mz_ok
    JMP .mz_fail
.mz_ok:
    MOV AX, [0x0008] ; Header paragraphs
    MOV [CS:exe_hdr_sz], AX
    MOV AX, [0x000E] ; Init SS
    ADD AX, 0x1010
    MOV [CS:exe_ss], AX
    MOV AX, [0x0010] ; Init SP
    MOV [CS:exe_sp], AX
    MOV AX, [0x0014] ; Init IP
    MOV [CS:exe_ip], AX
    MOV AX, [0x0016] ; Init CS
    ADD AX, 0x1010
    MOV [CS:exe_cs], AX

    ; Copy image payload from (2000 + hdr_paras):0000 to 1010:0000.
    ; The word count derives from the loaded file size (BX = bytes read,
    ; sector-rounded) minus the header bytes, so images larger than 32KB
    ; are copied in full (LINK.EXE has a 39,280-byte image; a fixed 32KB
    ; copy truncated its entry point and it executed zeros).
    MOV AX, [CS:exe_hdr_sz]
    MOV CL, 4
    SHL AX, CL
    MOV CX, BX
    SUB CX, AX
    SHR CX, 1
    MOV AX, 0x2000
    ADD AX, [CS:exe_hdr_sz]
    MOV DS, AX
    MOV AX, 0x1010
    MOV ES, AX
    XOR SI, SI
    XOR DI, DI
    CLD
    REP MOVSW

    ; Apply MZ relocations
    MOV AX, 0x2000
    MOV DS, AX
    MOV CX, [0x0006] ; Reloc count
    MOV SI, [0x0018] ; Reloc table offset
    JCXZ .reloc_done
.reloc_loop:
    MOV DI, [SI]
    MOV AX, [SI + 2]
    ADD AX, 0x1010
    MOV ES, AX
    ADD WORD [ES:DI], 0x1010
    ADD SI, 4
    LOOP .reloc_loop

.reloc_done:
    MOV AX, 0x1000
    MOV ES, AX
    MOV WORD [ES:0x0000], 0x20CD
    CALL write_psp_tail

    MOV AX, 0x0060
    MOV DS, AX
    MOV [shell_sp], SP
    CLI
    MOV AX, 0x1000
    MOV DS, AX
    MOV ES, AX
    MOV SS, [CS:exe_ss]
    MOV SP, [CS:exe_sp]
    PUSH WORD [CS:exe_cs]
    PUSH WORD [CS:exe_ip]
    STI
    RETF

.mz_fail:
    MOV AX, 0x0060
    MOV DS, AX
    STC
    RET

write_psp_tail:
    PUSH AX
    PUSH CX
    PUSH DX
    PUSH DS
    PUSH SI
    PUSH DI
    ; Zero 256-byte PSP at ES:0000
    XOR DI, DI
    XOR AL, AL
    MOV CX, 256
    CLD
    REP STOSB
    MOV WORD [ES:0x0000], 0x20CD ; INT 20h
    MOV WORD [ES:0x0002], 0x9FFF ; Top of conventional memory
    MOV BYTE [ES:0x0005], 0xCB   ; RETF
    MOV WORD [ES:0x0006], 0xFE00

    ; Sync default drive + DTA (1000:0080) with DosFcbBridge
    MOV AX, 0x0060
    MOV DS, AX
    XOR DL, DL
    CMP BYTE [cur_drive], 0x80
    JNE .psp_drv
    MOV DL, 2
.psp_drv:
    MOV AH, 0x0E
    INT 0x21
    PUSH DS
    PUSH ES
    POP DS
    MOV DX, 0x0080
    MOV AH, 0x1A
    INT 0x21
    POP DS

    ; Parse FCB1 (ES:005C) and FCB2 (ES:006C) from arg_ptr
    MOV SI, [arg_ptr]
    MOV DI, 0x005C
    MOV AX, 0x2901
    INT 0x21
    MOV DI, 0x006C
    MOV AX, 0x2901
    INT 0x21

    ; Write command tail at ES:0080
    MOV SI, [arg_ptr]
    MOV DI, 0x0081
    XOR CX, CX
    CMP BYTE [SI], 0
    JE .tail_done
    MOV BYTE [ES:DI], ' '
    INC DI
    INC CX
.tl_loop:
    LODSB
    OR AL, AL
    JZ .tail_done
    CMP CX, 125
    JAE .tail_done
    STOSB
    INC CX
    JMP SHORT .tl_loop
.tail_done:
    MOV BYTE [ES:DI], 0x0D
    MOV BYTE [ES:0x0080], CL
    POP DI
    POP SI
    POP DS
    POP DX
    POP CX
    POP AX
    RET

; =============================================================================
; Drive Geometry & FAT12 Helpers
; =============================================================================
; parse_op_drive: SI -> token de arquivo. Se houver prefixo "A:"/"C:" valido,
; consome o prefixo e devolve AL = drive (0x00/0x80). Sem prefixo, devolve
; AL = [cur_drive] e SI nao avanca. Clobbers: AL, SI.
parse_op_drive:
    CMP BYTE [SI], 0
    JE .pod_none
    CMP BYTE [SI + 1], ':'
    JNE .pod_none
    MOV AL, [SI]
    CALL to_upper
    CMP AL, 'A'
    JE .pod_a
    CMP AL, 'C'
    JNE .pod_none
    CMP BYTE [has_drive_c], 1
    JNE .pod_none
    ADD SI, 2
    MOV AL, 0x80
    RET
.pod_a:
    ADD SI, 2
    XOR AL, AL
    RET
.pod_none:
    MOV AL, [cur_drive]
    RET

; Input: AL = 0x00 (A:) or 0x80 (C:)
select_drive_geom:
    MOV [op_drive], AL
    CMP AL, 0x80
    JE .geom_c
    MOV WORD [drv_spt], 8
    MOV WORD [drv_heads], 1
    MOV WORD [drv_fat_lba], 17
    MOV WORD [drv_fat_cnt], 1
    MOV WORD [drv_root_lba], 19
    MOV WORD [drv_root_cnt], 4
    MOV WORD [drv_root_ent], 64
    MOV WORD [drv_data_lba], 23
    MOV WORD [max_clus], 298
    RET
.geom_c:
    MOV WORD [drv_spt], 18
    MOV WORD [drv_heads], 2
    MOV WORD [drv_fat_lba], 1
    MOV WORD [drv_fat_cnt], 9
    MOV WORD [drv_root_lba], 19
    MOV WORD [drv_root_cnt], 14
    MOV WORD [drv_root_ent], 224
    MOV WORD [drv_data_lba], 33
    MOV WORD [max_clus], 2848
    RET

load_root_dir:
    MOV AX, 0x0060
    MOV ES, AX
    MOV AX, [drv_root_lba]
    MOV BX, dir_buf
    MOV CX, [drv_root_cnt]
    JMP SHORT read_multi_lba

save_root_dir:
    MOV AX, 0x0060
    MOV ES, AX
    MOV AX, [drv_root_lba]
    MOV BX, dir_buf
    MOV CX, [drv_root_cnt]
    JMP SHORT write_multi_lba

load_fat:
    MOV AX, 0x0060
    MOV ES, AX
    MOV AX, [drv_fat_lba]
    MOV BX, fat_buf
    MOV CX, [drv_fat_cnt]
    JMP SHORT read_multi_lba

save_fat:
    MOV AX, 0x0060
    MOV ES, AX
    MOV AX, [drv_fat_lba]
    MOV BX, fat_buf
    MOV CX, [drv_fat_cnt]
    CALL write_multi_lba
    JC .sf_err
    ; Write FAT2 mirror immediately after FAT1
    MOV AX, [drv_fat_lba]
    ADD AX, [drv_fat_cnt]
    MOV BX, fat_buf
    MOV CX, [drv_fat_cnt]
    JMP SHORT write_multi_lba
.sf_err:
    STC
    RET

read_multi_lba:
    PUSH AX
    PUSH BX
    PUSH CX
    CALL read_lba_sector
    POP CX
    POP BX
    POP AX
    JC .rm_err
    INC AX
    ADD BX, 512
    LOOP read_multi_lba
    CLC
    RET
.rm_err:
    STC
    RET

write_multi_lba:
    PUSH AX
    PUSH BX
    PUSH CX
    CALL write_lba_sector
    POP CX
    POP BX
    POP AX
    JC .wm_err
    INC AX
    ADD BX, 512
    LOOP write_multi_lba
    CLC
    RET
.wm_err:
    STC
    RET

; Input: AX = LBA, ES:BX = buffer
read_lba_sector:
    CALL lba_to_chs
    MOV AX, 0x0201
    INT 0x13
    RET

write_lba_sector:
    CALL lba_to_chs
    MOV AX, 0x0301
    INT 0x13
    RET

lba_to_chs:
    XOR DX, DX
    DIV WORD [drv_spt]
    MOV CL, DL
    INC CL              ; Sector (1-based)
    XOR DX, DX
    DIV WORD [drv_heads]
    MOV CH, AL          ; Cylinder
    MOV DH, DL          ; Head
    MOV DL, [op_drive]
    RET

; Input: AX = cluster -> Output: AX = next cluster
next_fat12_cluster:
    PUSH BX
    PUSH CX
    MOV CX, AX
    MOV BX, AX
    SHR BX, 1
    ADD BX, CX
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

; Input: AX = cluster, BX = value (12-bit)
set_fat12_entry:
    PUSH CX
    PUSH DX
    PUSH SI
    MOV CX, AX
    MOV SI, AX
    SHR SI, 1
    ADD SI, CX
    AND BX, 0x0FFF
    TEST CX, 1
    JZ .even
    AND WORD [fat_buf + SI], 0x000F
    SHL BX, 4
    OR [fat_buf + SI], BX
    JMP SHORT .done
.even:
    AND WORD [fat_buf + SI], 0xF000
    OR [fat_buf + SI], BX
.done:
    POP SI
    POP DX
    POP CX
    RET

alloc_free_cluster:
    MOV AX, 2
.afc_loop:
    CMP AX, [max_clus]
    JAE .afc_full
    PUSH AX
    CALL next_fat12_cluster
    OR AX, AX
    POP AX
    JZ .afc_hit
    INC AX
    JMP SHORT .afc_loop
.afc_hit:
    CLC
    RET
.afc_full:
    STC
    RET

free_cluster_chain:
    CMP AX, 2
    JB .fcc_done
    CMP AX, 0x0FF8
    JAE .fcc_done
    PUSH AX
    CALL next_fat12_cluster
    MOV CX, AX
    POP AX
    PUSH CX
    XOR BX, BX
    CALL set_fat12_entry
    POP AX
    JMP SHORT free_cluster_chain
.fcc_done:
    RET

find_free_dir_entry:
    MOV DI, dir_buf
    MOV CX, [drv_root_ent]
.ff_loop:
    MOV AL, [DI]
    OR AL, AL
    JZ .ff_hit
    CMP AL, 0xE5
    JE .ff_hit
    ADD DI, 32
    LOOP .ff_loop
    STC
    RET
.ff_hit:
    CLC
    RET

format_83_name:
    MOV AX, 0x0060
    MOV ES, AX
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

format_83_com:
    CALL format_83_name
    MOV BYTE [name83_buf + 8], 'C'
    MOV BYTE [name83_buf + 9], 'O'
    MOV BYTE [name83_buf + 10], 'M'
    RET

format_83_exe:
    CALL format_83_name
    MOV BYTE [name83_buf + 8], 'E'
    MOV BYTE [name83_buf + 9], 'X'
    MOV BYTE [name83_buf + 10], 'E'
    RET

find_dir_entry:
    MOV BX, dir_buf
    MOV CX, [drv_root_ent]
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
; Strings
; =============================================================================
msg_banner:
    DB 13, 10
    DB '========================================', 13, 10
    DB '  MS-DOS 8086 Kernel v1.25 (R2 Drive C) ', 13, 10
    DB '  Type HELP for available commands.     ', 13, 10
    DB '========================================', 13, 10, '$'

msg_prompt:    DB 13, 10, 'A:\>$'
msg_ctrlc:     DB '^C', 13, 10, '$'
msg_help:
    DB 'Drives: A: (160KB RAM), C: (1.44MB R2 FAT12)', 13, 10
    DB 'Commands: DIR, TYPE <F>, WRITE <F> <TXT>, COPY <S> <D>, DEL <F>', 13, 10
    DB '          VER, MEM, CLS, ECHO <TXT>, REBOOT, or <.COM/.EXE name>', 13, 10, '$'
msg_ver_pfx:   DB 'MS-DOS Version $'
msg_mem_1:     DB 'Conventional Memory: $'
msg_mem_2:     DB ' KB (655360 bytes)', 13, 10, '$'
msg_dir_hdr:   DB ' Volume in drive '
msg_dir_ltr:   DB 'A is MSDOS-8086', 13, 10, ' Directory of :\', 13, 10, 13, 10, '$'
msg_bytes:     DB ' bytes', 13, 10, '$'
msg_dir_ftr:   DB ' File(s)', 13, 10, '$'
msg_copied:    DB '        1 file(s) written.', 13, 10, '$'
msg_deleted:   DB 'File deleted.', 13, 10, '$'
msg_no_c:      DB 'Drive C: not mounted.', 13, 10, '$'
msg_syntax:    DB 'Required parameter missing', 13, 10, '$'
msg_not_found: DB 'File not found', 13, 10, '$'
msg_disk_err:  DB 'Disk I/O error', 13, 10, '$'
msg_bad_cmd:   DB 'Bad command or file name', 13, 10, '$'

str_help:   DB 'HELP', 0
str_ver:    DB 'VER', 0
str_cls:    DB 'CLS', 0
str_mem:    DB 'MEM', 0
str_echo:   DB 'ECHO', 0
str_dir:    DB 'DIR', 0
str_type:   DB 'TYPE', 0
str_write:  DB 'WRITE', 0
str_copy:   DB 'COPY', 0
str_del:    DB 'DEL', 0
str_reboot: DB 'REBOOT', 0
