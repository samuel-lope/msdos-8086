import fs from "node:fs";
import path from "node:path";

type Reg8 = "AL" | "CL" | "DL" | "BL" | "AH" | "CH" | "DH" | "BH";
type Reg16 = "AX" | "CX" | "DX" | "BX" | "SP" | "BP" | "SI" | "DI";
type SegReg = "ES" | "CS" | "SS" | "DS";

const REG8_MAP: Record<string, number> = {
  AL: 0, CL: 1, DL: 2, BL: 3, AH: 4, CH: 5, DH: 6, BH: 7
};

const REG16_MAP: Record<string, number> = {
  AX: 0, CX: 1, DX: 2, BX: 3, SP: 4, BP: 5, SI: 6, DI: 7
};

const SEG_MAP: Record<string, number> = {
  ES: 0, CS: 1, SS: 2, DS: 3
};

const SEG_PREFIX: Record<string, number> = {
  ES: 0x26, CS: 0x2e, SS: 0x36, DS: 0x3e
};

const JCC_MAP: Record<string, number> = {
  JO: 0x70, JNO: 0x71,
  JB: 0x72, JC: 0x72, JNAE: 0x72,
  JAE: 0x73, JNB: 0x73, JNC: 0x73,
  JE: 0x74, JZ: 0x74,
  JNE: 0x75, JNZ: 0x75,
  JBE: 0x76, JNA: 0x76,
  JA: 0x77, JNBE: 0x77,
  JS: 0x78, JNS: 0x79,
  JP: 0x7a, JPE: 0x7a,
  JNP: 0x7b, JPO: 0x7b,
  JL: 0x7c, JNGE: 0x7c,
  JGE: 0x7d, JNL: 0x7d,
  JLE: 0x7e, JNG: 0x7e,
  JG: 0x7f, JNLE: 0x7f
};

const SIMPLE_OPS: Record<string, number> = {
  NOP: 0x90, HLT: 0xf4, CLC: 0xf8, STC: 0xf9, CMC: 0xf5,
  CLD: 0xfc, STD: 0xfd, CLI: 0xfa, STI: 0xfb,
  PUSHF: 0x9c, POPF: 0x9d, CBW: 0x98, CWD: 0x99,
  IRET: 0xcf, INTO: 0xce, XLAT: 0xd7,
  DAA: 0x27, DAS: 0x2f, AAA: 0x37, AAS: 0x3f,
  MOVSB: 0xa4, MOVSW: 0xa5, CMPSB: 0xa6, CMPSW: 0xa7,
  STOSB: 0xaa, STOSW: 0xab, LODSB: 0xac, LODSW: 0xad,
  SCASB: 0xae, SCASW: 0xaf
};

interface ParsedMem {
  kind: "mem";
  size?: 8 | 16;
  segOverride?: SegReg;
  base?: "BX" | "BP";
  index?: "SI" | "DI";
  dispExpr?: string;
}

type Operand =
  | { kind: "reg8"; reg: Reg8; code: number }
  | { kind: "reg16"; reg: Reg16; code: number }
  | { kind: "seg"; reg: SegReg; code: number }
  | { kind: "imm"; expr: string; size?: 8 | 16 }
  | { kind: "far"; segExpr: string; offExpr: string }
  | ParsedMem;

interface AsmState {
  org: number;
  pc: number;
  pass: 1 | 2;
  symbols: Map<string, number>;
  lastGlobal: string;
  out: number[];
  lineNo: number;
}

function stripComment(line: string): string {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === "'" && !inDouble) inSingle = !inSingle;
    else if (ch === '"' && !inSingle) inDouble = !inDouble;
    else if (ch === ";" && !inSingle && !inDouble) {
      return line.slice(0, i);
    }
  }
  return line;
}

function splitOperands(text: string): string[] {
  const parts: string[] = [];
  let cur = "";
  let inSingle = false;
  let inDouble = false;
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === "'" && !inDouble) inSingle = !inSingle;
    else if (ch === '"' && !inSingle) inDouble = !inDouble;
    else if (!inSingle && !inDouble) {
      if (ch === "[") depth++;
      else if (ch === "]") depth--;
      else if (ch === "," && depth === 0) {
        parts.push(cur.trim());
        cur = "";
        continue;
      }
    }
    cur += ch;
  }
  if (cur.trim().length > 0) parts.push(cur.trim());
  return parts;
}

function resolveLabelName(name: string, lastGlobal: string): string {
  if (name.startsWith(".")) {
    return `${lastGlobal}${name}`;
  }
  return name;
}

function evalExpr(expr: string, state: AsmState, allowUnresolved = false): { value: number; resolved: boolean } {
  const tokens: Array<{ type: "num" | "op"; val: number | string }> = [];
  let i = 0;
  let allResolved = true;

  while (i < expr.length) {
    const ch = expr[i];
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    if (ch === "'" && i + 2 < expr.length && expr[i + 2] === "'") {
      tokens.push({ type: "num", val: expr.charCodeAt(i + 1) });
      i += 3;
      continue;
    }
    if (ch === "$" && expr[i + 1] === "$") {
      tokens.push({ type: "num", val: state.org });
      i += 2;
      continue;
    }
    if (ch === "$") {
      tokens.push({ type: "num", val: state.org + state.pc });
      i++;
      continue;
    }
    if (/[0-9]/.test(ch)) {
      let j = i;
      while (j < expr.length && /[0-9A-Fa-f_xXbBhHoO]/.test(expr[j])) j++;
      const raw = expr.slice(i, j).replace(/_/g, "");
      let num: number;
      if (/^0x[0-9a-f]+$/i.test(raw)) num = parseInt(raw.slice(2), 16);
      else if (/^0b[01]+$/i.test(raw)) num = parseInt(raw.slice(2), 2);
      else if (/^[0-9][0-9a-f]*h$/i.test(raw)) num = parseInt(raw.slice(0, -1), 16);
      else num = parseInt(raw, 10);
      if (Number.isNaN(num)) throw new Error(`Line ${state.lineNo}: invalid number '${raw}'`);
      tokens.push({ type: "num", val: num });
      i = j;
      continue;
    }
    if (/[A-Za-z_.]/.test(ch)) {
      let j = i;
      while (j < expr.length && /[A-Za-z0-9_.]/.test(expr[j])) j++;
      const ident = expr.slice(i, j);
      const full = resolveLabelName(ident, state.lastGlobal);
      const sym = state.symbols.get(full) ?? state.symbols.get(ident);
      if (sym === undefined) {
        if (!allowUnresolved && state.pass === 2) {
          throw new Error(`Line ${state.lineNo}: undefined symbol '${ident}'`);
        }
        allResolved = false;
        tokens.push({ type: "num", val: 0 });
      } else {
        tokens.push({ type: "num", val: sym });
      }
      i = j;
      continue;
    }
    if (expr.slice(i, i + 2) === "<<" || expr.slice(i, i + 2) === ">>") {
      tokens.push({ type: "op", val: expr.slice(i, i + 2) });
      i += 2;
      continue;
    }
    if ("+-*/&|^()~".includes(ch)) {
      tokens.push({ type: "op", val: ch });
      i++;
      continue;
    }
    throw new Error(`Line ${state.lineNo}: unexpected character '${ch}' in expression '${expr}'`);
  }

  let pos = 0;
  function peek() { return tokens[pos]; }
  function consume() { return tokens[pos++]; }

  function parseOr(): number {
    let left = parseXor();
    while (peek()?.type === "op" && peek().val === "|") { consume(); left = left | parseXor(); }
    return left;
  }
  function parseXor(): number {
    let left = parseAnd();
    while (peek()?.type === "op" && peek().val === "^") { consume(); left = left ^ parseAnd(); }
    return left;
  }
  function parseAnd(): number {
    let left = parseShift();
    while (peek()?.type === "op" && peek().val === "&") { consume(); left = left & parseShift(); }
    return left;
  }
  function parseShift(): number {
    let left = parseAdd();
    while (peek()?.type === "op" && (peek().val === "<<" || peek().val === ">>")) {
      const op = consume().val;
      const right = parseAdd();
      left = op === "<<" ? left << right : left >> right;
    }
    return left;
  }
  function parseAdd(): number {
    let left = parseMul();
    while (peek()?.type === "op" && (peek().val === "+" || peek().val === "-")) {
      const op = consume().val;
      const right = parseMul();
      left = op === "+" ? left + right : left - right;
    }
    return left;
  }
  function parseMul(): number {
    let left = parseUnary();
    while (peek()?.type === "op" && (peek().val === "*" || peek().val === "/")) {
      const op = consume().val;
      const right = parseUnary();
      left = op === "*" ? left * right : Math.trunc(left / right);
    }
    return left;
  }
  function parseUnary(): number {
    if (peek()?.type === "op" && (peek().val === "-" || peek().val === "+" || peek().val === "~")) {
      const op = consume().val;
      const v = parseUnary();
      if (op === "-") return -v;
      if (op === "~") return ~v;
      return v;
    }
    return parsePrimary();
  }
  function parsePrimary(): number {
    const t = consume();
    if (!t) throw new Error(`Line ${state.lineNo}: unexpected end of expression '${expr}'`);
    if (t.type === "num") return t.val as number;
    if (t.type === "op" && t.val === "(") {
      const v = parseOr();
      const close = consume();
      if (!close || close.val !== ")") throw new Error(`Line ${state.lineNo}: missing ')' in '${expr}'`);
      return v;
    }
    throw new Error(`Line ${state.lineNo}: unexpected token '${t.val}' in '${expr}'`);
  }

  const value = parseOr();
  if (pos < tokens.length) {
    throw new Error(`Line ${state.lineNo}: trailing tokens in expression '${expr}'`);
  }
  return { value, resolved: allResolved };
}

function parseOperand(raw: string, state: AsmState): Operand {
  let s = raw.trim();
  let size: 8 | 16 | undefined;

  const sizeMatch = s.match(/^(BYTE|WORD)\s+(?:PTR\s+)?(.+)$/i);
  if (sizeMatch) {
    size = sizeMatch[1].toUpperCase() === "BYTE" ? 8 : 16;
    s = sizeMatch[2].trim();
  }

  const upper = s.toUpperCase();
  if (!size) {
    if (upper in REG8_MAP) return { kind: "reg8", reg: upper as Reg8, code: REG8_MAP[upper] };
    if (upper in REG16_MAP) return { kind: "reg16", reg: upper as Reg16, code: REG16_MAP[upper] };
    if (upper in SEG_MAP) return { kind: "seg", reg: upper as SegReg, code: SEG_MAP[upper] };
  }

  // Far pointer seg:off
  if (!s.startsWith("'") && !s.startsWith('"') && !s.includes("[") && s.includes(":")) {
    const [segExpr, offExpr] = s.split(":").map((p) => p.trim());
    return { kind: "far", segExpr, offExpr };
  }

  // Memory operand
  const memMatch = s.match(/^(?:(ES|CS|SS|DS)\s*:\s*)?\[(.+)\]$/i);
  if (memMatch) {
    let segOverride = memMatch[1]?.toUpperCase() as SegReg | undefined;
    let inner = memMatch[2].trim();
    const innerSeg = inner.match(/^(ES|CS|SS|DS)\s*:\s*(.+)$/i);
    if (innerSeg) {
      segOverride = innerSeg[1].toUpperCase() as SegReg;
      inner = innerSeg[2].trim();
    }
    let base: "BX" | "BP" | undefined;
    let index: "SI" | "DI" | undefined;
    const dispParts: string[] = [];

    // Split inner by + / - keeping sign
    const terms: string[] = [];
    let cur = "";
    for (let i = 0; i < inner.length; i++) {
      const ch = inner[i];
      if ((ch === "+" || ch === "-") && cur.trim().length > 0) {
        terms.push(cur.trim());
        cur = ch === "-" ? "-" : "";
      } else {
        cur += ch;
      }
    }
    if (cur.trim().length > 0) terms.push(cur.trim());

    for (const term of terms) {
      const u = term.toUpperCase();
      if (u === "BX" || u === "BP") {
        if (base) throw new Error(`Line ${state.lineNo}: duplicate base register in [${inner}]`);
        base = u;
      } else if (u === "SI" || u === "DI") {
        if (index) throw new Error(`Line ${state.lineNo}: duplicate index register in [${inner}]`);
        index = u;
      } else {
        dispParts.push(term);
      }
    }

    const dispExpr = dispParts.length > 0
      ? dispParts.map((p, idx) => (idx > 0 && !p.startsWith("-") ? `+${p}` : p)).join("")
      : undefined;

    return { kind: "mem", size, segOverride, base, index, dispExpr };
  }

  return { kind: "imm", expr: s, size };
}

function emitByte(state: AsmState, b: number) {
  state.out.push(b & 0xff);
  state.pc++;
}

function emitWord(state: AsmState, w: number) {
  state.out.push(w & 0xff, (w >> 8) & 0xff);
  state.pc += 2;
}

function getRmCode(mem: ParsedMem): number {
  const { base, index } = mem;
  if (base === "BX" && index === "SI") return 0;
  if (base === "BX" && index === "DI") return 1;
  if (base === "BP" && index === "SI") return 2;
  if (base === "BP" && index === "DI") return 3;
  if (!base && index === "SI") return 4;
  if (!base && index === "DI") return 5;
  if (base === "BP" && !index) return 6;
  if (base === "BX" && !index) return 7;
  return 6; // direct disp16
}

function emitModRM(state: AsmState, regField: number, rmOp: Operand) {
  if (rmOp.kind === "reg8" || rmOp.kind === "reg16" || rmOp.kind === "seg") {
    emitByte(state, 0xc0 | ((regField & 7) << 3) | (rmOp.code & 7));
    return;
  }
  if (rmOp.kind !== "mem") {
    throw new Error(`Line ${state.lineNo}: expected register or memory operand`);
  }
  if (!rmOp.base && !rmOp.index) {
    // [disp16]
    emitByte(state, 0x00 | ((regField & 7) << 3) | 6);
    const val = rmOp.dispExpr ? evalExpr(rmOp.dispExpr, state, state.pass === 1).value : 0;
    emitWord(state, val);
    return;
  }
  const rm = getRmCode(rmOp);
  if (!rmOp.dispExpr) {
    if (rm === 6) {
      // [BP] requires disp8 = 0
      emitByte(state, 0x40 | ((regField & 7) << 3) | rm);
      emitByte(state, 0);
    } else {
      emitByte(state, 0x00 | ((regField & 7) << 3) | rm);
    }
    return;
  }
  const res = evalExpr(rmOp.dispExpr, state, true);
  if (res.resolved && res.value >= -128 && res.value <= 127) {
    if (res.value === 0 && rm !== 6) {
      emitByte(state, 0x00 | ((regField & 7) << 3) | rm);
    } else {
      emitByte(state, 0x40 | ((regField & 7) << 3) | rm);
      emitByte(state, res.value);
    }
  } else {
    emitByte(state, 0x80 | ((regField & 7) << 3) | rm);
    emitWord(state, res.value);
  }
}

function maybeEmitSegOverride(state: AsmState, ...ops: Operand[]) {
  for (const op of ops) {
    if (op.kind === "mem" && op.segOverride) {
      emitByte(state, SEG_PREFIX[op.segOverride]);
    }
  }
}

function inferSize(op1: Operand, op2?: Operand): 8 | 16 {
  if (op1.kind === "reg8") return 8;
  if (op1.kind === "reg16" || op1.kind === "seg") return 16;
  if (op1.kind === "mem" && op1.size) return op1.size;
  if (op2) {
    if (op2.kind === "reg8") return 8;
    if (op2.kind === "reg16" || op2.kind === "seg") return 16;
    if (op2.kind === "mem" && op2.size) return op2.size;
    if (op2.kind === "imm" && op2.size) return op2.size;
  }
  return 16;
}

function emitDataItems(state: AsmState, argsStr: string, width: 1 | 2) {
  const items = splitOperands(argsStr);
  for (const item of items) {
    if (width === 1 && ((item.startsWith("'") && item.endsWith("'")) || (item.startsWith('"') && item.endsWith('"')))) {
      const str = item.slice(1, -1);
      for (let i = 0; i < str.length; i++) {
        emitByte(state, str.charCodeAt(i));
      }
    } else {
      const v = evalExpr(item, state, state.pass === 1).value;
      if (width === 1) emitByte(state, v);
      else emitWord(state, v);
    }
  }
}

const ALU_OPS: Record<string, number> = {
  ADD: 0, OR: 1, ADC: 2, SBB: 3, AND: 4, SUB: 5, XOR: 6, CMP: 7
};

function assembleInstruction(mnemonic: string, ops: Operand[], state: AsmState) {
  if (mnemonic in SIMPLE_OPS) {
    emitByte(state, SIMPLE_OPS[mnemonic]);
    return;
  }

  if (mnemonic === "INT") {
    const imm = ops[0];
    if (imm?.kind !== "imm") throw new Error(`Line ${state.lineNo}: INT expects immediate`);
    const v = evalExpr(imm.expr, state, state.pass === 1).value;
    if (v === 3) emitByte(state, 0xcc);
    else { emitByte(state, 0xcd); emitByte(state, v); }
    return;
  }

  if (mnemonic === "RET" || mnemonic === "RETF") {
    const base = mnemonic === "RET" ? 0xc3 : 0xcb;
    if (ops.length === 0) emitByte(state, base);
    else if (ops[0].kind === "imm") {
      emitByte(state, base - 1);
      emitWord(state, evalExpr(ops[0].expr, state, state.pass === 1).value);
    } else throw new Error(`Line ${state.lineNo}: invalid RET operand`);
    return;
  }

  if (mnemonic in JCC_MAP) {
    const target = ops[0];
    if (target?.kind !== "imm") throw new Error(`Line ${state.lineNo}: ${mnemonic} expects label`);
    emitByte(state, JCC_MAP[mnemonic]);
    const dest = evalExpr(target.expr, state, state.pass === 1).value;
    const rel = dest - (state.org + state.pc + 1);
    if (state.pass === 2 && (rel < -128 || rel > 127)) {
      throw new Error(`Line ${state.lineNo}: ${mnemonic} target out of range (${rel})`);
    }
    emitByte(state, rel);
    return;
  }

  if (mnemonic === "LOOP" || mnemonic === "LOOPE" || mnemonic === "LOOPZ" || mnemonic === "LOOPNE" || mnemonic === "LOOPNZ" || mnemonic === "JCXZ") {
    const opcodes: Record<string, number> = {
      LOOPNE: 0xe0, LOOPNZ: 0xe0, LOOPE: 0xe1, LOOPZ: 0xe1, LOOP: 0xe2, JCXZ: 0xe3
    };
    const target = ops[0];
    if (target?.kind !== "imm") throw new Error(`Line ${state.lineNo}: ${mnemonic} expects label`);
    emitByte(state, opcodes[mnemonic]);
    const dest = evalExpr(target.expr, state, state.pass === 1).value;
    const rel = dest - (state.org + state.pc + 1);
    if (state.pass === 2 && (rel < -128 || rel > 127)) {
      throw new Error(`Line ${state.lineNo}: ${mnemonic} target out of range (${rel})`);
    }
    emitByte(state, rel);
    return;
  }

  if (mnemonic === "JMP" || mnemonic === "CALL") {
    const op = ops[0];
    if (!op) throw new Error(`Line ${state.lineNo}: ${mnemonic} missing operand`);
    if (op.kind === "far") {
      emitByte(state, mnemonic === "JMP" ? 0xea : 0x9a);
      emitWord(state, evalExpr(op.offExpr, state, state.pass === 1).value);
      emitWord(state, evalExpr(op.segExpr, state, state.pass === 1).value);
      return;
    }
    if (op.kind === "reg16" || op.kind === "mem") {
      maybeEmitSegOverride(state, op);
      emitByte(state, 0xff);
      emitModRM(state, mnemonic === "JMP" ? 4 : 2, op);
      return;
    }
    if (op.kind === "imm") {
      const exprTrim = op.expr.trim();
      const isShort = /^SHORT\s+/i.test(exprTrim);
      const targetExpr = isShort ? exprTrim.replace(/^SHORT\s+/i, "") : exprTrim;
      if (isShort && mnemonic === "JMP") {
        emitByte(state, 0xeb);
        const dest = evalExpr(targetExpr, state, state.pass === 1).value;
        const rel = dest - (state.org + state.pc + 1);
        if (state.pass === 2 && (rel < -128 || rel > 127)) {
          throw new Error(`Line ${state.lineNo}: JMP SHORT out of range (${rel})`);
        }
        emitByte(state, rel);
        return;
      }
      emitByte(state, mnemonic === "JMP" ? 0xe9 : 0xe8);
      const dest = evalExpr(targetExpr, state, state.pass === 1).value;
      const rel = dest - (state.org + state.pc + 2);
      emitWord(state, rel);
      return;
    }
  }

  if (mnemonic === "PUSH" || mnemonic === "POP") {
    const op = ops[0];
    const isPush = mnemonic === "PUSH";
    if (op.kind === "reg16") {
      emitByte(state, (isPush ? 0x50 : 0x58) + op.code);
      return;
    }
    if (op.kind === "seg") {
      emitByte(state, (op.code << 3) | (isPush ? 0x06 : 0x07));
      return;
    }
    if (op.kind === "mem") {
      maybeEmitSegOverride(state, op);
      if (isPush) {
        emitByte(state, 0xff);
        emitModRM(state, 6, op);
      } else {
        emitByte(state, 0x8f);
        emitModRM(state, 0, op);
      }
      return;
    }
    throw new Error(`Line ${state.lineNo}: invalid ${mnemonic} operand`);
  }

  if (mnemonic === "INC" || mnemonic === "DEC") {
    const op = ops[0];
    const isInc = mnemonic === "INC";
    if (op.kind === "reg16") {
      emitByte(state, (isInc ? 0x40 : 0x48) + op.code);
      return;
    }
    const sz = inferSize(op);
    maybeEmitSegOverride(state, op);
    emitByte(state, sz === 8 ? 0xfe : 0xff);
    emitModRM(state, isInc ? 0 : 1, op);
    return;
  }

  if (mnemonic === "NOT" || mnemonic === "NEG" || mnemonic === "MUL" || mnemonic === "IMUL" || mnemonic === "DIV" || mnemonic === "IDIV") {
    const sub: Record<string, number> = { NOT: 2, NEG: 3, MUL: 4, IMUL: 5, DIV: 6, IDIV: 7 };
    const op = ops[0];
    const sz = inferSize(op);
    maybeEmitSegOverride(state, op);
    emitByte(state, sz === 8 ? 0xf6 : 0xf7);
    emitModRM(state, sub[mnemonic], op);
    return;
  }

  if (mnemonic === "SHL" || mnemonic === "SAL" || mnemonic === "SHR" || mnemonic === "SAR" || mnemonic === "ROL" || mnemonic === "ROR" || mnemonic === "RCL" || mnemonic === "RCR") {
    const sub: Record<string, number> = { ROL: 0, ROR: 1, RCL: 2, RCR: 3, SHL: 4, SAL: 4, SHR: 5, SAR: 7 };
    const dst = ops[0];
    const cnt = ops[1];
    const sz = inferSize(dst);
    maybeEmitSegOverride(state, dst);
    if (cnt.kind === "reg8" && cnt.reg === "CL") {
      emitByte(state, sz === 8 ? 0xd2 : 0xd3);
      emitModRM(state, sub[mnemonic], dst);
      return;
    }
    if (cnt.kind === "imm") {
      const n = evalExpr(cnt.expr, state, state.pass === 1).value;
      if (n === 1) {
        emitByte(state, sz === 8 ? 0xd0 : 0xd1);
        emitModRM(state, sub[mnemonic], dst);
        return;
      }
      for (let k = 0; k < n; k++) {
        emitByte(state, sz === 8 ? 0xd0 : 0xd1);
        emitModRM(state, sub[mnemonic], dst);
      }
      return;
    }
    throw new Error(`Line ${state.lineNo}: invalid shift count`);
  }

  if (mnemonic === "LEA" || mnemonic === "LDS" || mnemonic === "LES") {
    const opcodes: Record<string, number> = { LEA: 0x8d, LDS: 0xc5, LES: 0xc4 };
    const dst = ops[0];
    const src = ops[1];
    if (dst.kind !== "reg16" || src.kind !== "mem") {
      throw new Error(`Line ${state.lineNo}: ${mnemonic} requires reg16, [mem]`);
    }
    maybeEmitSegOverride(state, src);
    emitByte(state, opcodes[mnemonic]);
    emitModRM(state, dst.code, src);
    return;
  }

  if (mnemonic === "IN" || mnemonic === "OUT") {
    const isIn = mnemonic === "IN";
    const regOp = isIn ? ops[0] : ops[1];
    const portOp = isIn ? ops[1] : ops[0];
    const w = regOp.kind === "reg16" ? 1 : 0;
    if (portOp.kind === "reg16" && portOp.reg === "DX") {
      emitByte(state, (isIn ? 0xec : 0xee) | w);
      return;
    }
    if (portOp.kind === "imm") {
      emitByte(state, (isIn ? 0xe4 : 0xe6) | w);
      emitByte(state, evalExpr(portOp.expr, state, state.pass === 1).value);
      return;
    }
    throw new Error(`Line ${state.lineNo}: invalid ${mnemonic} operands`);
  }

  if (mnemonic === "XCHG") {
    const [a, b] = ops;
    if (a.kind === "reg16" && b.kind === "reg16") {
      if (a.reg === "AX") { emitByte(state, 0x90 + b.code); return; }
      if (b.reg === "AX") { emitByte(state, 0x90 + a.code); return; }
    }
    const sz = inferSize(a, b);
    maybeEmitSegOverride(state, a, b);
    emitByte(state, sz === 8 ? 0x86 : 0x87);
    if (a.kind === "reg8" || a.kind === "reg16") emitModRM(state, a.code, b);
    else if (b.kind === "reg8" || b.kind === "reg16") emitModRM(state, b.code, a);
    else throw new Error(`Line ${state.lineNo}: invalid XCHG operands`);
    return;
  }

  if (mnemonic === "TEST") {
    const [dst, src] = ops;
    const sz = inferSize(dst, src);
    maybeEmitSegOverride(state, dst, src);
    if (src.kind === "imm") {
      const val = evalExpr(src.expr, state, state.pass === 1).value;
      if ((dst.kind === "reg8" && dst.reg === "AL") || (dst.kind === "reg16" && dst.reg === "AX")) {
        emitByte(state, sz === 8 ? 0xa8 : 0xa9);
        if (sz === 8) emitByte(state, val); else emitWord(state, val);
        return;
      }
      emitByte(state, sz === 8 ? 0xf6 : 0xf7);
      emitModRM(state, 0, dst);
      if (sz === 8) emitByte(state, val); else emitWord(state, val);
      return;
    }
    emitByte(state, sz === 8 ? 0x84 : 0x85);
    if (src.kind === "reg8" || src.kind === "reg16") emitModRM(state, src.code, dst);
    else if (dst.kind === "reg8" || dst.kind === "reg16") emitModRM(state, dst.code, src);
    else throw new Error(`Line ${state.lineNo}: invalid TEST operands`);
    return;
  }

  if (mnemonic === "MOV") {
    const [dst, src] = ops;
    if (dst.kind === "seg") {
      maybeEmitSegOverride(state, src);
      emitByte(state, 0x8e);
      emitModRM(state, dst.code, src);
      return;
    }
    if (src.kind === "seg") {
      maybeEmitSegOverride(state, dst);
      emitByte(state, 0x8c);
      emitModRM(state, src.code, dst);
      return;
    }
    const sz = inferSize(dst, src);
    maybeEmitSegOverride(state, dst, src);
    if (src.kind === "imm") {
      const val = evalExpr(src.expr, state, state.pass === 1).value;
      if (dst.kind === "reg8") { emitByte(state, 0xb0 + dst.code); emitByte(state, val); return; }
      if (dst.kind === "reg16") { emitByte(state, 0xb8 + dst.code); emitWord(state, val); return; }
      emitByte(state, sz === 8 ? 0xc6 : 0xc7);
      emitModRM(state, 0, dst);
      if (sz === 8) emitByte(state, val); else emitWord(state, val);
      return;
    }
    if ((dst.kind === "reg8" && dst.reg === "AL") || (dst.kind === "reg16" && dst.reg === "AX")) {
      if (src.kind === "mem" && !src.base && !src.index) {
        emitByte(state, sz === 8 ? 0xa0 : 0xa1);
        emitWord(state, src.dispExpr ? evalExpr(src.dispExpr, state, state.pass === 1).value : 0);
        return;
      }
    }
    if ((src.kind === "reg8" && src.reg === "AL") || (src.kind === "reg16" && src.reg === "AX")) {
      if (dst.kind === "mem" && !dst.base && !dst.index) {
        emitByte(state, sz === 8 ? 0xa2 : 0xa3);
        emitWord(state, dst.dispExpr ? evalExpr(dst.dispExpr, state, state.pass === 1).value : 0);
        return;
      }
    }
    if (src.kind === "reg8" || src.kind === "reg16") {
      emitByte(state, sz === 8 ? 0x88 : 0x89);
      emitModRM(state, src.code, dst);
      return;
    }
    if (dst.kind === "reg8" || dst.kind === "reg16") {
      emitByte(state, sz === 8 ? 0x8a : 0x8b);
      emitModRM(state, dst.code, src);
      return;
    }
    throw new Error(`Line ${state.lineNo}: invalid MOV operands`);
  }

  if (mnemonic in ALU_OPS) {
    const alu = ALU_OPS[mnemonic];
    const [dst, src] = ops;
    const sz = inferSize(dst, src);
    maybeEmitSegOverride(state, dst, src);
    if (src.kind === "imm") {
      const val = evalExpr(src.expr, state, state.pass === 1).value;
      if ((dst.kind === "reg8" && dst.reg === "AL") || (dst.kind === "reg16" && dst.reg === "AX")) {
        emitByte(state, (alu << 3) | (sz === 8 ? 0x04 : 0x05));
        if (sz === 8) emitByte(state, val); else emitWord(state, val);
        return;
      }
      // Always use 80/81 (full imm8/imm16) so pass1 & pass2 sizes match for forward refs
      emitByte(state, sz === 8 ? 0x80 : 0x81);
      emitModRM(state, alu, dst);
      if (sz === 8) emitByte(state, val); else emitWord(state, val);
      return;
    }
    if (src.kind === "reg8" || src.kind === "reg16") {
      emitByte(state, (alu << 3) | (sz === 8 ? 0x00 : 0x01));
      emitModRM(state, src.code, dst);
      return;
    }
    if (dst.kind === "reg8" || dst.kind === "reg16") {
      emitByte(state, (alu << 3) | (sz === 8 ? 0x02 : 0x03));
      emitModRM(state, dst.code, src);
      return;
    }
    throw new Error(`Line ${state.lineNo}: invalid ${mnemonic} operands`);
  }

  throw new Error(`Line ${state.lineNo}: unsupported instruction '${mnemonic}'`);
}

export function assemble8086(source: string): Uint8Array {
  const lines = source.split(/\r?\n/);
  const symbols = new Map<string, number>();

  for (const pass of [1, 2] as const) {
    const state: AsmState = {
      org: 0,
      pc: 0,
      pass,
      symbols,
      lastGlobal: "",
      out: [],
      lineNo: 0
    };

    for (let idx = 0; idx < lines.length; idx++) {
      state.lineNo = idx + 1;
      let line = stripComment(lines[idx]).trim();
      if (!line) continue;

      // EQU directive
      const equMatch = line.match(/^([A-Za-z_.][A-Za-z0-9_.]*)\s+EQU\s+(.+)$/i);
      if (equMatch) {
        const name = resolveLabelName(equMatch[1], state.lastGlobal);
        const val = evalExpr(equMatch[2], state, pass === 1).value;
        symbols.set(name, val);
        continue;
      }

      // Label prefix
      const lblMatch = line.match(/^([A-Za-z_.][A-Za-z0-9_.]*):\s*(.*)$/);
      if (lblMatch) {
        const rawName = lblMatch[1];
        if (!rawName.startsWith(".")) state.lastGlobal = rawName;
        const fullName = resolveLabelName(rawName, state.lastGlobal);
        symbols.set(fullName, state.org + state.pc);
        line = lblMatch[2].trim();
        if (!line) continue;
      }

      // Directives
      const firstSpace = line.search(/\s/);
      const head = (firstSpace === -1 ? line : line.slice(0, firstSpace)).toUpperCase();
      const rest = firstSpace === -1 ? "" : line.slice(firstSpace).trim();

      if (head === "BITS" || head === "CPU") continue;
      if (head === "ORG") {
        state.org = evalExpr(rest, state, pass === 1).value;
        continue;
      }
      if (head === "DB") {
        emitDataItems(state, rest, 1);
        continue;
      }
      if (head === "DW") {
        emitDataItems(state, rest, 2);
        continue;
      }
      if (head === "TIMES") {
        const tMatch = rest.match(/^(.+?)\s+(DB|DW)\s+(.+)$/i);
        if (!tMatch) throw new Error(`Line ${state.lineNo}: invalid TIMES syntax`);
        const count = evalExpr(tMatch[1], state, pass === 1).value;
        const width = tMatch[2].toUpperCase() === "DB" ? 1 : 2;
        if (count < 0) throw new Error(`Line ${state.lineNo}: negative TIMES count (${count})`);
        for (let c = 0; c < count; c++) emitDataItems(state, tMatch[3], width);
        continue;
      }

      // Optional prefix (REP / REPE / REPZ / REPNE / REPNZ / LOCK)
      let mnemonic = head;
      let opStr = rest;
      if (["REP", "REPE", "REPZ", "REPNE", "REPNZ", "LOCK"].includes(head)) {
        if (head === "LOCK") emitByte(state, 0xf0);
        else if (head === "REPNE" || head === "REPNZ") emitByte(state, 0xf2);
        else emitByte(state, 0xf3);

        const sp2 = opStr.search(/\s/);
        mnemonic = (sp2 === -1 ? opStr : opStr.slice(0, sp2)).toUpperCase();
        opStr = sp2 === -1 ? "" : opStr.slice(sp2).trim();
      }

      const ops = opStr ? splitOperands(opStr).map((o) => parseOperand(o, state)) : [];
      assembleInstruction(mnemonic, ops, state);
    }

    if (pass === 2) {
      return new Uint8Array(state.out);
    }
  }
  return new Uint8Array(0);
}

// CLI entrypoint
if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(import.meta.filename)) {
  const args = process.argv.slice(2);
  let inputPath = "";
  let outputPath = "";
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "-o" && i + 1 < args.length) outputPath = args[++i];
    else if (!args[i].startsWith("-")) inputPath = args[i];
  }
  if (!inputPath || !outputPath) {
    console.error("Usage: tsx toolchain/asm8086.ts <input.asm> -o <output.bin>");
    process.exit(1);
  }
  const src = fs.readFileSync(inputPath, "utf8");
  const bin = assemble8086(src);
  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  fs.writeFileSync(outputPath, bin);
  console.log(`[asm8086] ${inputPath} -> ${outputPath} (${bin.length} bytes)`);
}
