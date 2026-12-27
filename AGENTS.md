# Repository Guidelines

## Project Structure & Module Organization
`bitsearch` is a single-package TypeScript app with a split frontend/backend layout. Put server code in `src/server/` (`http/`, `mcp/`, `providers/`, `repos/`, `db/`), shared contracts in `src/shared/`, and the React admin UI in `src/web/` plus `src/web/components/`. Build output goes to `dist/` (`dist/public` for Vite assets, `dist/server` for Node entrypoints). Runtime SQLite files live in `data/`; treat them as local state, not source files.

## Build, Test, and Development Commands
Install dependencies with `npm install`.

- `npm run dev`: starts the Express server with `tsx watch` and the Vite dev server together.
- `npm run dev:server`: runs only the backend from `src/server/main.ts`.
- `npm run dev:web`: runs only the frontend on port `5176`.
- `npm run build`: builds both the web bundle and server output into `dist/`.
- `npm run check`: runs TypeScript type-checking with no emit; use this before every PR.
- `npm start`: serves the compiled app from `dist/server/main.js`.

## Coding Style & Naming Conventions
Use strict TypeScript and ESM imports. Follow the existing style: 2-space indentation, double quotes, trailing commas where the formatter leaves them, and small focused modules. Use `PascalCase` for React component files such as `SecurityPanel.tsx`; use `kebab-case` for backend modules such as `admin-routes.ts` and `planning-engine.ts`. Prefer named exports for reusable utilities and keep shared API shapes in `src/shared/contracts.ts`.

## Testing Guidelines
Tests use the built-in `node:test` runner executed through tsx; there is no `vitest` or `jest`. Run all tests with `npm test`; run a single file with `node --import tsx --test tests/<file>.test.ts`. Minimum validation for every change is `npm run check && npm test`, plus a manual smoke test of the touched flow in `npm run dev`. Add new tests as `*.test.ts` under the central `tests/` directory. Note that `tests/guidance-consistency.test.ts` asserts exact phrases in `README.md` and `skills/bitsearch-research/SKILL.md`.

## Commit & Pull Request Guidelines
Recent history uses Conventional Commit style with scopes, for example `feat(activity): add detail tabs and web_search messages` and `chore: bootstrap bitsearch admin service`. Keep commits in the form `<type>(<scope>): <summary>` when a scope adds clarity. PRs should describe user-visible changes, list verification steps, reference related issues, and include screenshots for UI work.

## Security & Configuration Tips
Configuration is read from environment variables in `src/server/bootstrap.ts`. Set real values for `SESSION_SECRET`, `APP_ENCRYPTION_KEY`, `ADMIN_AUTH_KEY`, and `MCP_BEARER_TOKEN` outside local development, and never commit secrets or populated `data/*.db` files.

<!-- TRELLIS:START -->
# mini-trellis

Use relevant project knowledge before proposing a design, changing behavior or explaining how the project works. When the current context leaves a gap, open the relevant entry in `.trellis/index.md` or use `mini-trellis-session-insight` for project documents and earlier decisions. Check the source's conditions against the current task. Handle ordinary requests directly.

When the user confirms or corrects a project rule, save it once in the document that owns it unless asked not to save. Use `mini-trellis-remember` (`/mini-trellis:remember` in Claude Code and OpenCode) for ordinary knowledge and project descriptions. Use `mini-trellis-update-spec` for durable contracts and their indexes. Keep conditions, source and implementation status together. Update affected descriptions when behavior changes. Keep task-only decisions and progress in the original plan. A journal entry is optional even with an older guide. Record one on request or for a milestone or handoff worth finding by date. Work with no new knowledge needs no research or journal entry.

Use `mini-trellis-plan` to create a mini task (使用 mini 创建任务) or design a plan. Revise an existing plan at its original path. Use `mini-trellis-task` to find a plan, check its status, or carry out authorized work. A request to find or check a task is read-only.

When the user confirms a choice or changes a plan's scope, update the original plan with the decision and its authorization limits. Verify that each affected request can be followed by name or ID to its work, status and acceptance check. If implementation is also requested, save the decision before or with the first implementation edit and continue within the agreed scope.

Managed by mini-trellis. Edits outside this block are preserved.
<!-- TRELLIS:END -->

## Project MCP Routing

在以下场景优先调用对应 MCP，不要凭记忆猜测代码实现或外部 API：

- **本仓跨模块语义检索 → `oce-client`（`codebase-retrieval`）**：
  - 查找某个概念、模式或 API 在 14 个模块中的分布与参考实现时优先使用。
  - 已知精确文件路径或精确字面量时，仍直接使用内置 `read_file` / `grep_files`。
- **上游开源源码核对 → `gread`（`search_repos` / `list_tree` / `search_code` / `read_code`）**：
  - 需要确认 `langgraph4j`、`langchain4j` 或 Python `langgraph` 的真实类签名、源码实现、版本行为差异时优先调用，禁止臆测方法签名。
- **外部最新资料与排障 → `bitsearch`（`web_search` / `web_fetch`，复杂调研可配合 `bitsearch-research` 技能）**：
  - 查询最新 Release Notes、报错原因、官方文档或时效性信息时优先使用。
- **回退原则**：不用于简单本地读写或常识问题；若目标 MCP 不可用或未命中，可自然回退到 `context7` / `deepwiki` 或本地工具并说明来源。