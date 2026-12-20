; =============================================================================
; MS-DOS 8086 Boot Sector (FAT12 160 KB Floppy)
; Loaded by BIOS at 0000:7C00, loads doskernel.bin (LBA 1..16) to 0060:0000
; =============================================================================
BITS 16
ORG 0x7C00

    JMP SHORT boot_start
    NOP

; --- BIOS Parameter Block (FAT12, 160 KB, 8 sec/trk, 1 head) ---
bpb_oem:        DB 'MSDOS1.2'
bpb_sec_size:   DW 512
bpb_sec_clus:   DB 1
bpb_rsvd_sec:   DW 17           ; LBA 0 (boot) + LBA 1..16 (doskernel)
bpb_num_fats:   DB 2
bpb_root_ent:   DW 64           ; 64 * 32 = 2048 bytes (4 sectors: LBA 19..22)
bpb_tot_sec:    DW 320          ; 40 cylinders * 1 head * 8 sectors = 160 KB
bpb_media:      DB 0xFE         ; 160 KB 5.25" single-sided floppy
bpb_fat_sz:     DW 1            ; 1 sector per FAT (LBA 17, LBA 18)
bpb_sec_trk:    DW 8
bpb_num_heads:  DW 1
bpb_hid_sec:    DW 0, 0
bpb_tot_sec32:  DW 0, 0
bs_drv_num:     DB 0
bs_reserved:    DB 0
bs_boot_sig:    DB 0x29
bs_vol_id:      DW 0x1981, 0x0812
bs_vol_lab:     DB 'MSDOS-8086 '
bs_fs_type:     DB 'FAT12   '

boot_start:
    CLI
    XOR AX, AX
    MOV DS, AX
    MOV ES, AX
    MOV SS, AX
    MOV SP, 0x7C00
    STI

    MOV SI, msg_boot
    CALL print_str

    ; Reset disk system (drive 0)
    XOR AX, AX
    XOR DX, DX
    INT 0x13
    JC disk_error

    ; Read 16 sectors starting at LBA 1 (C=0, H=0, S=2) into 0060:0000
    MOV AX, 0x0060
    MOV ES, AX
    XOR BX, BX
    MOV AH, 0x02        ; Read sectors
    MOV AL, 16          ; 16 sectors = 8192 bytes max kernel
    MOV CH, 0           ; Cylinder 0
    MOV CL, 2           ; Sector 2 (1-based)
    MOV DH, 0           ; Head 0
    MOV DL, 0           ; Drive A:
    INT 0x13
    JC disk_error

    MOV SI, msg_ok
    CALL print_str

    ; Jump to doskernel at 0060:0000
    JMP 0x0060:0x0000

disk_error:
    MOV SI, msg_err
    CALL print_str
.halt:
    CLI
    HLT
    JMP SHORT .halt

print_str:
    LODSB
    OR AL, AL
    JZ .done
    MOV AH, 0x0E
    MOV BX, 0x0007
    INT 0x10
    JMP SHORT print_str
.done:
    RET

msg_boot: DB 'MS-DOS 8086 Bootloader v1.0', 13, 10, 0
msg_ok:   DB 'Loading MSDOS kernel...', 13, 10, 0
msg_err:  DB 'Disk read error! Halted.', 13, 10, 0

TIMES 510 - ($ - $$) DB 0
DW 0xAA55
