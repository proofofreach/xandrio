// Fast CPU path for Kokoro's AdaINResBlock1 (kokoro/istftnet.py).
//
// Those blocks are ~90% of the vocoder's multiplies: dense C x C 1-D
// convolutions with kernels 3, 7 and 11. This computes the same function with
//   * overlap-save FFT convolution, one complex matrix product per frequency
//     (Gauss 3-multiply form), about 4x fewer multiplies than the direct form;
//   * instance norm, style affine and Snake fused into the input transform, so
//     no full-size temporary is written between them.
// Vector extensions keep it portable: AVX2/FMA on x86-64, NEON on arm64.
#include <algorithm>
#include <cmath>
#include <cstdint>
#include <cstdlib>
#include <cstring>
#include <new>
#include <vector>

namespace {
typedef float V __attribute__((vector_size(32)));
typedef float VU __attribute__((vector_size(32), aligned(4)));
constexpr int L = 16;       // tiles transformed together (two vectors)
constexpr int KC_ALIGN = 64;

inline V load(const float *p) { return *(const V *)p; }
inline void store(float *p, V v) { *(V *)p = v; }
inline V loadu(const float *p) { return *(const VU *)p; }
inline void storeu(float *p, V v) { *(VU *)p = v; }
inline V splat(float x) { return V{x, x, x, x, x, x, x, x}; }

float *alloc(size_t floats) {
  void *p = nullptr;
  if (posix_memalign(&p, KC_ALIGN, floats * sizeof(float) + KC_ALIGN)) throw std::bad_alloc();
  return (float *)p;
}

struct Twiddle { float c[33], s[33]; };
template <int N> const Twiddle &twiddle() {
  static const Twiddle t = [] {
    Twiddle r{};
    for (int k = 0; k <= N / 4; k++) {
      r.c[k] = (float)std::cos(2 * M_PI * k / N);
      r.s[k] = (float)std::sin(2 * M_PI * k / N);
    }
    return r;
  }();
  return t;
}

// Real FFT over single vectors. Bins 0..N/2; exp(-i...) convention.
template <int N> struct Fft {
  static inline void fwd(const V *x, int st, V *re, V *im) {
    V er[N / 4 + 1], ei[N / 4 + 1], dr[N / 4 + 1], di[N / 4 + 1];
    Fft<N / 2>::fwd(x, st * 2, er, ei);
    Fft<N / 2>::fwd(x + st, st * 2, dr, di);
    const Twiddle &w = twiddle<N>();
    for (int k = 0; k <= N / 4; k++) {
      V c = splat(w.c[k]), s = splat(w.s[k]);
      V tr = dr[k] * c + di[k] * s, ti = di[k] * c - dr[k] * s;
      V ar = er[k] + tr, ai = ei[k] + ti, br = er[k] - tr, bi = ti - ei[k];
      re[k] = ar; im[k] = ai;
      if (k != N / 4) { re[N / 2 - k] = br; im[N / 2 - k] = bi; }
    }
  }
  // Unscaled inverse (result is N times the signal).
  static inline void inv(const V *re, const V *im, V *x, int st) {
    V er[N / 4 + 1], ei[N / 4 + 1], dr[N / 4 + 1], di[N / 4 + 1];
    const Twiddle &w = twiddle<N>();
    for (int k = 0; k <= N / 4; k++) {
      V c = splat(w.c[k]), s = splat(w.s[k]);
      V ar = re[k], ai = im[k], br = re[N / 2 - k], bi = im[N / 2 - k];
      er[k] = ar + br; ei[k] = ai - bi;
      V tr = ar - br, ti = ai + bi;
      dr[k] = tr * c - ti * s; di[k] = tr * s + ti * c;
    }
    Fft<N / 2>::inv(er, ei, x, st * 2);
    Fft<N / 2>::inv(dr, di, x + st, st * 2);
  }
};
template <> struct Fft<2> {
  static inline void fwd(const V *x, int st, V *re, V *im) {
    re[0] = x[0] + x[st]; re[1] = x[0] - x[st]; im[0] = im[1] = V{};
  }
  static inline void inv(const V *re, const V *, V *x, int st) {
    x[0] = re[0] + re[1]; x[st] = re[0] - re[1];
  }
};

// Out[R x 16] = init +/- W[R x K] * X[K x 16]
template <int R, bool NEG, bool INIT>
inline void kernel(int K, const float *__restrict w, const float *__restrict x, const float *init, float *out) {
  V a[R], b[R];
  for (int r = 0; r < R; r++) {
    a[r] = INIT ? load(init + r * L) : V{};
    b[r] = INIT ? load(init + r * L + 8) : V{};
  }
  for (int k = 0; k < K; k++, w += R, x += L) {
    V x0 = load(x), x1 = load(x + 8);
#pragma GCC unroll 6
    for (int r = 0; r < R; r++) {
      V s = splat(w[r]);
      if (NEG) { a[r] -= s * x0; b[r] -= s * x1; }
      else { a[r] += s * x0; b[r] += s * x1; }
    }
  }
  for (int r = 0; r < R; r++) { store(out + r * L, a[r]); store(out + r * L + 8, b[r]); }
}

inline int panel_rows(int left) { return (left == 4 || left == 8) ? 4 : (left >= 6 ? 6 : (left >= 4 ? 4 : (left >= 2 ? 2 : 1))); }

template <bool NEG, bool INIT>
void gemm(int cout, int K, const float *w, const float *x, const float *init, float *out) {
  for (int o = 0; o < cout;) {
    int r = panel_rows(cout - o);
    const float *in = INIT ? init + o * L : nullptr;
    switch (r) {
      case 6: kernel<6, NEG, INIT>(K, w, x, in, out + o * L); break;
      case 4: kernel<4, NEG, INIT>(K, w, x, in, out + o * L); break;
      case 2: kernel<2, NEG, INIT>(K, w, x, in, out + o * L); break;
      default: kernel<1, NEG, INIT>(K, w, x, in, out + o * L);
    }
    w += (size_t)r * K; o += r;
  }
}

void pack(int C, const float *w, float *out) { // row-major C x C -> panels
  for (int o = 0; o < C;) {
    int r = panel_rows(C - o);
    for (int k = 0; k < C; k++) for (int i = 0; i < r; i++) *out++ = w[(size_t)(o + i) * C + k];
    o += r;
  }
}

struct Conv {
  int C, k, d, N;
  float *w = nullptr;          // packed spectra: bin 0, bin N/2, then 3 per complex bin
  std::vector<float> bias;
  ~Conv() { free(w); }
};

void build(Conv &cv, int C, int k, int d, const float *w, const float *bias, int N) {
  cv.C = C; cv.k = k; cv.d = d; cv.N = N;
  cv.bias.assign(bias, bias + C);
  size_t cc = (size_t)C * C;
  cv.w = alloc(cc * (2 + 3 * (N / 2 - 1)));
#pragma omp parallel
  {
    std::vector<float> a(cc), b(cc), s(cc);
#pragma omp for schedule(dynamic)
    for (int f = 0; f <= N / 2; f++) {
      std::vector<double> cs(k), sn(k);
      // conj(H) because conv1d is a correlation; 1/N for the unscaled inverse.
      for (int j = 0; j < k; j++) { cs[j] = std::cos(2 * M_PI * f * j / N) / N; sn[j] = std::sin(2 * M_PI * f * j / N) / N; }
      for (size_t i = 0; i < cc; i++) {
        double re = 0, im = 0;
        for (int j = 0; j < k; j++) { re += w[i * k + j] * cs[j]; im += w[i * k + j] * sn[j]; }
        a[i] = (float)re; b[i] = (float)im; s[i] = (float)(re + im);
      }
      if (f == 0) pack(C, a.data(), cv.w);
      else if (f == N / 2) pack(C, a.data(), cv.w + cc);
      else {
        float *p = cv.w + cc * (2 + 3 * (size_t)(f - 1));
        pack(C, s.data(), p); pack(C, a.data(), p + cc); pack(C, b.data(), p + 2 * cc);
      }
    }
  }
}

// v + sin(a v)^2 / a. sin^2 has period pi, so only |r| <= pi/2 is needed.
inline V snake(V v, V a, V ia) {
  const V inv_pi = splat(0.318309886183790671538f), magic = splat(12582912.0f);
  const V pi_hi = splat(3.140625f), pi_lo = splat(9.67653589793e-4f);
  V z = v * a;
  V q = (z * inv_pi + magic);
  asm("" : "+m"(q)); // keep the rounding trick intact under fp contraction
  q = q - magic;
  V r = (z - q * pi_hi) - q * pi_lo;
  V r2 = r * r;
  V p = splat(-2.3889859e-08f);
  p = p * r2 + splat(2.7525562e-06f);
  p = p * r2 + splat(-1.9840874e-04f);
  p = p * r2 + splat(8.3333310e-03f);
  p = p * r2 + splat(-1.6666667e-01f);
  V s = r + r * r2 * p;
  return v + s * s * ia;
}

inline void transpose8(V *r) {
  V a[8], b[8];
  for (int i = 0; i < 4; i++) {
    a[2 * i] = __builtin_shufflevector(r[2 * i], r[2 * i + 1], 0, 8, 2, 10, 4, 12, 6, 14);
    a[2 * i + 1] = __builtin_shufflevector(r[2 * i], r[2 * i + 1], 1, 9, 3, 11, 5, 13, 7, 15);
  }
  for (int i = 0; i < 8; i += 4) for (int j = 0; j < 2; j++) {
    b[i + j] = __builtin_shufflevector(a[i + j], a[i + j + 2], 0, 1, 8, 9, 4, 5, 12, 13);
    b[i + j + 2] = __builtin_shufflevector(a[i + j], a[i + j + 2], 2, 3, 10, 11, 6, 7, 14, 15);
  }
  for (int j = 0; j < 4; j++) {
    r[j] = __builtin_shufflevector(b[j], b[j + 4], 0, 1, 2, 3, 8, 9, 10, 11);
    r[j + 4] = __builtin_shufflevector(b[j], b[j + 4], 4, 5, 6, 7, 12, 13, 14, 15);
  }
}

struct Scratch { float *p = nullptr; size_t n = 0; ~Scratch() { free(p); }
  float *get(size_t want) { if (want > n) { free(p); p = alloc(want); n = want; } return p; } };
thread_local Scratch tls;

// y = conv(snake(scale_c * x + shift_c)) [+ residual]
template <int N>
void conv_run(const Conv &cv, int T, const float *x, const float *scale, const float *shift, const float *alpha,
              const float *residual, float *y, int threads) {
  (void)threads;
  const int C = cv.C, d = cv.d, k = cv.k, M = N - k + 1, pad = d * (k - 1) / 2, B = N / 2 + 1;
  const int blocks = (T + d * M - 1) / (d * M), tiles = blocks * d;
  const int units = (tiles + L - 1) / L;
  const size_t cc = (size_t)C * C;
  const size_t row = (size_t)C * L, plane = row * 2 + 3 * L; // padded: avoids power-of-two aliasing
#pragma omp parallel for schedule(dynamic, 1) num_threads(threads)
  for (int u = 0; u < units; u++) {
    const size_t spec = plane * B;
    float *base = tls.get(spec * 2 + row * 3 + L * 8);
    float *X = base, *Y = base + spec, *t1 = Y + spec, *t2 = t1 + row, *t3 = t2 + row;
    {
      long start[L];
      for (int l = 0; l < L; l++) { long t = (long)u * L + l; start[l] = (t / d) * d * M + t % d - pad; }
      const auto phase = [&](int l) { return (int)(((long)u * L + l) % d); };
      // +8: the dilated copy below reads whole vectors.
      const bool inside = *std::min_element(start, start + L) >= 0
                          && *std::max_element(start, start + L) + (long)d * (N - 1) + 8 <= T;
      for (int c = 0; c < C; c++) {
        alignas(64) float in[N + 1][L];
        const float *xc = x + (size_t)c * T;
        if (inside) {
          if (d == 1) {
            for (int h = 0; h < 2; h++) for (int j = 0; j < N; j += 8) {
              V r[8];
              for (int l = 0; l < 8; l++) r[l] = loadu(xc + start[8 * h + l] + j);
              transpose8(r);
              for (int i = 0; i < 8; i++) store(in[j + i] + 8 * h, r[i]);
            }
          } else {
            // Lanes of one block are d neighbouring samples. Each vector store
            // spills past its run; the next run (or row) overwrites the spill.
            for (int j = 0; j < N; j++) for (int l = 0; l < L; l += d - phase(l)) storeu(in[j] + l, loadu(xc + start[l] + (long)d * j));
          }
        }
        V sc = splat(scale[c]), sh = splat(shift[c]), al = splat(alpha[c]), ia = splat(1.0f / alpha[c]);
        V v[2][N], re[N / 2 + 1], im[N / 2 + 1];
        if (inside) {
          for (int j = 0; j < N; j++) for (int h = 0; h < 2; h++) v[h][j] = snake(load(in[j] + 8 * h) * sc + sh, al, ia);
        } else {
          // Zero padding applies to the activated signal, not to x.
          alignas(64) float mask[N][L];
          for (int j = 0; j < N; j++) for (int l = 0; l < L; l++) {
            long p = start[l] + (long)d * j; bool ok = p >= 0 && p < T;
            in[j][l] = ok ? xc[p] : 0.0f; mask[j][l] = ok ? 1.0f : 0.0f;
          }
          for (int j = 0; j < N; j++) for (int h = 0; h < 2; h++)
            v[h][j] = snake(load(in[j] + 8 * h) * sc + sh, al, ia) * load(mask[j] + 8 * h);
        }
        for (int h = 0; h < 2; h++) {
          Fft<N>::fwd(v[h], 1, re, im);
          for (int f = 0; f < B; f++) {
            float *q = X + plane * (size_t)f + (size_t)c * L + 8 * h;
            store(q, re[f]); store(q + row, im[f]);
          }
        }
      }
    }
    for (int f = 0; f < B; f++) {
      const float *xr = X + plane * (size_t)f, *xi = xr + row;
      float *yr = Y + plane * (size_t)f, *yi = yr + row;
      if (f == 0 || f == N / 2) {
        gemm<false, false>(C, C, cv.w + (f ? cc : 0), xr, nullptr, yr);
        memset(yi, 0, row * sizeof(float));
        continue;
      }
      // (a+ib)(c+id): k1=(a+b)c, k2=a(d-c), k3=b(c+d); re=k1-k3, im=k1+k2
      const float *w = cv.w + cc * (2 + 3 * (size_t)(f - 1));
      for (size_t i = 0; i < row; i += 8) { V r = load(xr + i), m = load(xi + i); store(t2 + i, m - r); store(t3 + i, r + m); }
      gemm<false, false>(C, C, w, xr, nullptr, t1);
      gemm<false, true>(C, C, w + cc, t2, t1, yi);
      gemm<true, true>(C, C, w + 2 * cc, t3, t1, yr);
    }
    {
      long start[L]; bool whole = true;
      for (int l = 0; l < L; l++) {
        long t = (long)u * L + l; start[l] = (t / d) * d * M + t % d;
        whole = whole && start[l] + (long)d * (M - 1) < T;
      }
      for (int c = 0; c < C; c++) {
        V v[2][N], re[N / 2 + 1], im[N / 2 + 1];
        alignas(64) float out[N][L];
        for (int h = 0; h < 2; h++) {
          for (int f = 0; f < B; f++) {
            const float *q = Y + plane * (size_t)f + (size_t)c * L + 8 * h;
            re[f] = load(q); im[f] = load(q + row);
          }
          Fft<N>::inv(re, im, v[h], 1);
          V b = splat(cv.bias[c]);
          for (int j = 0; j < M; j++) store(out[j] + 8 * h, v[h][j] + b);
        }
        float *yc = y + (size_t)c * T;
        const float *rc = residual ? residual + (size_t)c * T : nullptr;
        if (whole && d == 1) {
          int j = 0;
          for (; j + 8 <= M; j += 8) for (int h = 0; h < 2; h++) {
            V r[8];
            for (int i = 0; i < 8; i++) r[i] = load(out[j + i] + 8 * h);
            transpose8(r);
            for (int l = 0; l < 8; l++) { long p = start[8 * h + l] + j; storeu(yc + p, rc ? r[l] + loadu(rc + p) : r[l]); }
          }
          for (; j < M; j++) for (int l = 0; l < L; l++) { long p = start[l] + j; yc[p] = out[j][l] + (rc ? rc[p] : 0.0f); }
        } else {
          for (int j = 0; j < M; j++) for (int l = 0; l < L; l++) {
            long p = start[l] + (long)d * j;
            if (p < T) yc[p] = out[j][l] + (rc ? rc[p] : 0.0f);
          }
        }
      }
    }
  }
}

struct Block { int C, k; Conv conv[6]; std::vector<float> weight[6], bias[6], alpha[6]; };

// InstanceNorm1d(affine) followed by the style affine, as one scale and shift.
void norm(const Block &b, int i, int T, const float *x, const float *style, float *scale, float *shift, int threads) {
  const int C = b.C;
  (void)threads;
#pragma omp parallel for schedule(static) num_threads(threads)
  for (int c = 0; c < C; c++) {
    const float *p = x + (size_t)c * T;
    double sum = 0, sq = 0; int t = 0;
    for (; t + 1024 <= T; t += 1024) {
      V a0{}, a1{}, q0{}, q1{};
      for (int j = 0; j < 1024; j += 16) { V v0 = loadu(p + t + j), v1 = loadu(p + t + j + 8); a0 += v0; a1 += v1; q0 += v0 * v0; q1 += v1 * v1; }
      a0 += a1; q0 += q1;
      for (int j = 0; j < 8; j++) { sum += a0[j]; sq += q0[j]; }
    }
    for (; t < T; t++) { sum += p[t]; sq += (double)p[t] * p[t]; }
    const double mean = sum / T, var = std::max(0.0, sq / T - mean * mean), g = 1.0 + style[c], inv = b.weight[i][c] / std::sqrt(var + 1e-5);
    scale[c] = (float)(g * inv);
    shift[c] = (float)(g * (b.bias[i][c] - mean * inv) + style[C + c]);
  }
}
} // namespace

extern "C" {
int kf_abi() { return 1; }
int kf_parallel() {
#ifdef _OPENMP
  return 1;
#else
  return 0;
#endif
}

// weights: six C*C*k tensors in execution order (convs1[0], convs2[0], convs1[1], ...).
void *kf_block_new(int C, int k, const int *dil, const float *const *w, const float *const *bias,
                   const float *const *nw, const float *const *nb, const float *const *alpha, int N) {
  if ((N != 32 && N != 64) || k >= N) return nullptr;
  try {
    Block *b = new Block; b->C = C; b->k = k;
    for (int i = 0; i < 6; i++) {
      build(b->conv[i], C, k, dil[i], w[i], bias[i], N);
      b->weight[i].assign(nw[i], nw[i] + C); b->bias[i].assign(nb[i], nb[i] + C); b->alpha[i].assign(alpha[i], alpha[i] + C);
    }
    return b;
  } catch (...) { return nullptr; }
}
void kf_block_free(void *h) { delete (Block *)h; }

// x, out: C x T. style: 6 x 2C (gamma then beta per norm). tmp: C x T.
void kf_block_run(void *h, int T, const float *x, const float *style, float *out, float *tmp, int threads) {
  Block &b = *(Block *)h; const int C = b.C;
  std::vector<float> scale(C), shift(C);
  const float *cur = x;
  for (int i = 0; i < 6; i++) {
    const float *in = (i & 1) ? tmp : cur;
    norm(b, i, T, in, style + (size_t)i * 2 * C, scale.data(), shift.data(), threads);
    const float *res = (i & 1) ? cur : nullptr;
    float *dst = (i & 1) ? out : tmp;
    auto run = b.conv[i].N == 64 ? conv_run<64> : conv_run<32>;
    run(b.conv[i], T, in, scale.data(), shift.data(), b.alpha[i].data(), res, dst, threads);
    if (i & 1) cur = out;
  }
}
}
