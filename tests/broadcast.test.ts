/**
 * 广播分批发送的单测：用 Node 22 内置的 node:sqlite 建一个真实内存库，
 * 加载仓库里真实的 src/db/schema.sql，再让 queries.ts / broadcast.ts 直接跑真 SQL。
 *
 * 覆盖四条关键路径：
 * 1. 首批只发 batchSize 个，游标推进、状态回到 pending 等下一轮；
 * 2. 续发从游标继续，不重复发给已处理用户；
 * 3. 最后一批收尾：写终态 sent + broadcast_finished 日志；
 * 4. 陈旧 sending（Worker 被终止）被 Cron 恢复后能继续发。
 */
import { describe, expect, it } from 'vitest';
import type { D1Database } from '@cloudflare/workers-types';
import { createDb, seedUsers } from './helpers/d1';
import {
  buildBroadcastReport,
  executeBroadcast,
  serializeBroadcastAlbum,
  serializeBroadcastText,
  type BroadcastContent,
  type BroadcastDeliverer,
} from '../src/handlers/broadcast';
import {
  BROADCAST_DRAFT_TTL_MS,
  clearBroadcastDraft,
  compareAndSwapDraftContent,
  getBroadcastDraft,
  saveBroadcastDraft,
  updatePendingBroadcastContent,
} from '../src/db/broadcast-draft';
import { createBroadcast, getBroadcast, updateBroadcastStatus } from '../src/db/queries';
import { getBroadcastCursor } from '../src/db/broadcast-batch';
import { runBroadcastCron } from '../src/cron';

/**
 * 记录实际收到消息的用户，用来断言「谁收到了、谁不应该收到」。
 * blocked：模拟用户拉黑 Bot（永久性错误 → 计入跳过）；
 * broken：模拟网络/接口临时错误（重试耗尽 → 计入失败）。
 */
function makeDeliverer(
  sent: number[],
  failures: { blocked?: number[]; broken?: number[] } = {},
): BroadcastDeliverer {
  const record = (chatId: number): void => {
    if (failures.blocked?.includes(chatId)) {
      throw new Error('bot was blocked by the user');
    }
    if (failures.broken?.includes(chatId)) {
      throw new Error('Bad Gateway');
    }
    sent.push(chatId);
  };
  return {
    send: async (chatId) => {
      record(chatId);
    },
  };
}

/** 记录投递内容原文，用来断言格式（entities）与按钮是否原样送达。 */
function makeCapturingDeliverer(): {
  received: Array<{ chatId: number; content: BroadcastContent }>;
  deliverer: BroadcastDeliverer;
} {
  const received: Array<{ chatId: number; content: BroadcastContent }> = [];
  return {
    received,
    deliverer: {
      async send(chatId, content) {
        received.push({ chatId, content });
      },
    },
  };
}

const NO_DELAY = { delayMs: 0, retryDelaysMs: [] as readonly number[], sleep: async () => {} };

async function createNowBroadcast(
  d1: D1Database,
  content = '测试广播内容',
): Promise<number> {
  const row = await createBroadcast(d1, {
    content: serializeBroadcastText(content),
    type: 'now',
    scheduledAt: new Date().toISOString(),
    createdBy: 1,
  });
  return row.id;
}

describe('广播分批发送', () => {
  it('首批只发 batchSize 个用户，游标推进并把状态交回 pending', async () => {
    const { d1, raw } = createDb();
    seedUsers(raw, [1, 2, 3, 4, 5], [99]);
    const id = await createNowBroadcast(d1);
    const sent: number[] = [];
    const row = (await getBroadcast(d1, id))!;

    const report = await executeBroadcast(d1, row, makeDeliverer(sent), {
      ...NO_DELAY,
      batchSize: 2,
    });

    // 只发了前两个用户，被拉黑的 99 不参与
    expect(sent).toEqual([1, 2]);
    expect(report.finished).toBe(false);
    expect(report.processed).toBe(2);
    expect(report.total).toBe(5);

    const after = (await getBroadcast(d1, id))!;
    expect(after.status).toBe('pending');
    expect(await getBroadcastCursor(d1, id)).toBe(2);
    expect(after.total_count).toBe(5);
    expect(after.success_count).toBe(2);
    // 续发时间必须晚于当前，交给下一轮每分钟 Cron
    expect(new Date(after.scheduled_at!).getTime()).toBeGreaterThan(Date.now());
  });

  it('续发从游标继续，不重复发给已处理用户，最后一批写终态与完成日志', async () => {
    const { d1, raw } = createDb();
    seedUsers(raw, [1, 2, 3, 4, 5]);
    const id = await createNowBroadcast(d1);
    const sent: number[] = [];
    const deliverer = makeDeliverer(sent);
    const options = { ...NO_DELAY, batchSize: 2 };

    let row = (await getBroadcast(d1, id))!;
    await executeBroadcast(d1, row, deliverer, options);
    row = (await getBroadcast(d1, id))!;
    await executeBroadcast(d1, row, deliverer, options);
    row = (await getBroadcast(d1, id))!;
    const finalReport = await executeBroadcast(d1, row, deliverer, options);

    // 5 个用户各发一次，没有重复
    expect(sent).toEqual([1, 2, 3, 4, 5]);
    expect(finalReport.finished).toBe(true);
    expect(finalReport.status).toBe('sent');
    expect(finalReport.success).toBe(5);

    const after = (await getBroadcast(d1, id))!;
    expect(after.status).toBe('sent');
    expect(after.success_count).toBe(5);
    expect(await getBroadcastCursor(d1, id)).toBe(5);
    expect(after.finished_at).not.toBeNull();

    // 完成日志必须写进 admin_logs
    const logs = raw
      .prepare('SELECT action, detail FROM admin_logs ORDER BY id')
      .all() as { action: string; detail: string }[];
    const finished = logs.filter((item) => item.action === 'broadcast_finished');
    expect(finished).toHaveLength(1);
    expect(finished[0].detail).toContain(`id=${id}`);
    expect(finished[0].detail).toContain('status=sent');
  });

  it('临时错误计入失败、拉黑计入跳过，两类都不阻塞后续批次', async () => {
    const { d1, raw } = createDb();
    seedUsers(raw, [1, 2, 3, 4]);
    const id = await createNowBroadcast(d1);
    const sent: number[] = [];
    const options = { ...NO_DELAY, batchSize: 4 };

    const report = await executeBroadcast(
      d1,
      (await getBroadcast(d1, id))!,
      makeDeliverer(sent, { blocked: [2], broken: [3] }),
      options,
    );

    expect(report.finished).toBe(true);
    expect(report.success).toBe(2);
    expect(report.fail).toBe(1);
    expect(report.skip).toBe(1);
    const after = (await getBroadcast(d1, id))!;
    // 有成功也有失败 → partial
    expect(after.status).toBe('partial');
    expect(after.fail_count).toBe(1);
    expect(after.skip_count).toBe(1);
  });

  it('陈旧 sending 被 Cron 恢复为 pending 后能继续发送', async () => {
    const { d1, raw } = createDb();
    seedUsers(raw, [1, 2, 3]);
    const id = await createNowBroadcast(d1);
    const sent: number[] = [];

    // 模拟 Worker 在第一批中途被终止：状态停在 sending，updated_at 停在 10 分钟前
    await updateBroadcastStatus(d1, id, 'sending');
    const staleAt = new Date(Date.now() - 10 * 60_000).toISOString();
    raw.prepare('UPDATE broadcasts SET updated_at = ? WHERE id = ?').run(staleAt, id);

    const result = await runBroadcastCron(d1, makeDeliverer(sent), {
      ...NO_DELAY,
      batchSize: 3,
      staleSendingMinutes: 5,
    });

    expect(result.recovered).toBe(1);
    expect(result.executed).toHaveLength(1);
    expect(result.executed[0].finished).toBe(true);
    expect(sent).toEqual([1, 2, 3]);
    const after = (await getBroadcast(d1, id))!;
    expect(after.status).toBe('sent');
  });

  it('正常发送中的广播不会被误判为陈旧', async () => {
    const { d1, raw } = createDb();
    seedUsers(raw, [1, 2, 3]);
    const id = await createNowBroadcast(d1);
    await updateBroadcastStatus(d1, id, 'sending');

    const result = await runBroadcastCron(d1, makeDeliverer([]), {
      ...NO_DELAY,
      staleSendingMinutes: 5,
    });

    expect(result.recovered).toBe(0);
    expect(result.executed).toHaveLength(0);
    expect((await getBroadcast(d1, id))!.status).toBe('sending');
  });
});

describe('buildBroadcastReport', () => {
  it('未发完时提示剩余人数与自动续发', () => {
    const text = buildBroadcastReport({
      broadcastId: 12,
      status: 'pending',
      total: 1000,
      success: 300,
      fail: 0,
      skip: 0,
      processed: 300,
      finished: false,
      message: '分批中',
      errors: [],
      nextScheduledAt: '2026-11-08T09:20:00.000Z',
    });
    expect(text).toContain('分批发送中');
    expect(text).toContain('剩余：700');
    expect(text).toContain('下次发送');
  });

  it('发完时给出最终状态', () => {
    const text = buildBroadcastReport({
      broadcastId: 12,
      status: 'sent',
      total: 1000,
      success: 990,
      fail: 10,
      skip: 0,
      processed: 300,
      finished: true,
      message: '完成',
      errors: [],
      nextScheduledAt: null,
    });
    expect(text).toContain('执行完成');
    expect(text).not.toContain('剩余：');
  });
});

describe('广播富内容投递', () => {
  it('文本的 entities 与按钮原样送达 deliverer', async () => {
    const { d1, raw } = createDb();
    seedUsers(raw, [1, 2]);
    const entities = [
      { type: 'bold' as const, offset: 0, length: 2 },
      { type: 'text_link' as const, offset: 3, length: 2, url: 'https://example.com' },
    ];
    const buttons = [{ text: '立即查看', url: 'https://example.com' }];
    const row = await createBroadcast(d1, {
      content: serializeBroadcastText('你好呀世界', entities, buttons),
      type: 'now',
      scheduledAt: new Date().toISOString(),
      createdBy: 1,
    });
    const { received, deliverer } = makeCapturingDeliverer();
    await executeBroadcast(d1, (await getBroadcast(d1, row.id))!, deliverer, NO_DELAY);

    expect(received).toHaveLength(2);
    const content = received[0].content;
    if (content.kind !== 'text') {
      throw new Error('文本广播应投递 text 内容');
    }
    expect(content.text).toBe('你好呀世界');
    expect(content.entities).toEqual(entities);
    expect(content.buttons).toEqual(buttons);
  });

  it('超过 4096 字的文本按上限截断，实体不会越界', async () => {
    const { d1, raw } = createDb();
    seedUsers(raw, [1]);
    const longText = 'a'.repeat(5000);
    const entities = [
      { type: 'bold' as const, offset: 0, length: 3 },
      { type: 'italic' as const, offset: 4990, length: 10 },
    ];
    const row = await createBroadcast(d1, {
      content: serializeBroadcastText(longText, entities),
      type: 'now',
      scheduledAt: new Date().toISOString(),
      createdBy: 1,
    });
    const { received, deliverer } = makeCapturingDeliverer();
    await executeBroadcast(d1, (await getBroadcast(d1, row.id))!, deliverer, NO_DELAY);

    const content = received[0].content;
    if (content.kind !== 'text') {
      throw new Error('文本广播应投递 text 内容');
    }
    expect(content.text.length).toBe(4096);
    expect(content.text.endsWith('…')).toBe(true);
    // 开头的加粗保留，被截掉的斜体不再出现
    expect(content.entities).toEqual([{ type: 'bold', offset: 0, length: 3 }]);
    for (const entity of content.entities) {
      expect(entity.offset + entity.length).toBeLessThanOrEqual(content.text.length);
    }
  });

  it('相册广播保留全部媒体，不会被拆成只有最后一张', async () => {
    const { d1, raw } = createDb();
    seedUsers(raw, [1]);
    const medias = [
      { kind: 'photo' as const, fileId: 'p1', caption: '合集' },
      { kind: 'photo' as const, fileId: 'p2' },
      { kind: 'photo' as const, fileId: 'p3' },
      { kind: 'document' as const, fileId: 'd1' },
    ];
    const row = await createBroadcast(d1, {
      content: serializeBroadcastAlbum(medias),
      type: 'now',
      scheduledAt: new Date().toISOString(),
      createdBy: 1,
    });
    const { received, deliverer } = makeCapturingDeliverer();
    await executeBroadcast(d1, (await getBroadcast(d1, row.id))!, deliverer, NO_DELAY);

    const content = received[0].content;
    if (content.kind !== 'album') {
      throw new Error('相册广播应投递 album 内容');
    }
    expect(content.medias.map((item) => item.fileId)).toEqual(['p1', 'p2', 'p3', 'd1']);
    expect(content.medias[0].caption).toBe('合集');
  });

  it('空内容广播直接标记失败，不给任何用户发消息', async () => {
    const { d1, raw } = createDb();
    seedUsers(raw, [1, 2]);
    const row = await createBroadcast(d1, {
      content: serializeBroadcastText('   '),
      type: 'now',
      scheduledAt: new Date().toISOString(),
      createdBy: 1,
    });
    const { received, deliverer } = makeCapturingDeliverer();
    const report = await executeBroadcast(
      d1,
      (await getBroadcast(d1, row.id))!,
      deliverer,
      NO_DELAY,
    );

    expect(received).toHaveLength(0);
    expect(report.status).toBe('failed');
    expect(report.finished).toBe(true);
    expect((await getBroadcast(d1, row.id))!.status).toBe('failed');
  });
});

describe('广播草稿持久化', () => {
  it('保存后可读回，清除后为空', async () => {
    const { d1 } = createDb();
    await saveBroadcastDraft(d1, {
      adminId: 42,
      state: 'awaiting_confirm',
      content: serializeBroadcastText('草稿内容'),
      mediaGroupId: 'g-1',
      confirmMessageId: 777,
    });

    const draft = await getBroadcastDraft(d1, 42);
    expect(draft).not.toBeNull();
    expect(draft!.state).toBe('awaiting_confirm');
    expect(draft!.media_group_id).toBe('g-1');
    expect(draft!.confirm_message_id).toBe(777);

    const removed = await clearBroadcastDraft(d1, 42);
    expect(removed).toBe(true);
    expect(await getBroadcastDraft(d1, 42)).toBeNull();
  });

  it('超过 TTL 的草稿视为不存在并顺手删除', async () => {
    const { d1 } = createDb();
    const savedAt = new Date('2026-11-01T00:00:00.000Z');
    await saveBroadcastDraft(
      d1,
      { adminId: 7, state: 'awaiting_confirm', content: serializeBroadcastText('旧草稿') },
      savedAt,
    );

    expect(await getBroadcastDraft(d1, 7, savedAt.getTime() + 1000)).not.toBeNull();
    const expired = savedAt.getTime() + BROADCAST_DRAFT_TTL_MS + 1000;
    expect(await getBroadcastDraft(d1, 7, expired)).toBeNull();
    expect(await getBroadcastDraft(d1, 7, savedAt.getTime() + 1000)).toBeNull();
  });
});

describe('相册累积与待发内容更新的并发保护', () => {
  it('CAS 只放行第一次写入，后到的并发写入被拒绝', async () => {
    const { d1 } = createDb();
    await saveBroadcastDraft(d1, { adminId: 1, state: 'awaiting_confirm', content: 'A' });

    const first = await compareAndSwapDraftContent(d1, {
      adminId: 1,
      expectedContent: 'A',
      content: 'B',
      state: 'awaiting_confirm',
    });
    const second = await compareAndSwapDraftContent(d1, {
      adminId: 1,
      expectedContent: 'A',
      content: 'C',
      state: 'awaiting_confirm',
    });

    expect(first).toBe(true);
    expect(second).toBe(false);
    expect((await getBroadcastDraft(d1, 1))!.content).toBe('B');
  });

  it('只有待发送/已定时的广播允许改内容', async () => {
    const { d1 } = createDb();
    const id = await createNowBroadcast(d1);
    const content: BroadcastContent = {
      kind: 'text',
      text: '改过',
      entities: [],
      buttons: [{ text: '打开', url: 'https://example.com' }],
    };

    expect(await updatePendingBroadcastContent(d1, id, content)).toBe(true);
    await updateBroadcastStatus(d1, id, 'sent');
    expect(await updatePendingBroadcastContent(d1, id, content)).toBe(false);
  });
});
