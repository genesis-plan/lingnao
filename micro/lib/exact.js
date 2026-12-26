'use strict';

/**
 * LingNao v2 · Exact rational arithmetic + interval arithmetic.
 *
 * Design rule: safety obligations must never rest on binary floating point.
 * All numeric facts entering the safety kernel are parsed from decimal text
 * into exact rationals (BigInt numerator/denominator). Interval endpoints are
 * rationals, so outward enclosure is exact; conversion to Number happens only
 * at the presentation boundary.
 */

function bigAbs(x) {
  return x < 0n ? -x : x;
}

function gcd(a, b) {
  a = bigAbs(a);
  b = bigAbs(b);
  while (b) {
    const t = a % b;
    a = b;
    b = t;
  }
  return a;
}

function pow10(n) {
  let r = 1n;
  for (let i = 0; i < n; i++) r *= 10n;
  return r;
}

function parseDecimal(input) {
  let s = String(input).trim();
  if (!s) throw new Error('empty decimal');
  let sign = 1n;
  if (s[0] === '-' || s[0] === '+') {
    if (s[0] === '-') sign = -1n;
    s = s.slice(1);
  }
  const m = /^(\d*)(?:\.(\d*))?(?:[eE]([+-]?\d+))?$/.exec(s);
  if (!m || (m[1] === '' && (m[2] === undefined || m[2] === ''))) {
    throw new Error('invalid decimal: ' + input);
  }
  const intPart = m[1] || '0';
  const fracPart = m[2] || '';
  const exp = m[3] ? parseInt(m[3], 10) : 0;
  let n = BigInt((intPart + fracPart).replace(/^0+(?=\d)/, '') || '0') * sign;
  let d = pow10(fracPart.length);
  if (exp >= 0) n *= pow10(exp);
  else d *= pow10(-exp);
  return [n, d];
}

class Rat {
  constructor(n, d = 1n) {
    if (typeof n === 'number') {
      const p = parseDecimal(n);
      n = p[0];
      d = p[1];
    } else if (typeof n === 'string') {
      const p = parseDecimal(n);
      n = p[0];
      d = p[1];
    } else {
      n = BigInt(n);
    }
    if (typeof d === 'number') {
      const p = parseDecimal(d);
      d = p[1];
    } else {
      d = BigInt(d);
    }
    if (d === 0n) throw new Error('Rat: zero denominator');
    if (d < 0n) {
      n = -n;
      d = -d;
    }
    if (n === 0n) {
      this.n = 0n;
      this.d = 1n;
    } else {
      const g = gcd(n, d);
      this.n = n / g;
      this.d = d / g;
    }
  }

  static of(x) {
    if (x instanceof Rat) return x;
    if (typeof x === 'bigint') return new Rat(x, 1n);
    if (typeof x === 'number') {
      if (!Number.isFinite(x)) throw new Error('Rat: non-finite number');
      const [n, d] = parseDecimal(String(x));
      return new Rat(n, d);
    }
    if (typeof x === 'string') {
      const s = x.trim();
      const frac = /^([+-]?\d+)\s*\/\s*(\d+)$/.exec(s);
      if (frac) return new Rat(BigInt(frac[1]), BigInt(frac[2]));
      const [n, d] = parseDecimal(s);
      return new Rat(n, d);
    }
    if (x && typeof x === 'object' && typeof x.n === 'bigint' && typeof x.d === 'bigint') {
      return new Rat(x.n, x.d);
    }
    throw new Error('Rat: unsupported value ' + String(x));
  }

  add(o) {
    o = Rat.of(o);
    return new Rat(this.n * o.d + o.n * this.d, this.d * o.d);
  }
  sub(o) {
    o = Rat.of(o);
    return new Rat(this.n * o.d - o.n * this.d, this.d * o.d);
  }
  mul(o) {
    o = Rat.of(o);
    return new Rat(this.n * o.n, this.d * o.d);
  }
  div(o) {
    o = Rat.of(o);
    if (o.n === 0n) throw new Error('Rat: division by zero');
    return new Rat(this.n * o.d, this.d * o.n);
  }
  neg() {
    return new Rat(-this.n, this.d);
  }
  abs() {
    return new Rat(bigAbs(this.n), this.d);
  }
  cmp(o) {
    o = Rat.of(o);
    const a = this.n * o.d;
    const b = o.n * this.d;
    return a < b ? -1 : a > b ? 1 : 0;
  }
  eq(o) {
    return this.cmp(o) === 0;
  }
  le(o) {
    return this.cmp(o) <= 0;
  }
  lt(o) {
    return this.cmp(o) < 0;
  }
  ge(o) {
    return this.cmp(o) >= 0;
  }
  gt(o) {
    return this.cmp(o) > 0;
  }
  isZero() {
    return this.n === 0n;
  }
  isPos() {
    return this.n > 0n;
  }
  isNeg() {
    return this.n < 0n;
  }
  toString() {
    return this.d === 1n ? this.n.toString() : this.n + '/' + this.d;
  }
  toNumber() {
    // Decimal long division is intentionally avoided; JS Number is display-level only.
    return Number(this.n) / Number(this.d);
  }
  toJSON() {
    return this.toString();
  }
  static max(a, b) {
    a = Rat.of(a);
    b = Rat.of(b);
    return a.cmp(b) >= 0 ? a : b;
  }
  static min(a, b) {
    a = Rat.of(a);
    b = Rat.of(b);
    return a.cmp(b) <= 0 ? a : b;
  }
  static ceil(x) {
    x = Rat.of(x);
    if (x.d === 1n) return x.n;
    let q = x.n / x.d;
    if (x.n > 0n && x.n % x.d !== 0n) q += 1n;
    return q;
  }
}

Rat.ZERO = new Rat(0n, 1n);
Rat.ONE = new Rat(1n, 1n);
Rat.NEG_ONE = new Rat(-1n, 1n);

class Interval {
  /**
   * [lo, hi] with Rat endpoints. `lo === null || hi === null` means unbounded.
   */
  constructor(lo, hi) {
    if (lo === null || hi === null) {
      this.lo = null;
      this.hi = null;
      return;
    }
    lo = Rat.of(lo);
    hi = Rat.of(hi);
    if (lo.cmp(hi) > 0) throw new Error('Interval: lo > hi');
    this.lo = lo;
    this.hi = hi;
  }

  static point(x) {
    const r = Rat.of(x);
    return new Interval(r, r);
  }
  static of(lo, hi) {
    return new Interval(lo, hi);
  }
  static fromNumbers(lo, hi) {
    return new Interval(Rat.of(lo), Rat.of(hi));
  }
  static unbounded() {
    return new Interval(null, null);
  }
  isUnbounded() {
    return this.lo === null || this.hi === null;
  }
  isPoint() {
    return !this.isUnbounded() && this.lo.eq(this.hi);
  }
  add(o) {
    if (this.isUnbounded() || o.isUnbounded()) return Interval.unbounded();
    return new Interval(this.lo.add(o.lo), this.hi.add(o.hi));
  }
  sub(o) {
    if (this.isUnbounded() || o.isUnbounded()) return Interval.unbounded();
    return new Interval(this.lo.sub(o.hi), this.hi.sub(o.lo));
  }
  neg() {
    if (this.isUnbounded()) return Interval.unbounded();
    return new Interval(this.hi.neg(), this.lo.neg());
  }
  mul(o) {
    if (this.isUnbounded() || o.isUnbounded()) return Interval.unbounded();
    const p = [
      this.lo.mul(o.lo),
      this.lo.mul(o.hi),
      this.hi.mul(o.lo),
      this.hi.mul(o.hi),
    ];
    let lo = p[0];
    let hi = p[0];
    for (let i = 1; i < p.length; i++) {
      if (p[i].cmp(lo) < 0) lo = p[i];
      if (p[i].cmp(hi) > 0) hi = p[i];
    }
    return new Interval(lo, hi);
  }
  scale(k) {
    return this.mul(Interval.point(k));
  }
  div(o) {
    if (o.isUnbounded()) return Interval.unbounded();
    if (o.lo.le(Rat.ZERO) && o.hi.ge(Rat.ZERO)) return Interval.unbounded();
    if (this.isUnbounded()) return Interval.unbounded();
    return this.mul(new Interval(Rat.ONE.div(o.hi), Rat.ONE.div(o.lo)));
  }
  intersect(o) {
    if (this.isUnbounded()) return o;
    if (o.isUnbounded()) return this;
    const lo = Rat.max(this.lo, o.lo);
    const hi = Rat.min(this.hi, o.hi);
    if (lo.cmp(hi) > 0) return null;
    return new Interval(lo, hi);
  }
  contains(x) {
    if (this.isUnbounded()) return true;
    x = Rat.of(x);
    return x.cmp(this.lo) >= 0 && x.cmp(this.hi) <= 0;
  }
  width() {
    if (this.isUnbounded()) return null;
    return this.hi.sub(this.lo);
  }
  mid() {
    if (this.isUnbounded()) return null;
    return this.lo.add(this.hi).div(new Rat(2n, 1n));
  }
  toString() {
    if (this.isUnbounded()) return '(-∞,∞)';
    return '[' + this.lo.toString() + ',' + this.hi.toString() + ']';
  }
  toJSON() {
    if (this.isUnbounded()) return ['-inf', 'inf'];
    return [this.lo.toString(), this.hi.toString()];
  }
}

module.exports = { Rat, Interval, parseDecimal };
