// Python's random.Random for the twins that draw from a seeded stream (stage 3): the MT19937 generator CPython
// uses, seeded from an int as random.seed(int) seeds it (init_by_array over the 32-bit words of abs(seed)), with
// random(), getrandbits(k <= 32) and choice() as CPython 3.11 computes them -- so a twin draws the very numbers its
// Python test drew, and its trials come out the same.

const N = 624;
const M = 397;

export class PyRandom {
  private readonly mt = new Uint32Array(N);
  private mti = N + 1;

  constructor(seed: number) {
    let n = BigInt(Math.abs(seed));
    const key: number[] = [];
    while (n > 0n) {
      key.push(Number(n & 0xffffffffn));
      n >>= 32n;
    }
    if (key.length === 0) key.push(0);
    this.initByArray(key);
  }

  private initGenrand(s: number): void {
    this.mt[0] = s >>> 0;
    for (this.mti = 1; this.mti < N; this.mti++) {
      const prev = this.mt[this.mti - 1] as number;
      const x = (prev ^ (prev >>> 30)) >>> 0;
      this.mt[this.mti] = (Math.imul(1812433253, x) + this.mti) >>> 0;
    }
  }

  private initByArray(key: readonly number[]): void {
    this.initGenrand(19650218);
    let i = 1;
    let j = 0;
    for (let k = Math.max(N, key.length); k > 0; k--) {
      const prev = this.mt[i - 1] as number;
      const x = (prev ^ (prev >>> 30)) >>> 0;
      this.mt[i] = (((this.mt[i] as number) ^ Math.imul(x, 1664525)) + (key[j] as number) + j) >>> 0;
      i++;
      j++;
      if (i >= N) {
        this.mt[0] = this.mt[N - 1] as number;
        i = 1;
      }
      if (j >= key.length) j = 0;
    }
    for (let k = N - 1; k > 0; k--) {
      const prev = this.mt[i - 1] as number;
      const x = (prev ^ (prev >>> 30)) >>> 0;
      this.mt[i] = (((this.mt[i] as number) ^ Math.imul(x, 1566083941)) - i) >>> 0;
      i++;
      if (i >= N) {
        this.mt[0] = this.mt[N - 1] as number;
        i = 1;
      }
    }
    this.mt[0] = 0x80000000;
  }

  /** genrand_uint32. */
  uint32(): number {
    const mag01 = [0, 0x9908b0df];
    if (this.mti >= N) {
      let kk = 0;
      for (; kk < N - M; kk++) {
        const y = ((this.mt[kk] as number) & 0x80000000) | ((this.mt[kk + 1] as number) & 0x7fffffff);
        this.mt[kk] = ((this.mt[kk + M] as number) ^ (y >>> 1) ^ (mag01[y & 1] as number)) >>> 0;
      }
      for (; kk < N - 1; kk++) {
        const y = ((this.mt[kk] as number) & 0x80000000) | ((this.mt[kk + 1] as number) & 0x7fffffff);
        this.mt[kk] = ((this.mt[kk + (M - N)] as number) ^ (y >>> 1) ^ (mag01[y & 1] as number)) >>> 0;
      }
      const y = ((this.mt[N - 1] as number) & 0x80000000) | ((this.mt[0] as number) & 0x7fffffff);
      this.mt[N - 1] = ((this.mt[M - 1] as number) ^ (y >>> 1) ^ (mag01[y & 1] as number)) >>> 0;
      this.mti = 0;
    }
    let y = this.mt[this.mti++] as number;
    y ^= y >>> 11;
    y ^= (y << 7) & 0x9d2c5680;
    y ^= (y << 15) & 0xefc60000;
    y ^= y >>> 18;
    return y >>> 0;
  }

  /** random(): 53 bits from two draws. */
  random(): number {
    const a = this.uint32() >>> 5;
    const b = this.uint32() >>> 6;
    return (a * 67108864.0 + b) * (1.0 / 9007199254740992.0);
  }

  /** getrandbits(k), 0 < k <= 32. */
  getrandbits(k: number): number {
    return this.uint32() >>> (32 - k);
  }

  /** choice(seq): _randbelow by getrandbits with rejection. */
  choice<T>(seq: readonly T[]): T {
    const n = seq.length;
    const k = n.toString(2).length;
    let r = this.getrandbits(k);
    while (r >= n) r = this.getrandbits(k);
    return seq[r] as T;
  }
}
