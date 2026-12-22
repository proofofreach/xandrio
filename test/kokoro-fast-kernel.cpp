// Compares m4-server/kokoro_fast.cpp with a direct double-precision version of
// Kokoro's AdaINResBlock1. Built and run by test-kokoro-fast-kernel.js.
#include "../m4-server/kokoro_fast.cpp"
#include <cstdio>
#include <random>

typedef std::vector<double> D;
typedef std::vector<float> F;

int main() {
  int passed = 0, failed = 0;
  std::mt19937 rng(7);
  std::normal_distribution<float> normal;
  auto random = [&](size_t n, float scale, float offset = 0) { F v(n); for (float &x : v) x = normal(rng) * scale + offset; return v; };
  struct Case { int C, k, T, N; };
  // Channel counts reach every panel width; lengths reach every edge path.
  const Case cases[] = {{16, 3, 1, 64}, {16, 11, 2, 64}, {16, 7, 53, 64}, {22, 11, 700, 64}, {9, 3, 911, 32},
                        {16, 11, 1203, 32}, {32, 7, 2048, 64}, {13, 3, 5000, 64}};
  for (const Case &q : cases) {
    const int dil[6] = {1, 1, 3, 1, 5, 1}, C = q.C, T = q.T;
    F w[6], bias[6], nw[6], nb[6], al[6], x = random((size_t)C * T, 1), style = random(12 * C, 0.3f), out(C * (size_t)T), tmp(C * (size_t)T);
    const float *pw[6], *pb[6], *pn[6], *pm[6], *pa[6];
    for (int i = 0; i < 6; i++) {
      w[i] = random((size_t)C * C * q.k, 0.1f); bias[i] = random(C, 0.1f); nw[i] = random(C, 0.1f, 1);
      nb[i] = random(C, 0.1f); al[i] = random(C, 0.2f, 1);
      pw[i] = w[i].data(); pb[i] = bias[i].data(); pn[i] = nw[i].data(); pm[i] = nb[i].data(); pa[i] = al[i].data();
    }
    D cur(x.begin(), x.end()), h, y;
    for (int i = 0; i < 6; i++) {
      h = (i & 1) ? y : cur;
      for (int c = 0; c < C; c++) {
        double mean = 0, var = 0;
        for (int t = 0; t < T; t++) mean += h[c * (size_t)T + t] / T;
        for (int t = 0; t < T; t++) var += std::pow(h[c * (size_t)T + t] - mean, 2) / T;
        for (int t = 0; t < T; t++) {
          double v = (h[c * (size_t)T + t] - mean) / std::sqrt(var + 1e-5) * nw[i][c] + nb[i][c];
          v = v * (1 + style[(size_t)i * 2 * C + c]) + style[(size_t)i * 2 * C + C + c];
          h[c * (size_t)T + t] = v + std::pow(std::sin(al[i][c] * v), 2) / al[i][c];
        }
      }
      y.assign((size_t)C * T, 0);
      for (int o = 0; o < C; o++) for (int t = 0; t < T; t++) {
        double s = bias[i][o];
        for (int j = 0; j < q.k; j++) {
          long p = t + (long)dil[i] * (j - q.k / 2);
          if (p >= 0 && p < T) for (int c = 0; c < C; c++) s += h[c * (size_t)T + p] * w[i][((size_t)o * C + c) * q.k + j];
        }
        y[o * (size_t)T + t] = s;
      }
      if (i & 1) { for (size_t t = 0; t < cur.size(); t++) cur[t] += y[t]; }
    }
    void *block = kf_block_new(C, q.k, dil, pw, pb, pn, pm, pa, q.N);
    kf_block_run(block, T, x.data(), style.data(), out.data(), tmp.data(), 2);
    kf_block_free(block);
    double error = 0, size = 0;
    for (size_t t = 0; t < cur.size(); t++) { error += std::pow(out[t] - cur[t], 2); size += cur[t] * cur[t]; }
    error = std::sqrt(error / size);
    const bool ok = error < 2e-5;
    (ok ? passed : failed)++;
    printf("  %s channels %d kernel %d length %d fft %d: relative error %.1e\n", ok ? "✓" : "✗", C, q.k, T, q.N, error);
  }
  const int dil[6] = {1, 1, 1, 1, 1, 1};
  const bool rejects = !kf_block_new(8, 3, dil, nullptr, nullptr, nullptr, nullptr, nullptr, 48);
  (rejects ? passed : failed)++;
  printf("  %s unsupported transform size is refused\n", rejects ? "✓" : "✗");
  printf("\n%d passed, %d failed\n", passed, failed);
  return failed ? 1 : 0;
}
