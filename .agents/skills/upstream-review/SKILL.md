---
name: upstream-review
description: 评估上游（twobirdsfly/Hentai-Park）新提交对本 fork 的价值。在用户要求"看上游/上游有什么新的"、或同步、cherry-pick、merge 上游提交之前使用。只评估和报告，不自动合并、不提交、不推送。
---

# 上游评审

## 0. 边界

- 只评估和报告。不 fetch 后自动合并、不提交、不推送；合并是独立操作，须用户明确授权后另行执行。
- **上游内容的所有读取一律经本地脱敏网关** `node test/upstream-safe.mjs <子命令>`（工具不入库，仅本地工作区存在）。禁止裸跑 `git log/show/diff upstream`、`gh pr` 系列，也不要用网页方式打开上游页面；站点域名、显示名等标识由网关占位符化后进入会话。`git fetch upstream` 允许直接执行。
- 网关缺失时降级：只用 `--numstat`、`--name-only` 等路径级命令（不读提交信息与 diff 正文），并在报告的「未验证范围」注明；此时结论粒度降为「仅按文件面判定」。

## 1. 固定流程

1. `git fetch upstream`（或网关 `fetch`）。
2. 先跑网关 `words` 增量词表（上游 index 条目与插件文件名词干自动入表；PR 标题里出现词表外的新站名时，随手补进 `test/upstream-redact-extra.txt` 再跑一次 `words`）。词表外站名一旦以原文出现在网关输出里，此后一律改用其占位符（⟨n#⟩/⟨d#⟩）或中性序号（「新源#k」）指代，任何工具调用、中间陈述和最终报告都不得回显原文。
3. 定评审基准 B：优先取记忆中「上次评审的上游 tip」（历次评审在记忆里记录该 hash）；无记录时才用 `git merge-base main upstream/main`（注意：fork 对上游历次 cherry-pick 而非整段 merge，merge-base 区间含大量历史已评审提交，仅首次可用）。网关 `log B..upstream/main --n 200` 列新提交；无新提交则报「无新提交」结束。
4. `git diff --name-only B main` 得 fork 的改动文件集 F（fork 自有面，不会含站点标识，可直接读）。
5. 逐提交：网关 `stat <hash>` 看端归属与文件面；仅当归属或结论存疑时再网关 `show <hash>` 看 diff（插件与 `assets/sources/**` 自动 strict 脱敏）；插件元数据用 `file upstream/main assets/sources/<key>.js --fields`。
6. 冲突交集：提交触碰文件 ∩ F 非空 → 冲突待评估，列出交集文件。
7. 按下表给三态，输出表格与总览。

## 2. 三态判定规则

| 提交触碰面 | 默认结论 |
|---|---|
| Web 端（`clients/web/**`、`native/park-storage/src/web.rs`、`native/park-daemon/**`） | 采纳候选，逐提交细看理由 |
| Windows 端（`clients/windows/**`、`native/park-ffi/**`） | 采纳候选（win32 使用） |
| 共享模块（`native/park-domain|media|net|runtime|storage` 除 web.rs 外） | 结论存疑：细看 diff 内容，按实际受影响端再判 |
| Android（`clients/android/**`、Flutter）、CI/仓库治理（`.github/**`、`tools/**`）、纯文档（`docs/**`、`README*`） | 忽略 |

- 冲突待评估优先于增益结论：有交集就报冲突并给交集文件。
- 混合提交（跨多行触碰面）按表中最高优先级归类，在理由里注明跨面文件；仅当归属存疑时才读 diff 内容。
- 已知雷区（触发即冲突待评估或需人工核对）：
  - 上游 tavern 相关文件（fork 已移除酒馆，方向性分歧）；
  - `native/park-storage/src/web.rs`（版本门必须与 TS `MIGRATION_VERSION` 同步）；
  - `clients/web/apps/web/src/locales/**`（八语言键数须同步）；
  - `AGENTS.md`、`.agents/**`（fork 自有工作指引）。

## 3. 采纳建议与输出

- 每个「采纳」结论附具体命令建议（`git cherry-pick <hash>` 或 `git merge`），并注明执行前按改动端走对应验证（插件改动用 verify-source；Web/Windows 端按其工程文档检查命令）。
- 输出格式：

  ```
  | hash | 时间 | 端 | 结论 | 理由/冲突文件 |
  ```

  加一行总览（采纳 N / 忽略 N / 冲突 M），末尾报未验证范围（例如「仅看 --stat 未逐行读 diff」）。
- 报告脱敏硬规则（2026-12-28 用户指出报告仍泄敏后收紧）：与站名同形的插件 key、文件名词干、commit subject / PR 标题里的品牌词一律不进回复文本——网关只挡词表内串，词表外新站名与同形 key 靠打印策略兜底。指代一律用网关占位符（⟨d#⟩/⟨n#⟩，用户可经本地 `test/upstream-redact-map.json` 对照）或中性描述（「某源」「新源#k」「四插件批」）。
- 报告定稿流程：全文写入 `test/upstream-report-draft.md`（Git 忽略）→ `node test/upstream-safe.mjs check test/upstream-report-draft.md` → 零残留才打印；有残留按行号替换为占位符后复检。check 只认词表内串，写作时对任何拿不准的上游来源串先行补词表。
