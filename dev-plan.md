# 广播分批发送修复：开发计划

目标：修复「立即广播永久卡在发送中」——单次 waitUntil 遍历 10,703 用户被 Worker 超时终止，进度从未回写。
用户已给定方案：游标分批 + 每分钟 Cron + sending 状态恢复。

## 任务拆解

| 编号 | 任务 | 状态 |
| --- | --- | --- |
| B1 | broadcasts 表新增游标字段 last_user_id + 迁移 SQL | ✅ |
| B2 | 数据层：批量取用户 / 计数 / 续排期 / 陈旧恢复 / 落盘游标 / 周期重置 | ✅ |
| B3 | executeBroadcast 改为单批执行，未发完置 pending 并 1 分钟后到期 | ✅ |
| B4 | runBroadcastCron 每轮先恢复陈旧 sending 再处理一批 | ✅ |
| B5 | index.ts 新增每分钟触发器，避免每分钟刷屏通知 | ✅ |
| B6 | 单测：真实 schema + node:sqlite 覆盖首批/续发/收尾/恢复/防误判 | ✅ |
| B7 | 验证：tsc、vitest、10,703 用户规模仿真 | ✅ |

## 关键参数

- `DEFAULT_BATCH_SIZE = 300`：单批上限，约 10.5 秒（35ms × 300）
- `DEFAULT_FLUSH_EVERY = 50`：落盘粒度，中断最多重复 50 人
- `BATCH_CONTINUE_DELAY_MS = 60_000`：下一批到期时间，交给每分钟 Cron
- `staleSendingMinutes = 5`：陈旧 sending 阈值，小于该值会误判正在发送的批次

## 部署前置条件（必须按顺序）

1. 生产库执行 `migrations/0001_broadcast_batching.sql` 加字段，否则 SELECT 读不到 last_user_id，广播会报错。
2. `wrangler.toml`（不在仓库内）的 `triggers.crons` 补 `* * * * *`，否则每分钟续发不会触发。
3. 部署后第一轮 Cron 会把 #10/#11/#12 恢复并真正补发；若不想补发，先把它们置为 cancelled（迁移文件末尾已附语句）。

## 设计说明

分批发送引入了游标、续排期、陈旧恢复这一套只属于广播状态机的读写，与 queries.ts 里的通用 CRUD 不是一类东西，
因此单独放在 `src/db/broadcast-batch.ts`，避免继续撑大 2159 行的通用查询层。


## 广播富内容（格式 / 按钮 / 相册）261210

| # | 任务 | 状态 |
|---|------|------|
| R1 | 内容模型 v2：`text`/`media`/`album` + `entities`/`captionEntities`/`buttons`，兼容 v1 信封与纯文本 | ✅ |
| R2 | 实体处理：清洗（剥离 custom_emoji 与未知类型）、切片平移、trim、按上限截断（4096 / 1024） | ✅ |
| R3 | 内联按钮：`文字 \| 链接` 解析、校验（64 字、http(s)/tg、上限 10、去重）、每行 2 个键盘 | ✅ |
| R4 | 投递层：文本带 `entities`（不再设 parse_mode）、媒体带 `caption_entities` + `reply_markup` | ✅ |
| R5 | 相册：连续同类型 photo/video 每组最多 10 项走 `sendMediaGroup`，失败逐条回退 | ✅ |
| R6 | 草稿落 D1（`broadcast_drafts`）：isolate 回收不再丢草稿；相册累积用 CAS + fileId 去重抗并发 | ✅ |
| R7 | 交互：确认卡新增「配置按钮」编辑器；`/bc`、转发文本/媒体、定时命令全链路保留格式 | ✅ |
| R8 | `/bc_btn <ID> ...`：给待发广播追加/清空按钮，仅 pending/scheduled 可改 | ✅ |
| R9 | 测试与文档：新增 `tests/broadcast-content.test.ts`，扩充 `tests/broadcast.test.ts` | ✅ |
| R10 | 媒体入口覆盖 8 类：`message:media` 只含 photo/live_photo/video，改为显式过滤器数组，文档/音频/语音/动图/视频消息/贴纸均可在草稿态被识别 | ✅ |
| R11 | 草稿态命令不吞：`isBotCommandMessage` 放行 `bot_command` 实体消息，`/bc_cancel`、`/bc_btn`、`/bc_list` 在草稿存在时仍生效 | ✅ |
| R12 | 端到端测试 `tests/broadcast-flow.test.ts` 5 例：真实 Bot + 拦截 API + 真 SQL，覆盖全链路 payload | ✅ |

### 关键参数

- `BROADCAST_TEXT_LIMIT = 4096` / `BROADCAST_CAPTION_LIMIT = 1024`：Telegram 官方上限
- `BROADCAST_ALBUM_MAX = 10`：`sendMediaGroup` 单次上限
- `BROADCAST_BUTTONS_MAX = 10`、`BROADCAST_BUTTONS_PER_ROW = 2`、`BROADCAST_BUTTON_TEXT_MAX = 64`
- `BROADCAST_DRAFT_TTL_MS = 2 小时`：草稿过期即作废，避免几天前的半成品被误发

### 部署前置条件

1. 生产库执行 `migrations/0002_broadcast_rich_content.sql` 建 `broadcast_drafts` 表；不执行则所有广播交互会报「no such table」。
2. `broadcasts.content` 无需改结构：v2 只是 JSON 信封里多了字段，历史 v1/纯文本由解码器兼容。
3. 相册带按钮在 Telegram 侧不可实现（`sendMediaGroup` 无 `reply_markup`），代码在类型与界面两层挡死，不属于待办。
