# @nestim/koishi-plugin-qqgm-memory

记忆库管理附属插件。主插件 **>= 1.6.0** 开启 `memoryBackend: sqlite` 后，两边共用同一个 SQLite 文件。

## 安装

```sh
npm i @nestim/koishi-plugin-qqgm-memory
```

## 配置

| 配置 | 默认 | 说明 |
| --- | --- | --- |
| 启用 | `true` | |
| 数据库文件 | `data/qqgm-memory.sqlite` | 必须和主插件 `memoryDbFile` 一致 |
| 允许用户 ID | `[]` | 留空 = 群主/管理员 |

## 命令

```text
memdb stats            总量、分作用域、分类
memdb list             当前群/私聊最近 10 条
memdb search 关键词    当前作用域搜索
memdb add 内容         写一条手动记忆
memdb del <id>         删除
memdb migrate          从 Memory_*.md 导入（主插件需已切 sqlite）
```

## 迁移

1. 先备份 `Memory_*.md`；
2. 主插件配置 `memoryBackend: sqlite`；
3. 重启后执行 `memdb migrate`；
4. 用 `memdb stats` 核对；需要回滚就改回 `md`，旧文件还在。

## 说明

- 本插件只管理数据，不参与 AI 回复；没装它主插件也能用 SQLite；
- 表结构：`memories(scope_kind, scope_id, category, label, content, hash, created_at, updated_at, active)`；
- 同一作用域相同内容会合并更新，不会重复堆叠。
