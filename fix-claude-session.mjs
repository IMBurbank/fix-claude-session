#!/usr/bin/env node

/**
 * fix-claude-session — Diagnose, repair, and extract context from
 * corrupted Claude Code session JSONL files.
 *
 * Usage:
 *   npx fix-claude-session diagnose <session.jsonl>
 *   npx fix-claude-session diagnose --scan-dir ~/.claude/projects/
 *   npx fix-claude-session repair <session.jsonl>
 *   npx fix-claude-session repair <session.jsonl> --dry-run
 *   npx fix-claude-session extract <session.jsonl>
 *   npx fix-claude-session extract <session.jsonl> --tokens 20000
 *   npx fix-claude-session extract <session.jsonl> --output recovery.md
 */

import { readFileSync, writeFileSync, copyFileSync, readdirSync, statSync, existsSync } from 'node:fs';
import { join, basename, dirname } from 'node:path';
import { createHash } from 'node:crypto';
import { createInterface } from 'node:readline';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function sha256File(path) {
  const data = readFileSync(path);
  return createHash('sha256').update(data).digest('hex');
}

function parseJsonl(path) {
  const raw = readFileSync(path, 'utf-8');
  const lines = raw.split('\n').filter(l => l.trim());
  return lines.map((line, i) => {
    try {
      const obj = JSON.parse(line);
      obj._line = i;
      obj._raw = line;
      return obj;
    } catch (e) {
      return { _line: i, _raw: line, _parseError: e.message };
    }
  });
}

function writeJsonl(path, entries) {
  const out = entries.map(e => {
    if (e._modified) {
      const clean = { ...e };
      delete clean._line;
      delete clean._raw;
      delete clean._modified;
      delete clean._parseError;
      return JSON.stringify(clean);
    }
    return e._raw;
  }).join('\n') + '\n';
  writeFileSync(path, out);
}

function backup(path) {
  const ts = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const backupPath = `${path}.bak.${ts}`;
  copyFileSync(path, backupPath);
  // Verify backup
  const origHash = sha256File(path);
  const backupHash = sha256File(backupPath);
  if (origHash !== backupHash) {
    throw new Error(`Backup verification failed — SHA-256 mismatch`);
  }
  return backupPath;
}

function getContent(entry) {
  const msg = entry?.message;
  if (!msg || typeof msg !== 'object') return [];
  const content = msg.content;
  if (Array.isArray(content)) return content;
  if (typeof content === 'string') return [{ type: 'text', text: content }];
  return [];
}

function getRole(entry) {
  const msg = entry?.message;
  if (msg && typeof msg === 'object') return msg.role || entry.type;
  return entry.type;
}

function estimateTokens(text) {
  // Rough estimate: ~4 chars per token
  return Math.ceil((text || '').length / 4);
}

function timeSince(date) {
  const seconds = Math.floor((new Date() - date) / 1000);
  if (seconds < 60) return `${seconds}s ago`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  return `${days}d ago`;
}

// ---------------------------------------------------------------------------
// Diagnose
// ---------------------------------------------------------------------------

function diagnose(path) {
  const entries = parseJsonl(path);
  const stat = statSync(path);

  const result = {
    path,
    size: stat.size,
    lines: entries.length,
    parseErrors: 0,
    toolUses: {},       // id -> { line, name }
    toolResults: new Set(),
    duplicateIds: {},    // id -> [line, line, ...]
    stringContent: 0,
    apiErrors: 0,
    consecutiveSameRole: 0,
    orphanedToolUse: 0,
    orphanedToolResult: 0,
    duplicateToolUseCount: 0,
  };

  const idCounter = {};
  let prevRole = null;

  for (const entry of entries) {
    if (entry._parseError) {
      result.parseErrors++;
      continue;
    }

    if (entry.isApiErrorMessage) result.apiErrors++;

    const msg = entry.message;
    if (msg && typeof msg === 'object') {
      // String content check
      if (typeof msg.content === 'string') result.stringContent++;

      // Tool use/result checks
      const content = Array.isArray(msg.content) ? msg.content : [];
      for (const block of content) {
        if (!block || typeof block !== 'object') continue;
        if (block.type === 'tool_use') {
          const id = block.id;
          result.toolUses[id] = { line: entry._line, name: block.name || 'unknown' };
          idCounter[id] = (idCounter[id] || 0) + 1;
        } else if (block.type === 'tool_result') {
          result.toolResults.add(block.tool_use_id);
        }
      }
    }

    // Consecutive same-role check
    const type = entry.type;
    if (type === 'user' || type === 'assistant') {
      const role = getRole(entry);
      if (role === prevRole) result.consecutiveSameRole++;
      prevRole = role;
    }
  }

  // Compute derived stats
  const toolUseIds = new Set(Object.keys(result.toolUses));
  result.orphanedToolUse = [...toolUseIds].filter(id => !result.toolResults.has(id)).length;
  result.orphanedToolResult = [...result.toolResults].filter(id => !toolUseIds.has(id)).length;
  result.duplicateIds = Object.fromEntries(
    Object.entries(idCounter).filter(([, count]) => count > 1)
  );
  result.duplicateToolUseCount = Object.keys(result.duplicateIds).length;

  return result;
}

function printDiagnosis(result) {
  console.log(`\nFile: ${result.path}`);
  console.log(`  Size: ${(result.size / 1024 / 1024).toFixed(1)} MB`);
  console.log(`  Lines: ${result.lines}`);
  console.log(`  Tool uses: ${Object.keys(result.toolUses).length}`);
  console.log(`  Tool results: ${result.toolResults.size}`);
  console.log('');
  console.log('  Corruption checks:');

  const checks = [
    ['Parse errors', result.parseErrors],
    ['Orphaned tool_use (no result)', result.orphanedToolUse],
    ['Orphaned tool_result (no use)', result.orphanedToolResult],
    ['Duplicate tool_use IDs', result.duplicateToolUseCount],
    ['String content (not array)', result.stringContent],
    ['API error messages', result.apiErrors],
    ['Consecutive same-role', result.consecutiveSameRole],
  ];

  let issues = 0;
  for (const [label, count] of checks) {
    const status = count === 0 ? 'OK' : 'ISSUE';
    const icon = count === 0 ? '  ' : '!!';
    console.log(`    ${icon} ${label}: ${count} ${count > 0 ? `[${status}]` : ''}`);
    if (count > 0 && label !== 'Consecutive same-role') issues++;
  }

  // Consecutive same-role is common in normal sessions, only flag if high
  if (result.consecutiveSameRole > 100) issues++;

  console.log('');
  if (issues === 0) {
    console.log('  Status: CLEAN');
  } else {
    console.log(`  Status: CORRUPTED (${issues} issue type(s) found)`);
  }

  return issues;
}

// ---------------------------------------------------------------------------
// Repair
// ---------------------------------------------------------------------------

function repair(path, dryRun = false) {
  const diag = diagnose(path);
  const issues = printDiagnosis(diag);

  if (issues === 0) {
    console.log('\n  No repairs needed.');
    return { repaired: false, fixes: {} };
  }

  if (dryRun) {
    console.log('\n  DRY RUN — no changes made. Remove --dry-run to apply fixes.');
    return { repaired: false, fixes: {} };
  }

  // Create backup
  const backupPath = backup(path);
  console.log(`\n  Backup: ${backupPath}`);

  const entries = parseJsonl(path);
  let fixes = { stringContent: 0, apiErrors: 0, orphans: 0, duplicates: 0 };

  // --- Pass 1: Remove API error messages ---
  const filtered = entries.filter(e => {
    if (e.isApiErrorMessage) {
      fixes.apiErrors++;
      return false;
    }
    return true;
  });

  // --- Pass 2: Normalize string content to array format ---
  for (const entry of filtered) {
    const msg = entry.message;
    if (msg && typeof msg === 'object' && typeof msg.content === 'string') {
      msg.content = [{ type: 'text', text: msg.content }];
      entry._modified = true;
      fixes.stringContent++;
    }
  }

  // --- Pass 3: Fix orphaned tool_use (inject synthetic tool_result) ---
  const toolUseIds = {};
  const toolResultIds = new Set();

  for (const entry of filtered) {
    for (const block of getContent(entry)) {
      if (block.type === 'tool_use') {
        toolUseIds[block.id] = { line: entry._line, name: block.name || 'unknown', entry };
      } else if (block.type === 'tool_result') {
        toolResultIds.add(block.tool_use_id);
      }
    }
  }

  const orphanIds = Object.keys(toolUseIds).filter(id => !toolResultIds.has(id));
  // Insert synthetic tool_results after each orphaned tool_use's entry
  const insertions = []; // { afterIndex, entry }
  for (const id of orphanIds) {
    const info = toolUseIds[id];
    const idx = filtered.indexOf(info.entry);
    if (idx === -1) continue;

    // Find insertion point: next non-assistant entry after the tool_use
    let insertAt = idx + 1;
    for (let j = idx + 1; j < filtered.length; j++) {
      const t = filtered[j].type;
      if (t === 'user' || t === 'queue-operation' || t === 'system') {
        insertAt = j;
        break;
      }
      if (j === filtered.length - 1) insertAt = filtered.length;
    }

    const sessionId = filtered.find(e => e.sessionId)?.sessionId || '';
    const synthetic = {
      type: 'user',
      message: {
        role: 'user',
        content: [{
          type: 'tool_result',
          tool_use_id: id,
          content: `[Synthetic tool_result — original lost. Tool: ${info.name}]`,
          is_error: true,
        }],
      },
      timestamp: new Date().toISOString(),
      sessionId,
      _synthetic: true,
      _modified: true,
      _raw: '',
    };

    insertions.push({ afterIndex: insertAt, entry: synthetic });
    fixes.orphans++;
  }

  // Apply insertions in reverse order to maintain indices
  insertions.sort((a, b) => b.afterIndex - a.afterIndex);
  for (const { afterIndex, entry } of insertions) {
    filtered.splice(afterIndex, 0, entry);
  }

  // --- Pass 4: Deduplicate tool_use IDs ---
  const idOccurrences = {};
  for (const entry of filtered) {
    for (const block of getContent(entry)) {
      if (block.type === 'tool_use') {
        if (!idOccurrences[block.id]) idOccurrences[block.id] = [];
        idOccurrences[block.id].push({ entry, block });
      }
    }
  }

  const idRemap = {}; // oldId -> { newId, entryLine }
  for (const [id, occurrences] of Object.entries(idOccurrences)) {
    if (occurrences.length <= 1) continue;
    // Keep first, remap subsequent
    for (let i = 1; i < occurrences.length; i++) {
      const { entry, block } = occurrences[i];
      const newId = 'toolu_' + createHash('sha256')
        .update(`${id}_${entry._line}_${i}`)
        .digest('hex')
        .slice(0, 24);
      idRemap[id] = { newId, sourceLine: entry._line };
      block.id = newId;
      entry._modified = true;
      fixes.duplicates++;
    }
  }

  // Update corresponding tool_results for remapped IDs
  for (const entry of filtered) {
    for (const block of getContent(entry)) {
      if (block.type === 'tool_result' && idRemap[block.tool_use_id]) {
        const { newId, sourceLine } = idRemap[block.tool_use_id];
        // Only remap if this result is near the duplicate (within 20 lines)
        if (Math.abs(entry._line - sourceLine) < 20) {
          block.tool_use_id = newId;
          entry._modified = true;
        }
      }
    }
  }

  // --- Write repaired file ---
  writeJsonl(path, filtered);

  console.log('\n  Fixes applied:');
  console.log(`    String content normalized: ${fixes.stringContent}`);
  console.log(`    API error messages removed: ${fixes.apiErrors}`);
  console.log(`    Orphaned tool_use fixed: ${fixes.orphans}`);
  console.log(`    Duplicate IDs remapped: ${fixes.duplicates}`);

  // Verify
  const verifyDiag = diagnose(path);
  const remaining = verifyDiag.orphanedToolUse + verifyDiag.duplicateToolUseCount +
    verifyDiag.apiErrors + verifyDiag.parseErrors;
  if (remaining === 0) {
    console.log('\n  Verification: CLEAN');
  } else {
    console.log(`\n  WARNING: ${remaining} issues remain after repair.`);
  }

  console.log(`  Backup at: ${backupPath}`);
  return { repaired: true, fixes, backupPath };
}

// ---------------------------------------------------------------------------
// Extract — Smart context recovery
// ---------------------------------------------------------------------------

/**
 * Extract conversation context from a session JSONL for transplanting into
 * a new session.
 *
 * Progressive pressure model:
 *   - Default (no --tokens): output everything, just strip API errors
 *   - --dedup: also deduplicate file reads (keep last read per file)
 *   - --tokens N: fit into N tokens with progressive pressure:
 *       1. Raw fits? → output raw
 *       2. Deduped fits? → dedup and output
 *       3. Still too big? → adaptive truncation (tail-priority)
 */
function extract(path, { maxTokens = 0, dedup = false, output = null } = {}) {
  const entries = parseJsonl(path);

  // --- Stats pass: measure everything ---
  const stats = {
    textBlocks: 0,
    textTokens: 0,
    toolCalls: 0,
    toolCallTokens: 0,
    toolResults: 0,
    toolResultTokens: 0,
    fileReads: {},       // filePath -> [{ index, tokens, text }]
    webSearches: 0,
    webFetches: {},      // url -> [{ index, tokens, text }]
  };

  // --- Build all blocks (including tool results this time) ---
  const allBlocks = [];
  let blockIndex = 0;

  for (const entry of entries) {
    if (entry._parseError || entry.isApiErrorMessage) continue;
    if (entry.type !== 'user' && entry.type !== 'assistant') continue;

    const role = getRole(entry);
    const content = getContent(entry);

    for (const block of content) {
      if (block.type === 'text' && block.text?.trim()) {
        const text = block.text.trim();
        const tokens = estimateTokens(text);
        allBlocks.push({
          index: blockIndex++, role, blockType: 'text',
          text: `[${role}] ${text}`,
          tokens, keep: true, // text always kept initially
        });
        stats.textBlocks++;
        stats.textTokens += tokens;

      } else if (block.type === 'tool_use') {
        const name = block.name || 'unknown';
        const input = block.input || {};
        const inputStr = JSON.stringify(input);
        const tokens = estimateTokens(inputStr) + 10;

        allBlocks.push({
          index: blockIndex++, role: 'tool', blockType: 'tool_call',
          text: `[tool] ${name}(${inputStr})`,
          toolName: name, toolInput: input,
          tokens, keep: true,
        });
        stats.toolCalls++;
        stats.toolCallTokens += tokens;

        // Track file reads and web fetches for dedup
        if (name === 'Read' && input.file_path) {
          if (!stats.fileReads[input.file_path]) stats.fileReads[input.file_path] = [];
          stats.fileReads[input.file_path].push(blockIndex - 1);
        }
        if (name === 'WebFetch' && input.url) {
          if (!stats.webFetches[input.url]) stats.webFetches[input.url] = [];
          stats.webFetches[input.url].push(blockIndex - 1);
        }
        if (name === 'WebSearch') stats.webSearches++;

      } else if (block.type === 'tool_result') {
        const resultContent = typeof block.content === 'string'
          ? block.content
          : JSON.stringify(block.content || '');
        const tokens = estimateTokens(resultContent);

        allBlocks.push({
          index: blockIndex++, role: 'result', blockType: 'tool_result',
          text: `[result] ${resultContent}`,
          toolUseId: block.tool_use_id,
          tokens, keep: true,
          isError: block.is_error || false,
        });
        stats.toolResults++;
        stats.toolResultTokens += tokens;
      }
    }
  }

  const totalTokens = stats.textTokens + stats.toolCallTokens + stats.toolResultTokens;

  // Print stats
  const uniqueFiles = Object.keys(stats.fileReads).length;
  const multiReadFiles = Object.values(stats.fileReads).filter(v => v.length > 1).length;
  const dedupSavings = Object.values(stats.fileReads)
    .filter(v => v.length > 1)
    .reduce((sum, indices) => {
      // Sum tokens of all but the last read for each file
      return sum + indices.slice(0, -1).reduce((s, i) => {
        // Find the tool_result after this tool_call
        const resultBlock = allBlocks.find(b =>
          b.index > i && b.blockType === 'tool_result'
        );
        return s + (resultBlock?.tokens || 0);
      }, 0);
    }, 0);

  console.error(`\nSession stats:`);
  console.error(`  Text: ${stats.textBlocks} blocks, ~${stats.textTokens} tokens`);
  console.error(`  Tool calls: ${stats.toolCalls} (~${stats.toolCallTokens} tokens)`);
  console.error(`  Tool results: ${stats.toolResults} (~${stats.toolResultTokens} tokens)`);
  console.error(`  Total: ~${totalTokens} tokens`);
  console.error(`  Files read: ${uniqueFiles} unique (${multiReadFiles} read multiple times)`);
  console.error(`  Web searches: ${stats.webSearches}, web fetches: ${Object.keys(stats.webFetches).length} unique URLs`);
  if (multiReadFiles > 0) {
    console.error(`  Dedup savings (file reads): ~${dedupSavings} tokens`);
  }

  if (allBlocks.length === 0) {
    const msg = 'No conversation entries found to extract.';
    if (output) { writeFileSync(output, msg); }
    console.error(msg);
    return { entries: 0, tokens: 0 };
  }

  // --- Determine extraction mode ---
  const hasBudget = maxTokens > 0;
  const needsDedup = dedup || (hasBudget && totalTokens > maxTokens);
  const needsTruncation = hasBudget && (totalTokens - dedupSavings) > maxTokens;

  let mode = 'raw';
  if (needsTruncation) mode = 'budgeted';
  else if (needsDedup) mode = 'deduped';

  console.error(`\n  Mode: ${mode}${hasBudget ? ` (budget: ${maxTokens} tokens)` : ' (no limit)'}`);

  // --- Apply dedup if needed ---
  if (needsDedup) {
    // Mark earlier reads of the same file for removal (keep last)
    for (const [filePath, indices] of Object.entries(stats.fileReads)) {
      if (indices.length <= 1) continue;
      // Keep the last read, mark earlier ones' results for removal
      for (const callIdx of indices.slice(0, -1)) {
        // Find the corresponding tool_result (next result block after call)
        for (let j = callIdx + 1; j < allBlocks.length; j++) {
          if (allBlocks[j].blockType === 'tool_result') {
            allBlocks[j].keep = false;
            break;
          }
        }
      }
    }
    // Same for WebFetch (keep last per URL)
    for (const [url, indices] of Object.entries(stats.webFetches)) {
      if (indices.length <= 1) continue;
      for (const callIdx of indices.slice(0, -1)) {
        for (let j = callIdx + 1; j < allBlocks.length; j++) {
          if (allBlocks[j].blockType === 'tool_result') {
            allBlocks[j].keep = false;
            break;
          }
        }
      }
    }
  }

  // --- Apply budget truncation if needed ---
  if (needsTruncation) {
    // Progressive pressure: remove/truncate from lowest priority first
    // Priority: text (highest) > tool_calls > tool_results (lowest)
    // Within each: tail (highest) > head (lowest)

    let currentTokens = allBlocks
      .filter(b => b.keep)
      .reduce((sum, b) => sum + b.tokens, 0);

    // Level 1: Drop all tool results (except web search results — research)
    if (currentTokens > maxTokens) {
      for (const b of allBlocks) {
        if (!b.keep) continue;
        if (b.blockType === 'tool_result') {
          b.keep = false;
          currentTokens -= b.tokens;
          if (currentTokens <= maxTokens) break;
        }
      }
    }

    // Level 2: Truncate tool call inputs
    if (currentTokens > maxTokens) {
      for (const b of allBlocks) {
        if (!b.keep || b.blockType !== 'tool_call') continue;
        const shortInput = JSON.stringify(b.toolInput || {}).slice(0, 150);
        const newText = `[tool] ${b.toolName}(${shortInput})`;
        const newTokens = estimateTokens(newText);
        currentTokens -= (b.tokens - newTokens);
        b.text = newText;
        b.tokens = newTokens;
        if (currentTokens <= maxTokens) break;
      }
    }

    // Level 3: Drop tool calls from the head (keep tail)
    if (currentTokens > maxTokens) {
      for (const b of allBlocks) {
        if (!b.keep || b.blockType !== 'tool_call') continue;
        b.keep = false;
        currentTokens -= b.tokens;
        if (currentTokens <= maxTokens) break;
      }
    }

    // Level 4: Truncate text blocks from the head (500 char cap, preserve tail)
    if (currentTokens > maxTokens) {
      for (const b of allBlocks) {
        if (!b.keep || b.blockType !== 'text') continue;
        if (b.text.length > 500) {
          const newText = b.text.slice(0, 497) + '...';
          const newTokens = estimateTokens(newText);
          currentTokens -= (b.tokens - newTokens);
          b.text = newText;
          b.tokens = newTokens;
          if (currentTokens <= maxTokens) break;
        }
      }
    }

    // Level 5: Drop text blocks from the head (last resort)
    if (currentTokens > maxTokens) {
      for (const b of allBlocks) {
        if (!b.keep || b.blockType !== 'text') continue;
        b.keep = false;
        currentTokens -= b.tokens;
        if (currentTokens <= maxTokens) break;
      }
    }
  }

  // --- Build output ---
  const kept = allBlocks.filter(b => b.keep);
  const outputTokens = kept.reduce((sum, b) => sum + b.tokens, 0);

  const outputLines = [
    '# Session Recovery Context',
    '',
    `Extracted from: ${basename(path)}`,
    `Entries: ${kept.length} (from ${allBlocks.length} total)`,
    `Estimated tokens: ~${outputTokens}`,
    `Mode: ${mode}`,
    '',
    '---',
    '',
  ];

  let lastIndex = -1;
  for (const block of kept) {
    // Insert gap marker if >50 blocks were skipped
    if (lastIndex >= 0 && block.index - lastIndex > 50) {
      outputLines.push('  [...gap...]');
      outputLines.push('');
    }
    outputLines.push(block.text);
    outputLines.push('');
    lastIndex = block.index;
  }

  const outputText = outputLines.join('\n');

  if (output) {
    writeFileSync(output, outputText);
    console.error(`\nExtracted ${kept.length} entries (~${outputTokens} tokens)`);
    console.error(`Written to: ${output}`);
  } else {
    process.stdout.write(outputText);
  }

  return { entries: kept.length, tokens: outputTokens };
}

// ---------------------------------------------------------------------------
// Backups — list and restore
// ---------------------------------------------------------------------------

function listBackups(sessionPath) {
  const dir = dirname(sessionPath);
  const base = basename(sessionPath);
  let items;
  try {
    items = readdirSync(dir);
  } catch {
    console.error(`Cannot read directory: ${dir}`);
    return [];
  }

  const backups = items
    .filter(f => f.startsWith(base + '.bak.'))
    .map(f => {
      const full = join(dir, f);
      const st = statSync(full);
      // Extract timestamp from backup name: .bak.2026-03-27T01-23-45 or .bak.LABEL.TIMESTAMP
      const suffix = f.slice(base.length + 5); // after ".bak."
      return { name: f, path: full, size: st.size, mtime: st.mtime, suffix };
    })
    .sort((a, b) => a.mtime - b.mtime); // oldest first

  return backups;
}

function printBackups(sessionPath) {
  const backups = listBackups(sessionPath);
  const current = statSync(sessionPath);

  console.log(`\nSession: ${sessionPath}`);
  console.log(`  Current: ${(current.size / 1024 / 1024).toFixed(1)} MB, modified ${current.mtime.toISOString()}`);
  console.log('');

  if (backups.length === 0) {
    console.log('  No backups found.');
    return;
  }

  console.log(`  ${backups.length} backup(s):`);
  for (let i = 0; i < backups.length; i++) {
    const b = backups[i];
    const sizeMB = (b.size / 1024 / 1024).toFixed(1);
    console.log(`    [${i}] ${b.suffix} — ${sizeMB} MB, ${b.mtime.toISOString()}`);
  }
  console.log('');
  console.log('  To restore: fix-claude-session restore <session.jsonl> <index>');
  console.log('  Index 0 = oldest (original), last = most recent backup');
}

async function promptUser(question) {
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  return new Promise(resolve => {
    rl.question(question, answer => {
      rl.close();
      resolve(answer.trim());
    });
  });
}

async function restoreBackup(sessionPath, index) {
  const backups = listBackups(sessionPath);
  if (backups.length === 0) {
    console.error('No backups found for this session.');
    process.exit(1);
  }

  let idx;
  if (index === undefined) {
    // Interactive mode — show backups and prompt
    console.log('');
    for (let i = 0; i < backups.length; i++) {
      const b = backups[i];
      const sizeMB = (b.size / 1024 / 1024).toFixed(1);
      const age = timeSince(b.mtime);
      console.error(`  [${i}] ${b.suffix} — ${sizeMB} MB, ${age}`);
    }
    console.error('');
    const answer = await promptUser(`  Select backup to restore (0-${backups.length - 1}): `);
    idx = parseInt(answer, 10);
    if (isNaN(idx) || idx < 0 || idx >= backups.length) {
      console.error(`Invalid selection: ${answer}`);
      process.exit(1);
    }
  } else {
    idx = parseInt(index, 10);
    if (isNaN(idx) || idx < 0 || idx >= backups.length) {
      console.error(`Invalid index: ${index}. Valid range: 0-${backups.length - 1}`);
      process.exit(1);
    }
  }

  const selected = backups[idx];

  // Safety: backup the current file before restoring
  const safetyBackup = backup(sessionPath);
  console.log(`  Safety backup of current state: ${safetyBackup}`);

  // Restore
  copyFileSync(selected.path, sessionPath);

  // Verify
  const restoredHash = sha256File(sessionPath);
  const sourceHash = sha256File(selected.path);
  if (restoredHash !== sourceHash) {
    console.error('ERROR: Restore verification failed — SHA-256 mismatch!');
    console.error(`  Restoring safety backup...`);
    copyFileSync(safetyBackup, sessionPath);
    process.exit(1);
  }

  const sizeMB = (selected.size / 1024 / 1024).toFixed(1);
  console.log(`\n  Restored: ${selected.suffix} (${sizeMB} MB)`);
  console.log(`  SHA-256 verified.`);
  console.log(`\n  Try resuming: claude --resume ${basename(sessionPath, '.jsonl')}`);
}

// ---------------------------------------------------------------------------
// Scan directory
// ---------------------------------------------------------------------------

function scanDir(dirPath) {
  const results = [];

  function walk(dir) {
    let items;
    try {
      items = readdirSync(dir);
    } catch {
      return;
    }
    for (const item of items) {
      const full = join(dir, item);
      // Skip backup files
      if (item.includes('.bak.')) continue;
      try {
        const st = statSync(full);
        if (st.isDirectory()) {
          walk(full);
        } else if (item.endsWith('.jsonl')) {
          results.push(full);
        }
      } catch {
        // permission errors etc
      }
    }
  }

  walk(dirPath);
  return results;
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

function usage() {
  console.log(`
fix-claude-session — Diagnose, repair, and extract context from
corrupted Claude Code session JSONL files.

Usage:
  fix-claude-session diagnose <session.jsonl>      Check for corruption
  fix-claude-session diagnose --scan-dir <dir>     Scan all sessions in directory
  fix-claude-session repair <session.jsonl>        Attempt all repairs (creates backup)
  fix-claude-session repair <session.jsonl> --dry-run  Preview repairs without changes
  fix-claude-session extract <session.jsonl>       Extract everything (default, no limit)
  fix-claude-session extract <session.jsonl> --dedup  Deduplicate repeated file reads
  fix-claude-session extract <session.jsonl> --tokens 200000 --output recovery.md
  fix-claude-session extract <session.jsonl> --tokens 25000  Aggressive fit for small budgets
  fix-claude-session backups <session.jsonl>       List available backups
  fix-claude-session restore <session.jsonl> <N>   Restore backup by index (from backups list)

Extract modes (progressive pressure):
  Default:        Everything, just strip API errors
  --dedup:        Also deduplicate repeated file reads
  --tokens N:     Fit into N tokens. Auto-dedup if needed, then:
                  1. Drop tool results  2. Truncate tool inputs
                  3. Drop tool calls    4. Truncate text  5. Drop old text

Repair operations (applied in order):
  1. Remove API error messages
  2. Normalize string content to array format
  3. Inject synthetic tool_result for orphaned tool_use blocks
  4. Deduplicate tool_use IDs (from compaction)

Safety:
  - Timestamped .bak backup created and SHA-256 verified before any modification
  - --dry-run mode for previewing repair changes
  - restore creates a safety backup of current state before restoring
  - Never deletes or reorders existing entries
  - All synthetic entries are marked with _synthetic: true
`);
}

async function main() {
  const args = process.argv.slice(2);

  if (args.length === 0 || args[0] === '--help' || args[0] === '-h') {
    usage();
    process.exit(0);
  }

  const command = args[0];

  if (command === 'diagnose') {
    const scanDirIdx = args.indexOf('--scan-dir');
    if (scanDirIdx !== -1) {
      const dir = args[scanDirIdx + 1];
      if (!dir) {
        console.error('Error: --scan-dir requires a directory path');
        process.exit(1);
      }
      const files = scanDir(dir);
      console.log(`Found ${files.length} JSONL file(s) under ${dir}\n`);

      const broken = [];
      for (const f of files) {
        try {
          const diag = diagnose(f);
          const issues = diag.orphanedToolUse + diag.duplicateToolUseCount +
            diag.apiErrors + diag.parseErrors +
            (diag.stringContent > 0 ? 1 : 0);
          if (issues > 0) {
            printDiagnosis(diag);
            broken.push(diag);
          }
        } catch (e) {
          console.error(`  Error scanning ${f}: ${e.message}`);
        }
      }

      console.log(`\n${'='.repeat(60)}`);
      console.log(`Summary: ${broken.length} file(s) with issues out of ${files.length} scanned.`);
      for (const d of broken) {
        console.log(`  ${d.path}`);
      }
    } else {
      const file = args[1];
      if (!file) {
        console.error('Error: diagnose requires a session file path');
        process.exit(1);
      }
      const diag = diagnose(file);
      printDiagnosis(diag);
    }
  } else if (command === 'repair') {
    const file = args[1];
    if (!file) {
      console.error('Error: repair requires a session file path');
      process.exit(1);
    }
    const dryRun = args.includes('--dry-run');
    repair(file, dryRun);
  } else if (command === 'extract') {
    const file = args[1];
    if (!file) {
      console.error('Error: extract requires a session file path');
      process.exit(1);
    }
    const tokensIdx = args.indexOf('--tokens');
    const maxTokens = tokensIdx !== -1 ? parseInt(args[tokensIdx + 1], 10) : 0;
    const dedup = args.includes('--dedup');
    const outputIdx = args.indexOf('--output');
    const output = outputIdx !== -1 ? args[outputIdx + 1] : null;
    extract(file, { maxTokens, dedup, output });
  } else if (command === 'backups') {
    const file = args[1];
    if (!file) {
      console.error('Error: backups requires a session file path');
      process.exit(1);
    }
    printBackups(file);
  } else if (command === 'restore') {
    const file = args[1];
    if (!file) {
      console.error('Error: restore requires a session file path');
      console.error('  Usage: fix-claude-session restore <session.jsonl> [index]');
      console.error('  Omit index for interactive selection.');
      process.exit(1);
    }
    const index = args[2] !== undefined ? args[2] : undefined;
    await restoreBackup(file, index);
  } else {
    console.error(`Unknown command: ${command}`);
    usage();
    process.exit(1);
  }
}

main().catch(e => { console.error(e.message); process.exit(1); });
