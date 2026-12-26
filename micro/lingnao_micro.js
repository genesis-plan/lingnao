#!/usr/bin/env node
'use strict';

/**
 * 灵脑小模型 · LingNao Micro-Model 1 (LNM-1)
 * ------------------------------------------------------------
 * 一个独立的、确定性的、带守卫的状态转移小模型，专门给智能体调用。
 *
 * 数学对象：
 *   M = (C, S, U, A, Args, Guards, DenyWhen, AskWhen, Updates, Inv)
 *   单步函数 F_M(s, u, a, x) -> (verdict, s', code, receipt)
 *   verdict ∈ { ALLOW, ASK, DENY }；s' 只在 ALLOW 时变化。
 *
 * 设计原则：
 *   - 一个模型文件 + 一个单文件引擎，零第三方依赖，不联网，不调用大模型；
 *   - 状态与控制流全部显式：有限枚举/布尔/字符串 + 精确有理数寄存器；
 *   - 表达式是纯函数（无时钟、无随机、无循环、无 I/O）；越界/求值错误一律 DENY；
 *   - 每个 ALLOW 后的状态都强制满足不变量 Inv（运行期入不变量 + 失败回滚）；
 *   - 同一模型 + 同一请求 ⇒ 完全相同的判定、下一状态与回执哈希。
 *
 * 入口：
 *   step     单步执行（CLI / 库）
 *   mcp      MCP stdio server，暴露单个工具 lingnao_step
 *   serve    HTTP server：POST /step、GET /health
 *   --selftest
 *
 * 用法：
 *   node lingnao_micro.js step --model models/refund.json --request-file examples/verify.json
 *   node lingnao_micro.js mcp --model models/refund.json
 *   node lingnao_micro.js serve --model models/refund.json --port 4390
 *   node lingnao_micro.js --selftest
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const http = require('http');
const readline = require('readline');
const { Rat } = require('./lib/exact.js');

const VERSION = '1.0.0';
const ALGO = 'lingnao-micro-model-1';
const PRODUCT = '灵脑小模型 · Agent 确定性状态转移模型';

const MODEL_KEYS = ['name', 'version', 'description', 'constants', 'state', 'invariants', 'actions'];
const ACTION_KEYS = ['description', 'args', 'guards', 'denyWhen', 'askWhen', 'updates'];
const STATE_VAR_KEYS = ['type', 'values', 'min', 'max', 'maxLength', 'pattern'];
const ARG_SPEC_KEYS = ['required', 'type', 'min', 'max', 'gt', 'lt', 'enum', 'notIn', 'pattern', 'minLength', 'maxLength'];
const STATE_TYPES = ['enum', 'boolean', 'number', 'string'];
const ARG_TYPES = ['number', 'integer', 'string', 'boolean'];
const COMPARISON_OPS = ['==', '!=', '<', '<=', '>', '>='];
const LOGICAL_FUNCS = { abs: 1, min: 2, max: 2 };

// ───────────────────────── 基础工具 ─────────────────────────

function stableStringify(v) {
  if (Array.isArray(v)) return '[' + v.map(stableStringify).join(',') + ']';
  if (v && typeof v === 'object') {
    return '{' + Object.keys(v).sort().map(function (k) {
      return JSON.stringify(k) + ':' + stableStringify(v[k]);
    }).join(',') + '}';
  }
  if (v === undefined) return 'null';
  return JSON.stringify(v);
}

function sha256(s) {
  return crypto.createHash('sha256').update(String(s), 'utf8').digest('hex');
}

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function sameValue(a, b) {
  if (a === b) return true;
  return stableStringify(a) === stableStringify(b);
}

function brief(v) {
  if (v === undefined) return undefined;
  if (v === null || typeof v === 'number' || typeof v === 'boolean') return v;
  if (typeof v === 'string') return v.length > 80 ? v.slice(0, 80) + '…' : v;
  try {
    const s = JSON.stringify(v);
    return s.length > 80 ? s.slice(0, 80) + '…' : s;
  } catch (e) { return String(v); }
}

// 精确有理数 → 可读的规范字符串：能有限小数就写十进制，否则写 n/d
function ratToCanonical(r) {
  r = Rat.of(r);
  let d = r.d;
  let twos = 0;
  let fives = 0;
  while (d % 2n === 0n) { d /= 2n; twos++; }
  while (d % 5n === 0n) { d /= 5n; fives++; }
  if (d !== 1n) return r.toString();
  const scale = Math.max(twos, fives);
  const neg = r.n < 0n;
  const absn = neg ? -r.n : r.n;
  let scaled = absn * (10n ** BigInt(scale));
  scaled = scaled / r.d;
  let s = scaled.toString();
  if (scale > 0) {
    while (s.length <= scale) s = '0' + s;
    const ip = s.slice(0, -scale);
    const fp = s.slice(-scale).replace(/0+$/, '');
    s = fp ? ip + '.' + fp : ip;
  }
  if (s === '0') return '0';
  return (neg ? '-' : '') + s;
}

function typeName(v) {
  if (v === null) return 'null';
  if (Array.isArray(v)) return 'array';
  if (v instanceof Rat) return 'number';
  return typeof v;
}

// ───────────────────────── 表达式：tokenizer + parser ─────────────────────────

function tokenize(src) {
  const tokens = [];
  let i = 0;
  const s = String(src);
  while (i < s.length) {
    const ch = s[i];
    if (/\s/.test(ch)) { i++; continue; }
    if (ch === "'" || ch === '"') {
      const q = ch;
      i++;
      let out = '';
      let closed = false;
      while (i < s.length) {
        const c = s[i];
        if (c === '\\') {
          if (i + 1 >= s.length) throw new Error('字符串转义不完整');
          const e = s[i + 1];
          if (e === 'n') out += '\n';
          else if (e === 't') out += '\t';
          else out += e;
          i += 2;
          continue;
        }
        if (c === q) { closed = true; i++; break; }
        out += c; i++;
      }
      if (!closed) throw new Error('字符串缺少结束引号');
      tokens.push({ type: 'string', value: out });
      continue;
    }
    if (/[0-9]/.test(ch)) {
      const m = /^\d+(?:\.\d+)?/.exec(s.slice(i));
      tokens.push({ type: 'number', value: m[0] });
      i += m[0].length;
      continue;
    }
    if (/[A-Za-z_]/.test(ch)) {
      const m = /^[A-Za-z_][A-Za-z0-9_]*/.exec(s.slice(i));
      tokens.push({ type: 'ident', value: m[0] });
      i += m[0].length;
      continue;
    }
    const two = s.slice(i, i + 2);
    if (['==', '!=', '<=', '>='].indexOf(two) >= 0) {
      tokens.push({ type: 'op', value: two });
      i += 2;
      continue;
    }
    if ('+-*/().,<>'.indexOf(ch) >= 0) {
      tokens.push({ type: 'op', value: ch });
      i++;
      continue;
    }
    throw new Error('不支持的字符：' + JSON.stringify(ch));
  }
  tokens.push({ type: 'eof', value: '' });
  return tokens;
}

function parseExpression(src) {
  const tokens = tokenize(src);
  let pos = 0;
  function peek() { return tokens[pos]; }
  function take() { return tokens[pos++]; }
  function isOp(v) { return peek().type === 'op' && peek().value === v; }
  function isKw(v) { return peek().type === 'ident' && peek().value === v; }
  function expectOp(v) {
    if (!isOp(v)) throw new Error('期望「' + v + '」，实际是「' + peek().value + '」');
    pos++;
  }
  function expectIdent() {
    if (peek().type !== 'ident') throw new Error('期望标识符，实际是「' + peek().value + '」');
    return take().value;
  }

  function parseOr() {
    let node = parseAnd();
    while (isKw('or')) { take(); node = { t: 'binary', op: 'or', a: node, b: parseAnd() }; }
    return node;
  }
  function parseAnd() {
    let node = parseNot();
    while (isKw('and')) { take(); node = { t: 'binary', op: 'and', a: node, b: parseNot() }; }
    return node;
  }
  function parseNot() {
    if (isKw('not')) { take(); return { t: 'unary', op: 'not', a: parseNot() }; }
    return parseComparison();
  }
  function parseComparison() {
    const left = parseAdd();
    if (peek().type === 'op' && COMPARISON_OPS.indexOf(peek().value) >= 0) {
      const op = take().value;
      const right = parseAdd();
      if (peek().type === 'op' && COMPARISON_OPS.indexOf(peek().value) >= 0) {
        throw new Error('不支持链式比较，请用 and 拆开');
      }
      return { t: 'binary', op: op, a: left, b: right };
    }
    return left;
  }
  function parseAdd() {
    let node = parseMul();
    while (isOp('+') || isOp('-')) {
      const op = take().value;
      node = { t: 'binary', op: op, a: node, b: parseMul() };
    }
    return node;
  }
  function parseMul() {
    let node = parseUnaryMinus();
    while (isOp('*') || isOp('/')) {
      const op = take().value;
      node = { t: 'binary', op: op, a: node, b: parseUnaryMinus() };
    }
    return node;
  }
  function parseUnaryMinus() {
    if (isOp('-')) { take(); return { t: 'unary', op: '-', a: parseUnaryMinus() }; }
    return parsePrimary();
  }
  function parsePrimary() {
    const tok = peek();
    if (tok.type === 'number') {
      take();
      return { t: 'num', v: Rat.of(tok.value) };
    }
    if (tok.type === 'string') {
      take();
      return { t: 'str', v: tok.value };
    }
    if (tok.type === 'op' && tok.value === '(') {
      take();
      const node = parseOr();
      expectOp(')');
      return node;
    }
    if (tok.type === 'ident') {
      const name = take().value;
      if (name === 'true' || name === 'false') return { t: 'bool', v: name === 'true' };
      if (isOp('(')) {
        take();
        const args = [];
        if (!isOp(')')) {
          args.push(parseOr());
          while (isOp(',')) { take(); args.push(parseOr()); }
        }
        expectOp(')');
        if (!Object.prototype.hasOwnProperty.call(LOGICAL_FUNCS, name)) throw new Error('不支持的函数：' + name);
        if (args.length !== LOGICAL_FUNCS[name]) throw new Error('函数 ' + name + ' 需要 ' + LOGICAL_FUNCS[name] + ' 个参数');
        return { t: 'call', fn: name, args: args };
      }
      if (['state', 'arg', 'actor', 'const'].indexOf(name) < 0) {
        throw new Error('未知标识符：' + name + '（可用 state / arg / actor / const）');
      }
      const parts = [];
      while (isOp('.')) {
        take();
        parts.push(expectIdent());
      }
      if (!parts.length) throw new Error('字段路径缺少字段名：' + name);
      return { t: 'path', root: name, parts: parts };
    }
    throw new Error('意外结束或非法符号：' + tok.value);
  }

  const ast = parseOr();
  if (pos !== tokens.length - 1) throw new Error('表达式末尾有多余内容：' + tokens[pos].value);
  return ast;
}

function validateAst(node, allowed) {
  if (node.t === 'call') {
    if (!allowed.calls) throw new Error('该位置不能调用函数');
    node.args.forEach(function (a) { validateAst(a, allowed); });
    return;
  }
  if (node.t === 'unary') { validateAst(node.a, allowed); return; }
  if (node.t === 'binary') { validateAst(node.a, allowed); validateAst(node.b, allowed); return; }
  if (node.t === 'path') {
    const set = allowed[node.root];
    if (!set) throw new Error('该位置不能引用 ' + node.root + (node.root === 'arg' || node.root === 'actor' ? '' : '.*'));
    if (node.parts.length !== 1) {
      throw new Error('字段路径不支持多层嵌套：' + node.root + '.' + node.parts.join('.'));
    }
    if (!set.has(node.parts[0])) throw new Error('字段不存在：' + node.root + '.' + node.parts[0]);
  }
}

function compileExpr(src, ctx, where) {
  if (typeof src !== 'string' || !src.trim()) throw new Error(where + ' 必须是非空表达式字符串');
  let ast;
  try {
    ast = parseExpression(src);
    validateAst(ast, {
      state: ctx.state, const: ctx.const,
      actor: ctx.actor || null, arg: ctx.arg || null,
      calls: !!ctx.calls,
    });
  } catch (e) {
    throw new Error(where + ' 表达式错误：' + e.message);
  }
  return { src: src, ast: ast };
}

class EvalError extends Error {}

function evalAst(node, ctx) {
  switch (node.t) {
    case 'num': return node.v;
    case 'str': return node.v;
    case 'bool': return node.v;
    case 'path': {
      const root = ctx[node.root];
      if (!isPlainObject(root)) throw new EvalError('上下文缺少 ' + node.root);
      const key = node.parts[0];
      if (!Object.prototype.hasOwnProperty.call(root, key)) {
        throw new EvalError('字段不存在：' + node.root + '.' + key);
      }
      return root[key];
    }
    case 'unary': {
      const a = evalAst(node.a, ctx);
      if (node.op === 'not') {
        if (typeof a !== 'boolean') throw new EvalError('not 需要布尔值，实际是 ' + typeName(a));
        return !a;
      }
      if (node.op === '-') {
        if (!(a instanceof Rat)) throw new EvalError('一元负号需要数字，实际是 ' + typeName(a));
        return a.neg();
      }
      throw new EvalError('未知一元运算符：' + node.op);
    }
    case 'binary': {
      if (node.op === 'and' || node.op === 'or') {
        const a = evalAst(node.a, ctx);
        if (typeof a !== 'boolean') throw new EvalError(node.op + ' 左侧需要布尔值');
        if (node.op === 'and' && !a) return false;
        if (node.op === 'or' && a) return true;
        const b = evalAst(node.b, ctx);
        if (typeof b !== 'boolean') throw new EvalError(node.op + ' 右侧需要布尔值');
        return b;
      }
      const a = evalAst(node.a, ctx);
      const b = evalAst(node.b, ctx);
      if (node.op === '==') {
        if (a instanceof Rat && b instanceof Rat) return a.eq(b);
        if (typeName(a) !== typeName(b)) return false;
        return a === b;
      }
      if (node.op === '!=') {
        if (a instanceof Rat && b instanceof Rat) return !a.eq(b);
        if (typeName(a) !== typeName(b)) return true;
        return a !== b;
      }
      if (node.op === '<' || node.op === '<=' || node.op === '>' || node.op === '>=') {
        if (!(a instanceof Rat) || !(b instanceof Rat)) {
          throw new EvalError('比较运算 ' + node.op + ' 需要两个数字');
        }
        if (node.op === '<') return a.lt(b);
        if (node.op === '<=') return a.le(b);
        if (node.op === '>') return a.gt(b);
        return a.ge(b);
      }
      if (!(a instanceof Rat) || !(b instanceof Rat)) {
        throw new EvalError('算术运算 ' + node.op + ' 需要两个数字');
      }
      if (node.op === '+') return a.add(b);
      if (node.op === '-') return a.sub(b);
      if (node.op === '*') return a.mul(b);
      if (node.op === '/') {
        if (b.isZero()) throw new EvalError('除以零');
        return a.div(b);
      }
      throw new EvalError('未知二元运算符：' + node.op);
    }
    case 'call': {
      const vals = node.args.map(function (a) { return evalAst(a, ctx); });
      if (vals.some(function (v) { return !(v instanceof Rat); })) throw new EvalError(node.fn + ' 只接受数字参数');
      if (node.fn === 'abs') return vals[0].abs();
      if (node.fn === 'min') return Rat.min(vals[0], vals[1]);
      if (node.fn === 'max') return Rat.max(vals[0], vals[1]);
      throw new EvalError('未知函数：' + node.fn);
    }
    default:
      throw new EvalError('未知表达式节点');
  }
}

function evalCondition(compiled, ctx) {
  try {
    const v = evalAst(compiled.ast, ctx);
    if (typeof v !== 'boolean') return { ok: false, value: null, error: '表达式结果不是布尔值（实际 ' + typeName(v) + '）' };
    return { ok: true, value: v, error: null };
  } catch (e) {
    if (e instanceof EvalError) return { ok: false, value: null, error: e.message };
    throw e;
  }
}

function evalValue(compiled, ctx) {
  try { return { ok: true, value: evalAst(compiled.ast, ctx), error: null }; }
  catch (e) {
    if (e instanceof EvalError) return { ok: false, value: null, error: e.message };
    throw e;
  }
}

// ───────────────────────── 模型编译 ─────────────────────────

function compileConstants(raw) {
  const out = {};
  if (raw === undefined) return out;
  if (!isPlainObject(raw)) throw new Error('constants 必须是 JSON 对象');
  for (const k of Object.keys(raw).sort()) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) throw new Error('常数名不合法：' + k);
    const v = raw[k];
    if (typeof v === 'number') {
      if (!Number.isFinite(v)) throw new Error('常数 ' + k + ' 必须是有限数字');
      out[k] = Rat.of(String(v));
    } else if (typeof v === 'string' || typeof v === 'boolean') out[k] = v;
    else throw new Error('常数 ' + k + ' 只能是数字、字符串或布尔值');
  }
  return out;
}

function compileStateVar(name, def) {
  if (!isPlainObject(def)) throw new Error('状态字段「' + name + '」的定义必须是 JSON 对象');
  for (const k of Object.keys(def)) {
    if (STATE_VAR_KEYS.indexOf(k) < 0) throw new Error('状态字段「' + name + '」含不支持的约束「' + k + '」');
  }
  if (STATE_TYPES.indexOf(def.type) < 0) throw new Error('状态字段「' + name + '」的 type 不支持：' + def.type);
  if (def.type === 'enum') {
    if (!Array.isArray(def.values) || !def.values.length || def.values.some(function (x) { return typeof x !== 'string' || !x; })) {
      throw new Error('状态字段「' + name + '」的 enum 需要非空字符串数组 values');
    }
    const uniq = Array.from(new Set(def.values));
    if (uniq.length !== def.values.length) throw new Error('状态字段「' + name + '」的 values 有重复值');
    return { type: 'enum', values: def.values.slice() };
  }
  if (def.type === 'boolean') return { type: 'boolean' };
  if (def.type === 'number') {
    const out = { type: 'number' };
    for (const k of ['min', 'max']) {
      if (def[k] === undefined) continue;
      if (typeof def[k] !== 'number' || !Number.isFinite(def[k])) throw new Error('状态字段「' + name + '」的 ' + k + ' 必须是有限数字');
      out[k] = Rat.of(String(def[k]));
    }
    if (out.min && out.max && out.min.gt(out.max)) throw new Error('状态字段「' + name + '」的 min 不能大于 max');
    return out;
  }
  const out = { type: 'string' };
  if (def.maxLength !== undefined) {
    if (!Number.isInteger(def.maxLength) || def.maxLength < 0) throw new Error('状态字段「' + name + '」的 maxLength 必须是非负整数');
    out.maxLength = def.maxLength;
  }
  if (def.pattern !== undefined) {
    if (typeof def.pattern !== 'string') throw new Error('状态字段「' + name + '」的 pattern 必须是字符串');
    try { out.pattern = { source: def.pattern, re: new RegExp(def.pattern) }; }
    catch (e) { throw new Error('状态字段「' + name + '」的 pattern 不是合法正则：' + e.message); }
  }
  return out;
}

function normalizeStateValue(def, raw, field) {
  const reasons = [];
  if (def.type === 'enum') {
    if (typeof raw !== 'string' || def.values.indexOf(raw) < 0) {
      reasons.push({ path: 'state.' + field, reason: '不在允许值内（' + def.values.join(' / ') + '）', actual: brief(raw) });
      return { value: null, reasons: reasons };
    }
    return { value: raw, reasons: [] };
  }
  if (def.type === 'boolean') {
    if (typeof raw !== 'boolean') {
      reasons.push({ path: 'state.' + field, reason: '应为 boolean（实际：' + typeName(raw) + '）', actual: brief(raw) });
      return { value: null, reasons: reasons };
    }
    return { value: raw, reasons: [] };
  }
  if (def.type === 'number') {
    let r;
    if (typeof raw === 'number') {
      if (!Number.isFinite(raw)) {
        reasons.push({ path: 'state.' + field, reason: '应为有限数字', actual: brief(raw) });
        return { value: null, reasons: reasons };
      }
      r = Rat.of(String(raw));
    } else if (typeof raw === 'string') {
      try { r = Rat.of(raw); }
      catch (e) {
        reasons.push({ path: 'state.' + field, reason: '不是合法数字：' + raw, actual: brief(raw) });
        return { value: null, reasons: reasons };
      }
    } else {
      reasons.push({ path: 'state.' + field, reason: '应为数字或十进制字符串（实际：' + typeName(raw) + '）', actual: brief(raw) });
      return { value: null, reasons: reasons };
    }
    if (def.min && r.lt(def.min)) reasons.push({ path: 'state.' + field, reason: '小于下限 ' + ratToCanonical(def.min), actual: brief(raw) });
    if (def.max && r.gt(def.max)) reasons.push({ path: 'state.' + field, reason: '大于上限 ' + ratToCanonical(def.max), actual: brief(raw) });
    return { value: reasons.length ? null : r, reasons: reasons };
  }
  // string
  if (typeof raw !== 'string') {
    reasons.push({ path: 'state.' + field, reason: '应为 string（实际：' + typeName(raw) + '）', actual: brief(raw) });
    return { value: null, reasons: reasons };
  }
  if (def.maxLength !== undefined && raw.length > def.maxLength) {
    reasons.push({ path: 'state.' + field, reason: '长度 ' + raw.length + ' 超过上限 ' + def.maxLength, actual: brief(raw) });
  }
  if (def.pattern && !def.pattern.re.test(raw)) {
    reasons.push({ path: 'state.' + field, reason: '不匹配正则 ' + def.pattern.source, actual: brief(raw) });
  }
  return { value: reasons.length ? null : raw, reasons: reasons };
}

function normalizeStateWithSchema(schema, raw) {
  const keys = Object.keys(schema);
  const violations = [];
  if (!isPlainObject(raw)) {
    return { ok: false, value: null, violations: [{ path: '(state)', reason: 'state 必须是 JSON 对象', actual: brief(raw) }] };
  }
  const out = {};
  for (const k of keys) {
    if (!Object.prototype.hasOwnProperty.call(raw, k)) {
      violations.push({ path: 'state.' + k, reason: '缺少状态字段' });
      continue;
    }
    const r = normalizeStateValue(schema[k], raw[k], k);
    for (const v of r.reasons) violations.push(v);
    if (!r.reasons.length) out[k] = r.value;
  }
  const extra = Object.keys(raw).filter(function (k) { return keys.indexOf(k) < 0; }).sort();
  for (const k of extra) violations.push({ path: 'state.' + k, reason: '未知状态字段（状态机状态空间必须封闭）' });
  if (violations.length) return { ok: false, value: null, violations: violations };
  return { ok: true, value: out, violations: [] };
}

function serializeStateWithSchema(schema, normState) {
  const out = {};
  for (const k of Object.keys(schema)) {
    const def = schema[k];
    const v = normState[k];
    out[k] = def.type === 'number' ? ratToCanonical(v) : v;
  }
  return out;
}

function validateNormalizedState(schema, candidate) {
  const violations = [];
  const out = {};
  for (const k of Object.keys(schema)) {
    const def = schema[k];
    const v = candidate[k];
    if (def.type === 'enum') {
      if (typeof v !== 'string' || def.values.indexOf(v) < 0) {
        violations.push({ path: 'state.' + k, reason: '不在允许值内（' + def.values.join(' / ') + '）', actual: brief(v) });
      } else out[k] = v;
    } else if (def.type === 'boolean') {
      if (typeof v !== 'boolean') violations.push({ path: 'state.' + k, reason: '应为 boolean（实际：' + typeName(v) + '）', actual: brief(v) });
      else out[k] = v;
    } else if (def.type === 'number') {
      if (!(v instanceof Rat)) {
        violations.push({ path: 'state.' + k, reason: '更新值必须是数字（实际：' + typeName(v) + '）', actual: brief(v) });
        continue;
      }
      if (def.min && v.lt(def.min)) violations.push({ path: 'state.' + k, reason: '小于下限 ' + ratToCanonical(def.min), actual: brief(v) });
      if (def.max && v.gt(def.max)) violations.push({ path: 'state.' + k, reason: '大于上限 ' + ratToCanonical(def.max), actual: brief(v) });
      if (!violations.some(function (x) { return x.path === 'state.' + k; })) out[k] = v;
    } else {
      if (typeof v !== 'string') {
        violations.push({ path: 'state.' + k, reason: '应为 string（实际：' + typeName(v) + '）', actual: brief(v) });
        continue;
      }
      if (def.maxLength !== undefined && v.length > def.maxLength) violations.push({ path: 'state.' + k, reason: '长度 ' + v.length + ' 超过上限 ' + def.maxLength, actual: brief(v) });
      if (def.pattern && !def.pattern.re.test(v)) violations.push({ path: 'state.' + k, reason: '不匹配正则 ' + def.pattern.source, actual: brief(v) });
      if (!violations.some(function (x) { return x.path === 'state.' + k; })) out[k] = v;
    }
  }
  if (violations.length) return { ok: false, value: null, violations: violations };
  return { ok: true, value: out, violations: [] };
}

function compileArgSpec(name, spec) {
  if (!isPlainObject(spec)) throw new Error('参数「' + name + '」的约束必须是 JSON 对象');
  for (const k of Object.keys(spec)) {
    if (ARG_SPEC_KEYS.indexOf(k) < 0) throw new Error('参数「' + name + '」含不支持的约束「' + k + '」');
  }
  const out = { required: spec.required !== undefined ? !!spec.required : true };
  if (spec.type !== undefined) {
    if (ARG_TYPES.indexOf(spec.type) < 0) throw new Error('参数「' + name + '」的 type 不支持：' + spec.type);
    out.type = spec.type;
  }
  for (const k of ['min', 'max', 'gt', 'lt']) {
    if (spec[k] === undefined) continue;
    if (typeof spec[k] !== 'number' || !Number.isFinite(spec[k])) throw new Error('参数「' + name + '」的 ' + k + ' 必须是有限数字');
    out[k] = Rat.of(String(spec[k]));
  }
  if (out.min && out.max && out.min.gt(out.max)) throw new Error('参数「' + name + '」的 min 不能大于 max');
  if (out.gt && out.lt && out.gt.ge(out.lt)) throw new Error('参数「' + name + '」的 gt 必须小于 lt');
  if (spec.enum !== undefined) {
    if (!Array.isArray(spec.enum) || !spec.enum.length) throw new Error('参数「' + name + '」的 enum 必须是非空数组');
    out.enum = spec.enum;
  }
  if (spec.notIn !== undefined) {
    if (!Array.isArray(spec.notIn) || !spec.notIn.length) throw new Error('参数「' + name + '」的 notIn 必须是非空数组');
    out.notIn = spec.notIn;
  }
  if (spec.pattern !== undefined) {
    if (typeof spec.pattern !== 'string') throw new Error('参数「' + name + '」的 pattern 必须是字符串');
    try { out.pattern = { source: spec.pattern, re: new RegExp(spec.pattern) }; }
    catch (e) { throw new Error('参数「' + name + '」的 pattern 不是合法正则：' + e.message); }
  }
  for (const k of ['minLength', 'maxLength']) {
    if (spec[k] === undefined) continue;
    if (!Number.isInteger(spec[k]) || spec[k] < 0) throw new Error('参数「' + name + '」的 ' + k + ' 必须是非负整数');
    out[k] = spec[k];
  }
  return out;
}

function enumMatches(value, list) {
  if (value instanceof Rat) {
    return list.some(function (x) {
      if (typeof x !== 'number' && typeof x !== 'string') return false;
      try { return Rat.of(String(x)).eq(value); } catch (e) { return false; }
    });
  }
  return list.some(function (x) { return sameValue(x, value); });
}

function normalizeArgValue(spec, raw, pathName) {
  const reasons = [];
  if (spec.type === undefined) {
    // 未写 type 时按 JSON 原始值比较 enum/notIn
    if (spec.enum && !enumMatches(raw, spec.enum)) reasons.push({ path: pathName, reason: '不在允许值内' });
    if (spec.notIn && enumMatches(raw, spec.notIn)) reasons.push({ path: pathName, reason: '命中禁止值' });
    return { value: raw, reasons: reasons };
  }
  if (spec.type === 'number' || spec.type === 'integer') {
    let r;
    if (typeof raw === 'number') {
      if (!Number.isFinite(raw)) return { value: null, reasons: [{ path: pathName, reason: '应为有限数字', actual: brief(raw) }] };
      r = Rat.of(String(raw));
    } else if (typeof raw === 'string' && raw.trim()) {
      try { r = Rat.of(raw); }
      catch (e) { return { value: null, reasons: [{ path: pathName, reason: '不是合法数字：' + raw, actual: brief(raw) }] }; }
    } else {
      return { value: null, reasons: [{ path: pathName, reason: '应为 ' + spec.type + '（实际：' + typeName(raw) + '）', actual: brief(raw) }] };
    }
    if (spec.type === 'integer' && r.d !== 1n) reasons.push({ path: pathName, reason: '应为整数', actual: brief(raw) });
    if (spec.min && r.lt(spec.min)) reasons.push({ path: pathName, reason: '小于下限 ' + ratToCanonical(spec.min), actual: brief(raw) });
    if (spec.max && r.gt(spec.max)) reasons.push({ path: pathName, reason: '大于上限 ' + ratToCanonical(spec.max), actual: brief(raw) });
    if (spec.gt && !r.gt(spec.gt)) reasons.push({ path: pathName, reason: '必须大于 ' + ratToCanonical(spec.gt), actual: brief(raw) });
    if (spec.lt && !r.lt(spec.lt)) reasons.push({ path: pathName, reason: '必须小于 ' + ratToCanonical(spec.lt), actual: brief(raw) });
    if (spec.enum && !enumMatches(r, spec.enum)) reasons.push({ path: pathName, reason: '不在允许值内', actual: brief(raw) });
    if (spec.notIn && enumMatches(r, spec.notIn)) reasons.push({ path: pathName, reason: '命中禁止值', actual: brief(raw) });
    return { value: reasons.length ? null : r, reasons: reasons };
  }
  if (spec.type === 'string') {
    if (typeof raw !== 'string') return { value: null, reasons: [{ path: pathName, reason: '应为 string（实际：' + typeName(raw) + '）', actual: brief(raw) }] };
    if (spec.minLength !== undefined && raw.length < spec.minLength) reasons.push({ path: pathName, reason: '长度 ' + raw.length + ' 小于下限 ' + spec.minLength, actual: brief(raw) });
    if (spec.maxLength !== undefined && raw.length > spec.maxLength) reasons.push({ path: pathName, reason: '长度 ' + raw.length + ' 超过上限 ' + spec.maxLength, actual: brief(raw) });
    if (spec.pattern && !spec.pattern.re.test(raw)) reasons.push({ path: pathName, reason: '不匹配正则 ' + spec.pattern.source, actual: brief(raw) });
    if (spec.enum && !enumMatches(raw, spec.enum)) reasons.push({ path: pathName, reason: '不在允许值内', actual: brief(raw) });
    if (spec.notIn && enumMatches(raw, spec.notIn)) reasons.push({ path: pathName, reason: '命中禁止值', actual: brief(raw) });
    return { value: reasons.length ? null : raw, reasons: reasons };
  }
  // boolean
  if (typeof raw !== 'boolean') return { value: null, reasons: [{ path: pathName, reason: '应为 boolean（实际：' + typeName(raw) + '）', actual: brief(raw) }] };
  if (spec.enum && !enumMatches(raw, spec.enum)) reasons.push({ path: pathName, reason: '不在允许值内', actual: brief(raw) });
  if (spec.notIn && enumMatches(raw, spec.notIn)) reasons.push({ path: pathName, reason: '命中禁止值', actual: brief(raw) });
  return { value: reasons.length ? null : raw, reasons: reasons };
}

function normalizeArgs(action, rawArgs) {
  const argSchema = action.argsSchema;
  const argNames = Object.keys(argSchema);
  const violations = [];
  if (rawArgs === undefined) rawArgs = {};
  if (!isPlainObject(rawArgs)) {
    return { ok: false, value: null, violations: [{ path: '(args)', reason: 'args 必须是 JSON 对象', actual: brief(rawArgs) }] };
  }
  const out = {};
  for (const name of argNames) {
    const spec = argSchema[name];
    if (!Object.prototype.hasOwnProperty.call(rawArgs, name)) {
      if (spec.required) violations.push({ path: 'arg.' + name, reason: '缺少必填参数' });
      continue;
    }
    const r = normalizeArgValue(spec, rawArgs[name], 'arg.' + name);
    for (const v of r.reasons) violations.push(v);
    if (!r.reasons.length) out[name] = r.value;
  }
  const extra = Object.keys(rawArgs).filter(function (k) { return argNames.indexOf(k) < 0; }).sort();
  for (const k of extra) violations.push({ path: 'arg.' + k, reason: '未知参数（模型动作参数必须封闭）' });
  if (violations.length) return { ok: false, value: null, violations: violations };
  return { ok: true, value: out, violations: [] };
}

function serializeArgs(action, normArgs) {
  const out = {};
  for (const name of Object.keys(action.argsSchema)) {
    if (!Object.prototype.hasOwnProperty.call(normArgs, name)) continue;
    const spec = action.argsSchema[name];
    const v = normArgs[name];
    out[name] = (spec.type === 'number' || spec.type === 'integer') ? ratToCanonical(v) : v;
  }
  return out;
}

function compileModel(raw) {
  if (!isPlainObject(raw)) throw new Error('model 必须是 JSON 对象');
  for (const k of Object.keys(raw)) {
    if (MODEL_KEYS.indexOf(k) < 0) throw new Error('model 含不支持的顶层字段「' + k + '」');
  }
  if (typeof raw.name !== 'string' || !raw.name.trim()) throw new Error('model.name 必须是非空字符串');
  if (raw.version !== undefined && typeof raw.version !== 'string') throw new Error('model.version 必须是字符串');
  if (raw.description !== undefined && typeof raw.description !== 'string') throw new Error('model.description 必须是字符串');

  const constants = compileConstants(raw.constants);
  const constSet = new Set(Object.keys(constants));

  if (!isPlainObject(raw.state)) throw new Error('model.state 必须是 { initial, schema } 对象');
  for (const k of Object.keys(raw.state)) {
    if (k !== 'initial' && k !== 'schema') throw new Error('state 含不支持的字段「' + k + '」');
  }
  if (!isPlainObject(raw.state.schema) || !Object.keys(raw.state.schema).length) throw new Error('state.schema 必须是非空对象');
  const stateSchema = {};
  for (const field of Object.keys(raw.state.schema)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(field)) throw new Error('状态字段名不合法：' + field);
    stateSchema[field] = compileStateVar(field, raw.state.schema[field]);
  }
  const stateSet = new Set(Object.keys(stateSchema));
  const initialRes = normalizeStateWithSchema(stateSchema, raw.state.initial);
  if (!initialRes.ok) {
    throw new Error('初始状态不合法：' + initialRes.violations.map(function (v) { return v.path + ' ' + v.reason; }).join('；'));
  }

  const invCtx = { state: stateSet, const: constSet, calls: true };
  const invariants = (raw.invariants === undefined ? [] : raw.invariants).map(function (it, i) {
    let obj;
    if (typeof it === 'string') obj = { id: 'inv-' + (i + 1), expr: it };
    else if (isPlainObject(it) && Object.keys(it).every(function (k) { return k === 'id' || k === 'expr'; })) obj = it;
    else throw new Error('invariants[' + i + '] 必须是字符串或 { id, expr }');
    const id = (typeof obj.id === 'string' && obj.id.trim()) ? obj.id.trim() : ('inv-' + (i + 1));
    if (typeof obj.expr !== 'string') throw new Error('不变量「' + id + '」缺少 expr');
    return { id: id, expr: compileExpr(obj.expr, invCtx, '不变量「' + id + '」') };
  });

  // 初始状态必须满足全部不变量
  const invCheckCtx = { state: initialRes.value, const: constants, actor: {}, arg: {} };
  for (const inv of invariants) {
    const r = evalCondition(inv.expr, invCheckCtx);
    if (!r.ok || r.value !== true) {
      throw new Error('初始状态违反不变量「' + inv.id + '」：' + inv.expr.src + (r.error ? '（' + r.error + '）' : ''));
    }
  }

  if (!isPlainObject(raw.actions) || !Object.keys(raw.actions).length) throw new Error('model.actions 必须是非空对象');
  const actions = {};
  for (const name of Object.keys(raw.actions)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) throw new Error('动作名不合法：' + name);
    const def = raw.actions[name];
    if (!isPlainObject(def)) throw new Error('动作「' + name + '」必须是 JSON 对象');
    for (const k of Object.keys(def)) {
      if (ACTION_KEYS.indexOf(k) < 0) throw new Error('动作「' + name + '」含不支持的字段「' + k + '」');
    }
    if (def.description !== undefined && typeof def.description !== 'string') throw new Error('动作「' + name + '」的 description 必须是字符串');
    const argsSchema = {};
    if (def.args !== undefined) {
      if (!isPlainObject(def.args)) throw new Error('动作「' + name + '」的 args 必须是对象');
      for (const an of Object.keys(def.args)) {
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(an)) throw new Error('动作「' + name + '」的参数名不合法：' + an);
        argsSchema[an] = compileArgSpec(an, def.args[an]);
      }
    }
    const argSet = new Set(Object.keys(argsSchema));
    const exprCtx = { state: stateSet, const: constSet, actor: new Set(['id', 'role']), arg: argSet, calls: true };
    function compileList(key) {
      if (def[key] === undefined) return [];
      if (!Array.isArray(def[key])) throw new Error('动作「' + name + '」的 ' + key + ' 必须是表达式数组');
      return def[key].map(function (src, i) {
        return compileExpr(src, exprCtx, '动作「' + name + '」的 ' + key + '[' + i + ']');
      });
    }
    const guards = compileList('guards');
    const denyWhen = compileList('denyWhen');
    const askWhen = compileList('askWhen');
    const updates = [];
    if (def.updates !== undefined) {
      if (!isPlainObject(def.updates)) throw new Error('动作「' + name + '」的 updates 必须是对象');
      for (const field of Object.keys(def.updates)) {
        if (!stateSet.has(field)) throw new Error('动作「' + name + '」的 updates 指向未知状态字段：' + field);
        updates.push({ field: field, expr: compileExpr(def.updates[field], exprCtx, '动作「' + name + '」的 updates.' + field) });
      }
    }
    actions[name] = {
      name: name,
      description: def.description || '',
      argsSchema: argsSchema,
      guards: guards,
      denyWhen: denyWhen,
      askWhen: askWhen,
      updates: updates,
    };
  }

  const model = {
    raw: raw,
    hash: sha256(stableStringify(raw)),
    name: raw.name.trim(),
    version: raw.version || '1.0.0',
    description: raw.description || '',
    constants: constants,
    stateSchema: stateSchema,
    initialNorm: initialRes.value,
    initialSerialized: serializeStateWithSchema(stateSchema, initialRes.value),
    invariants: invariants,
    actions: actions,
  };
  return model;
}

function loadModel(file) {
  let raw;
  try { raw = JSON.parse(fs.readFileSync(path.resolve(process.cwd(), file), 'utf8')); }
  catch (e) { throw new Error('读取/解析模型失败：' + e.message); }
  return compileModel(raw);
}

// ───────────────────────── 单步判定：F_M ─────────────────────────

function makeResponse(model, coreInput, verdict, code, nextState, reasons, violations) {
  const core = {
    v: 1,
    algo: ALGO,
    modelHash: model.hash,
    state: coreInput.state,
    actor: coreInput.actor,
    action: coreInput.action,
    verdict: verdict,
    code: code,
    nextState: nextState,
    reasons: reasons,
    violations: violations,
  };
  const receipt = sha256(stableStringify(core));
  return {
    ok: true,
    product: PRODUCT,
    version: VERSION,
    model: { name: model.name, version: model.version, hash: model.hash },
    verdict: verdict,
    code: code,
    state: coreInput.state,
    actor: coreInput.actor,
    action: coreInput.action,
    nextState: nextState,
    reasons: reasons,
    violations: violations,
    receipt: receipt,
    receiptShort: receipt.slice(0, 16),
  };
}

function normalizeActor(raw) {
  if (raw === undefined) return { ok: true, value: { role: 'agent', id: '' }, violations: [] };
  if (!isPlainObject(raw)) return { ok: false, value: null, violations: [{ path: '(actor)', reason: 'actor 必须是 JSON 对象' }] };
  const violations = [];
  if (typeof raw.role !== 'string' || !raw.role.trim()) violations.push({ path: 'actor.role', reason: 'role 必须是非空字符串', actual: brief(raw.role) });
  else if (raw.role.length > 64) violations.push({ path: 'actor.role', reason: 'role 长度超过 64', actual: brief(raw.role) });
  if (raw.id !== undefined && typeof raw.id !== 'string') violations.push({ path: 'actor.id', reason: 'id 必须是字符串', actual: brief(raw.id) });
  else if (typeof raw.id === 'string' && raw.id.length > 128) violations.push({ path: 'actor.id', reason: 'id 长度超过 128', actual: brief(raw.id) });
  const extra = Object.keys(raw).filter(function (k) { return k !== 'role' && k !== 'id'; }).sort();
  for (const k of extra) violations.push({ path: 'actor.' + k, reason: '未知 actor 字段' });
  if (violations.length) return { ok: false, value: null, violations: violations };
  return { ok: true, value: { role: raw.role.trim(), id: raw.id === undefined ? '' : raw.id }, violations: [] };
}

function evaluateStep(model, request) {
  const req = isPlainObject(request) ? request : {};
  const rawState = req.state === undefined ? model.initialSerialized : req.state;
  const actorRes = normalizeActor(req.actor);
  const actionRaw = isPlainObject(req.action) ? req.action : {};
  const actionName = typeof actionRaw.name === 'string' ? actionRaw.name : '';
  const argsRaw = actionRaw.args === undefined ? {} : actionRaw.args;

  const fallbackActor = actorRes.ok ? actorRes.value : { role: typeof (req.actor && req.actor.role) === 'string' ? req.actor.role : '', id: '' };
  const fallbackAction = { name: actionName, args: isPlainObject(argsRaw) ? argsRaw : {} };
  const fallbackCore = { state: isPlainObject(rawState) ? rawState : null, actor: fallbackActor, action: fallbackAction };

  // 0) 请求基本形状
  const reqExtra = isPlainObject(request) ? Object.keys(request).filter(function (k) { return ['state', 'actor', 'action'].indexOf(k) < 0; }).sort() : [];
  if (!isPlainObject(request) || reqExtra.length) {
    return makeResponse(model, fallbackCore, 'DENY', 'INVALID_REQUEST',
      isPlainObject(rawState) ? rawState : null,
      ['请求必须是 { state?, actor?, action } 对象，不能带未知字段' + (reqExtra.length ? '：' + reqExtra.join(', ') : '')],
      reqExtra.map(function (k) { return { path: k, reason: '未知请求字段' }; }));
  }

  // 1) 状态校验
  const stateRes = normalizeStateWithSchema(model.stateSchema, rawState);
  if (!stateRes.ok) {
    return makeResponse(model, fallbackCore, 'DENY', 'INVALID_STATE',
      isPlainObject(rawState) ? rawState : null,
      ['当前状态不合法，按 fail-closed 拒绝'],
      stateRes.violations);
  }
  const curState = stateRes.value;
  const curSerialized = serializeStateWithSchema(model.stateSchema, curState);

  // 2) actor 校验
  if (!actorRes.ok) {
    return makeResponse(model, { state: curSerialized, actor: fallbackActor, action: fallbackAction }, 'DENY', 'INVALID_ACTOR',
      curSerialized, ['actor 不合法'], actorRes.violations);
  }
  const actor = actorRes.value;

  // 3) 动作与参数校验
  if (!actionName || !Object.prototype.hasOwnProperty.call(model.actions, actionName)) {
    return makeResponse(model, { state: curSerialized, actor: actor, action: fallbackAction }, 'DENY', 'UNKNOWN_ACTION',
      curSerialized, ['未知动作：' + (actionName || '(空)')], []);
  }
  if (!isPlainObject(actionRaw) || (actionRaw.args !== undefined && !isPlainObject(actionRaw.args))) {
    return makeResponse(model, { state: curSerialized, actor: actor, action: fallbackAction }, 'DENY', 'INVALID_ARGS',
      curSerialized, ['action.args 必须是 JSON 对象'], [{ path: '(args)', reason: 'args 必须是 JSON 对象' }]);
  }
  const action = model.actions[actionName];
  const argsRes = normalizeArgs(action, actionRaw.args);
  if (!argsRes.ok) {
    return makeResponse(model, { state: curSerialized, actor: actor, action: { name: actionName, args: isPlainObject(argsRaw) ? argsRaw : {} } },
      'DENY', 'INVALID_ARGS', curSerialized, ['动作参数不合法'], argsRes.violations);
  }
  const args = argsRes.value;
  const canonicalArgs = serializeArgs(action, args);
  const actionCanonical = { name: actionName, args: canonicalArgs };
  const ctx = { state: curState, arg: args, actor: actor, const: model.constants };

  // 4) 前置条件 guards：全部为真才可继续
  const guardFailures = [];
  for (const g of action.guards) {
    const r = evalCondition(g, ctx);
    if (!r.ok) guardFailures.push('guard: ' + g.src + '（求值错误：' + r.error + '）');
    else if (r.value !== true) guardFailures.push('guard: ' + g.src + ' 为假');
  }
  if (guardFailures.length) {
    return makeResponse(model, { state: curSerialized, actor: actor, action: actionCanonical },
      'DENY', 'GUARD_FAILED', curSerialized, guardFailures, []);
  }

  // 5) 硬拒绝 denyWhen：任一为真 → DENY；求值错误也 fail-closed
  const denyReasons = [];
  for (const d of action.denyWhen) {
    const r = evalCondition(d, ctx);
    if (!r.ok) {
      return makeResponse(model, { state: curSerialized, actor: actor, action: actionCanonical },
        'DENY', 'EVAL_ERROR', curSerialized, ['denyWhen 求值错误：' + d.src + '（' + r.error + '）'], []);
    }
    if (r.value === true) denyReasons.push('denyWhen: ' + d.src + ' 命中');
  }
  if (denyReasons.length) {
    return makeResponse(model, { state: curSerialized, actor: actor, action: actionCanonical },
      'DENY', 'DENY_RULE', curSerialized, denyReasons, []);
  }

  // 6) 需审批/询问 askWhen：任一为真 → ASK（状态不变）
  const askReasons = [];
  for (const q of action.askWhen) {
    const r = evalCondition(q, ctx);
    if (!r.ok) {
      return makeResponse(model, { state: curSerialized, actor: actor, action: actionCanonical },
        'DENY', 'EVAL_ERROR', curSerialized, ['askWhen 求值错误：' + q.src + '（' + r.error + '）'], []);
    }
    if (r.value === true) askReasons.push('askWhen: ' + q.src + ' 命中，需先走审批/确认');
  }
  if (askReasons.length) {
    return makeResponse(model, { state: curSerialized, actor: actor, action: actionCanonical },
      'ASK', 'ASK_REQUIRED', curSerialized, askReasons, []);
  }

  // 7) 计算下一状态（所有更新表达式都读旧状态）
  const nextStateNorm = Object.assign({}, curState);
  for (const u of action.updates) {
    const r = evalValue(u.expr, ctx);
    if (!r.ok) {
      return makeResponse(model, { state: curSerialized, actor: actor, action: actionCanonical },
        'DENY', 'UPDATE_ERROR', curSerialized, ['updates.' + u.field + ' 求值错误：' + u.expr.src + '（' + r.error + '）'], []);
    }
    nextStateNorm[u.field] = r.value;
  }
  const nextRes = validateNormalizedState(model.stateSchema, nextStateNorm);
  // 更新表达式的结果直接经过状态模式校验（类型/枚举/范围/正则），确保下一状态仍在 S 内
  if (!nextRes.ok) {
    return makeResponse(model, { state: curSerialized, actor: actor, action: actionCanonical },
      'DENY', 'INVALID_NEXT_STATE', curSerialized, ['更新后的状态不满足状态模式'], nextRes.violations);
  }
  const nextState = nextRes.value;
  const nextSerialized = serializeStateWithSchema(model.stateSchema, nextState);

  // 8) 不变量检查：不满足则 DENY，状态回滚不变
  const invCtx = { state: nextState, const: model.constants, actor: actor, arg: args };
  const invFailures = [];
  for (const inv of model.invariants) {
    const r = evalCondition(inv.expr, invCtx);
    if (!r.ok) invFailures.push('invariant[' + inv.id + ']: ' + inv.expr.src + '（求值错误：' + r.error + '）');
    else if (r.value !== true) invFailures.push('invariant[' + inv.id + ']: ' + inv.expr.src + ' 被违反');
  }
  if (invFailures.length) {
    return makeResponse(model, { state: curSerialized, actor: actor, action: actionCanonical },
      'DENY', 'INVARIANT_VIOLATION', curSerialized, invFailures, []);
  }

  return makeResponse(model, { state: curSerialized, actor: actor, action: actionCanonical },
    'ALLOW', 'OK', nextSerialized, [], []);
}

// ───────────────────────── HTTP server ─────────────────────────

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
  });
  res.end(body);
}

function readBody(req, limit) {
  return new Promise(function (resolve, reject) {
    const chunks = [];
    let size = 0;
    req.on('data', function (c) {
      size += c.length;
      if (size > limit) {
        reject(Object.assign(new Error('请求体超过上限 ' + limit + ' 字节'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', function () { resolve(Buffer.concat(chunks).toString('utf8')); });
    req.on('error', reject);
  });
}

function createStepServer(model, opts) {
  const options = opts || {};
  const host = options.host || '127.0.0.1';
  const port = options.port === undefined ? 4390 : Number(options.port);
  const server = http.createServer(function (req, res) {
    let url;
    try { url = new URL(req.url, 'http://' + (req.headers.host || 'localhost')); }
    catch (e) { sendJson(res, 400, { ok: false, error: '请求地址不合法' }); return; }

    if (req.method === 'GET' && url.pathname === '/health') {
      sendJson(res, 200, {
        ok: true, product: PRODUCT, version: VERSION,
        model: { name: model.name, version: model.version, hash: model.hash },
      });
      return;
    }
    if (req.method === 'POST' && url.pathname === '/step') {
      readBody(req, 65536).then(function (raw) {
        let body;
        try { body = JSON.parse(raw); }
        catch (e) { sendJson(res, 400, { ok: false, error: '请求体不是合法 JSON' }); return; }
        sendJson(res, 200, evaluateStep(model, body));
      }).catch(function (e) {
        sendJson(res, e.status || 400, { ok: false, error: e.message });
      });
      return;
    }
    sendJson(res, 404, { ok: false, error: '只支持 POST /step 与 GET /health' });
  });
  server.listen(port, host, function () {
    const actual = server.address().port;
    process.stdout.write('MICRO_READY http://' + host + ':' + actual + '\n');
  });
  return server;
}

// ───────────────────────── MCP stdio server ─────────────────────────

function toolDefinition(model) {
  return {
    name: 'lingnao_step',
    description: '灵脑小模型 LNM-1（' + model.name + '）：输入 state、actor、action，返回确定性判定 ALLOW/ASK/DENY、nextState 与回执哈希。纯确定性、零网络、零大模型调用。',
    inputSchema: {
      type: 'object',
      properties: {
        state: { type: 'object', description: '当前状态；省略时使用模型初始状态' },
        actor: { type: 'object', properties: { role: { type: 'string' }, id: { type: 'string' } }, description: '执行动作的主体' },
        action: {
          type: 'object',
          properties: { name: { type: 'string' }, args: { type: 'object' } },
          required: ['name'],
        },
      },
      required: ['action'],
    },
  };
}

function runMcpServer(model) {
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  function reply(obj) { process.stdout.write(JSON.stringify(obj) + '\n'); }
  rl.on('line', function (line) {
    if (!line.trim()) return;
    let msg;
    try { msg = JSON.parse(line); }
    catch (e) { reply({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }); return; }
    if (Array.isArray(msg)) {
      reply({ jsonrpc: '2.0', id: null, error: { code: -32600, message: '灵脑小模型不支持 JSON-RPC 批处理，请逐条发送' } });
      return;
    }
    if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
      reply({ jsonrpc: '2.0', id: msg && msg.id !== undefined ? msg.id : null, error: { code: -32600, message: 'Invalid Request' } });
      return;
    }
    const hasId = Object.prototype.hasOwnProperty.call(msg, 'id');
    function ok(result) { if (hasId) reply({ jsonrpc: '2.0', id: msg.id, result: result }); }
    function fail(code, message) { if (hasId) reply({ jsonrpc: '2.0', id: msg.id, error: { code: code, message: message } }); }

    if (msg.method === 'notifications/initialized' || msg.method === 'notifications/cancelled') return;
    if (msg.method === 'initialize') {
      const p = isPlainObject(msg.params) ? msg.params : {};
      ok({
        protocolVersion: typeof p.protocolVersion === 'string' ? p.protocolVersion : '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: 'lingnao-micro', version: VERSION },
      });
      return;
    }
    if (msg.method === 'ping') { ok({}); return; }
    if (msg.method === 'tools/list') { ok({ tools: [toolDefinition(model)] }); return; }
    if (msg.method === 'tools/call') {
      const p = isPlainObject(msg.params) ? msg.params : {};
      if (p.name !== 'lingnao_step') {
        ok({ isError: true, content: [{ type: 'text', text: '未知工具：' + String(p.name) + '，只支持 lingnao_step' }] });
        return;
      }
      const args = isPlainObject(p.arguments) ? p.arguments : {};
      const out = evaluateStep(model, args);
      ok({
        isError: false,
        content: [{ type: 'text', text: JSON.stringify(out) }],
        structuredContent: out,
      });
      return;
    }
    fail(-32601, 'Method not found: ' + msg.method);
  });
}

// ───────────────────────── CLI ─────────────────────────

const VALUE_OPTS = ['--model', '--request', '--request-file', '--port', '--host'];

function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--json' || a === '--selftest') { out[a.slice(2)] = true; continue; }
    if (VALUE_OPTS.indexOf(a) >= 0) {
      if (i + 1 >= argv.length) throw new Error('参数 ' + a + ' 缺少值');
      out[a.slice(2)] = argv[++i];
      continue;
    }
    if (a.startsWith('--')) throw new Error('未知参数：' + a);
    out._.push(a);
  }
  return out;
}

function printStep(result, asJson) {
  if (asJson) { process.stdout.write(JSON.stringify(result, null, 2) + '\n'); return; }
  process.stdout.write(result.verdict + ' — code=' + result.code + ' · 回执号 ' + result.receiptShort + '\n');
  process.stdout.write('nextState: ' + JSON.stringify(result.nextState) + '\n');
  if (result.reasons.length) {
    for (const r of result.reasons) process.stdout.write('  · ' + r + '\n');
  }
  for (const v of result.violations) process.stdout.write('  · ' + v.path + ': ' + v.reason + '\n');
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.selftest) {
    require('./test/selftest.js').run().then(function (code) { process.exit(code); }, function (e) {
      process.stderr.write('[lingnao-micro] 自检崩溃：' + (e && e.stack || e) + '\n');
      process.exit(2);
    });
    return;
  }
  const cmd = opts._[0];
  if (cmd === 'step') {
    if (!opts.model) throw new Error('step 需要 --model');
    const model = loadModel(opts.model);
    let request;
    if (opts['request-file']) request = JSON.parse(fs.readFileSync(path.resolve(process.cwd(), opts['request-file']), 'utf8'));
    else if (opts.request) request = JSON.parse(opts.request);
    else throw new Error('step 需要 --request 或 --request-file');
    const result = evaluateStep(model, request);
    printStep(result, opts.json);
    process.exitCode = result.verdict === 'ALLOW' ? 0 : (result.verdict === 'ASK' ? 3 : 1);
    return;
  }
  if (cmd === 'mcp') {
    if (!opts.model) throw new Error('mcp 需要 --model');
    runMcpServer(loadModel(opts.model));
    return;
  }
  if (cmd === 'serve') {
    if (!opts.model) throw new Error('serve 需要 --model');
    const model = loadModel(opts.model);
    const server = createStepServer(model, {
      host: opts.host || '127.0.0.1',
      port: opts.port === undefined ? 4390 : Number(opts.port),
    });
    process.stderr.write('[lingnao-micro] ' + PRODUCT + ' · ' + model.name + ' ' + model.version + ' · 策略哈希 ' + model.hash.slice(0, 16) + '\n');
    const stop = function () { server.close(function () { process.exit(0); }); };
    process.on('SIGINT', stop);
    process.on('SIGTERM', stop);
    return;
  }
  throw new Error('用法：node lingnao_micro.js step|mcp|serve ... 或 --selftest');
}

module.exports = {
  VERSION: VERSION,
  ALGO: ALGO,
  PRODUCT: PRODUCT,
  ratToCanonical: ratToCanonical,
  parseExpression: parseExpression,
  compileModel: compileModel,
  loadModel: loadModel,
  evaluateStep: evaluateStep,
  createStepServer: createStepServer,
  toolDefinition: toolDefinition,
};

if (require.main === module) {
  try { main(); }
  catch (e) {
    process.stderr.write('[lingnao-micro] 错误：' + e.message + '\n');
    process.exit(2);
  }
}