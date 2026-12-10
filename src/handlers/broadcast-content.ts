/**
 * 广播富内容模型（文字 / 单媒体 / 相册）+ Telegram 原生格式与内联按钮。
 *
 * 为什么需要这个模块：
 * Telegram 的文本格式不是 HTML/Markdown 标记，而是随消息一起下发的 `entities` 数组
 * （加粗、斜体、下划线、删除线、剧透、代码块、链接……）。把频道消息转发给 Bot 时，
 * grammY 只给出 `msg.text` 纯文本，格式全在 `msg.entities` 里；媒体说明同理，
 * 格式在 `msg.caption_entities` 里。要做到「转发什么就发什么」，必须原样保存
 * entities 并在发送时与文本一同下发——而且此时**不能**再设 `parse_mode`，
 * 否则同一段文字会被二次解析，轻则样式错乱，重则直接 400。
 *
 * 本模块只放纯函数（编码/解码、entity 切片与截断、按钮校验与键盘构造），
 * 采集在 broadcast-admin.ts，发送在 broadcast.ts，边界逻辑都能被单测直接覆盖。
 */

import { InlineKeyboard } from 'grammy';
import type { MessageEntity } from 'grammy/types';

export type BroadcastMediaKind =
  | 'document'
  | 'photo'
  | 'video'
  | 'animation'
  | 'audio'
  | 'voice'
  | 'video_note'
  | 'sticker';

export const BROADCAST_MEDIA_KINDS: readonly BroadcastMediaKind[] = [
  'document',
  'photo',
  'video',
  'animation',
  'audio',
  'voice',
  'video_note',
  'sticker',
];

export const BROADCAST_MEDIA_KIND_LABELS: Record<BroadcastMediaKind, string> = {
  document: '文件',
  photo: '图片',
  video: '视频',
  animation: '动图',
  audio: '音频',
  voice: '语音',
  video_note: '圆形视频',
  sticker: '贴纸',
};

/** Telegram 文本消息上限（UTF-16 code unit）。 */
export const BROADCAST_TEXT_LIMIT = 4096;
/** Telegram 媒体说明上限，广播把长文塞进 caption 时必须按这个截断。 */
export const BROADCAST_CAPTION_LIMIT = 1024;
/** sendMediaGroup 单次最多 10 项，也是本系统单个相册广播的上限。 */
export const BROADCAST_ALBUM_MAX = 10;
/** 单条广播最多挂 10 个按钮，避免键盘铺满屏幕。 */
export const BROADCAST_BUTTONS_MAX = 10;
/** 每行 2 个按钮，视觉上最稳。 */
export const BROADCAST_BUTTONS_PER_ROW = 2;
/** InlineKeyboardButton.text 的官方上限。 */
export const BROADCAST_BUTTON_TEXT_MAX = 64;

export interface BroadcastButton {
  text: string;
  url: string;
}

export interface BroadcastMediaItem {
  kind: BroadcastMediaKind;
  fileId: string;
  fileUniqueId?: string | null;
  caption?: string;
  /** 媒体说明的格式，对应 Telegram 的 caption_entities。 */
  captionEntities?: MessageEntity[];
}

/**
 * 一条广播的内容。相册刻意不带 buttons：
 * sendMediaGroup 不接收 reply_markup，这是平台硬约束，用类型直接挡住比运行时容错更可靠。
 */
export type BroadcastContent =
  | { kind: 'text'; text: string; entities: MessageEntity[]; buttons: BroadcastButton[] }
  | { kind: 'media'; media: BroadcastMediaItem; buttons: BroadcastButton[] }
  | { kind: 'album'; medias: BroadcastMediaItem[] };

export function isAlbumableKind(kind: BroadcastMediaKind): boolean {
  return kind === 'photo' || kind === 'video';
}

export function normalizeMediaKind(value: unknown): BroadcastMediaKind | null {
  return typeof value === 'string' && BROADCAST_MEDIA_KINDS.includes(value as BroadcastMediaKind)
    ? (value as BroadcastMediaKind)
    : null;
}

// ---------------------------------------------------------------------------
// entities
// ---------------------------------------------------------------------------

/**
 * 允许透传的 entity 类型。不在名单内的（例如后续新增、或 Bot 无权使用的类型）
 * 一律丢弃——群发 1 万条时，一个非法 entity 就会让该用户稳定 400。
 */
const SUPPORTED_ENTITY_TYPES = new Set([
  'bold',
  'italic',
  'underline',
  'strikethrough',
  'spoiler',
  'blockquote',
  'expandable_blockquote',
  'code',
  'pre',
  'text_link',
  'text_mention',
  'url',
  'email',
  'phone_number',
  'mention',
  'hashtag',
  'cashtag',
  'bot_command',
  'bank_card',
]);

function normalizeEntity(raw: unknown): MessageEntity | null {
  if (!raw || typeof raw !== 'object') {
    return null;
  }
  const candidate = raw as Record<string, unknown>;
  const type = candidate.type;
  if (typeof type !== 'string' || !SUPPORTED_ENTITY_TYPES.has(type)) {
    return null;
  }
  const offset = candidate.offset;
  const length = candidate.length;
  if (typeof offset !== 'number' || typeof length !== 'number') {
    return null;
  }
  if (!Number.isInteger(offset) || !Number.isInteger(length) || offset < 0 || length <= 0) {
    return null;
  }
  if (type === 'text_link' && typeof candidate.url !== 'string') {
    return null;
  }
  if (type === 'text_mention' && !candidate.user) {
    return null;
  }
  return { ...(candidate as unknown as MessageEntity), offset, length };
}

/** 清洗实体列表：丢弃非法/不支持的类型，按偏移排序，保证可直接下发给 Telegram。 */
export function sanitizeEntities(input: unknown): MessageEntity[] {
  if (!Array.isArray(input)) {
    return [];
  }
  const entities: MessageEntity[] = [];
  for (const raw of input) {
    const entity = normalizeEntity(raw);
    if (entity) {
      entities.push(entity);
    }
  }
  entities.sort((a, b) => a.offset - b.offset || a.length - b.length);
  return entities;
}

/**
 * 把实体裁剪到 [start, end) 区间并平移偏移。
 *
 * Telegram 的 offset/length 以 UTF-16 code unit 计数，和 JS 字符串下标完全一致，
 * 所以这里可以直接数值运算，不需要处理代理对。
 */
export function sliceEntities(
  entities: readonly MessageEntity[],
  start: number,
  end: number,
): MessageEntity[] {
  if (end <= start) {
    return [];
  }
  const sliced: MessageEntity[] = [];
  for (const entity of entities) {
    const entityStart = entity.offset;
    const entityEnd = entity.offset + entity.length;
    const from = Math.max(entityStart, start);
    const to = Math.min(entityEnd, end);
    if (to <= from) {
      continue;
    }
    sliced.push({ ...entity, offset: from - start, length: to - from });
  }
  return sliced;
}

/** 去掉首尾空白，同时把实体偏移跟着挪，避免 /bc 前缀与多余空格把加粗位置挪歪。 */
export function trimTextWithEntities(
  text: string,
  entities: readonly MessageEntity[],
): { text: string; entities: MessageEntity[] } {
  const leading = text.length - text.trimStart().length;
  const trailing = text.length - text.trimEnd().length;
  const end = Math.max(leading, text.length - trailing);
  return {
    text: text.slice(leading, end),
    entities: sliceEntities(entities, leading, end),
  };
}

/** 超出 Telegram 上限时截断并补省略号，实体同步裁剪，不会出现越界实体。 */
export function truncateTextWithEntities(
  text: string,
  entities: readonly MessageEntity[],
  limit: number,
): { text: string; entities: MessageEntity[]; truncated: boolean } {
  if (text.length <= limit) {
    return { text, entities: [...entities], truncated: false };
  }
  const cut = Math.max(limit - 1, 0);
  return {
    text: `${text.slice(0, cut)}…`,
    entities: sliceEntities(entities, 0, cut),
    truncated: true,
  };
}

// ---------------------------------------------------------------------------
// 按钮
// ---------------------------------------------------------------------------

function normalizeButton(raw: unknown): BroadcastButton | null {
  if (!raw || typeof raw !== 'object') {
    return null;
  }
  const candidate = raw as Record<string, unknown>;
  const text = typeof candidate.text === 'string' ? candidate.text.trim() : '';
  const url = typeof candidate.url === 'string' ? candidate.url.trim() : '';
  if (!text || !url) {
    return null;
  }
  return { text, url };
}

/** 清洗按钮列表：丢掉残缺项，最多保留 BROADCAST_BUTTONS_MAX 个。 */
export function normalizeButtons(input: unknown): BroadcastButton[] {
  if (!Array.isArray(input)) {
    return [];
  }
  const buttons: BroadcastButton[] = [];
  for (const raw of input) {
    const button = normalizeButton(raw);
    if (button) {
      buttons.push(button);
      if (buttons.length >= BROADCAST_BUTTONS_MAX) {
        break;
      }
    }
  }
  return buttons;
}

/** 校验单个按钮，返回中文错误说明；null 表示合法。 */
export function validateButton(button: BroadcastButton): string | null {
  const text = button.text.trim();
  if (!text) {
    return '按钮文字不能为空。';
  }
  if (text.length > BROADCAST_BUTTON_TEXT_MAX) {
    return `按钮文字最多 ${BROADCAST_BUTTON_TEXT_MAX} 个字符，当前 ${text.length} 个。`;
  }
  const url = button.url.trim();
  if (!url) {
    return '按钮链接不能为空。';
  }
  if (!/^(https?:\/\/|tg:\/\/)/i.test(url)) {
    return '按钮链接必须以 http://、https:// 或 tg:// 开头。';
  }
  return null;
}

export type ButtonParseResult =
  | { ok: true; button: BroadcastButton }
  | { ok: false; message: string };

/** 解析管理员输入的一行按钮：`按钮文字 | https://链接`（半角或全角竖线都接受）。 */
export function parseButtonInput(raw: string): ButtonParseResult {
  const line = raw.trim();
  const separatorIndex = line.search(/[|｜]/);
  if (separatorIndex < 0) {
    return { ok: false, message: '格式：按钮文字 | https://链接（中间用竖线分隔）' };
  }
  const button: BroadcastButton = {
    text: line.slice(0, separatorIndex).trim(),
    url: line.slice(separatorIndex + 1).trim(),
  };
  const error = validateButton(button);
  if (error) {
    return { ok: false, message: error };
  }
  return { ok: true, button };
}

export type ButtonAppendResult =
  | { ok: true; buttons: BroadcastButton[] }
  | { ok: false; message: string };

/** 追加按钮，统一处理数量上限与去重。 */
export function appendButton(
  buttons: readonly BroadcastButton[],
  button: BroadcastButton,
): ButtonAppendResult {
  const error = validateButton(button);
  if (error) {
    return { ok: false, message: error };
  }
  if (buttons.length >= BROADCAST_BUTTONS_MAX) {
    return {
      ok: false,
      message: `最多只能添加 ${BROADCAST_BUTTONS_MAX} 个按钮，请先清空后重建。`,
    };
  }
  if (buttons.some((item) => item.text === button.text && item.url === button.url)) {
    return { ok: false, message: '这个按钮已经添加过了。' };
  }
  return { ok: true, buttons: [...buttons, button] };
}

/** 把按钮排成每行 2 个的内联键盘。 */
export function buildBroadcastButtonKeyboard(
  buttons: readonly BroadcastButton[],
): InlineKeyboard {
  const keyboard = new InlineKeyboard();
  buttons.forEach((button, index) => {
    keyboard.url(button.text, button.url);
    const isRowEnd = (index + 1) % BROADCAST_BUTTONS_PER_ROW === 0;
    if (isRowEnd && index + 1 < buttons.length) {
      keyboard.row();
    }
  });
  return keyboard;
}

// ---------------------------------------------------------------------------
// 编码 / 解码
// ---------------------------------------------------------------------------

/** 内容版本：v1 只有 text/media 且无格式与按钮，v2 增加 entities/buttons/album。 */
export const BROADCAST_CONTENT_VERSION = 2;

export function encodeBroadcastContent(content: BroadcastContent): string {
  return JSON.stringify({ v: BROADCAST_CONTENT_VERSION, ...content });
}

function normalizeMediaItem(raw: unknown): BroadcastMediaItem | null {
  if (!raw || typeof raw !== 'object') {
    return null;
  }
  const candidate = raw as Record<string, unknown>;
  const kind = normalizeMediaKind(candidate.kind);
  const fileId = typeof candidate.fileId === 'string' ? candidate.fileId.trim() : '';
  if (!kind || !fileId) {
    return null;
  }
  const item: BroadcastMediaItem = { kind, fileId };
  if (typeof candidate.fileUniqueId === 'string') {
    item.fileUniqueId = candidate.fileUniqueId;
  }
  if (typeof candidate.caption === 'string') {
    item.caption = candidate.caption;
  }
  const captionEntities = sanitizeEntities(candidate.captionEntities);
  if (captionEntities.length > 0) {
    item.captionEntities = captionEntities;
  }
  return item;
}

/**
 * 解码历史内容。三种输入都要能读：
 * 1. v2 信封（当前格式）；
 * 2. v1 信封（上游已有广播，无 entities/buttons）；
 * 3. 纯文本（更早期直接存字符串的广播）。
 */
export function decodeBroadcastContent(raw: string): BroadcastContent {
  const text = typeof raw === 'string' ? raw : '';
  const trimmed = text.trim();
  if (trimmed.startsWith('{')) {
    let parsed: Record<string, unknown> | null = null;
    try {
      parsed = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      parsed = null;
    }
    if (parsed) {
      if (parsed.kind === 'text' && typeof parsed.text === 'string') {
        return {
          kind: 'text',
          text: parsed.text,
          entities: sanitizeEntities(parsed.entities),
          buttons: normalizeButtons(parsed.buttons),
        };
      }
      if (parsed.kind === 'media') {
        const media = normalizeMediaItem(parsed.media);
        if (media) {
          return { kind: 'media', media, buttons: normalizeButtons(parsed.buttons) };
        }
      }
      if (parsed.kind === 'album' && Array.isArray(parsed.medias)) {
        const medias = parsed.medias
          .map(normalizeMediaItem)
          .filter((item): item is BroadcastMediaItem => item !== null)
          .slice(0, BROADCAST_ALBUM_MAX);
        if (medias.length > 0) {
          return { kind: 'album', medias };
        }
      }
      // 认得出是信封但内容已损坏（媒体被打回、字段缺失）：
      // 返回空内容交给上层判空拦截，绝不能把 JSON 原文当成广播内容发出去。
      return { kind: 'text', text: '', entities: [], buttons: [] };
    }
  }
  return { kind: 'text', text, entities: [], buttons: [] };
}

/**
 * 发送前的最后一道保险：按 Telegram 上限截断文本/说明。
 * 采集时已经截断并提示过管理员，这里是幂等的兜底（历史数据、手工改库都不会炸）。
 */
export function clampContentForSend(content: BroadcastContent): {
  content: BroadcastContent;
  truncated: boolean;
} {
  if (content.kind === 'text') {
    const clamped = truncateTextWithEntities(
      content.text,
      content.entities,
      BROADCAST_TEXT_LIMIT,
    );
    if (!clamped.truncated) {
      return { content, truncated: false };
    }
    return {
      content: { ...content, text: clamped.text, entities: clamped.entities },
      truncated: true,
    };
  }
  if (content.kind === 'media') {
    const caption = content.media.caption ?? '';
    const clamped = truncateTextWithEntities(
      caption,
      content.media.captionEntities ?? [],
      BROADCAST_CAPTION_LIMIT,
    );
    if (!clamped.truncated) {
      return { content, truncated: false };
    }
    return {
      content: {
        ...content,
        media: {
          ...content.media,
          caption: clamped.text,
          captionEntities: clamped.entities,
        },
      },
      truncated: true,
    };
  }
  let truncated = false;
  const medias = content.medias.map((media, index) => {
    if (!media.caption) {
      return media;
    }
    const clamped = truncateTextWithEntities(
      media.caption,
      media.captionEntities ?? [],
      BROADCAST_CAPTION_LIMIT,
    );
    if (!clamped.truncated) {
      return media;
    }
    truncated = true;
    return {
      ...media,
      caption: clamped.text,
      captionEntities: clamped.entities,
    };
  });
  if (!truncated) {
    return { content, truncated: false };
  }
  return { content: { kind: 'album', medias }, truncated: true };
}

// ---------------------------------------------------------------------------
// 展示与分组
// ---------------------------------------------------------------------------

/** 供确认卡片/日志使用的单行摘要，例如「文字 32 字｜格式 2 处｜按钮 1 个」。 */
export function describeBroadcastContent(content: BroadcastContent): string {
  if (content.kind === 'text') {
    const parts = [`文字 ${content.text.length} 字`];
    if (content.entities.length > 0) {
      parts.push(`格式 ${content.entities.length} 处`);
    }
    if (content.buttons.length > 0) {
      parts.push(`按钮 ${content.buttons.length} 个`);
    }
    return parts.join('｜');
  }
  if (content.kind === 'media') {
    const parts = [BROADCAST_MEDIA_KIND_LABELS[content.media.kind] ?? content.media.kind];
    if (content.media.caption) {
      parts.push(`说明 ${content.media.caption.length} 字`);
    }
    if (content.media.captionEntities?.length) {
      parts.push(`说明格式 ${content.media.captionEntities.length} 处`);
    }
    if (content.buttons.length > 0) {
      parts.push(`按钮 ${content.buttons.length} 个`);
    }
    return parts.join('｜');
  }
  const parts = [`相册 ${content.medias.length} 项`];
  const caption = content.medias.find((item) => item.caption)?.caption;
  if (caption) {
    parts.push(`说明 ${caption.length} 字`);
  }
  return parts.join('｜');
}

/** /bc_list 与日志用的纯文本预览（不带格式）。 */
export function previewContentText(content: BroadcastContent, maxLength = 40): string {
  const text =
    content.kind === 'text'
      ? content.text
      : content.kind === 'media'
        ? content.media.caption || `[${BROADCAST_MEDIA_KIND_LABELS[content.media.kind] ?? '媒体'}广播]`
        : content.medias.find((item) => item.caption)?.caption || `[相册广播 ${content.medias.length} 项]`;
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > maxLength ? `${flat.slice(0, maxLength)}...` : flat;
}

/**
 * 把媒体序列切成分组：连续同类型的 photo/video 归为一组（最多 10 项），
 * 其它类型各自成组。长度为 1 的组按单条发送，长度 ≥2 的组走 sendMediaGroup。
 * 与 services/delivery.ts 的相册策略一致，避免同一仓库出现两套规则。
 */
export function groupMediaForAlbum(
  medias: readonly BroadcastMediaItem[],
): BroadcastMediaItem[][] {
  const groups: BroadcastMediaItem[][] = [];
  let current: BroadcastMediaItem[] = [];
  let currentKind: BroadcastMediaKind | null = null;
  const flush = (): void => {
    if (current.length > 0) {
      groups.push(current);
      current = [];
      currentKind = null;
    }
  };
  for (const media of medias) {
    if (!isAlbumableKind(media.kind)) {
      flush();
      groups.push([media]);
      continue;
    }
    if (currentKind !== media.kind || current.length >= BROADCAST_ALBUM_MAX) {
      flush();
    }
    currentKind = media.kind;
    current.push(media);
  }
  flush();
  return groups;
}
