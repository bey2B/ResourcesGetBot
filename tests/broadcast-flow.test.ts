/**
 * 广播全链路集成测试：不 mock 处理器，直接让真实 grammY Bot 处理 Update。
 *
 * 覆盖的是单测最容易漏的一层——「接线是否正确」：
 * 命令能不能进到草稿、回调按钮是不是指向正确的处理函数、草稿状态有没有真的落库、
 * 确认后投递出去的 payload 里到底有没有 entities 和 reply_markup。
 *
 * Telegram API 用 api transformer 拦截（grammY 官方推荐的测试方式），
 * 数据库用 node:sqlite 跑真实 schema.sql。
 */
import { describe, expect, it } from 'vitest';
import { createBot, type BotEnv } from '../src/bot';
import { decodeBroadcastContent } from '../src/handlers/broadcast-content';
import { getBroadcastDraft } from '../src/db/broadcast-draft';
import { listBroadcasts } from '../src/db/queries';
import { createDb, seedUsers } from './helpers/d1';

const ADMIN_ID = 42;
const ADMIN_USER = { id: ADMIN_ID, is_bot: false, first_name: 'admin' };
const PRIVATE_CHAT = { id: ADMIN_ID, type: 'private', first_name: 'admin' };

interface RecordedCall {
  method: string;
  payload: Record<string, unknown>;
}

function setup(): {
  bot: ReturnType<typeof createBot>;
  calls: RecordedCall[];
  pending: Promise<unknown>[];
  errors: unknown[];
  d1: BotEnv['DB'];
} {
  const { d1, raw } = createDb();
  const calls: RecordedCall[] = [];
  const pending: Promise<unknown>[] = [];
  const errors: unknown[] = [];
  const env: BotEnv = {
    DB: d1,
    BOT_TOKEN: '123456:TEST-TOKEN-ONLY-FOR-UNIT-TEST',
    ADMIN_IDS: String(ADMIN_ID),
    waitUntil: (promise) => {
      pending.push(promise);
    },
  };
  const bot = createBot(env);
  // 不调用 getMe：直接注入 botInfo，避免测试触网。
  bot.botInfo = {
    id: 1,
    is_bot: true,
    first_name: 'bot',
    username: 'test_bot',
    can_join_groups: true,
    can_read_all_group_messages: false,
    supports_inline_queries: false,
  } as never;
  bot.api.config.use(async (_prev, method, payload) => {
    calls.push({ method, payload: payload as Record<string, unknown> });
    if (method === 'answerCallbackQuery') {
      return { ok: true, result: true } as never;
    }
    const target = (payload as { chat_id?: number }).chat_id ?? ADMIN_ID;
    return {
      ok: true,
      result: { message_id: 1000 + calls.length, date: 0, chat: { id: target, type: 'private' } },
    } as never;
  });
  bot.catch((err) => {
    errors.push(err.error);
  });
  seedUsers(raw, [1, 2, 3]);
  return { bot, calls, pending, errors, d1 };
}

let updateId = 1;

/**
 * 构造文本更新。Telegram 一定会在命令消息上带 bot_command 实体，
 * grammY 的 command 过滤器也依赖它，所以这里按真实报文补上。
 */
function textUpdate(text: string, extraEntities: unknown[] = [], sender = ADMIN_USER): never {
  updateId += 1;
  const command = /^\/[A-Za-z_]+/.exec(text);
  const entities = command
    ? [{ type: 'bot_command', offset: 0, length: command[0].length }, ...extraEntities]
    : extraEntities;
  return {
    update_id: updateId,
    message: {
      message_id: 100 + updateId,
      date: 0,
      chat: { id: sender.id, type: 'private', first_name: sender.first_name },
      from: sender,
      text,
      ...(entities.length > 0 ? { entities } : {}),
    },
  } as never;
}

function photoUpdate(fileId: string, mediaGroupId: string): never {
  updateId += 1;
  return {
    update_id: updateId,
    message: {
      message_id: 200 + updateId,
      date: 0,
      chat: PRIVATE_CHAT,
      from: ADMIN_USER,
      media_group_id: mediaGroupId,
      photo: [{ file_id: fileId, file_unique_id: `${fileId}-u`, width: 100, height: 100 }],
    },
  } as never;
}

function documentUpdate(fileId: string): never {
  updateId += 1;
  return {
    update_id: updateId,
    message: {
      message_id: 300 + updateId,
      date: 0,
      chat: PRIVATE_CHAT,
      from: ADMIN_USER,
      document: { file_id: fileId, file_unique_id: `${fileId}-u`, file_name: 'notice.pdf' },
    },
  } as never;
}

function callbackUpdate(data: string): never {
  updateId += 1;
  return {
    update_id: updateId,
    callback_query: {
      id: `cb-${updateId}`,
      from: ADMIN_USER,
      chat_instance: 'chat-instance',
      data,
      message: { message_id: 900, date: 0, chat: PRIVATE_CHAT, text: 'card' },
    },
  } as never;
}

function lastCall(calls: RecordedCall[], method: string): RecordedCall {
  const matched = calls.filter((call) => call.method === method);
  if (matched.length === 0) {
    throw new Error(`没有记录到 ${method} 调用`);
  }
  return matched[matched.length - 1];
}

describe('广播全链路（真实 grammY + 真实 schema）', () => {
  it('/bc 保留格式 → 配置按钮 → 立即发送，用户收到带格式与按钮的消息', async () => {
    const { bot, calls, pending, errors, d1 } = setup();

    // 1. /bc 命令：正文带一段加粗（offset 4 = '/bc ' 之后）
    await bot.handleUpdate(
      textUpdate('/bc 加粗文字', [{ type: 'bold', offset: 4, length: 4 }]),
    );
    expect(errors).toEqual([]);

    const card = lastCall(calls, 'sendMessage');
    expect(card.payload.text).toContain('格式 1 处');
    const keyboard = card.payload.reply_markup as {
      inline_keyboard: Array<Array<{ text: string; callback_data?: string }>>;
    };
    expect(keyboard.inline_keyboard).toHaveLength(2);
    expect(keyboard.inline_keyboard[0][0].callback_data).toBe('broadcast:confirm:now');

    const draft = await getBroadcastDraft(d1, ADMIN_ID);
    expect(draft).not.toBeNull();
    const draftContent = decodeBroadcastContent(draft!.content);
    if (draftContent.kind !== 'text') {
      throw new Error('草稿应为文本内容');
    }
    expect(draftContent.text).toBe('加粗文字');
    expect(draftContent.entities).toEqual([{ type: 'bold', offset: 0, length: 4 }]);

    // 2. 点「配置按钮」→ 进入输入按钮的状态
    await bot.handleUpdate(callbackUpdate('broadcast:button:add'));
    expect(errors).toEqual([]);
    expect(lastCall(calls, 'sendMessage').payload.text).toContain('按钮文字 | https://链接');

    // 3. 发送一行按钮配置
    await bot.handleUpdate(textUpdate('立即查看 | https://example.com'));
    expect(errors).toEqual([]);
    const added = calls.filter(
      (call) => call.method === 'sendMessage' && String(call.payload.text).includes('已添加按钮'),
    );
    expect(added).toHaveLength(1);
    expect(lastCall(calls, 'editMessageText').payload.text).toContain('按钮配置（1/10）');

    // 4. 返回确认，卡片上应出现按钮数量
    await bot.handleUpdate(callbackUpdate('broadcast:button:back'));
    expect(lastCall(calls, 'editMessageText').payload.text).toContain('按钮 1 个');

    // 5. 立即发送
    await bot.handleUpdate(callbackUpdate('broadcast:confirm:now'));
    expect(errors).toEqual([]);
    await Promise.all(pending);

    const rows = await listBroadcasts(d1, { page: 1, pageSize: 5 });
    expect(rows).toHaveLength(1);
    const stored = decodeBroadcastContent(rows[0].content);
    if (stored.kind !== 'text') {
      throw new Error('广播内容应为文本');
    }
    expect(stored.entities).toEqual([{ type: 'bold', offset: 0, length: 4 }]);
    expect(stored.buttons).toEqual([{ text: '立即查看', url: 'https://example.com' }]);

    // 6. 三个真实用户都收到了带格式与按钮的消息
    const userCalls = calls.filter(
      (call) =>
        call.method === 'sendMessage' &&
        [1, 2, 3].includes(call.payload.chat_id as number),
    );
    expect(userCalls).toHaveLength(3);
    expect(userCalls[0].payload.text).toBe('加粗文字');
    expect(userCalls[0].payload.entities).toEqual([{ type: 'bold', offset: 0, length: 4 }]);
    expect(userCalls[0].payload.reply_markup).toBeTruthy();
    // 有 entities 时绝不能同时出现 parse_mode
    expect(userCalls[0].payload.parse_mode).toBeUndefined();
  });

  it('转发相册累积成一条广播，最终整组发出而不是只发最后一张', async () => {
    const { bot, calls, pending, errors, d1 } = setup();

    // 媒体广播必须先进入广播模式：否则转发媒体按「资源入库」处理，这是产品既有分工。
    await bot.handleUpdate(callbackUpdate('broadcast:start'));
    const marker = calls.length;

    await bot.handleUpdate(photoUpdate('p1', 'g1'));
    await bot.handleUpdate(photoUpdate('p2', 'g1'));
    await bot.handleUpdate(photoUpdate('p3', 'g1'));
    expect(errors).toEqual([]);

    const sends = calls.slice(marker).filter((call) => call.method === 'sendMessage');
    // 相册只应刷出一张确认卡，后续靠编辑同一条消息
    expect(sends).toHaveLength(1);
    expect(lastCall(calls, 'editMessageText').payload.text).toContain('相册 3 项');

    const draft = await getBroadcastDraft(d1, ADMIN_ID);
    const content = decodeBroadcastContent(draft!.content);
    if (content.kind !== 'album') {
      throw new Error('草稿应为相册内容');
    }
    expect(content.medias.map((item) => item.fileId)).toEqual(['p1', 'p2', 'p3']);

    await bot.handleUpdate(callbackUpdate('broadcast:confirm:now'));
    expect(errors).toEqual([]);
    await Promise.all(pending);

    const groups = calls.filter((call) => call.method === 'sendMediaGroup');
    expect(groups).toHaveLength(3);
    const media = groups[0].payload.media as Array<{ type: string; media: string }>;
    expect(media).toHaveLength(3);
    expect(media.map((item) => item.media)).toEqual(['p1', 'p2', 'p3']);
    expect(media.every((item) => item.type === 'photo')).toBe(true);
  });

  it('相册广播点击「配置按钮」时明确拒绝并说明原因', async () => {
    const { bot, calls, errors } = setup();

    await bot.handleUpdate(callbackUpdate('broadcast:start'));
    await bot.handleUpdate(photoUpdate('p1', 'g2'));
    await bot.handleUpdate(photoUpdate('p2', 'g2'));
    expect(errors).toEqual([]);

    await bot.handleUpdate(callbackUpdate('broadcast:button:edit'));
    expect(errors).toEqual([]);

    const answer = lastCall(calls, 'answerCallbackQuery');
    expect(answer.payload.text).toContain('相册广播不支持按钮');
    expect(lastCall(calls, 'sendMessage').payload.text).toContain('sendMediaGroup');
  });

  it('转发文档也能作为广播内容（grammY 的 message:media 只覆盖图片视频）', async () => {
    const { bot, errors, d1 } = setup();

    await bot.handleUpdate(callbackUpdate('broadcast:start'));
    await bot.handleUpdate(documentUpdate('doc-1'));
    expect(errors).toEqual([]);

    const draft = await getBroadcastDraft(d1, ADMIN_ID);
    const content = decodeBroadcastContent(draft!.content);
    if (content.kind !== 'media') {
      throw new Error('草稿应为单个媒体内容');
    }
    expect(content.media.kind).toBe('document');
    expect(content.media.fileId).toBe('doc-1');
  });

  it('非管理员无法进入广播流程', async () => {
    const { bot, calls, errors } = setup();

    await bot.handleUpdate(
      textUpdate('/bc 偷偷发广播', [], { id: 7, is_bot: false, first_name: 'stranger' }),
    );

    expect(errors).toEqual([]);
    expect(lastCall(calls, 'sendMessage').payload.text).toContain('无权限');
  });

  it('草稿存在时命令不会被当成新的广播正文', async () => {
    const { bot, calls, pending, errors, d1 } = setup();

    await bot.handleUpdate(textUpdate('/bc 第一版'));
    const draft = await getBroadcastDraft(d1, ADMIN_ID);
    expect(draft!.state).toBe('awaiting_confirm');

    // 草稿已存在，此时再发命令必须交给命令处理器，而不是覆盖正文
    await bot.handleUpdate(textUpdate('/bc 第二版'));
    expect(errors).toEqual([]);

    const after = await getBroadcastDraft(d1, ADMIN_ID);
    const content = decodeBroadcastContent(after!.content);
    expect(content.kind).toBe('text');
    if (content.kind !== 'text') {
      throw new Error('草稿应为文本内容');
    }
    // /bc 是「新建广播」，覆盖旧草稿是允许的，但不能把 /bc 这串字符当正文
    expect(content.text).toBe('第二版');
    await Promise.all(pending);
    expect(calls.length).toBeGreaterThan(0);
  });
});
