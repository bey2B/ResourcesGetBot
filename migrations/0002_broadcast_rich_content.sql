-- 广播富内容（格式 entities + 内联按钮 + 相册）所需的草稿表
-- 应用方式（生产库）：
--   npx wrangler d1 execute cua-super-bot-db --remote --file=migrations/0002_broadcast_rich_content.sql
--
-- 说明：
-- 1. broadcasts.content 是 TEXT，存的本来就是 JSON 信封，v2 只在信封里多写
--    entities / buttons / medias 三个字段，所以广播表本身不需要改结构，
--    历史广播（v1 信封或纯文本）由解码器兼容读取。
-- 2. 新增 broadcast_drafts 只为把「编辑中的草稿」从 Worker 内存搬到 D1：
--    内存 Map 在多 isolate 与 isolate 回收下必丢，相册累积与按钮多步编辑尤其脆弱。

CREATE TABLE IF NOT EXISTS broadcast_drafts (
  admin_id           INTEGER PRIMARY KEY,
  state              TEXT NOT NULL DEFAULT 'awaiting_message'
                     CHECK (state IN ('awaiting_message', 'awaiting_confirm', 'awaiting_schedule', 'awaiting_button')),
  content            TEXT NOT NULL DEFAULT '',
  media_group_id     TEXT,
  confirm_message_id INTEGER,
  created_at         TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at         TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
