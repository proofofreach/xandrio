const { createEngineAdapterRegistry } = require('./tts-engine-adapters');
const { createEngineWarmup } = require('./engine-warmup');

/**
 * Registry for narration-engine behavior that callers previously reproduced
 * with voice-prefix conditionals. Generation remains behind TTSQueue; this
 * module owns engine identity, tuning, cache identity, and concurrency policy.
 */
function createNarrationEngineRegistry(options = {}) {
  const defaultChunkSize = options.defaultChunkSize || 4000;
  const defaultConcurrency = options.defaultConcurrency || 2;
  const chatterboxRefVersion = options.chatterboxRefVersion || (() => null);

  const adapterRegistry = createEngineAdapterRegistry({
    defaultChunkSize,
    defaultConcurrency,
    chatterboxRefVersion,
    platform: options.platform,
    chatterboxEngine: options.chatterboxEngine,
    lifecycleBindings: options.lifecycleBindings
  });

  const warm = createEngineWarmup({
    ...(options.fetch ? { fetch: options.fetch } : {}),
    resolveEngine: voice => {
      const { id, http } = adapterRegistry.resolve(voice);
      return { id, http, engineVoice: voice.slice(voice.indexOf(':') + 1) };
    }
  });

  function forVoice(voice) {
    const resolved = String(voice || '');
    const adapter = adapterRegistry.resolve(resolved);
    return {
      id: adapter.id,
      voice: resolved,
      capabilities: { ...(adapter.capabilities || {}) },
      profile: adapter.profile(resolved),
      chunkSize: adapter.chunkSize(resolved),
      splitPolicy: adapter.splitPolicy(resolved),
      concurrency: adapter.concurrency(resolved),
      variantKey: adapter.variantKey(resolved),
      supervised: Boolean(adapter.lifecycle.supervised),
      start: () => adapter.lifecycle.start?.(resolved),
      stop: () => adapter.lifecycle.stop?.(),
      health: () => adapter.lifecycle.health ? adapter.lifecycle.health(resolved) : Promise.resolve(true),
      processHint: () => Boolean(adapter.lifecycle.processHint?.())
    };
  }

  return {
    forVoice,
    adapters: () => adapterRegistry.ids(),
    capabilities: voice => forVoice(voice).capabilities,
    start: voice => forVoice(voice).start(),
    warm,
    health: voice => forVoice(voice).health(),
    processHint: voice => forVoice(voice).processHint(),
    validateRecordedVariant: ({ voice, variantKey, availableVoiceIds = null }) => {
      if (typeof voice !== 'string' || !voice) {
        return { compatible: false, error: 'Recovery record has no voice identity' };
      }
      if (Array.isArray(availableVoiceIds) && !availableVoiceIds.includes(voice)) {
        return { compatible: false, error: `Recovery voice is unavailable: ${voice}` };
      }
      const expectedVariant = forVoice(voice).variantKey;
      return variantKey === expectedVariant
        ? { compatible: true, expectedVariant }
        : {
            compatible: false,
            expectedVariant,
            error: 'Recorded voice implementation or reference version does not match the current provider'
          };
    },
    stopAll: () => adapterRegistry.forEach(adapter => adapter.lifecycle.stop?.())
  };
}

module.exports = { createNarrationEngineRegistry };
