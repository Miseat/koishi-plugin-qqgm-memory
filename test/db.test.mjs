import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { QqgmDatabase } = require('../lib/db.js');

function tempDb(config = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qqgm-sqlite-'));
  const db = new QqgmDatabase(dir, { dbFile: 'data/qqgm-memory.sqlite', ...config });
  return { dir, db, cleanup: () => { db.close(); fs.rmSync(dir, { recursive: true, force: true }); } };
}

test('记忆库：写入、按作用域读取、全量列表', () => {
  const { db, cleanup } = tempDb();
  try {
    db.memory.add({ kind: 'group', id: '1' }, { content: '群一记忆', label: '手动', category: '偏好' });
    db.memory.add({ kind: 'private', id: '9' }, { content: '私聊记忆', label: '手动' });
    assert.equal(db.memory.listAll().length, 2);
    assert.match(db.memory.render({ kind: 'group', id: '1' }), /群一记忆/);
    assert.doesNotMatch(db.memory.render({ kind: 'group', id: '1' }), /私聊记忆/);
    assert.deepEqual(db.memory.search({ kind: 'group', id: '1' }, '群一'), ['群一记忆']);
  } finally {
    cleanup();
  }
});

test('黑名单：按群增删查，互不影响', () => {
  const { db, cleanup } = tempDb();
  try {
    assert.equal(db.addBlacklist({ kind: 'group', id: '1' }, { qq: '692400912', name: '鱼' }), true);
    assert.equal(db.addBlacklist({ kind: 'group', id: '1' }, { qq: '692400912' }), false);
    assert.equal(db.isBlacklisted({ kind: 'group', id: '1' }, '692400912'), true);
    assert.equal(db.isBlacklisted({ kind: 'group', id: '2' }, '692400912'), false);
    assert.equal(db.listBlacklist({ kind: 'group', id: '1' })[0].name, '鱼');
    assert.equal(db.removeBlacklist({ kind: 'group', id: '1' }, '692400912'), true);
    assert.equal(db.isBlacklisted({ kind: 'group', id: '1' }, '692400912'), false);
  } finally {
    cleanup();
  }
});

test('词库：全局与分群覆盖保持主插件语义', () => {
  const { db, cleanup } = tempDb();
  try {
    db.syncWordRules({
      bannedWords: ['加群|50', '广告'],
      strongKeywords: ['美女|80'],
      groupRules: [
        { guildId: '1', bannedWords: ['群1词'], strongKeywords: [], whitelistKeywords: ['宣传部'] },
        { guildId: '2', bannedWords: [], strongKeywords: ['强2'], whitelistKeywords: [] },
      ],
    });

    const global = db.getWordRules({ kind: 'group', id: '3' });
    assert.deepEqual(global.bannedWords, ['加群|50', '广告']);
    assert.deepEqual(global.strongKeywords, ['美女|80']);
    assert.deepEqual(global.whitelistKeywords, []);
    assert.equal(global.hasGroupRule, false);

    const group1 = db.getWordRules({ kind: 'group', id: '1' });
    assert.deepEqual(group1.bannedWords, ['群1词'], '群规则存在时不再继承全局违禁词');
    assert.deepEqual(group1.strongKeywords, ['美女|80'], '群强关键词为空时回退全局');
    assert.deepEqual(group1.whitelistKeywords, ['宣传部']);
    assert.equal(group1.hasGroupRule, true);

    const group2 = db.getWordRules({ kind: 'group', id: '2' });
    assert.deepEqual(group2.bannedWords, [], '群规则存在但违禁词为空时就是空');
    assert.deepEqual(group2.strongKeywords, ['强2']);
  } finally {
    cleanup();
  }
});

test('迁移：Memory*.md 与 banMember_*.md 只迁一次且不改原文件', () => {
  const { dir, db, cleanup } = tempDb();
  try {
    fs.writeFileSync(path.join(dir, 'Memory.md'), '## 2026/12/1 10:00:00 · 手动\n全局记忆\n', 'utf8');
    fs.writeFileSync(path.join(dir, 'Memory_123_群聊.md'), '## 2026/12/1 10:01:00 · 自动归纳 · 偏好\n群记忆\n', 'utf8');
    fs.writeFileSync(path.join(dir, 'Memory_456_私聊.md'), '## 2026/12/1 10:02:00 · 手动\n私聊记忆\n', 'utf8');
    fs.writeFileSync(path.join(dir, 'banMember_123.md'), '# 黑名单\n\n---\n\n## 692400912 · 鱼\n- 加入时间: 2026/12/1 10:03:00\n', 'utf8');

    const migrated = db.migrateLegacy({ legacyMemoryDb: 'data/other.sqlite', legacyBlacklist: 'banMember.md' });
    assert.ok(migrated.includes('memory-md'));
    assert.ok(migrated.includes('blacklist-md'));
    assert.equal(db.memory.listAll().length, 3);
    assert.equal(db.isBlacklisted({ kind: 'group', id: '123' }, '692400912'), true);
    assert.equal(db.memory.list({ kind: 'group', id: '123' })[0].category, '偏好');

    assert.equal(db.migrateLegacy({ legacyMemoryDb: 'data/other.sqlite', legacyBlacklist: 'banMember.md' }).length, 0);
    assert.ok(fs.existsSync(path.join(dir, 'Memory.md')));
  } finally {
    cleanup();
  }
});
