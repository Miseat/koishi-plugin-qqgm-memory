/**
 * qqgm-memory：记忆库管理附属插件。
 *
 * 主插件通过 memoryBackend=sqlite 使用同一个 SQLite 文件；
 * 本插件只做管理命令/迁移，不成为主插件运行依赖。
 */
const fs = require('node:fs');
const path = require('node:path');
const { Schema } = require('koishi');
const { SqliteMemoryStore } = require('./lib/store');

const name = 'qqgm-memory';
const inject = [];

const Config = Schema.object({
  enabled: Schema.boolean().default(true)
    .description('启用记忆库管理。'),
  dbFile: Schema.string().default('data/qqgm-memory.sqlite')
    .description('SQLite 文件；必须和主插件 memoryDbFile 一致。'),
  allowedUserIds: Schema.array(String).role('table').default([])
    .description('允许使用管理命令的用户 ID；留空=群主/管理员。'),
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
  if (config.enabled === false) return;
  const logger = ctx.logger('qqgm-memory');
  const file = path.resolve(ctx.baseDir || process.cwd(), String(config.dbFile || 'data/qqgm-memory.sqlite'));
  let store;
  try {
    store = new SqliteMemoryStore(file);
  } catch (error) {
    logger.warn(`SQLite 打开失败：${String(error)}`);
    return;
  }
  logger.info(`记忆库 ${file} | ${store.stats().total} 条`);

  const backend = () => {
    try { return ctx.root.get('qqgmSdk')?.config?.memoryBackend || 'md'; } catch { return 'md'; }
  };

  ctx.command('memdb [action] [text:text]', '记忆库管理（SQLite）')
    .action(async ({ session }, action = 'stats', text = '') => {
      if (!isAdmin(session, config)) {
        await session.send('只有主人/管理员可以管理记忆库。');
        return;
      }
      const scope = scopeOf(session);
      const act = String(action || 'stats').toLowerCase();

      if (act === 'stats') {
        const s = store.stats();
        const lines = [`记忆库：${s.total} 条 | 主插件后端=${backend()}`];
        for (const item of s.scopes.slice(0, 8)) {
          lines.push(`- ${item.kind === 'group' ? '群' : item.kind === 'private' ? '私聊' : item.kind} ${item.id}：${item.n} 条`);
        }
        for (const item of s.categories.slice(0, 6)) lines.push(`- ${item.category}：${item.n} 条`);
        await session.send(lines.join('\n'));
        return;
      }

      if (act === 'list') {
        const rows = store.list(scope, { limit: 10 });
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
        const rows = store.list(scope, { query: kw, limit: 10 });
        if (!rows.length) { await session.send(`没有找到包含「${kw}」的记忆。`); return; }
        const lines = [`搜索「${kw}」：${rows.length} 条`];
        for (const row of rows) lines.push(`#${row.id} [${row.category || '未分类'}] ${String(row.content).slice(0, 80)}`);
        await session.send(lines.join('\n'));
        return;
      }

      if (act === 'add') {
        const content = String(text || '').trim();
        if (!content) { await session.send('用法：memdb add 内容'); return; }
        store.add(scope, { content, label: `手动 · ${session.userId || ''}`, category: '手动' });
        await session.send(`已写入 ${scopeLabel(scope)}：${content.slice(0, 60)}`);
        return;
      }

      if (act === 'del') {
        const id = parseInt(String(text || '').replace(/\D/g, ''), 10);
        if (!id) { await session.send('用法：memdb del <id>'); return; }
        await session.send(store.remove(id) ? `已删除 #${id}` : `没有找到 #${id}`);
        return;
      }

      if (act === 'migrate') {
        if (backend() !== 'sqlite') {
          await session.send('主插件当前还是 MD 后端；请先在主插件配置把 memoryBackend 改为 sqlite，再迁移。');
          return;
        }
        const base = ctx.baseDir || process.cwd();
        let files = [];
        try { files = fs.readdirSync(base).filter((f) => /^Memory(_.+_(群聊|私聊))?\.md$/.test(f)); } catch { /* ignore */ }
        let imported = 0;
        for (const file of files) {
          const match = /^Memory_(.+)_(群聊|私聊)\.md$/.exec(file);
          const scope = match
            ? { kind: match[2] === '私聊' ? 'private' : 'group', id: match[1] }
            : { kind: 'global', id: '' };
          const content = fs.readFileSync(path.join(base, file), 'utf8');
          store.replaceFromMarkdown(scope, content);
          imported += store.list(scope, { limit: 500 }).length;
          logger.info(`导入 ${file} -> ${scope.kind}:${scope.id}`);
        }
        await session.send(files.length ? `迁移完成：${files.length} 个文件，当前库 ${store.stats().total} 条（导入计数 ${imported}）` : '没有找到 Memory*.md 文件。');
        return;
      }

      await session.send('用法：memdb stats | list | search 关键词 | add 内容 | del <id> | migrate');
    });

  ctx.on('dispose', () => store.close());
}

module.exports = { name, inject, Config, apply };
