/**
 * qqgm-sqlite：qqgm 的可选统一数据库插件。
 *
 * 由原 qqgm-memory 改名并合并：
 * - 保留 memdb 记忆管理命令；
 * - 新增黑名单、违禁词/强关键词/白名单词的统一存储；
 * - 主插件 databaseBackend=qqgm-sqlite 时通过 ctx.root.get('qqgmDb') 使用。
 *
 * 监控数据不在这里，仍由 qqgm-monitor 自己管理。
 */
const fs = require('node:fs');
const path = require('node:path');
const { Schema } = require('koishi');
const { QqgmDatabase } = require('./lib/db');

const name = 'qqgm-sqlite';
const inject = [];

const Config = Schema.object({
  enabled: Schema.boolean().default(true)
    .description('启用统一数据库与 memdb 管理命令。'),
  dbFile: Schema.string().default('data/qqgm-memory.sqlite')
    .description('统一数据库文件（相对 Koishi 数据目录）。默认沿用原记忆库文件名，WebUI 可直接兼容。'),
  allowedUserIds: Schema.array(String).role('table').default([])
    .description('允许使用 memdb 管理命令的用户 ID；留空=群主/管理员。'),
  migrate: Schema.boolean().default(true)
    .description('启动时把旧 Memory*.md、banMember_*.md、旧记忆 SQLite 迁入统一库；只迁一次，不改原文件。'),
  legacyMemoryDb: Schema.string().default('data/qqgm-memory.sqlite')
    .description('旧记忆 SQLite 文件；与统一库相同则跳过。'),
  legacyBlacklist: Schema.string().default('banMember.md')
    .description('旧黑名单文件模板；会扫描同目录下的 banMember_<群号>.md。'),
});

function scopeOf(session) {
  if (!session) return { kind: 'global', id: '' };
  const direct = session.isDirect === true || !session.guildId;
  if (direct) return { kind: 'private', id: String(session.userId || '') };
  return { kind: 'group', id: String(session.guildId || '') };
}

function scopeLabel(scope) {
  if (scope.kind === 'group') return `群 ${scope.id}`;
  if (scope.kind === 'private') return `私聊 ${scope.id}`;
  return '全局';
}

function isAdmin(session, config) {
  const allowed = (config.allowedUserIds || []).map(String);
  if (allowed.includes(String(session.userId))) return true;
  const roles = session.author && session.author.roles || [];
  return roles.includes('owner') || roles.includes('admin');
}

function apply(ctx, config) {
  if (config.enabled === false) {
    ctx.logger('qqgm-sqlite').info('已禁用');
    return;
  }
  const logger = ctx.logger('qqgm-sqlite');
  let db = null;
  try {
    db = new QqgmDatabase(ctx.baseDir || process.cwd(), config);
  } catch (error) {
    logger.error(`统一数据库初始化失败：${String(error)}`);
    throw error;
  }

  // 兄弟插件 / WebUI 通过 root 运行时探测，不依赖 Koishi 服务注入顺序
  ctx.set('qqgmDb', db);
  try { ctx.root.set('qqgmDb', db); } catch { /* ignore */ }
  const stats = db.stats();
  logger.info(`统一数据库已启用：${db.file} | 记忆 ${stats.memory.total} 条 | 黑名单 ${stats.blacklist} 条 | 词库 ${stats.wordRules} 条`);

  if (config.migrate !== false) {
    try {
      const migrated = db.migrateLegacy({
        legacyMemoryDb: config.legacyMemoryDb,
        legacyBlacklist: config.legacyBlacklist,
        logger,
      });
      if (migrated.length) logger.info(`旧数据迁移完成：${migrated.join(', ')}`);
    } catch (error) {
      logger.warn(`旧数据迁移失败（不影响使用）：${String(error)}`);
    }
  }

  const backend = () => {
    try {
      const sdk = ctx.root.get('qqgmSdk');
      const mode = sdk && sdk.config && sdk.config.databaseBackend;
      if (mode === 'qqgm-sqlite') return 'qqgm-sqlite';
      return sdk && sdk.config && sdk.config.memoryBackend || 'md';
    } catch {
      return 'unknown';
    }
  };

  ctx.command('memdb [action] [text:text]', '记忆库管理（统一数据库）')
    .action(async ({ session }, action = 'stats', text = '') => {
      if (!isAdmin(session, config)) {
        await session.send('只有主人/管理员可以管理记忆库。');
        return;
      }
      const scope = scopeOf(session);
      const act = String(action || 'stats').toLowerCase();

      if (act === 'stats') {
        const s = db.stats();
        const lines = [`统一数据库：记忆 ${s.memory.total} 条 | 黑名单 ${s.blacklist} 条 | 词库 ${s.wordRules} 条`];
        lines.push(`主插件后端=${backend()}`);
        for (const item of s.memory.scopes.slice(0, 8)) {
          lines.push(`- ${item.kind === 'group' ? '群' : item.kind === 'private' ? '私聊' : item.kind} ${item.id}：${item.n} 条`);
        }
        for (const item of s.memory.categories.slice(0, 6)) lines.push(`- ${item.category}：${item.n} 条`);
        await session.send(lines.join('\n'));
        return;
      }

      if (act === 'list') {
        const rows = db.memory.list(scope, { limit: 10 });
        if (!rows.length) { await session.send(`${scopeLabel(scope)} 还没有记忆。`); return; }
        const lines = [`${scopeLabel(scope)}（${rows.length} 条）`];
        for (const row of rows) {
          lines.push(`#${row.id} [${row.category || '未分类'}] ${String(row.content).replace(/\s+/g, ' ').slice(0, 60)}`);
        }
        await session.send(lines.join('\n'));
        return;
      }

      if (act === 'search') {
        const kw = String(text || '').trim();
        if (!kw) { await session.send('用法：memdb search 关键词'); return; }
        const rows = db.memory.list(scope, { query: kw, limit: 10 });
        if (!rows.length) { await session.send(`没有找到包含「${kw}」的记忆。`); return; }
        const lines = [`搜索「${kw}」：${rows.length} 条`];
        for (const row of rows) lines.push(`#${row.id} [${row.category || '未分类'}] ${String(row.content).slice(0, 80)}`);
        await session.send(lines.join('\n'));
        return;
      }

      if (act === 'add') {
        const content = String(text || '').trim();
        if (!content) { await session.send('用法：memdb add 内容'); return; }
        db.memory.add(scope, { content, label: `手动 · ${session.userId || ''}`, category: '手动' });
        await session.send(`已写入 ${scopeLabel(scope)}：${content.slice(0, 60)}`);
        return;
      }

      if (act === 'del') {
        const id = parseInt(String(text || '').replace(/\D/g, ''), 10);
        if (!id) { await session.send('用法：memdb del <id>'); return; }
        await session.send(db.memory.remove(id) ? `已删除 #${id}` : `没有找到 #${id}`);
        return;
      }

      if (act === 'migrate') {
        const migrated = db.migrateLegacy({
          legacyMemoryDb: config.legacyMemoryDb,
          legacyBlacklist: config.legacyBlacklist,
          logger,
        });
        const s = db.stats();
        await session.send(migrated.length
          ? `迁移完成：${migrated.join(', ')}；当前记忆 ${s.memory.total} 条、黑名单 ${s.blacklist} 条。`
          : `没有新的旧数据可迁移；当前记忆 ${s.memory.total} 条、黑名单 ${s.blacklist} 条。`);
        return;
      }

      await session.send('用法：memdb stats | list | search 关键词 | add 内容 | del <id> | migrate');
    });

  ctx.on('dispose', () => {
    try {
      if (ctx.root.get('qqgmDb') === db) ctx.root.set('qqgmDb', undefined);
    } catch { /* ignore */ }
    db.close();
    db = null;
  });
}

module.exports = { name, inject, Config, apply };
