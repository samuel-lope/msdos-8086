; =============================================================================
; HELLO.COM - Standard MS-DOS .COM Program (ORG 0x0100)
; Demonstrates INT 21h AH=09h (print string) and INT 20h (terminate)
; =============================================================================
BITS 16
ORG 0x0100

    MOV DX, msg_hello
    MOV AH, 0x09
    INT 0x21
    INT 0x20

msg_hello:
    DB 'Hello from HELLO.COM running on emulated Intel 8086 + MS-DOS INT 21h!', 13, 10, '$'
