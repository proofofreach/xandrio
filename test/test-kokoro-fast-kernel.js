'use strict';

// The Kokoro server compiles m4-server/kokoro_fast.cpp for its own CPU. This
// builds the same source here and checks it against the direct formula.
const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'kokoro-fast-kernel-'));
try {
  const compiler = process.env.CXX || 'c++';
  if (spawnSync(compiler, ['--version']).status !== 0) {
    console.log('SUITE SKIPPED: no C++ compiler');
  } else {
    console.log('\nKokoro fast kernel\n');
    const binary = path.join(directory, 'kernel');
    // OpenMP is optional here: Apple clang does not ship it.
    const build = extra => spawnSync(compiler, [
      '-O2', '-std=c++17', '-march=native', '-ffp-contract=fast', ...extra,
      path.join(__dirname, 'kokoro-fast-kernel.cpp'), '-o', binary
    ], { encoding: 'utf8' });
    let built = build(['-fopenmp']);
    if (built.status !== 0) built = build([]);
    if (built.status !== 0) {
      console.error(built.stderr);
      console.log('0 passed, 1 failed');
      process.exitCode = 1;
    } else {
      process.exitCode = spawnSync(binary, { stdio: 'inherit' }).status ?? 1;
    }
  }
} finally {
  fs.rmSync(directory, { recursive: true, force: true });
}
