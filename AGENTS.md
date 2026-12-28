# 项目规范

## Skill 命名

- 当前项目内所有 Skill 的目录名和 `SKILL.md` frontmatter 中的 `name` 都必须以 `sharp-` 开头。
- 目录名与 `name` 必须完全一致；其余部分使用小写字母、数字和连字符，不使用连续连字符。

## 代码格式化

- 项目使用 Prettier 统一代码格式，配置见 `.prettierrc`（2 空格缩进、不使用 Tab、保留分号、使用双引号、尾随逗号 all）。
- 提交代码前必须先执行 `npm run format`（即 `prettier --write .`），对改动文件执行格式化，确保提交的代码符合格式规范；这是硬性规则，所有在本项目工作的 agent 与开发者都必须遵守。
- `npm run format:check`（即 `prettier --check .`）只检查不修改文件，可用于 CI 等只需校验的场景；本地提交前的主规则仍是先执行 `npm run format`。
