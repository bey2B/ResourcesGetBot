/**
 * 广播草稿（编辑态）与待发内容的持久化。
 *
 * 为什么必须落库：Cloudflare Workers 没有跨请求的进程内状态，多个 isolate 之间不共享
 * 内存，isolate 被回收后内存草稿直接蒸发。旧实现用模块级 Map 存草稿，用户看到的症状是
 * 「刚转发了内容，点确认却说当前没有待发送的广播内容」。相册广播要跨多条消息累积媒体、
 * 按钮编辑还要多步往返，靠内存 Map 必然丢，所以草稿一律存 D1。
 *
 * 草稿表以 admin_id 为主键，一个管理员最多一行；过期草稿在读取时顺手删除，
 * 不需要额外的清理 Cron（行数天然有界）。
 */

import { encodeBroadcastContent, type BroadcastContent } from '../handlers/broadcast-content';

export type BroadcastDraftState =
  | 'awaiting_message'
  | 'awaiting_confirm'
  | 'awaiting_schedule'
  | 'awaiting_button';

export const BROADCAST_DRAFT_STATES: readonly BroadcastDraftState[] = [
  'awaiting_message',
  'awaiting_confirm',
  'awaiting_schedule',
  'awaiting_button',
];

/** 草稿 2 小时无操作即作废，避免几天前的半成品被误发。 */
export const BROADCAST_DRAFT_TTL_MS = 2 * 60 * 60 * 1000;

export interface BroadcastDraftRow {
  admin_id: number;
  state: BroadcastDraftState;
  content: string;
  media_group_id: string | null;
  confirm_message_id: number | null;
  created_at: string;
  updated_at: string;
}

export interface BroadcastDraftPatch {
  adminId: number;
  state: BroadcastDraftState;
  content?: string;
  mediaGroupId?: string | null;
  confirmMessageId?: number | null;
}

const DRAFT_COLUMNS =
  'admin_id, state, content, media_group_id, confirm_message_id, created_at, updated_at';

function normalizeState(value: unknown): BroadcastDraftState {
  return typeof value === 'string' &&
    BROADCAST_DRAFT_STATES.includes(value as BroadcastDraftState)
    ? (value as BroadcastDraftState)
    : 'awaiting_message';
}

function isExpired(row: BroadcastDraftRow, now: number): boolean {
  const updatedAt = Date.parse(row.updated_at ?? '');
  if (Number.isNaN(updatedAt)) {
    return false;
  }
  return now - updatedAt > BROADCAST_DRAFT_TTL_MS;
}

export async function getBroadcastDraft(
  db: D1Database,
  adminId: number,
  now = Date.now(),
): Promise<BroadcastDraftRow | null> {
  const row = await db
    .prepare(`SELECT ${DRAFT_COLUMNS} FROM broadcast_drafts WHERE admin_id = ?`)
    .bind(adminId)
    .first<BroadcastDraftRow>();
  if (!row) {
    return null;
  }
  if (isExpired(row, now)) {
    await clearBroadcastDraft(db, adminId);
    return null;
  }
  return { ...row, state: normalizeState(row.state) };
}

export async function saveBroadcastDraft(
  db: D1Database,
  patch: BroadcastDraftPatch,
  now = new Date(),
): Promise<void> {
  const timestamp = now.toISOString();
  await db
    .prepare(
      `INSERT INTO broadcast_drafts (admin_id, state, content, media_group_id, confirm_message_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(admin_id) DO UPDATE SET
         state = excluded.state,
         content = excluded.content,
         media_group_id = excluded.media_group_id,
         confirm_message_id = excluded.confirm_message_id,
         updated_at = excluded.updated_at`,
    )
    .bind(
      patch.adminId,
      patch.state,
      patch.content ?? '',
      patch.mediaGroupId ?? null,
      patch.confirmMessageId ?? null,
      timestamp,
      timestamp,
    )
    .run();
}

export async function setBroadcastDraftState(
  db: D1Database,
  adminId: number,
  state: BroadcastDraftState,
  now = new Date(),
): Promise<void> {
  await db
    .prepare('UPDATE broadcast_drafts SET state = ?, updated_at = ? WHERE admin_id = ?')
    .bind(state, now.toISOString(), adminId)
    .run();
}

export async function setBroadcastDraftConfirmMessage(
  db: D1Database,
  adminId: number,
  messageId: number,
  now = new Date(),
): Promise<void> {
  await db
    .prepare(
      'UPDATE broadcast_drafts SET confirm_message_id = ?, updated_at = ? WHERE admin_id = ?',
    )
    .bind(messageId, now.toISOString(), adminId)
    .run();
}

export async function clearBroadcastDraft(db: D1Database, adminId: number): Promise<boolean> {
  const result = await db
    .prepare('DELETE FROM broadcast_drafts WHERE admin_id = ?')
    .bind(adminId)
    .run();
  return (result.meta?.changes ?? 0) > 0;
}

/**
 * 比较并交换草稿内容（CAS）。
 *
 * 相册广播的多条媒体几乎同时到达 Telegram webhook，两个请求可能并发读同一份草稿，
 * 后写的会覆盖先写的，表现为「10 张图只进册 5 张」。这里用 `WHERE content = 期望值`
 * 做乐观锁：只有内容没被别人改过才写入，调用方拿到 false 就重读重试。
 */
export async function compareAndSwapDraftContent(
  db: D1Database,
  input: {
    adminId: number;
    expectedContent: string;
    content: string;
    state: BroadcastDraftState;
  },
  now = new Date(),
): Promise<boolean> {
  const result = await db
    .prepare(
      `UPDATE broadcast_drafts SET content = ?, state = ?, updated_at = ?
       WHERE admin_id = ? AND content = ?`,
    )
    .bind(
      input.content,
      input.state,
      now.toISOString(),
      input.adminId,
      input.expectedContent,
    )
    .run();
  return (result.meta?.changes ?? 0) > 0;
}

/**
 * 改写一条尚未发出的广播内容（/bc_btn 给已排期广播补按钮时使用）。
 * 只允许 pending / scheduled 两种状态，正在发送与已终结的广播一律拒绝。
 */
export async function updatePendingBroadcastContent(
  db: D1Database,
  broadcastId: number,
  content: BroadcastContent,
  now = new Date(),
): Promise<boolean> {
  const result = await db
    .prepare(
      `UPDATE broadcasts SET content = ?, updated_at = ?
       WHERE id = ? AND status IN ('pending', 'scheduled')`,
    )
    .bind(encodeBroadcastContent(content), now.toISOString(), broadcastId)
    .run();
  return (result.meta?.changes ?? 0) > 0;
}
