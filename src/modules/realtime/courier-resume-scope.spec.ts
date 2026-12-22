/**
 * Юнит: S8 — courierResumeScope: условие outbox для sync:resume курьера.
 * Только свои назначения/заказы; пусто → null (registerResume не ходит в БД).
 */
import { describe, expect, it } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import { courierResumeScope } from './courier-resume-scope';

const dialect = new PgDialect();

describe('courierResumeScope (S8)', () => {
  it('нет доставок → null (пустой scope)', () => {
    expect(courierResumeScope([], [])).toBeNull();
  });

  it('только свои доставки → ветка delivery (aggregate_type + IN), без OR', () => {
    const sql = courierResumeScope(['d1', 'd2'], []);
    expect(sql).not.toBeNull();
    const rendered = dialect.sqlToQuery(sql!);
    expect(rendered.sql).toContain('aggregate_type');
    expect(rendered.sql.toLowerCase()).toContain('in (');
    expect(rendered.sql.toLowerCase()).not.toContain(' or ');
    expect(rendered.params).toEqual(expect.arrayContaining(['delivery', 'd1', 'd2']));
  });

  it('только свои заказы → ветка order', () => {
    const sql = courierResumeScope([], ['o1']);
    expect(sql).not.toBeNull();
    const rendered = dialect.sqlToQuery(sql!);
    expect(rendered.params).toEqual(expect.arrayContaining(['order', 'o1']));
    expect(rendered.params).not.toContain('delivery');
  });

  it('доставки + заказы → OR двух ветвей', () => {
    const sql = courierResumeScope(['d1'], ['o1']);
    expect(sql).not.toBeNull();
    const rendered = dialect.sqlToQuery(sql!);
    expect(rendered.sql.toLowerCase()).toContain(' or ');
    expect(rendered.params).toEqual(expect.arrayContaining(['delivery', 'd1', 'order', 'o1']));
  });
});