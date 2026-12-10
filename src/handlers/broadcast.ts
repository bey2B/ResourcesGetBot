/**
 * 广播执行引擎：内容编解码、Telegram 投递、分批发送、进度报告。
 *
 * 职责边界：
 * - 本文件只管「怎么发」：把 BroadcastContent 翻译成 Telegram API 调用，并按批推进。
 * - 富内容的数据结构与 entities/按钮规则在 broadcast-content.ts。
 * - 管理员的命令、草稿状态机、按钮编辑在 broadcast-admin.ts。
 * 这样拆分后，发送逻辑可以被 tests/broadcast.test.ts 用假 deliverer 完整覆盖，
 * 不需要真的连 Telegram。
 */

import { InlineKeyboard, InputMediaBuilder } from 'grammy';
import type { Api } from 'grammy';
import type { Message, MessageEntity } from 'grammy/types';
import {
  claimBroadcastForSending,
  createBroadcast,
  finishBroadcast,
  getBroadcast,
  updateBroadcastStatus,
  writeAdminLog,
  type BroadcastRow,
} from '../db/queries';
import {
  countBroadcastRecipients,
  flushBroadcastBatch,
  getBroadcastCursor,
  listUserIdsForBroadcastBatch,
  resetBroadcastCycle,
  scheduleBroadcastContinuation,
} from '../db/broadcast-batch';
import {
  BROADCAST_MEDIA_KINDS,
  buildBroadcastButtonKeyboard,
  clampContentForSend,
  decodeBroadcastContent,
  encodeBroadcastContent,
  groupMediaForAlbum,
  previewContentText,
  sliceEntities,
  type BroadcastButton,
  type BroadcastContent,
  type BroadcastMediaItem,
  type BroadcastMediaKind,
} from './broadcast-content';
import { AppError, errorMessage, formatLocalDateTime } from '../utils/helpers';
import type { BroadcastStatus, BroadcastType } from '../types';
import type { BotContext } from '../bot';

export * from './broadcast-content';

/** 兼容旧命名：媒体载荷现在叫 BroadcastMediaItem。 */
export type BroadcastMediaPayload = BroadcastMediaItem;

export interface BroadcastDeliverer {
  send(chatId: number, content: BroadcastContent): Promise<void>;
}

export interface ParsedSchedule {
  scheduledAt: string;
  content: string;
}

export type ScheduleParseResult =
  | { ok: true; value: ParsedSchedule }
  | { ok: false; message: string };

export type MediaBroadcastCommand =
  | { schedule: false; caption: string; captionEntities: MessageEntity[] }
  | {
      schedule: true;
      type: BroadcastType;
      scheduledAt: string;
      caption: string;
      captionEntities: MessageEntity[];
    };

export interface BroadcastExecutionOptions {
  now?: Date;
  /** 相邻用户之间的发送间隔，默认 35ms，用于规避 Telegram 限速。 */
  delayMs?: number;
  retryDelaysMs?: readonly number[];
  sleep?: (ms: number) => Promise<void>;
  /** 单次调用最多发送的用户数，默认 300；剩余用户留给下一轮 Cron。 */
  batchSize?: number;
  /** 每处理多少用户落盘一次游标与计数，默认 50，用于缩小中断后的重复范围。 */
  flushEvery?: number;
}

export interface BroadcastProgressReport {
  broadcastId: number;
  status: BroadcastStatus;
  total: number;
  success: number;
  fail: number;
  skip: number;
  /** 本批实际处理（尝试发送）的用户数。 */
  processed: number;
  /** 本轮是否已全部发完（false 表示还有剩余用户，等下一轮 Cron 续发）。 */
  finished: boolean;
  message: string;
  errors: string[];
  nextScheduledAt: string | null;
}

const BROADCAST_CAPTION_RE = /^\s*\/(bc|broadcast|bc_once|bc_daily|bc_weekly|bc_monthly)\b/i;
const DEFAULT_RETRY_DELAYS_MS: readonly number[] = [1000, 5000];
const DEFAULT_BATCH_DELAY_MS = 35;
/**
 * 单批上限：300 个用户 × 35ms ≈ 10.5 秒，加上 Telegram 网络耗时仍能安全收尾，
 * 远低于 Worker 后台执行上限；10,703 个用户约需 36 轮每分钟 Cron 发完。
 */
const DEFAULT_BATCH_SIZE = 300;
/** 每 50 个用户落盘一次，Worker 被中断时最多重复 50 人，而不是整批 300 人。 */
const DEFAULT_FLUSH_EVERY = 50;
/** 单批未发完时，下一批的到期时间：1 分钟后，交给每分钟 Cron 立即接手。 */
const BATCH_CONTINUE_DELAY_MS = 60_000;

export const BROADCAST_TYPE_LABELS: Record<BroadcastType, string> = {
  now: '立即',
  once: '一次性',
  daily: '每天',
  weekly: '每周',
  monthly: '每月',
};

export const BROADCAST_STATUS_LABELS: Record<BroadcastStatus, string> = {
  pending: '待发送',
  scheduled: '已定时',
  sending: '发送中',
  sent: '已完成',
  partial: '部分成功',
  failed: '失败',
  cancelled: '已取消',
};

// ---------------------------------------------------------------------------
// 内容采集（从消息里取出可广播的内容）
// ---------------------------------------------------------------------------

export function getMessageCaption(msg: Message): string | undefined {
  return (msg as { caption?: string }).caption;
}

/** 消息说明的格式实体；转发带格式的图注靠它保住样式。 */
export function getMessageCaptionEntities(msg: Message): MessageEntity[] {
  const entities = (msg as { caption_entities?: MessageEntity[] }).caption_entities;
  return Array.isArray(entities) ? entities : [];
}

/** 统一提取转发/直发消息中的媒体文件，photo 取分辨率最高的一张。 */
export function extractMediaFromMessage(msg: Message): BroadcastMediaPayload | null {
  interface SizedFile {
    file_id: string;
    file_unique_id?: string;
  }
  const photo = (msg as { photo?: SizedFile[] }).photo;
  if (photo && photo.length > 0) {
    const size = photo[photo.length - 1];
    if (size) {
      return {
        kind: 'photo',
        fileId: size.file_id,
        fileUniqueId: size.file_unique_id ?? null,
      };
    }
  }
  const candidates: Array<[BroadcastMediaKind, SizedFile | undefined]> = [
    ['document', (msg as { document?: SizedFile }).document],
    ['video', (msg as { video?: SizedFile }).video],
    ['audio', (msg as { audio?: SizedFile }).audio],
    ['voice', (msg as { voice?: SizedFile }).voice],
    ['animation', (msg as { animation?: SizedFile }).animation],
    ['video_note', (msg as { video_note?: SizedFile }).video_note],
    ['sticker', (msg as { sticker?: SizedFile }).sticker],
  ];
  for (const [kind, file] of candidates) {
    if (file) {
      return {
        kind,
        fileId: file.file_id,
        fileUniqueId: file.file_unique_id ?? null,
      };
    }
  }
  return null;
}

export function isBroadcastCaptionCommand(caption: string | undefined): boolean {
  return BROADCAST_CAPTION_RE.test(caption ?? '');
}

// ---------------------------------------------------------------------------
// 编解码（保留旧函数名，历史调用点无需改动）
// ---------------------------------------------------------------------------

export function serializeBroadcastText(
  text: string,
  entities: MessageEntity[] = [],
  buttons: BroadcastButton[] = [],
): string {
  return encodeBroadcastContent({ kind: 'text', text, entities, buttons });
}

export function serializeBroadcastMedia(
  media: BroadcastMediaPayload,
  buttons: BroadcastButton[] = [],
): string {
  return encodeBroadcastContent({ kind: 'media', media, buttons });
}

export function serializeBroadcastAlbum(medias: BroadcastMediaItem[]): string {
  return encodeBroadcastContent({ kind: 'album', medias });
}

/** 解码任意历史格式（v2 信封 / v1 信封 / 纯文本）。 */
export function parseBroadcastContent(content: string): BroadcastContent {
  return decodeBroadcastContent(content);
}

export function previewBroadcastContent(content: string, maxLength = 40): string {
  return previewContentText(decodeBroadcastContent(content), maxLength);
}

// ---------------------------------------------------------------------------
// Telegram 投递
// ---------------------------------------------------------------------------

interface MediaMessageOptions {
  caption?: string;
  caption_entities?: MessageEntity[];
  reply_markup?: InlineKeyboard;
}

async function sendMediaByKind(
  api: Api,
  kind: BroadcastMediaKind,
  chatId: number,
  fileId: string,
  options: MediaMessageOptions,
): Promise<unknown> {
  switch (kind) {
    case 'document':
      return api.sendDocument(chatId, fileId, options);
    case 'photo':
      return api.sendPhoto(chatId, fileId, options);
    case 'video':
      return api.sendVideo(chatId, fileId, options);
    case 'animation':
      return api.sendAnimation(chatId, fileId, options);
    case 'audio':
      return api.sendAudio(chatId, fileId, options);
    case 'voice':
      return api.sendVoice(chatId, fileId, options);
    case 'video_note':
      return api.sendVideoNote(chatId, fileId, {
        ...(options.reply_markup ? { reply_markup: options.reply_markup } : {}),
      });
    case 'sticker':
      return api.sendSticker(chatId, fileId, {
        ...(options.reply_markup ? { reply_markup: options.reply_markup } : {}),
      });
  }
}

/**
 * 单条媒体：先按采集到的类型发，失败再按其它类型兜底。
 *
 * 为什么还要兜底：早期入库的 file_id 没有可靠的 media_type，
 * file_id 前缀能判断类型但历史数据未必干净；逐类型回退比重发一条错消息便宜。
 * 但「被拉黑/查无此 chat」这类永久错误立刻抛出，不做 8 次无谓重试。
 */
async function sendSingleMedia(
  api: Api,
  chatId: number,
  media: BroadcastMediaItem,
  buttons: readonly BroadcastButton[] = [],
): Promise<void> {
  const options: MediaMessageOptions = {};
  const caption = media.caption ?? '';
  if (caption) {
    options.caption = caption;
  }
  if (media.captionEntities?.length) {
    options.caption_entities = media.captionEntities;
  }
  if (buttons.length > 0) {
    options.reply_markup = buildBroadcastButtonKeyboard(buttons);
  }
  const order: BroadcastMediaKind[] = [
    media.kind,
    ...BROADCAST_MEDIA_KINDS.filter((kind) => kind !== media.kind),
  ];
  let lastError: unknown = null;
  for (const kind of order) {
    try {
      await sendMediaByKind(api, kind, chatId, media.fileId, options);
      return;
    } catch (err) {
      if (isPermanentSkipError(err)) {
        throw err;
      }
      lastError = err;
    }
  }
  throw lastError ?? new Error('媒体发送失败');
}

/**
 * 相册：连续同类型 photo/video 走 sendMediaGroup，其余逐条发。
 * sendMediaGroup 不接收 reply_markup，所以相册广播在数据模型上就不带按钮。
 * 分组失败时逐条退回，避免整条广播因为一张图失效而中断。
 */
async function sendAlbumContent(
  api: Api,
  chatId: number,
  medias: readonly BroadcastMediaItem[],
): Promise<void> {
  for (const group of groupMediaForAlbum(medias)) {
    if (group.length === 1) {
      await sendSingleMedia(api, chatId, group[0]);
      continue;
    }
    const input = group.map((item, index) =>
      item.kind === 'video'
        ? InputMediaBuilder.video(item.fileId, albumOptions(item, index === 0))
        : InputMediaBuilder.photo(item.fileId, albumOptions(item, index === 0)),
    );
    try {
      await api.sendMediaGroup(chatId, input);
    } catch (err) {
      if (isPermanentSkipError(err)) {
        throw err;
      }
      for (const item of group) {
        await sendSingleMedia(api, chatId, item);
      }
    }
  }
}

/** 相册里只有第一项带说明（Telegram 的相册说明就挂在整组第一条上）。 */
function albumOptions(
  media: BroadcastMediaItem,
  withCaption: boolean,
): { caption?: string; caption_entities?: MessageEntity[] } {
  if (!withCaption || !media.caption) {
    return {};
  }
  return media.captionEntities?.length
    ? { caption: media.caption, caption_entities: media.captionEntities }
    : { caption: media.caption };
}

export function createTelegramDeliverer(api: Api): BroadcastDeliverer {
  return {
    async send(chatId, content) {
      if (content.kind === 'text') {
        // 有 entities 时绝不能同时给 parse_mode，否则同一段文字会被二次解析。
        const options: { entities?: MessageEntity[]; reply_markup?: InlineKeyboard } = {};
        if (content.entities.length > 0) {
          options.entities = content.entities;
        }
        if (content.buttons.length > 0) {
          options.reply_markup = buildBroadcastButtonKeyboard(content.buttons);
        }
        await api.sendMessage(chatId, content.text, options);
        return;
      }
      if (content.kind === 'media') {
        await sendSingleMedia(api, chatId, content.media, content.buttons);
        return;
      }
      await sendAlbumContent(api, chatId, content.medias);
    },
  };
}

// ---------------------------------------------------------------------------
// 定时表达式解析
// ---------------------------------------------------------------------------

function isValidTime(hours: number, minutes: number): boolean {
  return (
    Number.isInteger(hours) &&
    Number.isInteger(minutes) &&
    hours >= 0 &&
    hours <= 23 &&
    minutes >= 0 &&
    minutes <= 59
  );
}

function isValidDateParts(year: number, month: number, day: number): boolean {
  if (month < 1 || month > 12 || day < 1 || day > 31) {
    return false;
  }
  const date = new Date(Date.UTC(year, month - 1, day));
  return (
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day
  );
}

function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

/** 计算下一个 HH:MM（UTC）：今天该时刻若已过则顺延到明天。 */
export function nextOccurrenceOfTime(hours: number, minutes: number, now = new Date()): Date {
  if (!isValidTime(hours, minutes)) {
    throw new AppError('时间格式无效', 400, 'VALIDATION_ERROR');
  }
  // 用户输入为本地时间(Asia/Shanghai, UTC+8)，构造带偏移的时间字符串由 JS 解析为绝对 UTC 时刻
  const todayLocal = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(now);
  const candidate = new Date(
    `${todayLocal}T${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:00+08:00`,
  );
  if (candidate.getTime() <= now.getTime()) {
    candidate.setTime(candidate.getTime() + 86_400_000);
  }
  return candidate;
}

/** 计算下一个每月定时时刻（UTC），仅接受 1-28 日以避免月末进位歧义。 */
export function nextMonthlyOccurrence(
  day: number,
  hours: number,
  minutes: number,
  now = new Date(),
): Date {
  if (!Number.isInteger(day) || day < 1 || day > 28) {
    throw new AppError('每月定时日必须是 1 到 28 之间的整数', 400, 'VALIDATION_ERROR');
  }
  if (!isValidTime(hours, minutes)) {
    throw new AppError('时间格式无效', 400, 'VALIDATION_ERROR');
  }
  // 用户输入为本地时间(Asia/Shanghai, UTC+8)
  const localYM = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
  }).format(now);
  const [yearStr, monthStr] = localYM.split('-');
  const candidate = new Date(
    `${yearStr}-${monthStr}-${String(day).padStart(2, '0')}T${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:00+08:00`,
  );
  if (candidate.getTime() <= now.getTime()) {
    candidate.setMonth(candidate.getMonth() + 1);
  }
  return candidate;
}

/** 定时广播执行完成后计算下一次执行时间。 */
export function computeNextOccurrence(
  type: BroadcastType,
  anchorIso: string,
  now = new Date(),
): string {
  if (type === 'now' || type === 'once') {
    return anchorIso;
  }
  const anchor = new Date(anchorIso);
  if (Number.isNaN(anchor.getTime())) {
    throw new AppError('定时广播基准时间无效', 400, 'VALIDATION_ERROR');
  }
  const next = new Date(anchor.getTime());
  if (type === 'daily') {
    next.setUTCDate(anchor.getUTCDate() + 1);
  } else if (type === 'weekly') {
    next.setUTCDate(anchor.getUTCDate() + 7);
  } else if (type === 'monthly') {
    const year = anchor.getUTCFullYear();
    const nextMonth = anchor.getUTCMonth() + 1;
    const day = Math.min(anchor.getUTCDate(), daysInMonth(year, nextMonth + 1));
    next.setUTCFullYear(year, nextMonth, day);
  }
  return next.toISOString();
}

/** 解析定时广播命令参数，返回首次发送时间与剩余内容。 */
export function parseScheduleArgs(
  type: BroadcastType,
  args: string,
  now = new Date(),
): ScheduleParseResult {
  const trimmed = args.trim();
  if (type === 'once') {
    const match = /^(\d{4})-(\d{2})-(\d{2})\s+(\d{2}):(\d{2})(?:\s+([\s\S]*))?$/.exec(trimmed);
    if (!match) {
      return { ok: false, message: '一次性定时广播格式：/bc_once YYYY-MM-DD HH:MM 内容' };
    }
    const year = Number(match[1]);
    const month = Number(match[2]);
    const day = Number(match[3]);
    const hours = Number(match[4]);
    const minutes = Number(match[5]);
    if (!isValidDateParts(year, month, day) || !isValidTime(hours, minutes)) {
      return { ok: false, message: '日期或时间无效' };
    }
    const date = new Date(
      `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}T${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:00+08:00`,
    );
    if (date.getTime() <= now.getTime()) {
      return { ok: false, message: '定时时间必须晚于当前时间' };
    }
    return {
      ok: true,
      value: { scheduledAt: date.toISOString(), content: (match[6] ?? '').trim() },
    };
  }
  if (type === 'daily' || type === 'weekly') {
    const match = /^(\d{2}):(\d{2})(?:\s+([\s\S]*))?$/.exec(trimmed);
    if (!match) {
      return {
        ok: false,
        message:
          type === 'daily'
            ? '每天定时广播格式：/bc_daily HH:MM 内容'
            : '每周定时广播格式：/bc_weekly HH:MM 内容',
      };
    }
    const hours = Number(match[1]);
    const minutes = Number(match[2]);
    if (!isValidTime(hours, minutes)) {
      return { ok: false, message: '时间无效，HH 为 00-23，MM 为 00-59' };
    }
    return {
      ok: true,
      value: {
        scheduledAt: nextOccurrenceOfTime(hours, minutes, now).toISOString(),
        content: (match[3] ?? '').trim(),
      },
    };
  }
  if (type === 'monthly') {
    const match = /^(\d{1,2})\s+(\d{2}):(\d{2})(?:\s+([\s\S]*))?$/.exec(trimmed);
    if (!match) {
      return { ok: false, message: '每月定时广播格式：/bc_monthly 日(1-28) HH:MM 内容' };
    }
    const day = Number(match[1]);
    const hours = Number(match[2]);
    const minutes = Number(match[3]);
    if (day < 1 || day > 28) {
      return { ok: false, message: '每月定时日必须是 1 到 28' };
    }
    if (!isValidTime(hours, minutes)) {
      return { ok: false, message: '时间无效，HH 为 00-23，MM 为 00-59' };
    }
    return {
      ok: true,
      value: {
        scheduledAt: nextMonthlyOccurrence(day, hours, minutes, now).toISOString(),
        content: (match[4] ?? '').trim(),
      },
    };
  }
  return { ok: false, message: '不支持的广播类型' };
}

/** 解析媒体说明中的广播命令：/bc 立即广播，/bc_xxx 定时广播。 */
export function parseBroadcastCaption(
  caption: string | undefined,
  entities: MessageEntity[] = [],
): MediaBroadcastCommand | null {
  const raw = caption ?? '';
  const match = /^(\s*\/(bc|broadcast|bc_once|bc_daily|bc_weekly|bc_monthly)\b)(?:\s+([\s\S]*))?$/i.exec(
    raw,
  );
  if (!match) {
    return null;
  }
  const command = match[2].toLowerCase();
  const args = (match[3] ?? '').trim();
  if (command === 'bc' || command === 'broadcast') {
    return {
      schedule: false,
      caption: args,
      captionEntities: extractContentEntities(raw, entities, args),
    };
  }
  const typeMap: Record<string, BroadcastType> = {
    bc_once: 'once',
    bc_daily: 'daily',
    bc_weekly: 'weekly',
    bc_monthly: 'monthly',
  };
  const type = typeMap[command];
  const parsed = parseScheduleArgs(type, args);
  if (!parsed.ok) {
    throw new AppError(`广播说明格式错误：${parsed.message}`, 400, 'VALIDATION_ERROR');
  }
  return {
    schedule: true,
    type,
    scheduledAt: parsed.value.scheduledAt,
    caption: parsed.value.content,
    captionEntities: extractContentEntities(raw, entities, parsed.value.content),
  };
}

/**
 * 把说明里的实体定位到真正的广播正文上。
 *
 * 说明是 `/bc_daily 10:00 早报` 这种「命令 + 时间参数 + 正文」结构，实体偏移是按整串算的。
 * 正文永远是原文的后缀（正则吃掉了前缀与参数），所以用 lastIndexOf 就能拿到准确起点，
 * 再把实体切片、平移回 0 起点；找不到就退回无格式，绝不发出错位的实体。
 */
export function extractContentEntities(
  raw: string,
  entities: readonly MessageEntity[],
  content: string,
): MessageEntity[] {
  if (!content || entities.length === 0) {
    return [];
  }
  const start = raw.lastIndexOf(content);
  if (start < 0) {
    return [];
  }
  return sliceEntities(entities, start, start + content.length);
}

// ---------------------------------------------------------------------------
// 执行
// ---------------------------------------------------------------------------

function isPermanentSkipError(err: unknown): boolean {
  const error = err as { description?: string; message?: string };
  const description = `${error.description ?? ''} ${error.message ?? ''}`;
  return (
    /chat not found/i.test(description) ||
    /bot was blocked by the user/i.test(description) ||
    /user is deactivated/i.test(description) ||
    /bot was kicked/i.test(description) ||
    /chat was upgraded/i.test(description)
  );
}

async function defaultSleep(ms: number): Promise<void> {
  await new Promise<void>((resolve) => setTimeout(resolve, ms));
}

async function sendWithRetry(
  userId: number,
  content: BroadcastContent,
  deliverer: BroadcastDeliverer,
  options: BroadcastExecutionOptions,
): Promise<{ result: 'success' | 'skip' | 'fail'; error?: string }> {
  const delays = options.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS;
  const sleep = options.sleep ?? defaultSleep;
  let lastError: unknown = null;
  for (let attempt = 0; attempt <= delays.length; attempt += 1) {
    try {
      await deliverer.send(userId, content);
      return { result: 'success' };
    } catch (err) {
      lastError = err;
      if (isPermanentSkipError(err)) {
        return { result: 'skip', error: errorMessage(err) };
      }
      if (attempt < delays.length) {
        const retryAfter = (
          err as { parameters?: { retry_after?: number } }
        ).parameters?.retry_after;
        const delay =
          retryAfter !== undefined
            ? Math.min(60_000, Math.max(250, retryAfter * 1000))
            : (delays[attempt] ?? 1000);
        await sleep(delay);
      }
    }
  }
  return { result: 'fail', error: errorMessage(lastError) };
}

export async function safeWriteAdminLog(
  db: D1Database,
  adminId: number,
  action: string,
  detail: string,
): Promise<void> {
  try {
    await writeAdminLog(db, {
      adminId,
      action,
      detail: String(detail).slice(0, 1000),
    });
  } catch (err) {
    console.error('[admin-log]', action, errorMessage(err));
  }
}

/**
 * 执行一条广播的「一个批次」并汇总进度。
 *
 * 关键约束：Worker 的后台执行（waitUntil / Cron）有时间上限，绝不能在单次调用里
 * 遍历全部用户。这里每次最多处理 batchSize 个用户，把游标 last_user_id 与累计计数
 * 落盘；还有剩余用户时置回 pending 并把 scheduled_at 设为 1 分钟后，交给每分钟 Cron
 * 续发；只有全部发完才写终态与 broadcast_finished 日志。
 */
export async function executeBroadcast(
  db: D1Database,
  broadcast: BroadcastRow,
  deliverer: BroadcastDeliverer,
  options: BroadcastExecutionOptions = {},
): Promise<BroadcastProgressReport> {
  const now = options.now ?? new Date();
  const claimed = await claimBroadcastForSending(db, broadcast.id);
  if (!claimed) {
    return {
      broadcastId: broadcast.id,
      status: broadcast.status,
      total: broadcast.total_count,
      success: broadcast.success_count,
      fail: broadcast.fail_count,
      skip: broadcast.skip_count,
      processed: 0,
      finished: false,
      message: '广播未在可执行状态，已跳过。',
      errors: [],
      nextScheduledAt: broadcast.scheduled_at,
    };
  }
  // 抢占后以库里的最新行为准：游标与累计计数都来自上一次落盘，不能用手里的旧快照。
  const current = (await getBroadcast(db, broadcast.id)) ?? broadcast;
  const batchSize = Math.max(options.batchSize ?? DEFAULT_BATCH_SIZE, 1);
  const flushEvery = Math.max(options.flushEvery ?? DEFAULT_FLUSH_EVERY, 1);
  // 发送前再截一次：历史数据、手工改库都可能超限，截断是幂等的。
  const content = clampContentForSend(decodeBroadcastContent(current.content)).content;
  if (content.kind === 'text' && content.text.trim() === '') {
    await finishBroadcast(db, broadcast.id, 'failed');
    return {
      broadcastId: broadcast.id,
      status: 'failed',
      total: current.total_count,
      success: 0,
      fail: 0,
      skip: 0,
      processed: 0,
      finished: true,
      message: `广播 #${broadcast.id} 内容为空，已标记失败。`,
      errors: [],
      nextScheduledAt: null,
    };
  }
  const sleep = options.sleep ?? defaultSleep;
  const delayMs = options.delayMs ?? DEFAULT_BATCH_DELAY_MS;
  // 目标用户总数只在第一批发之前算一次，后续批次沿用，避免中途人数变化导致进度抖动。
  const total = current.total_count > 0 ? current.total_count : await countBroadcastRecipients(db);
  // 计数跨批次累加：起点是上一次批次的累计值。
  const counts = {
    success: current.success_count,
    fail: current.fail_count,
    skip: current.skip_count,
  };
  let cursor = await getBroadcastCursor(db, broadcast.id);
  const errors: string[] = [];
  // 多取一条用来判断「是否还有剩余用户」：刚好取满一整批时也能立刻收尾，
  // 不用为了确认结尾而多跑一轮空批次；真正发送的仍然只有 batchSize 个。
  const fetched = await listUserIdsForBroadcastBatch(db, cursor, batchSize + 1);
  const userIds = fetched.slice(0, batchSize);
  const hasMore = fetched.length > batchSize;
  let processed = 0;
  for (const userId of userIds) {
    const outcome = await sendWithRetry(userId, content, deliverer, options);
    if (outcome.result === 'success') {
      counts.success += 1;
    } else if (outcome.result === 'skip') {
      counts.skip += 1;
      if (outcome.error) {
        errors.push(`用户 ${userId} 跳过：${outcome.error}`);
      }
    } else {
      counts.fail += 1;
      if (outcome.error) {
        errors.push(`用户 ${userId} 失败：${outcome.error}`);
      }
    }
    // 游标始终指向「已尝试过」的最大 user_id，中断后续发时不会回头重发。
    cursor = userId;
    processed += 1;
    if (processed % flushEvery === 0) {
      await flushBroadcastBatch(db, broadcast.id, {
        totalCount: total,
        successCount: counts.success,
        failCount: counts.fail,
        skipCount: counts.skip,
        lastUserId: cursor,
      });
    }
    if (delayMs > 0) {
      await sleep(delayMs);
    }
  }
  // 本批收尾：无条件落盘一次，保证游标与计数不因定时器粒度而丢最后一批。
  await flushBroadcastBatch(db, broadcast.id, {
    totalCount: total,
    successCount: counts.success,
    failCount: counts.fail,
    skipCount: counts.skip,
    lastUserId: cursor,
  });
  // 多取的那一条存在，说明还有剩余用户：把状态交回 pending，1 分钟后由每分钟 Cron 续发。
  if (hasMore) {
    const nextScheduledAt = new Date(now.getTime() + BATCH_CONTINUE_DELAY_MS).toISOString();
    await scheduleBroadcastContinuation(db, broadcast.id, nextScheduledAt);
    return {
      broadcastId: broadcast.id,
      status: 'pending',
      total,
      success: counts.success,
      fail: counts.fail,
      skip: counts.skip,
      processed,
      finished: false,
      message: `广播 #${broadcast.id} 第 ${processed} 批完成：成功 ${counts.success}，失败 ${counts.fail}，跳过 ${counts.skip}，剩余用户将在 1 分钟内继续发送。`,
      errors: errors.slice(0, 5),
      nextScheduledAt,
    };
  }
  let status: BroadcastStatus;
  let nextScheduledAt: string | null = null;
  const isRecurring =
    current.type === 'daily' || current.type === 'weekly' || current.type === 'monthly';
  if (isRecurring) {
    nextScheduledAt = computeNextOccurrence(
      current.type,
      current.scheduled_at ?? now.toISOString(),
      now,
    );
    // 周期广播：清空本轮计数并把游标归零，下一轮才能从第一个用户重新发。
    await resetBroadcastCycle(db, broadcast.id, nextScheduledAt);
    await updateBroadcastStatus(db, broadcast.id, 'scheduled');
    status = 'scheduled';
  } else {
    status =
      counts.success > 0 && counts.fail > 0
        ? 'partial'
        : counts.success > 0
          ? 'sent'
          : 'failed';
    await finishBroadcast(db, broadcast.id, status);
  }
  await safeWriteAdminLog(
    db,
    broadcast.created_by,
    'broadcast_finished',
    `id=${broadcast.id} type=${current.type} total=${total} success=${counts.success} fail=${counts.fail} skip=${counts.skip} status=${status}`,
  );
  return {
    broadcastId: broadcast.id,
    status,
    total,
    success: counts.success,
    fail: counts.fail,
    skip: counts.skip,
    processed,
    finished: true,
    message: `广播 #${broadcast.id} 执行完成：成功 ${counts.success}，失败 ${counts.fail}，跳过 ${counts.skip}。`,
    errors: errors.slice(0, 5),
    nextScheduledAt,
  };
}

export function buildBroadcastReport(report: BroadcastProgressReport): string {
  const remaining = Math.max(report.total - report.success - report.fail - report.skip, 0);
  const lines = [
    report.finished
      ? `广播 #${report.broadcastId} 执行完成`
      : `广播 #${report.broadcastId} 本轮已完成（分批发送中）`,
    `总计：${report.total}`,
    `成功：${report.success}`,
    `失败：${report.fail}`,
    `跳过：${report.skip}`,
    `状态：${BROADCAST_STATUS_LABELS[report.status] ?? report.status}`,
  ];
  if (!report.finished) {
    lines.push(`剩余：${remaining}（每分钟自动续发，全部发完后再次汇报）`);
  }
  if (report.nextScheduledAt) {
    lines.push(`下次发送：${formatLocalDateTime(report.nextScheduledAt)}`);
  }
  if (report.errors.length > 0) {
    lines.push(`失败/跳过示例：\n${report.errors.slice(0, 3).join('\n')}`);
  }
  return lines.join('\n');
}

/** 立即广播：交给 waitUntil，避免阻塞 webhook 响应。 */
export function runBroadcastAsync(
  ctx: BotContext,
  adminId: number,
  row: BroadcastRow,
  deliverer: BroadcastDeliverer,
): void {
  const run = async (): Promise<void> => {
    try {
      const report = await executeBroadcast(ctx.env.DB, row, deliverer);
      await ctx.api.sendMessage(adminId, buildBroadcastReport(report));
    } catch (err) {
      await ctx.api.sendMessage(adminId, `广播 #${row.id} 执行失败：${errorMessage(err)}`);
    }
  };
  if (ctx.env.waitUntil) {
    ctx.env.waitUntil(run());
    return;
  }
  setTimeout(() => {
    void run().catch(() => undefined);
  }, 0);
}

/** 统一的广播落库入口：所有创建路径都走 v2 信封，避免出现半格式内容。 */
export async function createBroadcastRow(
  db: D1Database,
  input: {
    content: BroadcastContent;
    type: BroadcastType;
    scheduledAt: string;
    createdBy: number;
  },
): Promise<BroadcastRow> {
  return createBroadcast(db, {
    content: encodeBroadcastContent(input.content),
    type: input.type,
    scheduledAt: input.scheduledAt,
    createdBy: input.createdBy,
  });
}
