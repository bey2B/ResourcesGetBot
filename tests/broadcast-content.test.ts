/**
 * 广播富内容模型的纯函数单测。
 *
 * 这些函数决定了「转发带格式的消息能不能原样发出去」「按钮会不会把广播发崩」，
 * 边界都在偏移量上，最容易出错，因此单独成文件逐条覆盖，不依赖数据库与网络。
 */
import { describe, expect, it } from 'vitest';
import type { MessageEntity } from 'grammy/types';
import {
  BROADCAST_ALBUM_MAX,
  BROADCAST_BUTTONS_MAX,
  appendButton,
  buildBroadcastButtonKeyboard,
  clampContentForSend,
  decodeBroadcastContent,
  describeBroadcastContent,
  encodeBroadcastContent,
  groupMediaForAlbum,
  parseButtonInput,
  sanitizeEntities,
  sliceEntities,
  trimTextWithEntities,
  truncateTextWithEntities,
  validateButton,
  type BroadcastContent,
  type BroadcastMediaItem,
} from '../src/handlers/broadcast-content';
import { parseBroadcastCaption } from '../src/handlers/broadcast';

const bold = (offset: number, length: number): MessageEntity => ({ type: 'bold', offset, length });

describe('sanitizeEntities', () => {
  it('丢弃不支持的类型与非法偏移，保留合法实体并按偏移排序', () => {
    const raw = [
      { type: 'italic', offset: 5, length: 3 },
      { type: 'custom_emoji', offset: 0, length: 2, custom_emoji_id: '1' },
      { type: 'bold', offset: 1, length: 2 },
      { type: 'bold', offset: -1, length: 2 },
      { type: 'bold', offset: 0, length: 0 },
      { type: 'text_link', offset: 2, length: 1 },
    ];

    const entities = sanitizeEntities(raw);
    expect(entities.map((entity) => entity.type)).toEqual(['bold', 'italic']);
    expect(entities[0]).toMatchObject({ offset: 1, length: 2 });
  });

  it('非数组输入返回空数组', () => {
    expect(sanitizeEntities(undefined)).toEqual([]);
    expect(sanitizeEntities('bold')).toEqual([]);
  });
});

describe('sliceEntities', () => {
  it('把实体裁剪到目标区间并平移偏移', () => {
    const entities = [bold(0, 3), bold(4, 4)];
    expect(sliceEntities(entities, 4, 8)).toEqual([{ type: 'bold', offset: 0, length: 4 }]);
  });

  it('跨越边界的实体被裁剪而不是丢弃', () => {
    expect(sliceEntities([bold(2, 4)], 4, 10)).toEqual([{ type: 'bold', offset: 0, length: 2 }]);
  });

  it('完全落在区间外的实体不保留', () => {
    expect(sliceEntities([bold(0, 2)], 5, 9)).toEqual([]);
    expect(sliceEntities([bold(0, 2)], 2, 2)).toEqual([]);
  });
});

describe('trimTextWithEntities', () => {
  it('去掉首尾空白时同步平移实体偏移', () => {
    const result = trimTextWithEntities('  加粗文字  ', [bold(2, 4)]);
    expect(result.text).toBe('加粗文字');
    expect(result.entities).toEqual([{ type: 'bold', offset: 0, length: 4 }]);
  });

  it('整段都是空白时返回空文本与空实体', () => {
    expect(trimTextWithEntities('   ', [bold(0, 1)])).toEqual({ text: '', entities: [] });
  });
});

describe('truncateTextWithEntities', () => {
  it('未超限时原样返回', () => {
    const result = truncateTextWithEntities('短内容', [bold(0, 1)], 100);
    expect(result.truncated).toBe(false);
    expect(result.text).toBe('短内容');
  });

  it('超限时截断并补省略号，实体不越过新长度', () => {
    const text = 'a'.repeat(20);
    const result = truncateTextWithEntities(text, [bold(0, 5), bold(15, 5)], 10);
    expect(result.truncated).toBe(true);
    expect(result.text).toBe(`${'a'.repeat(9)}…`);
    expect(result.entities).toEqual([{ type: 'bold', offset: 0, length: 5 }]);
  });
});

describe('clampContentForSend', () => {
  it('媒体说明超过 1024 字时按 caption 上限截断', () => {
    const content: BroadcastContent = {
      kind: 'media',
      media: { kind: 'photo', fileId: 'f1', caption: 'b'.repeat(2000) },
      buttons: [],
    };
    const clamped = clampContentForSend(content);
    expect(clamped.truncated).toBe(true);
    if (clamped.content.kind !== 'media') {
      throw new Error('应保持 media 类型');
    }
    expect(clamped.content.media.caption?.length).toBe(1024);
  });

  it('相册里每条说明都受 1024 限制', () => {
    const content: BroadcastContent = {
      kind: 'album',
      medias: [
        { kind: 'photo', fileId: 'f1', caption: 'c'.repeat(1500) },
        { kind: 'photo', fileId: 'f2' },
      ],
    };
    const clamped = clampContentForSend(content);
    expect(clamped.truncated).toBe(true);
    if (clamped.content.kind !== 'album') {
      throw new Error('应保持 album 类型');
    }
    expect(clamped.content.medias[0].caption?.length).toBe(1024);
  });

  it('未超限的内容原样返回同一对象', () => {
    const content: BroadcastContent = { kind: 'text', text: 'ok', entities: [], buttons: [] };
    const clamped = clampContentForSend(content);
    expect(clamped.truncated).toBe(false);
    expect(clamped.content).toBe(content);
  });
});

describe('编解码兼容性', () => {
  const rich: BroadcastContent = {
    kind: 'text',
    text: '加粗一下',
    entities: [bold(0, 2)],
    buttons: [{ text: '打开', url: 'https://example.com' }],
  };

  it('v2 信封往返不丢格式与按钮', () => {
    expect(decodeBroadcastContent(encodeBroadcastContent(rich))).toEqual(rich);
  });

  it('能读上游 v1 信封（无 entities / buttons）', () => {
    const legacy = JSON.stringify({ v: 1, kind: 'text', text: '老广播' });
    expect(decodeBroadcastContent(legacy)).toEqual({
      kind: 'text',
      text: '老广播',
      entities: [],
      buttons: [],
    });
  });

  it('能读更早期的纯文本内容', () => {
    expect(decodeBroadcastContent('直接存的字符串')).toEqual({
      kind: 'text',
      text: '直接存的字符串',
      entities: [],
      buttons: [],
    });
  });

  it('损坏的 JSON 退回纯文本而不是抛错', () => {
    const decoded = decodeBroadcastContent('{坏掉的');
    if (decoded.kind !== 'text') {
      throw new Error('应退回纯文本');
    }
    expect(decoded.text).toBe('{坏掉的');
  });

  it('相册内容解码后保留每一项', () => {
    const album: BroadcastContent = {
      kind: 'album',
      medias: [
        { kind: 'photo', fileId: 'a' },
        { kind: 'video', fileId: 'b', caption: '视频', captionEntities: [bold(0, 2)] },
      ],
    };
    expect(decodeBroadcastContent(encodeBroadcastContent(album))).toEqual(album);
  });

  it('信封内容损坏时返回空文本，不会把 JSON 原文当广播发出去', () => {
    const broken = JSON.stringify({ v: 2, kind: 'media', media: { kind: 'photo', fileId: '' } });
    const decoded = decodeBroadcastContent(broken);
    if (decoded.kind !== 'text') {
      throw new Error('应退回文本类型');
    }
    expect(decoded.text).toBe('');
  });

  it('缺失 fileId 的媒体项被丢弃', () => {
    const raw = JSON.stringify({
      v: 2,
      kind: 'album',
      medias: [{ kind: 'photo', fileId: '' }, { kind: 'photo', fileId: 'ok' }],
    });
    const decoded = decodeBroadcastContent(raw);
    if (decoded.kind !== 'album') {
      throw new Error('应解码为相册');
    }
    expect(decoded.medias.map((item) => item.fileId)).toEqual(['ok']);
  });
});

describe('按钮', () => {
  it('解析「文字 | 链接」，全角竖线也支持', () => {
    expect(parseButtonInput('立即查看 | https://a.com')).toEqual({
      ok: true,
      button: { text: '立即查看', url: 'https://a.com' },
    });
    const fullWidth = parseButtonInput('联系客服｜tg://resolve?domain=abc');
    expect(fullWidth.ok).toBe(true);
  });

  it('缺少分隔符时给出格式提示', () => {
    const result = parseButtonInput('没有分隔符');
    expect(result.ok).toBe(false);
  });

  it('拒绝非法协议与超长文字', () => {
    expect(validateButton({ text: 'x', url: 'ftp://a.com' })).toContain('http://');
    expect(validateButton({ text: 'x'.repeat(65), url: 'https://a.com' })).toContain('64');
    expect(validateButton({ text: '', url: 'https://a.com' })).toContain('不能为空');
    expect(validateButton({ text: 'ok', url: 'https://a.com' })).toBeNull();
  });

  it('追加按钮时限制数量并去重', () => {
    const base = Array.from({ length: BROADCAST_BUTTONS_MAX }, (_, index) => ({
      text: `b${index}`,
      url: `https://a.com/${index}`,
    }));
    const overflow = appendButton(base, { text: 'x', url: 'https://a.com/x' });
    expect(overflow.ok).toBe(false);

    const duplicated = appendButton(
      [{ text: 'a', url: 'https://a.com' }],
      { text: 'a', url: 'https://a.com' },
    );
    expect(duplicated.ok).toBe(false);

    const appended = appendButton([], { text: 'a', url: 'https://a.com' });
    expect(appended.ok && appended.buttons).toHaveLength(1);
  });

  it('键盘每行 2 个，末尾行不补空', () => {
    const three = buildBroadcastButtonKeyboard([
      { text: 'a', url: 'https://a.com' },
      { text: 'b', url: 'https://b.com' },
      { text: 'c', url: 'https://c.com' },
    ]);
    expect(three.inline_keyboard).toHaveLength(2);
    expect(three.inline_keyboard[0]).toHaveLength(2);
    expect(three.inline_keyboard[1]).toHaveLength(1);
  });
});

describe('相册分组', () => {
  const photo = (fileId: string): BroadcastMediaItem => ({ kind: 'photo', fileId });
  const video = (fileId: string): BroadcastMediaItem => ({ kind: 'video', fileId });

  it('连续同类型合并，类型切换处断开', () => {
    const groups = groupMediaForAlbum([photo('a'), photo('b'), video('c'), video('d')]);
    expect(groups.map((group) => group.length)).toEqual([2, 2]);
  });

  it('非相册类型单独成组', () => {
    const groups = groupMediaForAlbum([photo('a'), { kind: 'document', fileId: 'd' }, photo('b')]);
    expect(groups.map((group) => group.length)).toEqual([1, 1, 1]);
  });

  it('超过上限时切成多组', () => {
    const many = Array.from({ length: BROADCAST_ALBUM_MAX + 2 }, (_, index) => photo(`p${index}`));
    const groups = groupMediaForAlbum(many);
    expect(groups.map((group) => group.length)).toEqual([BROADCAST_ALBUM_MAX, 2]);
  });
});

describe('内容摘要', () => {
  it('文字广播带出字数、格式处数与按钮数', () => {
    const text = describeBroadcastContent({
      kind: 'text',
      text: '你好',
      entities: [bold(0, 1)],
      buttons: [{ text: 'a', url: 'https://a.com' }],
    });
    expect(text).toContain('文字 2 字');
    expect(text).toContain('格式 1 处');
    expect(text).toContain('按钮 1 个');
  });

  it('相册广播带出项数', () => {
    expect(
      describeBroadcastContent({ kind: 'album', medias: [{ kind: 'photo', fileId: 'a' }] }),
    ).toContain('相册 1 项');
  });
});

describe('媒体说明里的命令解析', () => {
  it('/bc 之后的内容保留原格式并重新定位偏移', () => {
    const caption = '/bc 早报内容';
    const entities: MessageEntity[] = [bold(4, 4)];
    const command = parseBroadcastCaption(caption, entities);
    expect(command).not.toBeNull();
    if (!command || command.schedule) {
      throw new Error('应为立即广播');
    }
    expect(command.caption).toBe('早报内容');
    expect(command.captionEntities).toEqual([{ type: 'bold', offset: 0, length: 4 }]);
  });

  it('/bc_daily 剥掉时间参数后实体跟着正文走', () => {
    const caption = '/bc_daily 10:00 早报';
    const entities: MessageEntity[] = [bold(16, 2)];
    const command = parseBroadcastCaption(caption, entities);
    if (!command || !command.schedule) {
      throw new Error('应为定时广播');
    }
    expect(command.caption).toBe('早报');
    expect(command.captionEntities).toEqual([{ type: 'bold', offset: 0, length: 2 }]);
  });

  it('找不到正文时退回无格式而不是错位', () => {
    const command = parseBroadcastCaption('/bc', [bold(0, 3)]);
    if (!command || command.schedule) {
      throw new Error('应为立即广播');
    }
    expect(command.caption).toBe('');
    expect(command.captionEntities).toEqual([]);
  });
});
