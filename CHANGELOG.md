# 更新日志

## 1.0.1

- 迁移时解析 `自动归纳 · 分类`，把分类写入 `category`；旧数据重跑 `migrate` 可回填。

## 1.0.0

- 记忆库 SQLite 管理：stats / list / search / add / del / migrate
- 与主插件 1.6.0 `memoryBackend=sqlite` 共用同一数据库
- 从 `Memory_*.md` 导入，保留 MD 作为回滚备份
