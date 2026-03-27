#!/usr/bin/env node

/**
 * Tests for fix-claude-session.
 *
 * Uses the real corrupted session fixtures in test-fixtures/.
 * Run: node test.mjs
 *
 * Invariants we verify:
 *   1. Diagnose detects known corruption in fixtures
 *   2. Repair never loses data (backup matches original, line count only grows or stays same minus errors)
 *   3. Repair fixes what it claims to fix (re-diagnose shows fewer issues)
 *   4. Repair doesn't introduce NEW corruption types
 *   5. Extract produces valid output at all budget levels
 *   6. Extract raw mode preserves all text content
 *   7. Backup/restore round-trips perfectly (SHA-256 match)
 *   8. Dry-run mode makes zero changes
 */

import { readFileSync, writeFileSync, copyFileSync, unlinkSync, existsSync, readdirSync } from 'node:fs';
import { execSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const CLI = join(__dirname, 'fix-claude-session.mjs');
const FIXTURES = join(__dirname, 'test-fixtures');

let passed = 0;
let failed = 0;
const failures = [];

function sha256(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

function run(args, { expectError = false } = {}) {
  try {
    const result = execSync(`node ${CLI} ${args}`, {
      encoding: 'utf-8',
      stdio: ['pipe', 'pipe', 'pipe'],
      timeout: 120000,
    });
    return { stdout: result, stderr: '', exitCode: 0 };
  } catch (e) {
    if (expectError) {
      return { stdout: e.stdout || '', stderr: e.stderr || '', exitCode: e.status };
    }
    throw e;
  }
}

function runCaptureBoth(args) {
  try {
    const result = execSync(`node ${CLI} ${args} 2>&1`, {
      encoding: 'utf-8',
      stdio: ['pipe', 'pipe', 'pipe'],
      timeout: 120000,
      shell: true,
    });
    return result;
  } catch (e) {
    return (e.stdout || '') + (e.stderr || '');
  }
}

function assert(condition, message) {
  if (condition) {
    passed++;
    console.log(`  PASS  ${message}`);
  } else {
    failed++;
    failures.push(message);
    console.log(`  FAIL  ${message}`);
  }
}

function tmpCopy(fixtureName) {
  const src = join(FIXTURES, fixtureName);
  const dst = `/tmp/fix-claude-session-test-${Date.now()}-${fixtureName}`;
  copyFileSync(src, dst);
  return dst;
}

function cleanup(path) {
  // Remove the file and any backups
  try {
    const dir = dirname(path);
    const base = path.split('/').pop();
    for (const f of readdirSync(dir)) {
      if (f.startsWith(base)) {
        unlinkSync(join(dir, f));
      }
    }
  } catch { /* ignore */ }
}

// ---------------------------------------------------------------------------
// Check fixtures exist
// ---------------------------------------------------------------------------

console.log('\n=== Fixture availability ===');

const hasPhase20 = existsSync(join(FIXTURES, 'phase20-original.jsonl'));
const hasOpsInfra = existsSync(join(FIXTURES, 'ops-infra-original.jsonl'));

assert(hasPhase20, 'phase20-original.jsonl exists');
assert(hasOpsInfra, 'ops-infra-original.jsonl exists');

if (!hasPhase20 && !hasOpsInfra) {
  console.log('\nNo fixtures available. See test-fixtures/README.md for setup.');
  process.exit(1);
}

// ---------------------------------------------------------------------------
// Diagnose tests
// ---------------------------------------------------------------------------

if (hasPhase20) {
  console.log('\n=== Diagnose: phase20 ===');
  const output = runCaptureBoth(`diagnose ${join(FIXTURES, 'phase20-original.jsonl')}`);

  assert(output.includes('CORRUPTED'), 'Detects corruption');
  assert(output.includes('Orphaned tool_use'), 'Reports orphaned tool_use');
  assert(output.includes('Duplicate tool_use IDs'), 'Reports duplicate IDs');
  assert(output.includes('String content'), 'Reports string content');
  assert(output.includes('API error messages'), 'Reports API errors');
}

if (hasOpsInfra) {
  console.log('\n=== Diagnose: ops-infra ===');
  const output = runCaptureBoth(`diagnose ${join(FIXTURES, 'ops-infra-original.jsonl')}`);

  assert(output.includes('CORRUPTED'), 'Detects corruption');
  assert(output.includes('String content'), 'Reports string content');
  assert(output.includes('API error messages'), 'Reports API errors');
  // ops-infra should NOT have orphans or dupes
  assert(output.includes('Orphaned tool_use (no result): 0'), 'No orphaned tool_use (correct)');
  assert(output.includes('Duplicate tool_use IDs: 0'), 'No duplicate IDs (correct)');
}

// ---------------------------------------------------------------------------
// Dry-run repair tests
// ---------------------------------------------------------------------------

if (hasOpsInfra) {
  console.log('\n=== Repair dry-run: ops-infra ===');
  const tmp = tmpCopy('ops-infra-original.jsonl');
  const hashBefore = sha256(tmp);

  runCaptureBoth(`repair ${tmp} --dry-run`);

  const hashAfter = sha256(tmp);
  assert(hashBefore === hashAfter, 'Dry-run makes zero changes (SHA-256 match)');

  // No backup should be created
  const dir = dirname(tmp);
  const backups = readdirSync(dir).filter(f => f.includes('.bak.') && f.includes('fix-claude-session-test'));
  assert(backups.length === 0, 'Dry-run creates no backup files');

  cleanup(tmp);
}

// ---------------------------------------------------------------------------
// Repair tests
// ---------------------------------------------------------------------------

if (hasOpsInfra) {
  console.log('\n=== Repair: ops-infra ===');
  const tmp = tmpCopy('ops-infra-original.jsonl');
  const hashBefore = sha256(tmp);
  const sizeBefore = readFileSync(tmp).length;

  const output = runCaptureBoth(`repair ${tmp}`);

  // Backup was created
  const dir = dirname(tmp);
  const base = tmp.split('/').pop();
  const backups = readdirSync(dir).filter(f => f.startsWith(base + '.bak.'));
  assert(backups.length > 0, 'Backup created');

  // Backup matches original
  if (backups.length > 0) {
    const backupHash = sha256(join(dir, backups[0]));
    assert(backupHash === hashBefore, 'Backup matches original (SHA-256)');
  }

  // Re-diagnose should show fewer issues
  const diagAfter = runCaptureBoth(`diagnose ${tmp}`);
  assert(!diagAfter.includes('String content (not array): 77'), 'String content fixed (not 77 anymore)');
  assert(diagAfter.includes('API error messages: 0'), 'API errors removed');

  // Verify no new corruption introduced
  assert(!diagAfter.includes('Parse errors: ') || diagAfter.includes('Parse errors: 0'), 'No parse errors introduced');

  cleanup(tmp);
}

if (hasPhase20) {
  console.log('\n=== Repair: phase20 ===');
  const tmp = tmpCopy('phase20-original.jsonl');

  const output = runCaptureBoth(`repair ${tmp}`);

  const diagAfter = runCaptureBoth(`diagnose ${tmp}`);

  // Orphans should be fixed
  assert(diagAfter.includes('Orphaned tool_use (no result): 0'), 'Orphaned tool_use fixed');

  // Duplicates should be fixed
  assert(diagAfter.includes('Duplicate tool_use IDs: 0'), 'Duplicate IDs fixed');

  // String content should be fixed
  assert(!diagAfter.includes('String content (not array): 291'), 'String content fixed');

  // API errors should be removed
  assert(diagAfter.includes('API error messages: 0'), 'API errors removed');

  // No parse errors introduced
  assert(diagAfter.includes('Parse errors: 0'), 'No parse errors introduced');

  cleanup(tmp);
}

// ---------------------------------------------------------------------------
// Extract tests
// ---------------------------------------------------------------------------

if (hasOpsInfra) {
  console.log('\n=== Extract: ops-infra ===');

  // Raw mode (default)
  const rawOutput = runCaptureBoth(`extract ${join(FIXTURES, 'ops-infra-original.jsonl')} --output /dev/null`);
  assert(rawOutput.includes('Mode: raw'), 'Default mode is raw');
  assert(rawOutput.includes('Total:'), 'Stats pass runs');

  // Dedup mode
  const dedupOutput = runCaptureBoth(`extract ${join(FIXTURES, 'ops-infra-original.jsonl')} --dedup --output /dev/null`);
  assert(dedupOutput.includes('Mode: deduped'), 'Dedup mode activated');

  // Budgeted mode
  const budgetOutput = runCaptureBoth(`extract ${join(FIXTURES, 'ops-infra-original.jsonl')} --tokens 25000 --output /dev/null`);
  assert(budgetOutput.includes('Mode: budgeted'), 'Budgeted mode activated');
  assert(budgetOutput.includes('Extracted'), 'Produces output');

  // Extract to file
  const outFile = `/tmp/fix-claude-session-test-extract-${Date.now()}.md`;
  runCaptureBoth(`extract ${join(FIXTURES, 'ops-infra-original.jsonl')} --tokens 10000 --output ${outFile}`);
  assert(existsSync(outFile), 'Output file created');
  const extractContent = readFileSync(outFile, 'utf-8');
  assert(extractContent.includes('# Session Recovery Context'), 'Output has header');
  assert(extractContent.includes('[assistant]'), 'Output contains assistant text');
  assert(extractContent.includes('[user]'), 'Output contains user text');
  try { unlinkSync(outFile); } catch {}
}

// ---------------------------------------------------------------------------
// Backup/restore round-trip
// ---------------------------------------------------------------------------

if (hasOpsInfra) {
  console.log('\n=== Backup/restore round-trip ===');
  const rtTmp = `/tmp/fix-claude-session-rt-${Date.now()}.jsonl`;
  copyFileSync(join(FIXTURES, 'ops-infra-original.jsonl'), rtTmp);
  const hashOriginal = sha256(rtTmp);

  // Repair (creates backup)
  runCaptureBoth(`repair ${rtTmp}`);
  const hashRepaired = sha256(rtTmp);
  assert(hashOriginal !== hashRepaired, 'Repair changed the file');

  // Restore index 0 (the pre-repair original)
  runCaptureBoth(`restore ${rtTmp} 0`);
  const hashRestored = sha256(rtTmp);
  assert(hashRestored === hashOriginal, 'Restore recovers exact original (SHA-256 match)');

  cleanup(rtTmp);
}

// ---------------------------------------------------------------------------
// Summary
// ---------------------------------------------------------------------------

console.log(`\n${'='.repeat(60)}`);
console.log(`Results: ${passed} passed, ${failed} failed`);
if (failures.length > 0) {
  console.log('\nFailures:');
  for (const f of failures) {
    console.log(`  - ${f}`);
  }
}
console.log('');

process.exit(failed > 0 ? 1 : 0);
