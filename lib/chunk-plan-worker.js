// Worker-thread entry for chunk planning. Each message is one plan request;
// the reply carries the same `id` so lib/chunk-plan-pool.js can match it.
// Planning is pure CPU work, so the worker never touches disk or network.
const { parentPort } = require('worker_threads');
const { planSplitChunks } = require('./chunk-planner');

parentPort.on('message', message => {
  const { id, book, text, maxChars, splitPolicy, engineLimits, context } = message || {};
  try {
    const chunks = book
      ? require('./book-vocabulary').planBookEdits(book)
      : planSplitChunks(text, maxChars, splitPolicy, engineLimits, context);
    parentPort.postMessage({ id, ok: true, chunks });
  } catch (error) {
    parentPort.postMessage({ id, ok: false, error: (error && error.message) || String(error) });
  }
});
