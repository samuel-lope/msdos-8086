; =============================================================================
; TBASIC.COM - Standalone 16-bit 8086 Tiny BASIC (ORG 0x0100)
; Uses only MS-DOS INT 21h / INT 10h / INT 20h (zero IBM F600 ROM calls)
; =============================================================================
BITS 16
ORG 0x0100

MAX_LINES EQU 32
LINE_SZ   EQU 64

start:
    MOV DX, msg_banner
    MOV AH, 0x09
    INT 0x21
    CALL cmd_new

repl:
    MOV BYTE [running], 0
    MOV DX, msg_ready
    MOV AH, 0x09
    INT 0x21

    CALL read_input_line
    MOV SI, in_buf + 2
    CALL skip_sp
    MOV AL, [SI]
    OR AL, AL
    JZ repl

    ; Check if line starts with a digit -> store/delete numbered line
    CMP AL, '0'
    JB .immediate
    CMP AL, '9'
    JA .immediate
    CALL store_numbered_line
    JMP repl

.immediate:
    CALL exec_line
    JMP repl

; =============================================================================
; Input & Output Helpers
; =============================================================================
read_input_line:
    MOV BYTE [in_buf], 60
    MOV DX, in_buf
    MOV AH, 0x0A
    INT 0x21
    CALL print_crlf
    XOR BH, BH
    MOV BL, [in_buf + 1]
    MOV BYTE [in_buf + 2 + BX], 0
    RET

skip_sp:
    LODSB
    CMP AL, ' '
    JE skip_sp
    DEC SI
    RET

to_upper:
    CMP AL, 'a'
    JB .done
    CMP AL, 'z'
    JA .done
    SUB AL, 32
.done:
    RET

print_char:
    PUSH AX
    PUSH DX
    MOV DL, AL
    MOV AH, 0x02
    INT 0x21
    POP DX
    POP AX
    RET

print_crlf:
    MOV AL, 13
    CALL print_char
    MOV AL, 10
    CALL print_char
    RET

; Print signed 16-bit integer in AX
print_signed:
    PUSH AX
    PUSH BX
    PUSH CX
    PUSH DX
    TEST AX, 0x8000
    JZ .pos
    PUSH AX
    MOV AL, '-'
    CALL print_char
    POP AX
    NEG AX
.pos:
    XOR CX, CX
    MOV BX, 10
.div_loop:
    XOR DX, DX
    DIV BX
    PUSH DX
    INC CX
    OR AX, AX
    JNZ .div_loop
.out_loop:
    POP DX
    ADD DL, '0'
    MOV AL, DL
    CALL print_char
    LOOP .out_loop
    POP DX
    POP CX
    POP BX
    POP AX
    RET

; Parse unsigned decimal integer at SI -> AX (updates SI)
parse_uint:
    XOR AX, AX
    XOR CX, CX
.pu_loop:
    MOV CL, [SI]
    CMP CL, '0'
    JB .pu_done
    CMP CL, '9'
    JA .pu_done
    INC SI
    SUB CL, '0'
    MOV BX, 10
    MUL BX
    ADD AX, CX
    JMP SHORT .pu_loop
.pu_done:
    RET

; Match keyword at DI against [SI] (case-insensitive) -> CF=1 if match (advances SI)
match_kw:
    PUSH SI
.mk_loop:
    MOV AH, [DI]
    OR AH, AH
    JZ .mk_end
    LODSB
    CALL to_upper
    CMP AL, AH
    JNE .mk_miss
    INC DI
    JMP SHORT .mk_loop
.mk_end:
    ; Ensure next char is space, NUL, or punctuation (not A-Z)
    MOV AL, [SI]
    CALL to_upper
    CMP AL, 'A'
    JB .mk_hit
    CMP AL, 'Z'
    JBE .mk_miss
.mk_hit:
    ADD SP, 2 ; discard saved SI
    STC
    RET
.mk_miss:
    POP SI
    CLC
    RET

; =============================================================================
; Program Storage (Sorted array of 32 x 64-byte slots)
; =============================================================================
store_numbered_line:
    CALL parse_uint         ; AX = line number
    OR AX, AX
    JZ .snl_done
    MOV [cur_lno], AX
    CALL skip_sp
    MOV [text_ptr], SI

    ; Find slot where slot.lno >= cur_lno or slot.lno == 0
    MOV BX, prog_buf
    MOV CX, MAX_LINES
.find_slot:
    MOV DX, [BX]
    OR DX, DX
    JZ .at_end
    CMP DX, [cur_lno]
    JE .replace_or_del
    JA .insert_here
    ADD BX, LINE_SZ
    LOOP .find_slot
    MOV DX, msg_full
    MOV AH, 0x09
    INT 0x21
.snl_done:
    RET

.replace_or_del:
    MOV SI, [text_ptr]
    CMP BYTE [SI], 0
    JNE .copy_into_bx
    ; Delete line: shift remaining lines left by LINE_SZ
.del_shift:
    CMP BX, prog_buf + (MAX_LINES - 1) * LINE_SZ
    JAE .zero_last
    MOV DI, BX
    MOV SI, BX
    ADD SI, LINE_SZ
    MOV CX, LINE_SZ
    CLD
    REP MOVSB
    ADD BX, LINE_SZ
    JMP SHORT .del_shift
.zero_last:
    MOV WORD [BX], 0
    RET

.insert_here:
    MOV SI, [text_ptr]
    CMP BYTE [SI], 0
    JE .snl_done
    ; Check if last slot is free
    CMP WORD [prog_buf + (MAX_LINES - 1) * LINE_SZ], 0
    JE .shift_right
    MOV DX, msg_full
    MOV AH, 0x09
    INT 0x21
    RET
.shift_right:
    MOV DI, prog_buf + (MAX_LINES - 1) * LINE_SZ + LINE_SZ - 1
    MOV SI, prog_buf + (MAX_LINES - 2) * LINE_SZ + LINE_SZ - 1
    MOV CX, prog_buf + (MAX_LINES - 1) * LINE_SZ
    SUB CX, BX
    JCXZ .copy_into_bx
    STD
    REP MOVSB
    CLD
.at_end:
    MOV SI, [text_ptr]
    CMP BYTE [SI], 0
    JE .snl_done
.copy_into_bx:
    MOV AX, [cur_lno]
    MOV [BX], AX
    MOV DI, BX
    ADD DI, 2
    MOV SI, [text_ptr]
    MOV CX, LINE_SZ - 3
.cp_txt:
    LODSB
    OR AL, AL
    JZ .cp_end
    STOSB
    LOOP .cp_txt
.cp_end:
    XOR AL, AL
    STOSB
    RET

; =============================================================================
; Expression Evaluator (Signed 16-bit: + - * / and variables A-Z)
; =============================================================================
eval_expr:
    CALL eval_term
    PUSH AX
.ee_loop:
    CALL skip_sp
    MOV AL, [SI]
    CMP AL, '+'
    JE .ee_add
    CMP AL, '-'
    JE .ee_sub
    POP AX
    RET
.ee_add:
    INC SI
    CALL eval_term
    POP BX
    ADD AX, BX
    PUSH AX
    JMP SHORT .ee_loop
.ee_sub:
    INC SI
    CALL eval_term
    MOV BX, AX
    POP AX
    SUB AX, BX
    PUSH AX
    JMP SHORT .ee_loop

eval_term:
    CALL eval_factor
    PUSH AX
.et_loop:
    CALL skip_sp
    MOV AL, [SI]
    CMP AL, '*'
    JE .et_mul
    CMP AL, '/'
    JE .et_div
    POP AX
    RET
.et_mul:
    INC SI
    CALL eval_factor
    POP BX
    IMUL BX
    PUSH AX
    JMP SHORT .et_loop
.et_div:
    INC SI
    CALL eval_factor
    MOV BX, AX
    POP AX
    OR BX, BX
    JZ .div_zero
    CWD
    IDIV BX
    PUSH AX
    JMP SHORT .et_loop
.div_zero:
    XOR AX, AX
    PUSH AX
    JMP SHORT .et_loop

eval_factor:
    CALL skip_sp
    MOV AL, [SI]
    CMP AL, '-'
    JNE .ef_pos
    INC SI
    CALL eval_factor
    NEG AX
    RET
.ef_pos:
    CMP AL, '('
    JNE .ef_atom
    INC SI
    CALL eval_expr
    CALL skip_sp
    CMP BYTE [SI], ')'
    JNE .ef_ret
    INC SI
.ef_ret:
    RET
.ef_atom:
    CMP AL, '0'
    JB .ef_var
    CMP AL, '9'
    JA .ef_var
    JMP parse_uint
.ef_var:
    CALL to_upper
    CMP AL, 'A'
    JB .ef_zero
    CMP AL, 'Z'
    JA .ef_zero
    INC SI
    SUB AL, 'A'
    XOR AH, AH
    MOV BX, AX
    SHL BX, 1
    MOV AX, [vars + BX]
    RET
.ef_zero:
    XOR AX, AX
    RET

; =============================================================================
; Statement Execution
; =============================================================================
exec_line:
    CALL skip_sp
    MOV AL, [SI]
    OR AL, AL
    JNZ .el_go
    RET
.el_go:
    MOV DI, kw_bye
    CALL match_kw
    JNC .c_sys
    INT 0x20
.c_sys:
    MOV DI, kw_system
    CALL match_kw
    JNC .c_quit
    INT 0x20
.c_quit:
    MOV DI, kw_quit
    CALL match_kw
    JNC .c_list
    INT 0x20
.c_list:
    MOV DI, kw_list
    CALL match_kw
    JNC .c_run
    JMP cmd_list
.c_run:
    MOV DI, kw_run
    CALL match_kw
    JNC .c_new
    JMP cmd_run
.c_new:
    MOV DI, kw_new
    CALL match_kw
    JNC .c_cls
    JMP cmd_new
.c_cls:
    MOV DI, kw_cls
    CALL match_kw
    JNC .c_help
    MOV AX, 0x0003
    INT 0x10
    RET
.c_help:
    MOV DI, kw_help
    CALL match_kw
    JNC .c_rem
    MOV DX, msg_help
    MOV AH, 0x09
    INT 0x21
    RET
.c_rem:
    MOV DI, kw_rem
    CALL match_kw
    JNC .c_end
    RET
.c_end:
    MOV DI, kw_end
    CALL match_kw
    JNC .c_print
    MOV BYTE [running], 0
    RET
.c_print:
    MOV DI, kw_print
    CALL match_kw
    JNC .c_let
    JMP cmd_print
.c_let:
    MOV DI, kw_let
    CALL match_kw
    JNC .c_goto
    JMP cmd_let
.c_goto:
    MOV DI, kw_goto
    CALL match_kw
    JNC .c_if
    JMP cmd_goto
.c_if:
    MOV DI, kw_if
    CALL match_kw
    JNC .c_input
    JMP cmd_if
.c_input:
    MOV DI, kw_input
    CALL match_kw
    JNC .c_assign
    JMP cmd_input
.c_assign:
    ; Implicit LET: X = expr
    MOV AL, [SI]
    CALL to_upper
    CMP AL, 'A'
    JB .syntax
    CMP AL, 'Z'
    JA .syntax
    JMP cmd_let
.syntax:
    MOV DX, msg_syntax
    MOV AH, 0x09
    INT 0x21
    MOV BYTE [running], 0
    RET

cmd_new:
    MOV DI, prog_buf
    XOR AL, AL
    MOV CX, MAX_LINES * LINE_SZ + 52
    CLD
    REP STOSB
    RET

cmd_list:
    MOV BX, prog_buf
    MOV CX, MAX_LINES
.cl_loop:
    MOV AX, [BX]
    OR AX, AX
    JZ .cl_done
    CALL print_signed
    MOV AL, ' '
    CALL print_char
    PUSH SI
    MOV SI, BX
    ADD SI, 2
.cl_str:
    LODSB
    OR AL, AL
    JZ .cl_eol
    CALL print_char
    JMP SHORT .cl_str
.cl_eol:
    POP SI
    CALL print_crlf
    ADD BX, LINE_SZ
    LOOP .cl_loop
.cl_done:
    RET

cmd_run:
    MOV BYTE [running], 1
    MOV WORD [run_ptr], prog_buf
.cr_loop:
    CMP BYTE [running], 0
    JE .cr_done
    MOV BX, [run_ptr]
    CMP BX, prog_buf + MAX_LINES * LINE_SZ
    JAE .cr_done
    CMP WORD [BX], 0
    JE .cr_done

    ; Advance run_ptr to next line by default (GOTO/IF may override)
    MOV AX, BX
    ADD AX, LINE_SZ
    MOV [run_ptr], AX

    MOV SI, BX
    ADD SI, 2
    CALL exec_line
    JMP SHORT .cr_loop
.cr_done:
    MOV BYTE [running], 0
    RET

cmd_print:
    MOV BYTE [no_nl], 0
.cp_item:
    CALL skip_sp
    MOV AL, [SI]
    OR AL, AL
    JZ .cp_end
    CMP AL, '"'
    JE .cp_str
    CALL eval_expr
    CALL print_signed
    JMP SHORT .cp_sep
.cp_str:
    INC SI
.cp_sloop:
    LODSB
    OR AL, AL
    JZ .cp_end
    CMP AL, '"'
    JE .cp_sep
    CALL print_char
    JMP SHORT .cp_sloop
.cp_sep:
    CALL skip_sp
    MOV AL, [SI]
    CMP AL, ','
    JE .cp_comma
    CMP AL, ';'
    JE .cp_semi
    JMP SHORT .cp_end
.cp_comma:
    INC SI
    MOV AL, ' '
    CALL print_char
    MOV BYTE [no_nl], 0
    JMP SHORT .cp_item
.cp_semi:
    INC SI
    MOV BYTE [no_nl], 1
    CALL skip_sp
    CMP BYTE [SI], 0
    JNE .cp_item
    RET
.cp_end:
    CMP BYTE [no_nl], 1
    JE .cp_ret
    CALL print_crlf
.cp_ret:
    RET

cmd_let:
    CALL skip_sp
    LODSB
    CALL to_upper
    CMP AL, 'A'
    JB .bad
    CMP AL, 'Z'
    JA .bad
    SUB AL, 'A'
    XOR AH, AH
    SHL AX, 1
    PUSH AX
    CALL skip_sp
    CMP BYTE [SI], '='
    JNE .bad_pop
    INC SI
    CALL eval_expr
    POP BX
    MOV [vars + BX], AX
    RET
.bad_pop:
    POP AX
.bad:
    MOV DX, msg_syntax
    MOV AH, 0x09
    INT 0x21
    RET

cmd_input:
    CALL skip_sp
    LODSB
    CALL to_upper
    CMP AL, 'A'
    JB .ci_bad
    CMP AL, 'Z'
    JA .ci_bad
    SUB AL, 'A'
    XOR AH, AH
    SHL AX, 1
    PUSH AX
    MOV AL, '?'
    CALL print_char
    MOV AL, ' '
    CALL print_char
    CALL read_input_line
    MOV SI, in_buf + 2
    CALL eval_expr
    POP BX
    MOV [vars + BX], AX
    RET
.ci_bad:
    RET

cmd_goto:
    CALL eval_expr
    ; Find line == AX in prog_buf
    MOV BX, prog_buf
    MOV CX, MAX_LINES
.cg_loop:
    CMP WORD [BX], 0
    JE .cg_miss
    CMP [BX], AX
    JE .cg_hit
    ADD BX, LINE_SZ
    LOOP .cg_loop
.cg_miss:
    MOV BYTE [running], 0
    RET
.cg_hit:
    MOV [run_ptr], BX
    RET

cmd_if:
    CALL eval_expr
    PUSH AX
    CALL skip_sp
    LODSB
    MOV CL, AL          ; Operator '=', '<', '>'
    PUSH CX
    CALL eval_expr
    MOV BX, AX          ; Right operand
    POP CX
    POP AX              ; Left operand
    CMP CL, '='
    JE .if_eq
    CMP CL, '<'
    JE .if_lt
    CMP CL, '>'
    JE .if_gt
    RET
.if_eq:
    CMP AX, BX
    JE .if_true
    RET
.if_lt:
    CMP AX, BX
    JL .if_true
    RET
.if_gt:
    CMP AX, BX
    JG .if_true
    RET
.if_true:
    CALL skip_sp
    MOV DI, kw_then
    CALL match_kw
    CALL skip_sp
    MOV AL, [SI]
    CMP AL, '0'
    JB .if_stmt
    CMP AL, '9'
    JA .if_stmt
    JMP cmd_goto
.if_stmt:
    JMP exec_line

; =============================================================================
; Data & Buffers
; =============================================================================
msg_banner:
    DB 'Tiny BASIC 8086 v1.0 (Standalone .COM)', 13, 10
    DB 'Commands: LIST, RUN, NEW, CLS, HELP, BYE', 13, 10, '$'
msg_ready:  DB 'OK', 13, 10, '$'
msg_help:   DB 'Statements: PRINT, LET, INPUT, GOTO, IF..THEN, REM, END', 13, 10, '$'
msg_syntax: DB 'Syntax error', 13, 10, '$'
msg_full:   DB 'Program memory full', 13, 10, '$'

kw_bye:    DB 'BYE', 0
kw_system: DB 'SYSTEM', 0
kw_quit:   DB 'QUIT', 0
kw_list:   DB 'LIST', 0
kw_run:    DB 'RUN', 0
kw_new:    DB 'NEW', 0
kw_cls:    DB 'CLS', 0
kw_help:   DB 'HELP', 0
kw_rem:    DB 'REM', 0
kw_end:    DB 'END', 0
kw_print:  DB 'PRINT', 0
kw_let:    DB 'LET', 0
kw_goto:   DB 'GOTO', 0
kw_if:     DB 'IF', 0
kw_then:   DB 'THEN', 0
kw_input:  DB 'INPUT', 0

running:  DB 0
no_nl:    DB 0
cur_lno:  DW 0
text_ptr: DW 0
run_ptr:  DW 0
in_buf:   DB 60, 0
          TIMES 62 DB 0
prog_buf: TIMES MAX_LINES * LINE_SZ DB 0
vars:     TIMES 26 DW 0
