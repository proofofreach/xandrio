/**
 * Test Runner — Executes all test suites and reports totals
 *
 * Run:  node test/run-all.js
 */

const { execSync } = require('child_process');
const path = require('path');

const tests = [
  '../scripts/verify-contents-backlinks-e2e.js',
  'test-processing-judgments-benchmark.js',
  'test-generation-scheduler.js',
  'test-kokoro-fast-kernel.js',
  'test-engine-idle.js',
  'test-generation-journal-indexes.js',
  'test-book-guide-source.js',
  'test-response-compression.js',
  'test-book-guide-validation.js',
  'test-book-guide-provider.js',
  '../scripts/verify-tool-free-guides-e2e.js',
  'test-book-guide-store.js',
  'test-user-data-stores.js',
  'test-book-guide-service.js',
  'test-jev-guide-verifier.js',
  'test-book-guide-routes.js',
  'test-book-guide-narration.js',
  'test-calibre-integration.js',
  'test-calibre-routes.js',
  'test-calibre-plugin-package.js',
  'test-calibre-ui.js',
  'test-book-guide-evaluation.js',
  'test-book-guide-ui.js',
  'test-download-background.js',
  'test-import-job-sse.js',
  'test-offline-audio-package.js',
  'test-offline-ready-packages.js',
  'test-offline-package-recovery.js',
  'test-offline-retained-integration.js',
  'test-offline-retry-owner.js',
  'test-offline-readiness-notifications.js',
  'test-offline-preparation-coordinator.js',
  'test-offline-preparation-pipeline.js',
  'test-offline-playback-stitch.js',
  'test-offline-transfer-manifest.js',
  'test-offline-window-preparation.js',
  'test-offline-source-provenance.js',
  'test-offline-block-transfer.js',
  'test-offline-block-store.js',
  'test-offline-device-coordinator.js',
  'test-abortable-edge-tts.js',
  'test-premium-audio.js',
  'test-engine-registry.js',
  'test-narration-runtime.js',
  'test-playback-orchestrator.js',
  'test-finalized-audio-seek.js',
  'test-hls-head-start.js',
  'test-playback-runway.js',
  'test-continuous-stream-resume.js',
  'test-playback-prefetch.js',
  'test-playback-routes.js',
  'test-audio-prep-routes.js',
  'test-event-loop-monitor.js',
  'test-preparation-status-cached-duration.js',
  'test-pronunciation-repair.js',
  'test-pronunciation-generation-race.js',
  'test-narration-artifact-cache.js',
  'test-queue.js',
  'test-tts-text.js',
  '../scripts/verify-narration-normalization-e2e.js',
  'test-tts-split-policy.js',
  'test-narration-pipeline-invariants.js',
  'test-chunk-plan-pool.js',
  'test-kokoro-split-sweep.js',
  'test-chunk-materialization.js',
  'test-chunked-tts.js',
  'test-generation-cancellation.js',
  'test-audio-quality.js',
  'test-engine-status.js',
  'test-voice-clone-conflict.js',
  'test-operator-diagnostics.js',
  'test-voice-authority.js',
  'test-csrf.js',
  'test-epub-zip-limits.js',
  'test-route-error-safety.js',
  'test-router-transitions.js',
  'test-time-left.js',
  'test-library-status.js',
  'test-client-settings.js',
  'test-client-settings-state.js',
  'test-foreground-read-bounds.js',
  'test-bookmarks-routes.js',
  'test-sync-position-routes.js',
  'test-pending-position-flush.js',
  'test-client-offline-identity.js',
  'test-playback-checkpoints.js',
  'test-playback-health.js',
  'test-page-exit-monitor.js',
  'test-smart-rewind.js',
  'test-lock-screen.js',
  'test-places.js',
  'test-player-return.js',
  'test-smart-rewind-sync.js',
  'test-resume-activation.js',
  'test-rolling-offline.js',
  'test-listening-queue.js',
  'test-listening-queue-routes.js',
  'test-deployment-origin.js',
  'test-readiness.js',
  'test-instance-lock.js',
  'test-data-format-version.js',
  'test-runtime-dependencies.js',
  'test-server-startup.js',
  'test-production-deployment.js',
  'test-runtime-revision.js',
  'test-release-production.js',
  'test-source-mirror.js',
  'test-app-shell-versions.js',
  'test-local-service-runtime.js',
  'test-server.js',
  'test-upload-multer-config.js',
  'test-json-store.js',
  'test-write-file-atomic.js',
  'test-books-store.js',
  'test-book-artifact-paths.js',
  'test-abandoned-temp-files.js',
  'test-audio-cache-budget.js',
  'test-continuous-stream-cache-hold.js',
  'test-dedupe-narration-artifacts.js',
  'test-cover-refresh-backoff.js',
  'test-auth.js',
  'test-login-offline-ui.js',
  'test-accounts.js',
  'test-shelves.js',
  'test-voice-catalog.js',
  'test-voice-pin-allowlist.js',
  'test-rate-limit.js',
  'test-concurrency-limit.js',
  'test-graceful-shutdown.js',
  'test-security-http.js',
  'test-scenario-provider-stub-security.js',
  'test-python-locks.js',
  'test-docker-context.js',
  'test-release-public-root.js',
  'test-release-repository-controls.js',
  'test-sync-public-guard.js',
  'test-github-retry.js',
  'test-data-dir.js',
  'test-book-document.js',
  'test-epub-split-navigation.js',
  'test-xbook-store.js',
  'test-book-mutation-lock.js',
  'test-backfill-book-metadata.js',
  'test-chapter-transition-state.js',
  'test-chapter-audio-reconcile.js',
  'test-chapter-rebuild.js',
  'test-rebuild-chapters-route.js',
  'test-extraction-result.js',
  'test-import-benchmark.js',
  'test-import-benchmark-cli.js',
  'test-import-benchmark-evaluator.js',
  'test-import-benchmark-formats.js',
  'test-import-benchmark-private.js',
  'test-import-benchmark-ux.js',
  'test-import-bakeoff.js',
  'test-import-bakeoff-cli.js',
  'test-import-bakeoff-corpus.js',
  'test-import-bakeoff-evaluator.js',
  'test-import-corpus.js',
  'test-import-format-corpus.js',
  'test-import-state-migration.js',
  'test-extraction-recovery.js',
  'test-book-importer.js',
  'test-import-single-extraction.js',
  'test-import-owned-book.js',
  'test-import-claims.js',
  'test-import-audio-warmup.js',
  'test-startup-generation-bound.js',
  'test-source-provenance.js',
  'test-epub-parser.js',
  'test-epub-parsing.js',
  'test-pdf-extraction.js',
  '../scripts/verify-pdf-fallback-e2e.js',
  'test-kindle-extraction.js',
  'test-internet-archive-provider.js',
  '../scripts/verify-archive-targeting-e2e.js',
  'test-opds-provider.js',
  'test-search-providers.js',
  'test-gutenberg-catalog.js',
  'test-operator-policy.js',
  'test-zlibrary.js',
  '../scripts/verify-zlibrary-search-e2e.js',
  '../scripts/verify-search-to-read-e2e.js',
  '../scripts/verify-web-catalogs-e2e.js',
  'test-zlibrary-routes.js',
  'test-remote-fetch.js',
  'test-remote-download.js',
  'test-acquisition-fetch-safety.js',
  'test-annas-origin.js',
  'test-annas-routes.js',
  'test-libgen.js',
  'test-pinned-browser-proxy.js',
  'test-search-cover-service.js',
  'test-cover-selection.js',
  '../scripts/verify-edition-covers-e2e.js',
  '../scripts/verify-padded-epub-cover-e2e.js',
  'test-cover-service-security.js',
  'test-search-work-groups.js',
  'test-search-query.js',
  'test-catalog-search.js',
  'test-metadata-identity-concurrency.js',
  'test-user-library-state.js',
  'test-profile-migration-idempotency.js',
  'test-book-deletion-log.js',
  'test-book-lifecycle.js',
  'test-book-state-integrity.js',
  'test-book-state-integrity-server.js',
  'test-playback-notice-policy.js',
  'test-playback-session.js',
  'test-position-clock-skew.js',
  'test-book-open-commit.js',
  'test-playback-book-metadata.js',
  'test-lifecycle.js',
  'test-sleep-timer-lifecycle.js',
  'test-auto-sleep-schedule.js',
  'test-player-controls.js',
  'test-ui-composition.js',
  'test-shell-review-fixes.js',
  'test-system-ui-fixes.js',
  'test-cover-image-recovery.js',
  'test-search-url-state.js',
  'test-search-context-regressions.js',
  'test-import-activity-browser.js',
  'test-warm-start-browser.js',
  'test-library-search-controls.js',
  'test-single-file-player.js',
  'test-warm-start.js',
  'test-chunk-player-cancellation.js',
  'test-queue-status.js',
  'test-toast-actions.js',
  'test-player-status.js',
  'test-import-review-ui.js',
  'test-sharing.js',
  'test-service-worker-media-routing.js',
  'test-offline-range.js',
  'test-offline-cache.js',
  '../scripts/verify-library-audio-audit-e2e.js',
  'test-client-telemetry.js',
  'test-sw-update.js',
  'test-library-offline-snapshot.js',
  'test-audio-streaming.js',
  'test-progressive-audio-stream.js',
  'test-audio-child-lifecycle.js',
  'test-chapter-navigation.js',
  'test-chapter-playability.js',
  'test-chapter-utils.js',
  'test-chapter-structure.js',
  'test-search-ranking.js',
  'test-listening-stats.js',
  'test-chapter-labels.js',
  'test-book-timeline.js',
];

const testDir = __dirname;
let totalPassed = 0;
let totalFailed = 0;
let suitesRun = 0;
let suitesFailed = 0;
let suitesSkipped = 0;

// Take the LAST "N passed"/"N failed" match: it's the suite's final summary
// line. The first match could be any incidental log line.
function lastCount(output, word) {
  const matches = [...output.matchAll(new RegExp(`(\\d+)\\s+${word}`, 'g'))];
  if (matches.length) return parseInt(matches[matches.length - 1][1]);
  // Node's built-in test runner uses pass/fail summaries in TAP or spec format.
  const nativeWord = word === 'passed' ? 'pass' : 'fail';
  const native = [...output.matchAll(new RegExp(`^(?:#|ℹ) ${nativeWord} (\\d+)$`, 'gm'))];
  return native.length ? Number(native[native.length - 1][1]) : 0;
}

console.log('╔══════════════════════════════════════════════════╗');
console.log('║        Xandrio Audiobook Player Tests         ║');
console.log('╚══════════════════════════════════════════════════╝');

for (const testFile of tests) {
  const testPath = path.join(testDir, testFile);
  const suiteName = testFile.replace(/^test-/, '').replace(/\.js$/, '');

  console.log(`\n┌─── Suite: ${suiteName} ───────────────────────────`);

  try {
    const output = execSync(`node "${testPath}"`, {
      cwd: path.join(testDir, '..'),
      encoding: 'utf8',
      timeout: 60000,
      stdio: ['pipe', 'pipe', 'pipe']
    });

    const suitePassed = lastCount(output, 'passed');
    const suiteFailed = lastCount(output, 'failed');
    const suiteSkipped = /SUITE SKIPPED/.test(output);

    totalPassed += suitePassed;
    totalFailed += suiteFailed;
    suitesRun++;

    // Print condensed output (skip blank lines, indent)
    const lines = output.split('\n').filter(l => l.trim());
    for (const line of lines) {
      console.log(`│ ${line}`);
    }

    if (suiteFailed > 0) {
      suitesFailed++;
      console.log(`└─── ❌ ${suiteName}: ${suitePassed} passed, ${suiteFailed} FAILED`);
    } else if (suiteSkipped) {
      suitesSkipped++;
      console.log(`└─── ⚠️  ${suiteName}: SKIPPED (no fixtures available — ran 0 tests)`);
    } else if (suitePassed === 0) {
      // A suite that reports neither passes, failures, nor an explicit skip
      // is broken — don't let it read as green.
      suitesFailed++;
      totalFailed += 1;
      console.log(`└─── ❌ ${suiteName}: reported 0 tests without declaring SUITE SKIPPED`);
    } else {
      console.log(`└─── ✅ ${suiteName}: ${suitePassed} passed`);
    }

  } catch (err) {
    suitesRun++;
    suitesFailed++;

    // execSync throws on non-zero exit — capture stderr + stdout
    const output = (err.stdout || '') + (err.stderr || '');

    const suitePassed = lastCount(output, 'passed');
    const suiteFailed = lastCount(output, 'failed');

    totalPassed += suitePassed;
    totalFailed += suiteFailed || 1; // At least 1 failure if we got here

    const lines = output.split('\n').filter(l => l.trim());
    for (const line of lines) {
      console.log(`│ ${line}`);
    }

    console.log(`└─── ❌ ${suiteName}: FAILED (${suitePassed} passed, ${suiteFailed || '?'} failed)`);
  }
}

// ─── Grand Total ─────────────────────────────────────────────────────────────

console.log('\n╔══════════════════════════════════════════════════╗');
console.log(`║  TOTAL: ${totalPassed + totalFailed} tests — ${totalPassed} passed, ${totalFailed} failed`);
console.log(`║  Suites: ${suitesRun} run, ${suitesFailed} with failures, ${suitesSkipped} skipped`);
console.log('╚══════════════════════════════════════════════════╝');

if (totalFailed > 0 || suitesFailed > 0) {
  process.exit(1);
} else {
  console.log('\n🎉 All tests passed!\n');
  process.exit(0);
}

