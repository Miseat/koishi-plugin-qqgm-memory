/**
 * qqgm-sqlite：qqgm 插件的可选统一数据库。
 *
 * 只做存储，不依赖主插件；主插件通过 ctx.root.get('qqgmDb') 运行时探测。
 * 监控数据不在这里，仍由 qqgm-monitor 自己管理。
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');

const SCHEMA = `
CREATE TABLE IF NOT EXISTS memories (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  scope_kind TEXT NOT NULL,
  scope_id TEXT NOT NULL DEFAULT '',
  category TEXT,
  label TEXT,
  content TEXT NOT NULL,
  hash TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  active INTEGER NOT NULL DEFAULT 1
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_mem_scope_hash
  ON memories(scope_kind, scope_id, hash) WHERE active=1;
CREATE INDEX IF NOT EXISTS idx_mem_scope ON memories(scope_kind, scope_id, active);
CREATE INDEX IF NOT EXISTS idx_mem_time ON memories(created_at);

CREATE TABLE IF NOT EXISTS blacklist (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  scope_kind TEXT NOT NULL DEFAULT 'group',
  scope_id TEXT NOT NULL,
  qq TEXT NOT NULL,
  name TEXT,
  reason TEXT,
  created_at INTEGER NOT NULL,
  created_by TEXT,
  active INTEGER NOT NULL DEFAULT 1
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_ban_unique
  ON blacklist(scope_kind, scope_id, qq) WHERE active=1;
CREATE INDEX IF NOT EXISTS idx_ban_scope ON blacklist(scope_kind, scope_id, active);

CREATE TABLE IF NOT EXISTS word_rules (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  scope_kind TEXT NOT NULL DEFAULT 'global',
  scope_id TEXT NOT NULL DEFAULT '',
  kind TEXT NOT NULL,
  keyword TEXT NOT NULL,
  score INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  active INTEGER NOT NULL DEFAULT 1
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_word_unique
  ON word_rules(scope_kind, scope_id, kind, keyword) WHERE active=1;
CREATE INDEX IF NOT EXISTS idx_word_scope ON word_rules(scope_kind, scope_id, kind, active);

CREATE TABLE IF NOT EXISTS word_scope_state (
  scope_kind TEXT NOT NULL,
  scope_id TEXT NOT NULL DEFAULT '',
  configured INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY(scope_kind, scope_id)
);

CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
`;

function normalizeId(value) {
  return String(value == null ? '' : value).trim().replace(/[^\d]/g, '') || String(value == null ? '' : value).trim();
}

function hashOf(content) {
  return crypto.createHash('sha1').update(String(content).trim()).digest('hex');
}

function stampOf(ms) {
  return new Date(Number(ms) || Date.now()).toLocaleString('zh-CN', { hour12: false });
}

function parseWordEntry(entry) {
  if (entry && typeof entry === 'object') {
    const keyword = String(entry.keyword ?? entry.word ?? entry.text ?? '').trim();
    if (!keyword) return null;
    const parsed = Number(entry.score ?? entry.weight ?? NaN);
    const score = Number.isFinite(parsed) ? Math.max(0, Math.min(100, parsed)) : null;
    return { keyword, score };
  }
  const raw = String(entry == null ? '' : entry).trim();
  if (!raw) return null;
  let keyword = raw;
  let score = null;
  const match = raw.match(/^(.+?)\s*[|｜,，:：]\s*(\d+)\s*$/);
  if (match) {
    keyword = match[1].trim();
    score = Math.max(0, Math.min(100, parseInt(match[2], 10)));
  }
  return keyword ? { keyword, score: Number.isFinite(score) ? score : null } : null;
}

function entryText(row) {
  return row.score == null ? row.keyword : `${row.keyword}|${row.score}`;
}

function parseMemoryMarkdown(markdown) {
  return String(markdown || '')
    .split(/\r?\n---\r?\n/)
    .map((block) => block.trim())
    .filter(Boolean)
    .map((block) => {
      const match = /^##\s+(.+?)\s+·\s+(.+?)\n([\s\S]*)$/.exec(block);
      if (!match) return null;
      const [, stamp, label, content] = match;
      const parts = label.trim().split(/\s*·\s*/);
      const category = parts.length > 1 ? parts.pop() : null;
      return {
        label: parts.join(' · '),
        category,
        content: content.trim(),
        created_at: Date.parse(stamp) || Date.now(),
      };
    })
    .filter(Boolean);
}

function parseBlacklistMarkdown(content) {
  const out = [];
  const seen = new Set();
  let cur = null;
  const flush = () => {
    if (cur && cur.qq && !seen.has(cur.qq)) {
      seen.add(cur.qq);
      out.push(cur);
    }
    cur = null;
  };
  for (const line of String(content || '').split(/\r?\n/)) {
    const head = line.match(/^##\s*(\d{5,12})\s*(?:·\s*(.*))?\s*$/);
    if (head) {
      flush();
      cur = { qq: head[1], name: (head[2] || '').trim(), at: '' };
      continue;
    }
    if (!cur) continue;
    const time = line.match(/^-\s*加入时间\s*[:：]\s*(.*)$/);
    if (time) cur.at = time[1].trim();
  }
  flush();
  return out;
}

class MemoryStore {
  constructor(db) {
    this.db = db;
  }

  add(scope, { content, label, category } = {}) {
    const text = String(content || '').trim();
    if (!text) return '';
    const kind = String(scope?.kind || 'global');
    const id = String(scope?.id || '');
    const now = Date.now();
    const hash = hashOf(text);
    const exists = this.db.prepare(
      'SELECT id FROM memories WHERE scope_kind=? AND scope_id=? AND hash=? AND active=1',
    ).get(kind, id, hash);
    if (exists) {
      this.db.prepare('UPDATE memories SET updated_at=? WHERE id=?').run(now, exists.id);
    } else {
      this.db.prepare(`
        INSERT INTO memories(scope_kind, scope_id, category, label, content, hash, created_at, updated_at, active)
        VALUES(?,?,?,?,?,?,?,?,1)
      `).run(kind, id, category || null, label || null, text, hash, now, now);
    }
    return `## ${stampOf(now)} · ${label || '自动归纳'}\n${text}`;
  }

  commit(scope, { add, remove, label = '自动归纳', category } = {}) {
    const text = String(add || '').trim();
    if (!text) return '';
    const kind = String(scope?.kind || 'global');
    const id = String(scope?.id || '');
    for (const old of remove || []) {
      this.db.prepare('DELETE FROM memories WHERE scope_kind=? AND scope_id=? AND content=?')
        .run(kind, id, String(old || '').trim());
    }
    const fullLabel = category ? `${label} · ${category}` : label;
    return this.add(scope, { content: text, label: fullLabel, category });
  }

  render(scope) {
    const kind = String(scope?.kind || 'global');
    const id = String(scope?.id || '');
    const rows = this.db.prepare(`
      SELECT label, content, created_at FROM memories
      WHERE scope_kind=? AND scope_id=? AND active=1 ORDER BY created_at, id
    `).all(kind, id);
    return rows.map((row) => `## ${stampOf(row.created_at)} · ${row.label || '记忆'}\n${row.content}`).join('\n\n---\n\n')
      + (rows.length ? '\n' : '');
  }

  search(scope, keyword, limit = 8) {
    const kind = String(scope?.kind || 'global');
    const id = String(scope?.id || '');
    const kw = String(keyword || '').trim();
    const n = Math.max(1, Math.min(100, Number(limit) || 8));
    if (!kw) {
      return this.db.prepare(`
        SELECT content FROM memories WHERE scope_kind=? AND scope_id=? AND active=1
        ORDER BY created_at DESC, id DESC LIMIT ?
      `).all(kind, id, n).map((row) => row.content).reverse();
    }
    return this.db.prepare(`
      SELECT content FROM memories WHERE scope_kind=? AND scope_id=? AND active=1
        AND (content LIKE ? OR label LIKE ?)
      ORDER BY created_at DESC, id DESC LIMIT ?
    `).all(kind, id, `%${kw}%`, `%${kw}%`, n).map((row) => row.content).reverse();
  }

  deleteByKeyword(scope, keyword) {
    const kind = String(scope?.kind || 'global');
    const id = String(scope?.id || '');
    const kw = String(keyword || '').trim();
    if (!kw) return 0;
    const result = this.db.prepare(
      'DELETE FROM memories WHERE scope_kind=? AND scope_id=? AND content LIKE ?',
    ).run(kind, id, `%${kw}%`);
    return Number(result.changes || 0);
  }

  list(scope, { query = '', category = '', limit = 200 } = {}) {
    const kind = String(scope?.kind || 'global');
    const id = String(scope?.id || '');
    let sql = 'SELECT * FROM memories WHERE scope_kind=? AND scope_id=? AND active=1';
    const params = [kind, id];
    if (category) { sql += ' AND category=?'; params.push(category); }
    if (query) { sql += ' AND (content LIKE ? OR label LIKE ?)'; params.push(`%${query}%`, `%${query}%`); }
    sql += ' ORDER BY created_at DESC, id DESC LIMIT ?';
    params.push(Math.max(1, Math.min(500, Number(limit) || 200)));
    return this.db.prepare(sql).all(...params);
  }

  listAll() {
    return this.db.prepare(
      'SELECT * FROM memories WHERE active=1 ORDER BY created_at DESC, id DESC',
    ).all();
  }

  stats() {
    const total = this.db.prepare('SELECT COUNT(*) n FROM memories WHERE active=1').get().n;
    const scopes = this.db.prepare(`
      SELECT scope_kind kind, scope_id id, COUNT(*) n FROM memories
      WHERE active=1 GROUP BY scope_kind, scope_id ORDER BY n DESC
    `).all();
    const categories = this.db.prepare(`
      SELECT COALESCE(category, '未分类') category, COUNT(*) n FROM memories
      WHERE active=1 GROUP BY COALESCE(category, '未分类') ORDER BY n DESC
    `).all();
    return { total, scopes, categories };
  }

  /** 记忆适配器本身不拥有数据库连接，由 QqgmDatabase 统一关闭。 */
  close() {}

  insertRaw({ scope_kind, scope_id, category, label, content, created_at, updated_at }) {
    const text = String(content || '').trim();
    if (!text) return false;
    const kind = String(scope_kind || 'global');
    const id = String(scope_id || '');
    const at = Number(created_at) || Date.now();
    const result = this.db.prepare(`
      INSERT OR IGNORE INTO memories(scope_kind, scope_id, category, label, content, hash, created_at, updated_at, active)
      VALUES(?,?,?,?,?,?,?,?,1)
    `).run(kind, id, category || null, label || null, text, hashOf(text), at, Number(updated_at) || at);
    return Number(result.changes || 0) > 0;
  }

  replaceFromMarkdown(scope, markdown) {
    const kind = String(scope?.kind || 'global');
    const id = String(scope?.id || '');
    const blocks = parseMemoryMarkdown(markdown);
    this.db.prepare('DELETE FROM memories WHERE scope_kind=? AND scope_id=?').run(kind, id);
    for (const item of blocks) {
      this.db.prepare(`
        INSERT INTO memories(scope_kind, scope_id, category, label, content, hash, created_at, updated_at, active)
        VALUES(?,?,?,?,?,?,?,?,1)
      `).run(kind, id, item.category || null, item.label || null, item.content, hashOf(item.content), item.created_at, Date.now());
    }
  }

  update(id, { content, category } = {}) {
    const text = String(content || '').trim();
    if (!text) return false;
    const result = this.db.prepare(
      'UPDATE memories SET content=?, category=?, hash=?, updated_at=? WHERE id=? AND active=1',
    ).run(text, category || null, hashOf(text), Date.now(), Number(id));
    return Number(result.changes || 0) > 0;
  }

  remove(id) {
    const result = this.db.prepare('UPDATE memories SET active=0, updated_at=? WHERE id=? AND active=1')
      .run(Date.now(), Number(id));
    return Number(result.changes || 0) > 0;
  }
}

class QqgmDatabase {
  constructor(baseDir, options = {}) {
    this.baseDir = baseDir || process.cwd();
    this.file = path.resolve(this.baseDir, options.dbFile || 'data/qqgm-memory.sqlite');
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    this.db = new DatabaseSync(this.file);
    this.db.exec('PRAGMA journal_mode=WAL');
    this.db.exec('PRAGMA synchronous=NORMAL');
    this.db.exec('PRAGMA busy_timeout=3000');
    this.db.exec(SCHEMA);
    this.memory = new MemoryStore(this.db);
  }

  scope(scope) {
    return { kind: String(scope?.kind || 'group'), id: normalizeId(scope?.id) };
  }

  // ---------------------------------------------------------------- 黑名单

  listBlacklist(scope) {
    const { kind, id } = this.scope(scope);
    return this.db.prepare(`
      SELECT qq, name, created_at FROM blacklist
      WHERE scope_kind=? AND scope_id=? AND active=1 ORDER BY created_at, id
    `).all(kind, id).map((row) => ({ qq: row.qq, name: row.name || '', at: stampOf(row.created_at) }));
  }

  isBlacklisted(scope, qq) {
    const { kind, id } = this.scope(scope);
    const target = String(qq || '').trim();
    if (!target) return false;
    return !!this.db.prepare(
      'SELECT 1 FROM blacklist WHERE scope_kind=? AND scope_id=? AND qq=? AND active=1',
    ).get(kind, id, target);
  }

  addBlacklist(scope, { qq, name, reason, createdBy } = {}) {
    const { kind, id } = this.scope(scope);
    const target = String(qq || '').trim();
    if (!target) return false;
    const exists = this.db.prepare(
      'SELECT id FROM blacklist WHERE scope_kind=? AND scope_id=? AND qq=? AND active=1',
    ).get(kind, id, target);
    if (exists) return false;
    this.db.prepare(`
      INSERT INTO blacklist(scope_kind, scope_id, qq, name, reason, created_at, created_by, active)
      VALUES(?,?,?,?,?,?,?,1)
    `).run(kind, id, target, String(name || ''), String(reason || ''), Date.now(), String(createdBy || ''));
    return true;
  }

  removeBlacklist(scope, qq) {
    const { kind, id } = this.scope(scope);
    const result = this.db.prepare(
      'UPDATE blacklist SET active=0 WHERE scope_kind=? AND scope_id=? AND qq=? AND active=1',
    ).run(kind, id, String(qq || '').trim());
    return Number(result.changes || 0) > 0;
  }

  insertBlacklistRaw({ scope_kind, scope_id, qq, name, reason, created_at, created_by }) {
    const target = String(qq || '').trim();
    if (!target) return false;
    const result = this.db.prepare(`
      INSERT OR IGNORE INTO blacklist(scope_kind, scope_id, qq, name, reason, created_at, created_by, active)
      VALUES(?,?,?,?,?,?,?,1)
    `).run(
      String(scope_kind || 'group'),
      normalizeId(scope_id),
      target,
      String(name || ''),
      String(reason || ''),
      Number(created_at) || Date.now(),
      String(created_by || ''),
    );
    return Number(result.changes || 0) > 0;
  }

  stats() {
    return {
      memory: this.memory.stats(),
      blacklist: this.db.prepare('SELECT COUNT(*) n FROM blacklist WHERE active=1').get().n,
      wordRules: this.db.prepare('SELECT COUNT(*) n FROM word_rules WHERE active=1').get().n,
      wordScopes: this.db.prepare('SELECT COUNT(*) n FROM word_scope_state').get().n,
    };
  }

  // ---------------------------------------------------------------- 词库

  replaceWordRules(scope, kind, list) {
    const target = this.scope(scope);
    const now = Date.now();
    this.db.prepare(`
      UPDATE word_rules SET active=0, updated_at=?
      WHERE scope_kind=? AND scope_id=? AND kind=? AND active=1
    `).run(now, target.kind, target.id, kind);
    for (const item of list || []) {
      const parsed = parseWordEntry(item);
      if (!parsed) continue;
      this.db.prepare(`
        INSERT INTO word_rules(scope_kind, scope_id, kind, keyword, score, created_at, updated_at, active)
        VALUES(?,?,?,?,?,?,?,1)
        ON CONFLICT(scope_kind, scope_id, kind, keyword) WHERE active=1
        DO UPDATE SET score=excluded.score, updated_at=excluded.updated_at, active=1
      `).run(target.kind, target.id, kind, parsed.keyword, parsed.score, now, now);
    }
  }

  setScopeConfigured(scope, configured = true) {
    const target = this.scope(scope);
    this.db.prepare(`
      INSERT INTO word_scope_state(scope_kind, scope_id, configured) VALUES(?,?,?)
      ON CONFLICT(scope_kind, scope_id) DO UPDATE SET configured=excluded.configured
    `).run(target.kind, target.id, configured ? 1 : 0);
  }

  isScopeConfigured(scope) {
    const target = this.scope(scope);
    const row = this.db.prepare(
      'SELECT configured FROM word_scope_state WHERE scope_kind=? AND scope_id=?',
    ).get(target.kind, target.id);
    return !!row?.configured;
  }

  listWordRows(scope, kind) {
    const target = this.scope(scope);
    return this.db.prepare(`
      SELECT keyword, score FROM word_rules
      WHERE scope_kind=? AND scope_id=? AND kind=? AND active=1 ORDER BY id
    `).all(target.kind, target.id, kind);
  }

  getWordRules(scope) {
    const target = this.scope(scope);
    const configured = this.isScopeConfigured(scope);
    const globalBanned = this.listWordRows({ kind: 'global', id: '' }, 'banned');
    const globalStrong = this.listWordRows({ kind: 'global', id: '' }, 'strong');
    const groupBanned = configured ? this.listWordRows(scope, 'banned') : [];
    const groupStrong = this.listWordRows(scope, 'strong');
    const groupWhitelist = this.listWordRows(scope, 'whitelist');
    const banned = configured ? groupBanned : globalBanned;
    const strong = groupStrong.length ? groupStrong : globalStrong;
    return {
      bannedWords: banned.map(entryText),
      strongKeywords: strong.map(entryText),
      whitelistKeywords: groupWhitelist.map((row) => row.keyword),
      hasGroupRule: configured,
    };
  }

  /** 把主插件配置同步进词库；配置仍是 WebUI 里的编辑入口。 */
  syncWordRules(config = {}) {
    this.replaceWordRules({ kind: 'global', id: '' }, 'banned', config.bannedWords || []);
    this.replaceWordRules({ kind: 'global', id: '' }, 'strong', config.strongKeywords || []);
    const groups = Array.isArray(config.groupRules) ? config.groupRules : [];
    const ids = new Set();
    for (const rule of groups) {
      const id = normalizeId(rule.guildId);
      if (!id) continue;
      ids.add(id);
      this.replaceWordRules({ kind: 'group', id }, 'banned', rule.bannedWords || []);
      this.replaceWordRules({ kind: 'group', id }, 'strong', rule.strongKeywords || []);
      this.replaceWordRules({ kind: 'group', id }, 'whitelist', rule.whitelistKeywords || []);
      this.setScopeConfigured({ kind: 'group', id }, true);
    }
    const existing = this.db.prepare(
      "SELECT scope_id FROM word_scope_state WHERE scope_kind='group'",
    ).all();
    for (const row of existing) {
      if (ids.has(row.scope_id)) continue;
      this.db.prepare('DELETE FROM word_rules WHERE scope_kind=? AND scope_id=?').run('group', row.scope_id);
      this.db.prepare('DELETE FROM word_scope_state WHERE scope_kind=? AND scope_id=?').run('group', row.scope_id);
    }
  }

  // ---------------------------------------------------------------- 迁移

  metaGet(key) {
    return this.db.prepare('SELECT value FROM meta WHERE key=?').get(key)?.value ?? null;
  }

  metaSet(key, value) {
    this.db.prepare(`
      INSERT INTO meta(key, value) VALUES(?,?)
      ON CONFLICT(key) DO UPDATE SET value=excluded.value
    `).run(key, String(value));
  }

  migrateLegacy(options = {}) {
    const logger = options.logger || console;
    const migrated = [];
    if (this.migrateMemorySqlite(options.legacyMemoryDb, logger)) migrated.push('memory-sqlite');
    if (this.migrateMemoryMarkdown(logger)) migrated.push('memory-md');
    if (this.migrateBlacklistFiles(options.legacyBlacklist, logger)) migrated.push('blacklist-md');
    return migrated;
  }

  migrateMemorySqlite(legacyFile, logger) {
    if (!legacyFile) return false;
    const file = path.resolve(this.baseDir, legacyFile);
    if (file === this.file || !fs.existsSync(file)) return false;
    const key = `migrated:memory-sqlite:${file}`;
    if (this.metaGet(key)) return false;
    let source = null;
    try {
      source = new DatabaseSync(file);
      const rows = source.prepare('SELECT * FROM memories WHERE active=1').all();
      for (const row of rows) {
        this.memory.insertRaw({
          scope_kind: row.scope_kind,
          scope_id: row.scope_id,
          category: row.category,
          label: row.label,
          content: row.content,
          created_at: row.created_at,
          updated_at: row.updated_at,
        });
      }
      this.metaSet(key, String(rows.length));
      logger.info?.(`[qqgm-sqlite] 已从旧记忆库迁入 ${rows.length} 条`);
      return rows.length > 0;
    } catch (error) {
      logger.warn?.(`[qqgm-sqlite] 旧记忆库迁移失败：${String(error)}`);
      return false;
    } finally {
      try { source?.close(); } catch { /* ignore */ }
    }
  }

  migrateMemoryMarkdown(logger) {
    if (this.metaGet('migrated:memory-md')) return false;
    let total = 0;
    let files = [];
    try {
      files = fs.readdirSync(this.baseDir).filter((name) => /^Memory(?:_\d+_(?:群聊|私聊))?\.md$/.test(name));
    } catch { /* ignore */ }
    for (const name of files) {
      const match = /^Memory(?:_(\d+)_(群聊|私聊))?\.md$/.exec(name);
      if (!match) continue;
      const scope = match[1]
        ? { kind: match[2] === '群聊' ? 'group' : 'private', id: match[1] }
        : { kind: 'global', id: '' };
      try {
        const content = fs.readFileSync(path.join(this.baseDir, name), 'utf8');
        const blocks = parseMemoryMarkdown(content);
        for (const item of blocks) {
          if (this.memory.insertRaw({
            scope_kind: scope.kind,
            scope_id: scope.id,
            category: item.category,
            label: item.label,
            content: item.content,
            created_at: item.created_at,
          })) total += 1;
        }
      } catch (error) {
        logger.warn?.(`[qqgm-sqlite] ${name} 迁移失败：${String(error)}`);
      }
    }
    this.metaSet('migrated:memory-md', String(total));
    if (total) logger.info?.(`[qqgm-sqlite] 已从 Memory*.md 迁入 ${total} 条`);
    return total > 0;
  }

  migrateBlacklistFiles(template, logger) {
    if (this.metaGet('migrated:blacklist-md')) return false;
    const tpl = String(template || 'banMember.md').trim();
    const dot = tpl.lastIndexOf('.');
    const base = dot > 0 ? tpl.slice(0, dot) : tpl;
    const ext = dot > 0 ? tpl.slice(dot) : '';
    let total = 0;
    let files = [];
    try {
      const re = new RegExp(`^${base.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}_(\\d+)${ext.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`);
      files = fs.readdirSync(this.baseDir).filter((name) => re.test(name));
    } catch { /* ignore */ }
    for (const name of files) {
      const match = new RegExp(`^${base.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}_(\\d+)${ext.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`).exec(name);
      if (!match) continue;
      try {
        const content = fs.readFileSync(path.join(this.baseDir, name), 'utf8');
        for (const item of parseBlacklistMarkdown(content)) {
          if (this.insertBlacklistRaw({
            scope_kind: 'group',
            scope_id: match[1],
            qq: item.qq,
            name: item.name,
            created_at: Date.parse(item.at) || Date.now(),
            created_by: 'legacy-md',
          })) total += 1;
        }
      } catch (error) {
        logger.warn?.(`[qqgm-sqlite] ${name} 迁移失败：${String(error)}`);
      }
    }
    this.metaSet('migrated:blacklist-md', String(total));
    if (total) logger.info?.(`[qqgm-sqlite] 已从黑名单文件迁入 ${total} 条`);
    return total > 0;
  }

  close() {
    try { this.db.close(); } catch { /* ignore */ }
  }
}

module.exports = {
  QqgmDatabase,
  MemoryStore,
  parseWordEntry,
  parseMemoryMarkdown,
  parseBlacklistMarkdown,
};
