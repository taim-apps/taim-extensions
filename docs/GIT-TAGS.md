# Git Tag 管理

本仓库由上游 `AnalyseDeCircuit/oxideterm-plugins` 派生，但发布 tag 只在 `taim-apps/taim-extensions` 内有效。上游 tag 与本仓库 tag 同名（例如 `codex-acp-v0.1.1`），却指向不同提交，混在一起会让发布流程取到错误的内容。

## 规则

- `origin`（本项目）负责所有发布 tag；`upstream` 只用于拉取代码，不拉取 tag。
- 本地不保留上游 tag。需要对照上游历史时，直接查看上游分支或提交，不依赖 tag。
- 发布 tag 由工作流按 `${插件目录名}-v${plugin.json 的 version}` 推导（见 `.github/workflows/acp-agents.yml` 等），因此不要手工改成别的命名。

## 首次配置

```sh
git tag -l | xargs git tag -d
git config remote.upstream.tagOpt --no-tags
```

第二条让 `git fetch upstream` 默认不获取 tag。`origin` 上本来就没有上游 tag，所以之后推送同名 tag 不会冲突。

## 注意

- 显式的 `git fetch --tags` 或 `git fetch upstream --tags` 会覆盖上面的配置，重新拉入上游 tag；执行后需要再次清理。
- 如果本地已存在指向上游提交的同名 tag，`git push origin <tag>` 会推送旧内容。推送前用 `git log --oneline -1 <tag>` 确认它指向本仓库的发布提交。
- 清理本地 tag 不影响 `origin` 上已发布的 tag，也不会删除 GitHub 上的 Release。
