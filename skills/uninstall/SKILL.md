---
name: uninstall
description: Remove the tools crash-kit installed (from this project or all projects) and optionally the kit itself. Removes only what the kit's ledger recorded and never touches tools that existed before.
disable-model-invocation: true
argument-hint: "[--all] [--self] [--purge]"
---

# crash-kit uninstall

Arguments: `$ARGUMENTS`

1. Show what the kit installed:
   ```bash
   node "${CLAUDE_PLUGIN_ROOT}/scripts/kit.cjs" ledger
   ```
   Summarize per project: plugins, marketplaces, MCP servers, the git-exclude line, global CLIs.
   Say clearly that tools marked `external` in `check` are not in the ledger and stay installed.
2. If the arguments do not already decide it, ask with AskUserQuestion:
   - Scope: only this project / all projects / all projects and the kit itself.
   - Artifacts in `.crash-kit/` (dossiers, reports, repro files): keep (default) / delete.
3. Run the matching command:
   ```bash
   node "${CLAUDE_PLUGIN_ROOT}/scripts/kit.cjs" uninstall [--all] [--self] [--purge]
   ```
   - `--all`: every project in the ledger.
   - `--self`: also uninstall the crash-kit plugin and its marketplace. Only allowed together with `--all`, or when no other project is left.
   - `--purge`: delete `.crash-kit/` folders.
4. Report each removed item and each failure. A marketplace that another kit project still uses is kept, and only this project's declaration is removed. That is expected.
5. Tell the user to restart Claude Code so the removed plugins and MCP servers unload.

Note for the user: removing crash-kit through `/plugin` skips this cleanup. The ledger stays in
`~/.claude/crash-kit/ledger.json`. Reinstall the kit and run this command to clean up.
