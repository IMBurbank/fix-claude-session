# fix-claude-session

Diagnose, repair, and recover context from corrupted Claude Code session files.

> **Beta (0.x)** — Always creates backups before any modification. If a repair doesn't work, restore your original in seconds. Worst case: it can't fix your session, but it'll extract your context so you lose minutes, not hours.

## Why this exists

Claude Code sessions accumulate context over time — decisions, reasoning, research, architectural plans, debugging insights. When a session corrupts, that context is trapped in a broken JSONL file. `/rewind` fails. `/compact` fails. Every message returns the same error:

```
API Error: 400 due to tool use concurrency issues.
Run /rewind to recover the conversation.
```

This tool was built from a real debugging session where two critical sessions corrupted simultaneously — one was actively working, the other was idle. Hours of architectural context, commit history, and in-progress plans were locked behind a 400 error. We needed that context to finish the work.

**Session doctor helps in two situations:**

1. **Corrupted sessions** — Your session throws 400 errors and `/rewind` doesn't help. Repair might fix it. If not, extract pulls out your context so a new session can continue where you left off.

2. **Context transplant** — You need to move context from one session to another (different project, different machine, context too large for the current model). Extract gives you a portable recovery file you can feed to any new session.

## How it works

It's fast and low-risk. The tool creates a verified backup before touching anything, and you can restore it instantly if needed. The whole diagnose → repair → extract cycle takes seconds, even on large (60MB+) sessions.

```
diagnose  →  What's wrong?
repair    →  Can we fix it? (backup created first)
extract   →  Pull out the context regardless
restore   →  Put it back if repair didn't help
```

## Install

```bash
# Run directly (no install needed)
npx fix-claude-session diagnose ~/.claude/projects/...

# Or install globally
npm install -g fix-claude-session
```

**Requires Node.js 18+** (if you have Claude Code, you have Node). Zero dependencies.

## Usage

### Diagnose — find what's broken

```bash
# Check a specific session
fix-claude-session diagnose <session.jsonl>

# Scan all sessions for issues
fix-claude-session diagnose --scan-dir ~/.claude/projects/
```

Reports: orphaned tool_use/tool_result pairs, duplicate tool_use IDs, string content format issues, API error messages, parse errors, and consecutive same-role violations.

### Repair — attempt to fix

```bash
# Preview what would be fixed (no changes)
fix-claude-session repair <session.jsonl> --dry-run

# Apply repairs (creates timestamped .bak backup first)
fix-claude-session repair <session.jsonl>
```

Repairs applied in order:
1. Remove API error messages (`isApiErrorMessage` entries)
2. Normalize string content to array format
3. Inject synthetic `tool_result` for orphaned `tool_use` blocks
4. Deduplicate tool_use IDs produced by compaction

**A note on repair:** Repair fixes real structural issues in the JSONL, but we haven't yet confirmed it fully resolves the 400 error in all cases. Some corruption lives deeper — in how Claude Code reconstructs conversations internally, not in the file structure itself. That said, the session was already broken, and repair can't make it worse. A backup is created and verified before any change. Try it — if it doesn't work, restore your backup in one command and fall back to extract.

### Extract — recover your context

Extract pulls your conversation history out of the session file so a new session can pick up where you left off. This is your safety net when repair can't save the session.

```bash
# Full extraction — everything, no limit (default)
fix-claude-session extract <session.jsonl> --output recovery.md

# Deduplicate repeated file reads (saves 20-40% on large sessions)
fix-claude-session extract <session.jsonl> --dedup --output recovery.md

# Fit into a specific token budget (for smaller context windows)
fix-claude-session extract <session.jsonl> --tokens 100000 --output recovery.md
```

Then in a new Claude Code session:
```
Read recovery.md — this is context from a crashed session.
Check git log for recent commits. Resume where it left off.
```

**Extract modes (progressive pressure):**

| Mode | Flag | What it does |
|------|------|-------------|
| Raw | *(default)* | Strips API errors, keeps everything else. Full recovery for 1M token models. |
| Deduped | `--dedup` | Also collapses repeated file reads (keeps last read per file). |
| Budgeted | `--tokens N` | Fits into N tokens. Auto-dedup if needed, then progressively drops tool results → tool inputs → tool calls → truncates text → drops old text. Always preserves the most recent context. |

The stats pass runs first and tells you exactly what you're working with:
```
Session stats:
  Text: 589 blocks, ~58,649 tokens
  Tool calls: 967 (~154,567 tokens)
  Tool results: 967 (~288,448 tokens)
  Total: ~501,664 tokens
  Files read: 7 unique (6 read multiple times)
  Dedup savings: ~108,684 tokens

  Mode: raw (no limit)
```

### Backups & Restore — undo anything

Every repair creates a timestamped, SHA-256 verified backup. List and restore them easily:

```bash
# See what backups exist
fix-claude-session backups <session.jsonl>

# Restore interactively (shows list, you pick)
fix-claude-session restore <session.jsonl>

# Restore directly by index
fix-claude-session restore <session.jsonl> 0
```

Restore creates its own safety backup before overwriting, so you can't accidentally lose the current state either. It's backups all the way down.

## Finding your session files

```bash
# Session files live here:
ls ~/.claude/projects/

# Find a session by content (e.g., a branch name or feature):
grep -rl "your-branch-name" ~/.claude/projects/ --include="*.jsonl"

# Find recently modified sessions:
find ~/.claude/projects/ -name "*.jsonl" -mmin -60 | head -10

# Find the largest sessions (most likely to have valuable context):
find ~/.claude/projects/ -name "*.jsonl" -not -name "*.bak.*" \
  -exec ls -lhS {} + 2>/dev/null | head -10
```

## Known corruption types

| Type | Cause | Detectable | Repairable |
|------|-------|-----------|------------|
| Orphaned tool_use | Session killed mid-tool-execution | Yes | Yes |
| Duplicate tool_use IDs | Compaction bug reuses IDs | Yes | Yes |
| String content format | Voice/dictation input, some clients | Yes | Yes |
| API error messages | Error entries replayed on resume | Yes | Yes |
| Consecutive same-role | Symptom of above issues | Yes | Partially |
| Broken parentUuid chains | Crash during write | Planned | Planned |
| Thinking block interleaving | Streaming corruption | Planned | Planned |
| Internal reconstruction failure | Claude Code runtime bug | No | No (use extract) |

## Known limitations

- **Some sessions can't be repaired at the JSONL level.** The corruption may be in Claude Code's internal conversation reconstruction — how it builds the message list from the parentUuid tree, applies compaction, and merges entries. When this logic fails, no amount of file surgery can fix it. Extract is your fallback.
- **No dry-run for "will this actually resume?"** — The tool can verify structural correctness but can't predict whether Claude Code will accept the repaired session. You have to try resuming it.
- **Concurrent corruption is real.** We've observed multiple sessions corrupting simultaneously (including idle ones), suggesting some corruption originates from Claude Code itself rather than from the session files. See [#39316](https://github.com/anthropics/claude-code/issues/39316).

## Related issues

- [anthropics/claude-code#39316](https://github.com/anthropics/claude-code/issues/39316) — Tool use concurrency 400 errors
- [miteshashar/claude-code-thinking-blocks-fix](https://github.com/miteshashar/claude-code-thinking-blocks-fix) — Thinking block interleaving fix

## License

MIT
