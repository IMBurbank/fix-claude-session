# fix-claude-session

## Project Overview

CLI tool to diagnose, repair, and extract context from corrupted Claude Code session JSONL files. Published as an npm package (`npx fix-claude-session`). Zero dependencies — Node.js standard library only.

## Origin & Context

This tool was built from direct debugging experience with two corrupted Claude Code sessions in a Docker container running v2.1.85. The debugging session explored every known corruption type and attempted multiple repair strategies. Key learnings are documented below.

## Architecture

Single file: `fix-claude-session.mjs`. Five commands:
- `diagnose` — scan and report all corruption types (+ `--scan-dir` for bulk)
- `repair` — multi-pass repair pipeline with backup (+ `--dry-run`)
- `extract` — progressive context extraction (raw → dedup → budgeted)
- `backups` — list available backups for a session
- `restore` — restore from a backup (creates safety backup first)

## Known Corruption Types (from real-world debugging)

### 1. Orphaned tool_use (most common, usually fixable)
A `tool_use` block in an assistant message has no matching `tool_result` in the following user message. Caused by interrupted sessions (crash mid-tool-execution). Fix: inject synthetic `tool_result` with `is_error: true`.

### 2. Duplicate tool_use IDs (compaction bug)
Compaction creates new message entries that reuse tool_use IDs from earlier in the conversation. The API rejects duplicate IDs. Fix: rewrite later occurrences with new deterministic IDs (SHA-256 of old_id + line_number), update corresponding tool_results within ±20 lines.

### 3. String content format (voice/dictation input)
Some input methods store `message.content` as a plain string instead of `[{type: "text", text: "..."}]`. During compaction, the merge logic can't combine string-content with array-content messages, producing consecutive same-role entries that violate the API's alternation requirement. Fix: normalize all string content to array format.

### 4. API error messages in JSONL
Entries with `isApiErrorMessage: true` get replayed on resume, polluting the conversation. Fix: remove them.

### 5. Consecutive same-role messages (symptom, not root cause)
The API requires strict user/assistant alternation. Consecutive same-role entries are a symptom of the above corruptions. Claude Code is supposed to merge these before sending to the API, but when the merge logic fails (due to string content, metadata interruptions, etc.), it produces 400 errors. Note: some consecutive same-role in the JSONL is NORMAL (Claude Code splits assistant responses into multiple entries for thinking/text/tool_use). Only flag as an issue when count is very high (>100).

### 6. Broken parentUuid chains
Entries reference parentUuid values that don't exist in the file. Severs the conversation tree. Not yet implemented in repair.

### 7. Thinking block interleaving (not yet implemented)
Streaming corruption can interleave thinking blocks into content arrays. Causes "thinking blocks cannot be modified" API errors. See: github.com/miteshashar/claude-code-thinking-blocks-fix

### 8. Corrupt/truncated JSON lines (not yet implemented)
Crash mid-write can produce truncated JSON on the last line. Should detect and remove.

## JSONL Format Reference

Each line is a JSON object. Key fields:
- `type`: "user", "assistant", "system", "progress", "queue-operation", "file-history-snapshot", "last-prompt", "custom-title", "worktree-state"
- `uuid`: unique ID for this entry
- `parentUuid`: points to parent in conversation tree
- `sessionId`: which session this belongs to
- `timestamp`: ISO 8601
- `message`: { role, content, model, stop_reason, ... }
- `message.content`: array of blocks [{type: "text"/"tool_use"/"tool_result", ...}] or sometimes a plain string (the bug)
- `isApiErrorMessage`: boolean, marks synthetic error entries
- `isSidechain`: boolean
- `isCompactSummary`: boolean

Tool use blocks: `{type: "tool_use", id: "toolu_...", name: "Bash", input: {...}}`
Tool result blocks: `{type: "tool_result", tool_use_id: "toolu_...", content: "...", is_error: bool}`

Session files live at: `~/.claude/projects/<mangled-path>/<session-uuid>.jsonl`
Subagents at: `~/.claude/projects/<mangled-path>/<session-uuid>/subagents/agent-*.jsonl`
Compaction files: `agent-acompact-*.jsonl` in the subagents directory
Plan files: `~/.claude/plans/*.md` (anonymous, ephemeral, not session-scoped)
Memory files: `~/.claude/projects/<project>/memory/MEMORY.md`

## Extract Algorithm Design (v0.1.0 — implemented)

The extract command recovers conversation context for transplanting into a new session.

**Three modes (progressive pressure):**
1. **Raw** (default, no `--tokens`): Strip API errors, output everything. For 1M token models where you want full recovery.
2. **Deduped** (`--dedup`): Also collapse repeated file reads (keep last per file) and web fetches (keep last per URL). Web searches always kept.
3. **Budgeted** (`--tokens N`): Fit into N tokens. Auto-dedup if raw doesn't fit, then progressive truncation:
   - Level 1: Drop all tool results
   - Level 2: Truncate tool call inputs to 150 chars
   - Level 3: Drop tool calls from head (keep tail)
   - Level 4: Truncate text blocks from head to 500 chars
   - Level 5: Drop text blocks from head (last resort, preserves tail)

**Stats pass** runs first and reports:
- Text blocks/tokens, tool calls/tokens, tool results/tokens
- Unique files read, how many read multiple times, dedup savings
- Web searches and unique fetch URLs
- Chosen mode and reasoning

**Key design decisions:**
- Tool results ARE included in raw/dedup modes (they contain research context — web search results, file contents that informed decisions)
- Dedup only applies to file reads and web fetches, not web searches (each search is unique research)
- Budget implies dedup ONLY if raw doesn't fit — never lossy when unnecessary
- The user's model context window is the real constraint, not our arbitrary limit

**Tested against real fixtures:**
- phase20 (67MB): raw=~2M tokens, dedup saves 285K, budgeted@25K=535 entries
- ops-infra (38MB): raw=~502K tokens, dedup saves 109K, budgeted@25K=535 entries

## Competitive Landscape

No existing tool covers the full diagnose → repair → extract pipeline:
- **neilopet gist**: orphaned tool_use + parentUuid only
- **claude-code-thinking-blocks-fix**: thinking block interleaving only
- **cozempic** (11k downloads): context pruning, not corruption repair
- **contextspectre**: browsing/health scoring, not repair
- **claude-repair** (PyPI): unclear scope, v0.1.0

Key gaps we fill: string content normalization, duplicate ID dedup, multi-pass repair, smart context extraction fallback.

## TODO / Roadmap

### v0.1.0 (current)
- [x] Diagnose: all corruption types detected
- [x] Repair: orphans, dupes, string content, API errors
- [x] Extract: priority-based context extraction with token budget
- [x] Scan directory mode
- [x] Backup with SHA-256 verification

### v0.2.0
- [ ] Add tests using real corrupted session fixtures (see test-fixtures/README.md)
- [ ] Handle truncated JSON lines (crash mid-write)
- [ ] Detect and report broken parentUuid chains
- [ ] Include plan files in extract: scan `~/.claude/plans/*.md` for content matching session topics
- [ ] Plan file association: plans have random names (e.g., `floating-mapping-mccarthy.md`) — need heuristic to associate with sessions (timestamp proximity, content matching)
- [ ] Extract: scan for subagent `acompact-*.jsonl` files and include their summaries
- [ ] Test on more real-world corruption cases

### v0.3.0
- [ ] Thinking block interleaving repair
- [ ] parentUuid chain repair
- [ ] sessions-index.json reconstruction (sessions vanishing from --resume)
- [ ] `--verbose` flag for diagnose showing per-entry details
- [ ] Machine-readable output (JSON) for diagnose

### Future
- [ ] Claude Code plugin integration (if plugin API opens up)
- [ ] Preventive mode: validate session health before it breaks
- [ ] `watch` mode: monitor session files for corruption in real-time

## Development

```bash
# Test locally
node fix-claude-session.mjs diagnose test-fixtures/phase20-pre-fix.jsonl
node fix-claude-session.mjs repair test-fixtures/phase20-pre-fix.jsonl --dry-run
node fix-claude-session.mjs extract test-fixtures/phase20-pre-fix.jsonl --output /tmp/recovery.md

# Publish
npm publish --access public
```

## Key Insight from Debugging

Not all session corruption is in the JSONL. Some corruption lives in Claude Code's internal conversation reconstruction logic — how it builds the message list from the parentUuid tree, applies compaction, and merges consecutive same-role entries. When this reconstruction fails, no amount of JSONL surgery can fix it. The `extract` command exists for these cases: recover the knowledge, start a new session.
