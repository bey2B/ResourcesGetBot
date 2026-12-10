/**
 * 广播的管理员交互层：命令入口、二次确认、按钮编辑器、相册累积。
 *
 * 与执行引擎的分工：本文件只负责「收集与确认」，落到 broadcasts 表之后由
 * broadcast.ts 的 executeBroadcast 推进。所有草稿状态都存在 D1（见 db/broadcast-draft.ts），
 * 因为 Workers 的 isolate 会被回收，内存 Map 存草稿必然丢。
 */

import { InlineKeyboard } from 'grammy';
import type { Bot } from 'grammy';
import type { Message, MessageEntity } from 'grammy/types';
import {
  cancelBroadcast,
  countUsers,
  getBroadcast,
  listBroadcasts,
  updateBroadcastStatus,
} from '../db/queries';
import {
  clearBroadcastDraft,
  compareAndSwapDraftContent,
  getBroadcastDraft,
  saveBroadcastDraft,
  setBroadcastDraftConfirmMessage,
  setBroadcastDraftState,
  updatePendingBroadcastContent,
  type BroadcastDraftRow,
} from '../db/broadcast-draft';
import {
  BROADCAST_ALBUM_MAX,
  BROADCAST_BUTTONS_MAX,
  BROADCAST_TEXT_LIMIT,
  appendButton,
  decodeBroadcastContent,
  describeBroadcastContent,
  encodeBroadcastContent,
  parseButtonInput,
  sanitizeEntities,
  sliceEntities,
  trimTextWithEntities,
  truncateTextWithEntities,
  type BroadcastContent,
  type BroadcastMediaItem,
} from './broadcast-content';
import {
  BROADCAST_STATUS_LABELS,
  BROADCAST_TYPE_LABELS,
  createBroadcastRow,
  createTelegramDeliverer,
  extractContentEntities,
  extractMediaFromMessage,
  getMessageCaption,
  getMessageCaptionEntities,
  parseBroadcastCaption,
  parseScheduleArgs,
  previewBroadcastContent,
  runBroadcastAsync,
  safeWriteAdminLog,
} from './broadcast';
import { isAdminUserId } from '../utils/auth';
import { errorMessage, formatLocalDateTime, utcNowIso } from '../utils/helpers';
import type { BroadcastType } from '../types';
import type { BotContext } from '../bot';

export const BROADCAST_START_CALLBACK = 'broadcast:start';
export const BROADCAST_CONFIRM_NOW_CALLBACK = 'broadcast:confirm:now';
export const BROADCAST_CONFIRM_SCHEDULE_CALLBACK = 'broadcast:confirm:schedule';
export const BROADCAST_CONFIRM_CANCEL_CALLBACK = 'broadcast:confirm:cancel';
export const BROADCAST_BUTTON_EDIT_CALLBACK = 'broadcast:button:edit';
export const BROADCAST_BUTTON_ADD_CALLBACK = 'broadcast:button:add';
export const BROADCAST_BUTTON_CLEAR_CALLBACK = 'broadcast:button:clear';
export const BROADCAST_BUTTON_BACK_CALLBACK = 'broadcast:button:back';

export const BROADCAST_ENTRY_TEMPLATE = `您正在向 xxx 位用户发送广播消息
请向我发送或转发一条消息，消息内容可以是任何形式——文字、照片、视频，甚至是贴纸。您还可以转发频道中的消息，以便查看其实际浏览量。
格式会原样保留：转发带加粗、链接、代码块的消息，用户收到的样式与原文一致。
输入 /cancel 取消操作。`;

export function buildBroadcastEntryText(userCount: number): string {
  return BROADCAST_ENTRY_TEMPLATE.replace('xxx', String(userCount));
}

export const BROADCAST_CONFIRMATION_TEXT = `立即发送：马上向全部用户发送
定时发送：设置发送时间后发送
配置按钮：给广播加底部内联按钮
请选择下方按钮，或输入 /cancel 取消。`;

export const BROADCAST_SCHEDULE_PROMPT = `请输入定时发送时间：
/bc_once YYYY-MM-DD HH:MM - 一次性定时
/bc_daily HH:MM - 每天定时
/bc_weekly HH:MM - 每周定时
/bc_monthly 日(1-28) HH:MM - 每月定时
输入 /cancel 取消操作。`;

export const BROADCAST_BUTTON_PROMPT = `请发送按钮，格式：

按钮文字 | https://链接

例如：立即查看 | https://t.me/your_channel
文字最多 64 个字符，链接需以 http://、https:// 或 tg:// 开头。
发送 /cancel 取消。`;

export const BROADCAST_CANCELLED_TEXT = '已取消本次广播，内容已丢弃。';

export const BROADCAST_HELP = `广播命令：
/bc <内容> - 立即向全部用户广播文本
/bc_once <YYYY-MM-DD HH:MM> <内容> - 一次性定时广播
/bc_daily <HH:MM> <内容> - 每天定时广播
/bc_weekly <HH:MM> <内容> - 每周定时广播
/bc_monthly <日(1-28)> <HH:MM> <内容> - 每月定时广播
/bc_list [页码] - 查看广播记录
/bc_cancel <ID> - 取消定时广播
/bc_btn <ID> <文字 | 链接> - 给待发广播追加按钮，/bc_btn <ID> clear 清空
转发媒体给本 Bot：说明以 /bc 开头即广播（如 /bc 今日推荐、/bc_daily 10:00 早报），否则自动入库。
转发文本给本 Bot：进入二次确认，可继续配置按钮或定时。
格式与按钮：加粗/斜体/链接/代码块等格式会原样保留；相册（多图）受 Telegram 限制不能带按钮。`;

/**
 * 广播内容可以是哪些媒体的消息过滤器。
 *
 * 注意不能写 'message:media'：grammY 的 media 快捷组只包含 photo / live_photo / video
 * （见 node_modules/grammy/out/filter.js 的 L2_SHORTCUTS.media），
 * 转发文档、音频、语音、动图、视频消息、贴纸时根本不会进入这里。
 */
const BROADCAST_MEDIA_FILTERS = [
  'message:photo',
  'message:video',
  'message:document',
  'message:audio',
  'message:voice',
  'message:animation',
  'message:video_note',
  'message:sticker',
] as const;

/**
 * 判断这条消息是不是机器人命令。
 *
 * Telegram 会在命令消息上带 offset=0 的 bot_command 实体；grammY 的 command 过滤器也依赖它。
 * 草稿的通用文本处理器必须先放行命令，否则草稿一旦存在，`/bc_cancel`、`/bc_btn`、`/bc_list`
 * 都会被当成「新的广播正文」吞掉。
 */
function isBotCommandMessage(msg: Message | undefined): boolean {
  const entities = msg?.entities;
  if (!entities || entities.length === 0) {
    return false;
  }
  return entities.some((entity) => entity.type === 'bot_command' && entity.offset === 0);
}

/** 判断草稿是否已有可发送内容。 */
function hasContent(content: BroadcastContent): boolean {
  if (content.kind === 'text') {
    return content.text.trim().length > 0;
  }
  if (content.kind === 'media') {
    return content.media.fileId.length > 0;
  }
  return content.medias.length > 0;
}

async function requireAdmin(ctx: BotContext): Promise<number | null> {
  const from = ctx.from;
  if (!from || !isAdminUserId({ ADMIN_IDS: ctx.env.ADMIN_IDS }, from.id)) {
    await ctx.reply('无权限：仅管理员可使用该功能。');
    return null;
  }
  return from.id;
}

function parsePositiveInt(value: string | undefined, fallback: number): number {
  const parsed = Number((value ?? '').trim());
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

async function answerCallbackSafely(ctx: BotContext, text?: string): Promise<void> {
  try {
    await ctx.answerCallbackQuery(text ? { text } : undefined);
  } catch {
    // 回调确认失败不阻塞主流程。
  }
}

// ---------------------------------------------------------------------------
// 卡片渲染
// ---------------------------------------------------------------------------

function buildConfirmText(content: BroadcastContent, note?: string): string {
  const lines: string[] = [`当前内容：${describeBroadcastContent(content)}`];
  if (content.kind === 'album') {
    lines.push(`相册广播：共 ${content.medias.length} 项，受 Telegram 限制不支持底部按钮。`);
  }
  if (note) {
    lines.push(note);
  }
  lines.push('', BROADCAST_CONFIRMATION_TEXT);
  return lines.join('\n');
}

function buildBroadcastConfirmKeyboard(): InlineKeyboard {
  return new InlineKeyboard()
    .text('立即发送', BROADCAST_CONFIRM_NOW_CALLBACK)
    .text('定时发送', BROADCAST_CONFIRM_SCHEDULE_CALLBACK)
    .row()
    .text('配置按钮', BROADCAST_BUTTON_EDIT_CALLBACK)
    .text('取消', BROADCAST_CONFIRM_CANCEL_CALLBACK);
}

function buildButtonEditorText(content: BroadcastContent): string {
  const buttons = content.kind === 'album' ? [] : content.buttons;
  const lines = [`按钮配置（${buttons.length}/${BROADCAST_BUTTONS_MAX}）`];
  if (buttons.length === 0) {
    lines.push('当前没有按钮。');
  } else {
    lines.push(
      buttons
        .map((button, index) => `${index + 1}. ${button.text} → ${button.url}`)
        .join('\n'),
    );
  }
  lines.push('', `发送「按钮文字 | 链接」添加按钮，每行显示 2 个，最多 ${BROADCAST_BUTTONS_MAX} 个。`);
  return lines.join('\n');
}

function buildButtonEditorKeyboard(): InlineKeyboard {
  return new InlineKeyboard()
    .text('添加按钮', BROADCAST_BUTTON_ADD_CALLBACK)
    .text('清空按钮', BROADCAST_BUTTON_CLEAR_CALLBACK)
    .row()
    .text('返回确认', BROADCAST_BUTTON_BACK_CALLBACK);
}

/**
 * 就地刷新确认卡片。
 *
 * 相册广播一条消息只带一张图，10 张图会连续触发 10 次采集。如果每次都新发一张卡片，
 * 管理员会被刷屏且草稿被最后一张覆盖；改成编辑同一条消息，最终卡片就是完整相册。
 * 编辑失败（消息太旧、被删）时退回新发一条，并记住新的 message_id。
 */
async function refreshDraftCard(
  ctx: BotContext,
  adminId: number,
  content: BroadcastContent,
  messageId: number | null,
  note?: string,
): Promise<void> {
  const chatId = ctx.chat?.id;
  const text = buildConfirmText(content, note);
  const keyboard = buildBroadcastConfirmKeyboard();
  if (messageId !== null && chatId !== undefined) {
    try {
      await ctx.api.editMessageText(chatId, messageId, text, { reply_markup: keyboard });
      return;
    } catch {
      // 落到下面的「重发一张」分支
    }
  }
  const sent = await ctx.reply(text, { reply_markup: keyboard });
  await setBroadcastDraftConfirmMessage(ctx.env.DB, adminId, sent.message_id);
}

// ---------------------------------------------------------------------------
// 草稿采集
// ---------------------------------------------------------------------------

/** 把一段管理员输入转成文本广播内容：保留格式、按上限截断。 */
function buildTextContent(
  text: string,
  entities: readonly MessageEntity[],
): { content: Extract<BroadcastContent, { kind: 'text' }>; truncated: boolean } {
  const clamped = truncateTextWithEntities(text, entities, BROADCAST_TEXT_LIMIT);
  return {
    content: { kind: 'text', text: clamped.text, entities: clamped.entities, buttons: [] },
    truncated: clamped.truncated,
  };
}

async function startBroadcastEntry(ctx: BotContext): Promise<void> {
  const adminId = await requireAdmin(ctx);
  if (adminId === null) {
    await answerCallbackSafely(ctx);
    return;
  }
  const userCount = await countUsers(ctx.env.DB);
  await saveBroadcastDraft(ctx.env.DB, {
    adminId,
    state: 'awaiting_message',
    content: '',
  });
  await answerCallbackSafely(ctx, '已进入广播');
  await ctx.reply(buildBroadcastEntryText(userCount));
}

/**
 * 进入草稿：首次给内容时新发确认卡片；已有卡片则就地刷新。
 * @param mediaGroupId 相册的 media_group_id，用于把同组媒体累积成一条广播
 */
async function enterBroadcastDraft(
  ctx: BotContext,
  adminId: number,
  content: BroadcastContent,
  options: { mediaGroupId?: string | null; note?: string; existingMessageId?: number | null } = {},
): Promise<void> {
  await saveBroadcastDraft(ctx.env.DB, {
    adminId,
    state: 'awaiting_confirm',
    content: encodeBroadcastContent(content),
    mediaGroupId: options.mediaGroupId ?? null,
    confirmMessageId: options.existingMessageId ?? null,
  });
  await refreshDraftCard(ctx, adminId, content, options.existingMessageId ?? null, options.note);
}

/**
 * 相册累积：同一 media_group_id 的后续媒体并入同一条相册广播。
 *
 * 并发保护：
 * 1. Telegram 会把一条相册拆成多条更新并发推送，读-改-写会互相覆盖，
 *    这里用 CAS（compareAndSwapDraftContent）做乐观锁，失败就重读重试；
 * 2. Telegram 在超时后会重推同一条更新，所以按 fileId 去重，避免同一张图进册两次。
 */
async function appendAlbumMedia(
  ctx: BotContext,
  adminId: number,
  media: BroadcastMediaItem,
  mediaGroupId: string,
): Promise<void> {
  const db = ctx.env.DB;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const draft = await getBroadcastDraft(db, adminId);
    if (!draft || draft.state !== 'awaiting_confirm' || draft.media_group_id !== mediaGroupId) {
      return;
    }
    const current = decodeBroadcastContent(draft.content);
    const existing: BroadcastMediaItem[] =
      current.kind === 'album'
        ? current.medias
        : current.kind === 'media'
          ? [current.media]
          : [];
    if (existing.some((item) => item.kind === media.kind && item.fileId === media.fileId)) {
      return;
    }
    if (existing.length >= BROADCAST_ALBUM_MAX) {
      await ctx.reply(
        `相册最多 ${BROADCAST_ALBUM_MAX} 项，已达到上限，后面的媒体未加入本次广播。`,
      );
      return;
    }
    const droppedButtons = current.kind === 'media' && current.buttons.length > 0;
    const content: BroadcastContent = { kind: 'album', medias: [...existing, media] };
    const swapped = await compareAndSwapDraftContent(db, {
      adminId,
      expectedContent: draft.content,
      content: encodeBroadcastContent(content),
      state: 'awaiting_confirm',
    });
    if (!swapped) {
      continue;
    }
    // 重读一次确认卡片 ID：首张图的请求可能刚刚才把 message_id 写进去，
    // 这里拿最新的，避免同一条相册刷出两张确认卡。
    const fresh = await getBroadcastDraft(db, adminId);
    await refreshDraftCard(
      ctx,
      adminId,
      content,
      fresh?.confirm_message_id ?? draft.confirm_message_id,
      droppedButtons ? '相册广播受 Telegram 限制不能带按钮，已清除之前配置的按钮。' : undefined,
    );
    return;
  }
  await ctx.reply('相册累积失败，请重新转发该相册。');
}

// ---------------------------------------------------------------------------
// 确认与执行
// ---------------------------------------------------------------------------

async function confirmBroadcastNow(ctx: BotContext, adminId: number): Promise<void> {
  const draft = await getBroadcastDraft(ctx.env.DB, adminId);
  if (!draft || !draft.content) {
    await answerCallbackSafely(ctx, '当前没有待发送的广播内容');
    await ctx.reply('当前没有待发送的广播内容。');
    return;
  }
  const content = decodeBroadcastContent(draft.content);
  if (!hasContent(content)) {
    await answerCallbackSafely(ctx, '当前没有待发送的广播内容');
    await ctx.reply('当前没有待发送的广播内容。');
    return;
  }
  const row = await createBroadcastRow(ctx.env.DB, {
    content,
    type: 'now',
    scheduledAt: utcNowIso(),
    createdBy: adminId,
  });
  await clearBroadcastDraft(ctx.env.DB, adminId);
  await safeWriteAdminLog(
    ctx.env.DB,
    adminId,
    'broadcast_create',
    `id=${row.id} type=now content=${previewBroadcastContent(row.content, 200)}`,
  );
  await answerCallbackSafely(ctx, '已确认发送');
  await ctx.reply(`已确认，开始广播 #${row.id}，完成后将汇报进度。`);
  runBroadcastAsync(ctx, adminId, row, createTelegramDeliverer(ctx.api));
}

async function enterBroadcastScheduleMode(ctx: BotContext, adminId: number): Promise<void> {
  const draft = await getBroadcastDraft(ctx.env.DB, adminId);
  if (!draft || !draft.content) {
    await answerCallbackSafely(ctx, '当前没有待发送的广播内容');
    await ctx.reply('当前没有待发送的广播内容。');
    return;
  }
  await setBroadcastDraftState(ctx.env.DB, adminId, 'awaiting_schedule');
  await answerCallbackSafely(ctx, '请输入定时时间');
  await ctx.reply(BROADCAST_SCHEDULE_PROMPT);
}

async function handleBroadcastScheduleInput(ctx: BotContext, adminId: number): Promise<void> {
  const draft = await getBroadcastDraft(ctx.env.DB, adminId);
  if (!draft || !draft.content) {
    await ctx.reply('当前没有待发送的广播内容。');
    await clearBroadcastDraft(ctx.env.DB, adminId);
    return;
  }
  const raw = ctx.message?.text ?? '';
  const match = /^\/(bc_once|bc_daily|bc_weekly|bc_monthly)(?:\s+([\s\S]*))?$/i.exec(raw);
  if (!match) {
    await ctx.reply('格式不正确，请按上面的格式输入定时时间。');
    return;
  }
  const typeMap: Record<string, BroadcastType> = {
    bc_once: 'once',
    bc_daily: 'daily',
    bc_weekly: 'weekly',
    bc_monthly: 'monthly',
  };
  const type = typeMap[match[1].toLowerCase()];
  const parsed = parseScheduleArgs(type, match[2] ?? '');
  if (!parsed.ok) {
    await ctx.reply(parsed.message);
    return;
  }
  const content = decodeBroadcastContent(draft.content);
  const row = await createBroadcastRow(ctx.env.DB, {
    content,
    type,
    scheduledAt: parsed.value.scheduledAt,
    createdBy: adminId,
  });
  await updateBroadcastStatus(ctx.env.DB, row.id, 'scheduled');
  await safeWriteAdminLog(
    ctx.env.DB,
    adminId,
    'broadcast_schedule',
    `id=${row.id} type=${type} at=${parsed.value.scheduledAt}`,
  );
  await clearBroadcastDraft(ctx.env.DB, adminId);
  await ctx.reply(
    `已安排定时广播 #${row.id}（${BROADCAST_TYPE_LABELS[type]}）｜${describeBroadcastContent(content)}\n首次发送：${formatLocalDateTime(parsed.value.scheduledAt)}`,
  );
}

async function cancelBroadcastDraft(ctx: BotContext, adminId: number): Promise<void> {
  const removed = await clearBroadcastDraft(ctx.env.DB, adminId);
  await ctx.reply(removed ? BROADCAST_CANCELLED_TEXT : '当前没有待发送的广播。');
}

// ---------------------------------------------------------------------------
// 按钮编辑
// ---------------------------------------------------------------------------

async function openButtonEditor(ctx: BotContext, adminId: number): Promise<void> {
  const draft = await getBroadcastDraft(ctx.env.DB, adminId);
  if (!draft || !draft.content) {
    await answerCallbackSafely(ctx, '当前没有待发送的广播内容');
    await ctx.reply('当前没有待发送的广播内容。');
    return;
  }
  const content = decodeBroadcastContent(draft.content);
  if (content.kind === 'album') {
    await answerCallbackSafely(ctx, '相册广播不支持按钮');
    await ctx.reply(
      `相册广播（${content.medias.length} 项）由 Telegram 的 sendMediaGroup 一次性发送，接口本身不接收按钮，因此无法附加底部按钮。\n如需带按钮，请改为单独发一条媒体或纯文字广播。`,
    );
    return;
  }
  await answerCallbackSafely(ctx);
  const chatId = ctx.chat?.id;
  const text = buildButtonEditorText(content);
  const keyboard = buildButtonEditorKeyboard();
  if (draft.confirm_message_id !== null && chatId !== undefined) {
    try {
      await ctx.api.editMessageText(chatId, draft.confirm_message_id, text, {
        reply_markup: keyboard,
      });
      return;
    } catch {
      // 编辑失败则重发一张
    }
  }
  const sent = await ctx.reply(text, { reply_markup: keyboard });
  await setBroadcastDraftConfirmMessage(ctx.env.DB, adminId, sent.message_id);
}

async function promptAddButton(ctx: BotContext, adminId: number): Promise<void> {
  const draft = await getBroadcastDraft(ctx.env.DB, adminId);
  if (!draft || !draft.content) {
    await answerCallbackSafely(ctx, '当前没有待发送的广播内容');
    await ctx.reply('当前没有待发送的广播内容。');
    return;
  }
  const content = decodeBroadcastContent(draft.content);
  const buttons = content.kind === 'album' ? [] : content.buttons;
  if (buttons.length >= BROADCAST_BUTTONS_MAX) {
    await answerCallbackSafely(ctx, '按钮已达上限');
    await ctx.reply(`最多 ${BROADCAST_BUTTONS_MAX} 个按钮，请先清空后重建。`);
    return;
  }
  await setBroadcastDraftState(ctx.env.DB, adminId, 'awaiting_button');
  await answerCallbackSafely(ctx);
  await ctx.reply(BROADCAST_BUTTON_PROMPT);
}

async function handleButtonInput(ctx: BotContext, adminId: number, raw: string): Promise<void> {
  const draft = await getBroadcastDraft(ctx.env.DB, adminId);
  if (!draft || !draft.content) {
    await ctx.reply('当前没有待发送的广播内容。');
    await clearBroadcastDraft(ctx.env.DB, adminId);
    return;
  }
  const parsed = parseButtonInput(raw);
  if (!parsed.ok) {
    await ctx.reply(`${parsed.message}\n\n${BROADCAST_BUTTON_PROMPT}`);
    return;
  }
  const content = decodeBroadcastContent(draft.content);
  if (content.kind === 'album') {
    await ctx.reply('相册广播不支持底部按钮。');
    await setBroadcastDraftState(ctx.env.DB, adminId, 'awaiting_confirm');
    return;
  }
  const appended = appendButton(content.buttons, parsed.button);
  if (!appended.ok) {
    await ctx.reply(appended.message);
    return;
  }
  const next: BroadcastContent = { ...content, buttons: appended.buttons };
  await saveBroadcastDraft(ctx.env.DB, {
    adminId,
    state: 'awaiting_confirm',
    content: encodeBroadcastContent(next),
    mediaGroupId: draft.media_group_id,
    confirmMessageId: draft.confirm_message_id,
  });
  await ctx.reply(`已添加按钮：${parsed.button.text}\n当前 ${appended.buttons.length} 个按钮。`);
  await openButtonEditor(ctx, adminId);
}

async function clearButtons(ctx: BotContext, adminId: number): Promise<void> {
  const draft = await getBroadcastDraft(ctx.env.DB, adminId);
  if (!draft || !draft.content) {
    await answerCallbackSafely(ctx, '当前没有待发送的广播内容');
    await ctx.reply('当前没有待发送的广播内容。');
    return;
  }
  const content = decodeBroadcastContent(draft.content);
  if (content.kind !== 'album' && content.buttons.length > 0) {
    const next: BroadcastContent = { ...content, buttons: [] };
    await saveBroadcastDraft(ctx.env.DB, {
      adminId,
      state: 'awaiting_confirm',
      content: encodeBroadcastContent(next),
      mediaGroupId: draft.media_group_id,
      confirmMessageId: draft.confirm_message_id,
    });
  }
  await answerCallbackSafely(ctx, '已清空按钮');
  await openButtonEditor(ctx, adminId);
}

async function backToConfirm(ctx: BotContext, adminId: number): Promise<void> {
  const draft = await getBroadcastDraft(ctx.env.DB, adminId);
  if (!draft || !draft.content) {
    await answerCallbackSafely(ctx, '当前没有待发送的广播内容');
    await ctx.reply('当前没有待发送的广播内容。');
    return;
  }
  await setBroadcastDraftState(ctx.env.DB, adminId, 'awaiting_confirm');
  await answerCallbackSafely(ctx);
  const content = decodeBroadcastContent(draft.content);
  const chatId = ctx.chat?.id;
  const text = buildConfirmText(content);
  const keyboard = buildBroadcastConfirmKeyboard();
  if (draft.confirm_message_id !== null && chatId !== undefined) {
    try {
      await ctx.api.editMessageText(chatId, draft.confirm_message_id, text, {
        reply_markup: keyboard,
      });
      return;
    } catch {
      // 编辑失败则重发一张
    }
  }
  const sent = await ctx.reply(text, { reply_markup: keyboard });
  await setBroadcastDraftConfirmMessage(ctx.env.DB, adminId, sent.message_id);
}

// ---------------------------------------------------------------------------
// 命令入口
// ---------------------------------------------------------------------------

/** 从命令消息里切出正文与其格式实体（/bc 后面的内容，偏移已归零）。 */
function commandContent(
  msg: Message | undefined,
  match: string,
): { text: string; entities: MessageEntity[] } {
  const raw = msg?.text ?? '';
  const start = Math.max(raw.length - match.length, 0);
  const entities = sanitizeEntities((msg as { entities?: MessageEntity[] } | undefined)?.entities);
  const trimmed = trimTextWithEntities(raw.slice(start), sliceEntities(entities, start, raw.length));
  return { text: trimmed.text, entities: trimmed.entities };
}

async function startTextDraft(
  ctx: BotContext,
  adminId: number,
  text: string,
  entities: readonly MessageEntity[],
): Promise<void> {
  const built = buildTextContent(text, entities);
  if (!built.content.text.trim()) {
    await ctx.reply('广播内容不能为空。');
    return;
  }
  const note = built.truncated
    ? `内容超过 ${BROADCAST_TEXT_LIMIT} 字，已自动截断。`
    : undefined;
  await enterBroadcastDraft(ctx, adminId, built.content, { note });
}

async function scheduleTextBroadcast(
  ctx: BotContext,
  adminId: number,
  type: BroadcastType,
  match: string,
): Promise<void> {
  const parsed = parseScheduleArgs(type, match);
  if (!parsed.ok) {
    await ctx.reply(parsed.message);
    return;
  }
  if (!parsed.value.content) {
    await ctx.reply('广播内容不能为空。');
    return;
  }
  const raw = ctx.message?.text ?? '';
  const entities = sanitizeEntities((ctx.message as { entities?: MessageEntity[] }).entities);
  const content = buildTextContent(
    parsed.value.content,
    extractContentEntities(raw, entities, parsed.value.content),
  ).content;
  const row = await createBroadcastRow(ctx.env.DB, {
    content,
    type,
    scheduledAt: parsed.value.scheduledAt,
    createdBy: adminId,
  });
  await updateBroadcastStatus(ctx.env.DB, row.id, 'scheduled');
  await safeWriteAdminLog(
    ctx.env.DB,
    adminId,
    'broadcast_schedule',
    `id=${row.id} type=${type} at=${parsed.value.scheduledAt}`,
  );
  await ctx.reply(
    `已安排定时广播 #${row.id}（${BROADCAST_TYPE_LABELS[type]}）｜${describeBroadcastContent(content)}\n首次发送：${formatLocalDateTime(parsed.value.scheduledAt)}`,
  );
}

/** /bc_btn：给尚未发出的广播追加或清空按钮。 */
async function attachButtonsToBroadcast(
  ctx: BotContext,
  adminId: number,
  args: string,
): Promise<void> {
  const match = /^(\d+)\s*([\s\S]*)$/.exec(args.trim());
  if (!match) {
    await ctx.reply(
      '用法：/bc_btn <广播ID> 按钮文字 | https://链接\n或：/bc_btn <广播ID> clear 清空按钮',
    );
    return;
  }
  const id = Number(match[1]);
  const rest = match[2].trim();
  if (!Number.isInteger(id) || id <= 0) {
    await ctx.reply('广播 ID 无效。');
    return;
  }
  if (!rest) {
    await ctx.reply('请给出按钮内容，或使用 clear 清空。');
    return;
  }
  const row = await getBroadcast(ctx.env.DB, id);
  if (!row) {
    await ctx.reply('广播不存在。');
    return;
  }
  if (row.status !== 'pending' && row.status !== 'scheduled') {
    await ctx.reply(
      `广播 #${id} 当前状态为 ${BROADCAST_STATUS_LABELS[row.status] ?? row.status}，只有待发送/已定时的广播可以改内容。`,
    );
    return;
  }
  const content = decodeBroadcastContent(row.content);
  if (content.kind === 'album') {
    await ctx.reply('该广播是相册广播，Telegram 不支持相册带按钮。');
    return;
  }
  let next: BroadcastContent;
  if (rest.toLowerCase() === 'clear') {
    next = { ...content, buttons: [] };
  } else {
    const parsed = parseButtonInput(rest);
    if (!parsed.ok) {
      await ctx.reply(parsed.message);
      return;
    }
    const appended = appendButton(content.buttons, parsed.button);
    if (!appended.ok) {
      await ctx.reply(appended.message);
      return;
    }
    next = { ...content, buttons: appended.buttons };
  }
  const updated = await updatePendingBroadcastContent(ctx.env.DB, id, next);
  if (!updated) {
    await ctx.reply('广播状态刚刚变化，未能更新按钮，请用 /bc_list 确认。');
    return;
  }
  await safeWriteAdminLog(
    ctx.env.DB,
    adminId,
    'broadcast_buttons',
    `id=${id} buttons=${'buttons' in next ? next.buttons.length : 0}`,
  );
  const count = 'buttons' in next ? next.buttons.length : 0;
  await ctx.reply(`广播 #${id} 按钮已更新，当前 ${count} 个。`);
}

// ---------------------------------------------------------------------------
// 注册
// ---------------------------------------------------------------------------

export function registerBroadcastConfirmationHandlers(bot: Bot<BotContext>): void {
  bot.chatType('private').callbackQuery(BROADCAST_START_CALLBACK, async (ctx) => {
    await startBroadcastEntry(ctx);
  });

  bot.chatType('private').callbackQuery(BROADCAST_CONFIRM_NOW_CALLBACK, async (ctx) => {
    const adminId = await requireAdmin(ctx);
    if (adminId === null) {
      await answerCallbackSafely(ctx);
      return;
    }
    await confirmBroadcastNow(ctx, adminId);
  });

  bot.chatType('private').callbackQuery(BROADCAST_CONFIRM_SCHEDULE_CALLBACK, async (ctx) => {
    const adminId = await requireAdmin(ctx);
    if (adminId === null) {
      await answerCallbackSafely(ctx);
      return;
    }
    await enterBroadcastScheduleMode(ctx, adminId);
  });

  bot.chatType('private').callbackQuery(BROADCAST_CONFIRM_CANCEL_CALLBACK, async (ctx) => {
    const adminId = await requireAdmin(ctx);
    if (adminId === null) {
      await answerCallbackSafely(ctx);
      return;
    }
    const removed = await clearBroadcastDraft(ctx.env.DB, adminId);
    await answerCallbackSafely(ctx, removed ? '已取消广播' : '当前没有待发送的广播');
    await ctx.reply(removed ? BROADCAST_CANCELLED_TEXT : '当前没有待发送的广播。');
  });

  bot.chatType('private').callbackQuery(BROADCAST_BUTTON_EDIT_CALLBACK, async (ctx) => {
    const adminId = await requireAdmin(ctx);
    if (adminId === null) {
      await answerCallbackSafely(ctx);
      return;
    }
    await openButtonEditor(ctx, adminId);
  });

  bot.chatType('private').callbackQuery(BROADCAST_BUTTON_ADD_CALLBACK, async (ctx) => {
    const adminId = await requireAdmin(ctx);
    if (adminId === null) {
      await answerCallbackSafely(ctx);
      return;
    }
    await promptAddButton(ctx, adminId);
  });

  bot.chatType('private').callbackQuery(BROADCAST_BUTTON_CLEAR_CALLBACK, async (ctx) => {
    const adminId = await requireAdmin(ctx);
    if (adminId === null) {
      await answerCallbackSafely(ctx);
      return;
    }
    await clearButtons(ctx, adminId);
  });

  bot.chatType('private').callbackQuery(BROADCAST_BUTTON_BACK_CALLBACK, async (ctx) => {
    const adminId = await requireAdmin(ctx);
    if (adminId === null) {
      await answerCallbackSafely(ctx);
      return;
    }
    await backToConfirm(ctx, adminId);
  });

  bot.chatType('private').command('cancel', async (ctx, next) => {
    const from = ctx.from;
    const draft = from ? await getBroadcastDraft(ctx.env.DB, from.id) : null;
    if (!draft) {
      await next();
      return;
    }
    await cancelBroadcastDraft(ctx, from!.id);
  });

  // 广播草稿状态下优先接管文本/媒体；无草稿时放行给下游处理器。
  bot.chatType('private').on('message:text', async (ctx, next) => {
    if (isBotCommandMessage(ctx.message)) {
      await next();
      return;
    }
    const from = ctx.from;
    const draft = from ? await getBroadcastDraft(ctx.env.DB, from.id) : null;
    if (!draft) {
      await next();
      return;
    }
    const raw = ctx.message?.text ?? '';
    if (!raw.trim()) {
      await next();
      return;
    }
    if (draft.state === 'awaiting_schedule') {
      // 只有定时命令留在草稿里处理，其它命令（/bc_help、/bc_list…）继续往下走。
      if (/^\/(bc_once|bc_daily|bc_weekly|bc_monthly)\b/i.test(raw)) {
        await handleBroadcastScheduleInput(ctx, from!.id);
        return;
      }
      if (raw.startsWith('/')) {
        await next();
        return;
      }
      await ctx.reply('请按上面的格式输入定时时间。');
      return;
    }
    if (draft.state === 'awaiting_button') {
      if (raw.startsWith('/')) {
        await next();
        return;
      }
      await handleButtonInput(ctx, from!.id, raw);
      return;
    }
    // 命令交给后面的命令处理器，避免草稿吞掉 /bc_list 等指令。
    if (raw.startsWith('/')) {
      await next();
      return;
    }
    const entities = sanitizeEntities(
      (ctx.message as { entities?: MessageEntity[] } | undefined)?.entities,
    );
    const trimmed = trimTextWithEntities(raw, entities);
    await startTextDraft(ctx, from!.id, trimmed.text, trimmed.entities);
  });

  bot.chatType('private').on([...BROADCAST_MEDIA_FILTERS], async (ctx, next) => {
    const from = ctx.from;
    const draft = from ? await getBroadcastDraft(ctx.env.DB, from.id) : null;
    if (!draft) {
      await next();
      return;
    }
    const msg = ctx.message;
    const media = extractMediaFromMessage(msg);
    if (!media) {
      await ctx.reply('无法识别该媒体文件，请转发图片、视频、文档、音频等。');
      return;
    }
    const caption = getMessageCaption(msg) ?? '';
    const payload: BroadcastMediaItem = {
      ...media,
      caption: caption || undefined,
      captionEntities: getMessageCaptionEntities(msg),
    };
    const mediaGroupId = (msg as { media_group_id?: string }).media_group_id ?? null;
    if (
      mediaGroupId &&
      draft.media_group_id === mediaGroupId &&
      draft.state === 'awaiting_confirm'
    ) {
      await appendAlbumMedia(ctx, from!.id, payload, mediaGroupId);
      return;
    }
    await enterBroadcastDraft(
      ctx,
      from!.id,
      mediaGroupId
        ? { kind: 'album', medias: [payload] }
        : { kind: 'media', media: payload, buttons: [] },
      { mediaGroupId },
    );
  });
}

export function registerBroadcastHandlers(bot: Bot<BotContext>): void {
  bot.chatType('private').command('bc_help', async (ctx) => {
    const adminId = await requireAdmin(ctx);
    if (adminId === null) {
      return;
    }
    await ctx.reply(BROADCAST_HELP);
  });

  bot.chatType('private').command('bc', async (ctx) => {
    const adminId = await requireAdmin(ctx);
    if (adminId === null) {
      return;
    }
    const { text, entities } = commandContent(ctx.message, ctx.match ?? '');
    if (!text) {
      await ctx.reply(BROADCAST_HELP);
      return;
    }
    await startTextDraft(ctx, adminId, text, entities);
  });

  bot.chatType('private').command('broadcast', async (ctx) => {
    const adminId = await requireAdmin(ctx);
    if (adminId === null) {
      return;
    }
    const { text, entities } = commandContent(ctx.message, ctx.match ?? '');
    if (!text) {
      await ctx.reply(BROADCAST_HELP);
      return;
    }
    await startTextDraft(ctx, adminId, text, entities);
  });

  for (const [command, type] of [
    ['bc_once', 'once'],
    ['bc_daily', 'daily'],
    ['bc_weekly', 'weekly'],
    ['bc_monthly', 'monthly'],
  ] as const) {
    bot.chatType('private').command(command, async (ctx) => {
      const adminId = await requireAdmin(ctx);
      if (adminId === null) {
        return;
      }
      await scheduleTextBroadcast(ctx, adminId, type, ctx.match ?? '');
    });
  }

  bot.chatType('private').command('bc_list', async (ctx) => {
    const adminId = await requireAdmin(ctx);
    if (adminId === null) {
      return;
    }
    const page = parsePositiveInt(ctx.match, 1);
    const rows = await listBroadcasts(ctx.env.DB, { page, pageSize: 15 });
    if (rows.length === 0) {
      await ctx.reply('暂无广播记录。');
      return;
    }
    const lines = rows.map((row) => {
      const content = decodeBroadcastContent(row.content);
      return (
        `#${row.id} ${BROADCAST_TYPE_LABELS[row.type] ?? row.type}｜${BROADCAST_STATUS_LABELS[row.status] ?? row.status}\n` +
        `时间：${formatLocalDateTime(row.scheduled_at ?? row.created_at)}\n` +
        `内容：${previewBroadcastContent(row.content)}\n` +
        `规格：${describeBroadcastContent(content)}\n` +
        `进度：成功 ${row.success_count} / 失败 ${row.fail_count} / 跳过 ${row.skip_count} / 共 ${row.total_count}`
      );
    });
    await ctx.reply(`广播记录（第 ${page} 页）：\n${lines.join('\n\n')}`);
  });

  bot.chatType('private').command('bc_cancel', async (ctx) => {
    const adminId = await requireAdmin(ctx);
    if (adminId === null) {
      return;
    }
    const raw = (ctx.match ?? '').trim();
    const id = Number(raw);
    if (!Number.isInteger(id) || id <= 0) {
      await ctx.reply('用法：/bc_cancel <ID>');
      return;
    }
    const row = await getBroadcast(ctx.env.DB, id);
    if (!row) {
      await ctx.reply('广播不存在。');
      return;
    }
    if (!['pending', 'scheduled', 'sending'].includes(row.status)) {
      await ctx.reply(`该广播当前状态为 ${row.status}，无法取消。`);
      return;
    }
    await cancelBroadcast(ctx.env.DB, id);
    await safeWriteAdminLog(ctx.env.DB, adminId, 'broadcast_cancel', `id=${id} type=${row.type}`);
    await ctx.reply(`广播 #${id} 已取消。`);
  });

  bot.chatType('private').command('bc_btn', async (ctx) => {
    const adminId = await requireAdmin(ctx);
    if (adminId === null) {
      return;
    }
    await attachButtonsToBroadcast(ctx, adminId, ctx.match ?? '');
  });

  // 转发媒体：说明以 /bc 开头时执行广播；否则交给后面的管理员入库处理器。
  bot.chatType('private').on([...BROADCAST_MEDIA_FILTERS], async (ctx, next) => {
    let command: ReturnType<typeof parseBroadcastCaption> = null;
    try {
      command = parseBroadcastCaption(
        getMessageCaption(ctx.message),
        getMessageCaptionEntities(ctx.message),
      );
    } catch (err) {
      const adminId = await requireAdmin(ctx);
      if (adminId === null) {
        return;
      }
      await ctx.reply(errorMessage(err));
      return;
    }
    if (!command) {
      await next();
      return;
    }
    const adminId = await requireAdmin(ctx);
    if (adminId === null) {
      return;
    }
    const media = extractMediaFromMessage(ctx.message);
    if (!media) {
      await ctx.reply('无法识别该媒体文件，请转发图片、视频、文档、音频等。');
      return;
    }
    const payload: BroadcastMediaItem = {
      ...media,
      caption: command.caption || undefined,
      captionEntities: command.captionEntities,
    };
    if (command.schedule) {
      const content: BroadcastContent = { kind: 'media', media: payload, buttons: [] };
      const row = await createBroadcastRow(ctx.env.DB, {
        content,
        type: command.type,
        scheduledAt: command.scheduledAt,
        createdBy: adminId,
      });
      await updateBroadcastStatus(ctx.env.DB, row.id, 'scheduled');
      await safeWriteAdminLog(
        ctx.env.DB,
        adminId,
        'broadcast_schedule',
        `id=${row.id} type=${command.type} media=1 at=${command.scheduledAt}`,
      );
      await ctx.reply(
        `已安排媒体定时广播 #${row.id}（${BROADCAST_TYPE_LABELS[command.type]}）\n首次发送：${formatLocalDateTime(command.scheduledAt)}`,
      );
      return;
    }
    await enterBroadcastDraft(ctx, adminId, { kind: 'media', media: payload, buttons: [] });
  });

  // 转发文本：管理员转发消息给 Bot 时进入二次确认草稿，格式一并保留。
  bot.chatType('private').on('message:text', async (ctx, next) => {
    const msg = ctx.message;
    if (!isForwardedMessage(msg)) {
      await next();
      return;
    }
    const adminId = await requireAdmin(ctx);
    if (adminId === null) {
      return;
    }
    const raw = msg.text ?? '';
    if (!raw.trim()) {
      await next();
      return;
    }
    const entities = sanitizeEntities(
      (msg as { entities?: MessageEntity[] }).entities,
    );
    const trimmed = trimTextWithEntities(raw, entities);
    await startTextDraft(ctx, adminId, trimmed.text, trimmed.entities);
  });
}

function isForwardedMessage(msg: Message): boolean {
  return (
    msg.forward_origin !== undefined ||
    (msg as { is_automatic_forward?: true }).is_automatic_forward === true
  );
}
