
/**
 * 测试用 D1 适配器：用 Node 22 内置的 node:sqlite 建内存库，加载仓库里真实的
 * src/db/schema.sql，让 queries / broadcast 直接跑真 SQL。
 *
 * 为什么不 mock SQL：手写字符串匹配的假 D1 发现不了「漏加字段」「CHECK 约束不符」
 * 这类问题，而这类问题恰恰是广播在生产里翻车的常见原因。
 */
import type { D1Database, D1Result } from '@cloudflare/workers-types';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

export interface SqliteHandle {
  exec(sql: string): void;
  prepare(sql: string): SqliteStatement;
}

export interface SqliteStatement {
  all(...params: unknown[]): Record<string, unknown>[];
  get(...params: unknown[]): Record<string, unknown> | undefined;
  run(...params: unknown[]): { changes: number | bigint; lastInsertRowid: number | bigint };
}

function makeMeta(changes = 0, lastRowId = 0): D1Result<unknown>['meta'] {
  return {
    changes,
    last_row_id: lastRowId,
    duration: 0,
    rows_read: 0,
    rows_written: changes,
    size_after: 0,
    changed_db: false,
  };
}

/** 极简 D1 适配器：把 D1 的 prepare/bind/first/all/run 映射到 node:sqlite。 */
class SqliteD1Statement {
  private values: unknown[] = [];

  constructor(
    private readonly db: SqliteHandle,
    private readonly sql: string,
  ) {}

  bind(...values: unknown[]): this {
    this.values = values;
    return this;
  }

  private compile(): SqliteStatement {
    return this.db.prepare(this.sql);
  }

  async first<T>(): Promise<T | null> {
    const row = this.compile().get(...this.values);
    return (row ?? null) as T | null;
  }

  async all<T>(): Promise<D1Result<T>> {
    const rows = this.compile().all(...this.values);
    return { results: rows as T[], success: true, meta: makeMeta(rows.length) };
  }

  async run<T>(): Promise<D1Result<T>> {
    const info = this.compile().run(...this.values);
    return {
      results: [],
      success: true,
      meta: makeMeta(Number(info.changes), Number(info.lastInsertRowid)),
    };
  }
}

class SqliteD1 {
  constructor(private readonly db: SqliteHandle) {}

  prepare(sql: string): SqliteD1Statement {
    return new SqliteD1Statement(this.db, sql);
  }
}

export function createDb(): { d1: D1Database; raw: SqliteHandle } {
  const raw = new DatabaseSync(':memory:') as unknown as SqliteHandle;
  raw.exec(readFileSync(new URL('../../src/db/schema.sql', import.meta.url), 'utf8'));
  return { d1: new SqliteD1(raw) as unknown as D1Database, raw };
}

export function seedUsers(raw: SqliteHandle, ids: number[], banned: number[] = []): void {
  const insert = raw.prepare(
    'INSERT INTO users (user_id, username, points, is_banned) VALUES (?, ?, 0, ?)',
  );
  for (const id of ids) {
    insert.run(id, `u${id}`, banned.includes(id) ? 1 : 0);
  }
}
