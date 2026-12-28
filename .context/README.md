# `.context/` — feishu-vscode-bridge

Project-local memory for **feishu-vscode-bridge**. The global operating contract lives at `~/.agents/brain/AGENTS.md` and wins on conflict.

Read order:

1. `~/.agents/brain/AGENTS.md` + global `.context/` (shared rules, cross-project decisions/lessons)
2. `.context/PROJECT_STATE.md` — project handoff state (read at start, update with `brain handoff --project . ...` at end)
3. `.context/DECISIONS.md` — project-only locked decisions (`brain decision --scope project ...`)
4. `.context/LESSONS.md` — project-only lessons (`brain lesson --scope project ...`)
