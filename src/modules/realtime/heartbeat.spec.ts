/**
 * Юнит: HeartbeatMonitor (P3) на fake timers.
 * Покрывает: монотонный seq, пропуск пинга без ack, сброс по ack,
 * игнор stale-ack, кик по лимиту пропусков, остановку таймера.
 *
 * ВАЖНО: счётчики возвращаются геттером (getKicked) — деструктуризация
 * примитива снимает значение один раз и закрытие счётчика не видит.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HeartbeatMonitor, type HeartbeatState } from './heartbeat';

const INTERVAL = 15_000;
const MAX_MISSED = 2;

function createMonitor(overrides?: Partial<{ intervalMs: number; maxMissedAcks: number }>) {
  const pings: Array<{ seq: number; t: number }> = [];
  const states: HeartbeatState[] = [];
  let kickedCount = 0;
  const monitor = new HeartbeatMonitor(
    { intervalMs: overrides?.intervalMs ?? INTERVAL, maxMissedAcks: overrides?.maxMissedAcks ?? MAX_MISSED },
    {
      emitPing: (payload) => pings.push(payload),
      onKicked: () => {
        kickedCount += 1;
      },
      onStateChange: (state) => states.push(state),
    },
  );
  return { monitor, pings, states, getKicked: () => kickedCount };
}

describe('HeartbeatMonitor', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('шлёт пинги с монотонно растущим seq; ack держит соединение живым', () => {
    const { monitor, pings, getKicked } = createMonitor();
    const t0 = Date.now(); // fake-часы стартуют с реального «сейчас»
    monitor.start();

    for (const seq of [1, 2, 3]) {
      vi.advanceTimersByTime(INTERVAL);
      monitor.onAck(seq); // каждый пинг подтверждён — кика нет
    }

    expect(pings.map((p) => p.seq)).toEqual([1, 2, 3]);
    expect(pings[0]!.t).toBe(t0 + INTERVAL);
    expect(pings[2]!.t).toBe(t0 + INTERVAL * 3);
    expect(monitor.getState().lastPingSeq).toBe(3);
    expect(getKicked()).toBe(0);
  });

  it('ack с текущим seq: missedAcks=0, lastAckAt зафиксирован', () => {
    const { monitor } = createMonitor();
    monitor.start();

    vi.advanceTimersByTime(INTERVAL); // пинг seq=1
    monitor.onAck(1);

    const state = monitor.getState();
    expect(state.missedAcks).toBe(0);
    expect(state.lastAckAt).toBeInstanceOf(Date);
    expect(state.lastPingAt).toBeInstanceOf(Date);

    // Два пинга без ack: missed=1 (пропуск только последнего пинга), кика нет.
    vi.advanceTimersByTime(INTERVAL * 2);
    expect(monitor.getState().missedAcks).toBe(1);
    expect(monitor.getState().lastPingSeq).toBe(3);
  });

  it('stale-ack (старый seq) игнорируется — соединение не спасается', () => {
    const { monitor, pings, getKicked } = createMonitor();
    monitor.start();

    vi.advanceTimersByTime(INTERVAL); // пинг seq=1
    vi.advanceTimersByTime(INTERVAL); // пропуск 1 → пинг seq=2
    monitor.onAck(1); // запоздавший ack — игнор: awaiting у seq=2

    vi.advanceTimersByTime(INTERVAL); // пропуск 2 → кик
    expect(monitor.getState().missedAcks).toBe(2);
    expect(getKicked()).toBe(1);
    expect(pings).toHaveLength(2);
  });

  it('два пропуска подряд → onKicked, таймер остановлен', () => {
    const { monitor, pings, getKicked } = createMonitor();
    monitor.start();

    vi.advanceTimersByTime(INTERVAL); // пинг seq=1 без ack
    vi.advanceTimersByTime(INTERVAL); // пропуск 1 → пинг seq=2
    vi.advanceTimersByTime(INTERVAL); // пропуск 2 → кик (пинг не отправлен)

    expect(getKicked()).toBe(1);
    expect(pings).toHaveLength(2); // после кика пингов нет
    expect(monitor.getState().missedAcks).toBe(MAX_MISSED);

    // Таймер остановлен: движение времени не даёт новых пингов/киков.
    vi.advanceTimersByTime(INTERVAL * 5);
    expect(pings).toHaveLength(2);
    expect(getKicked()).toBe(1);
  });

  it('периодический ack обнуляет счётчик: кика не происходит', () => {
    const { monitor, pings, getKicked } = createMonitor();
    monitor.start();

    // Чередование: пинг → ack → пинг → ... (клиент жив).
    for (let i = 1; i <= 5; i++) {
      vi.advanceTimersByTime(INTERVAL);
      monitor.onAck(i);
    }

    expect(getKicked()).toBe(0);
    expect(monitor.getState().missedAcks).toBe(0);
    expect(pings).toHaveLength(5);
  });

  it('ack без пинга и ack с нечисловым seq игнорируются', () => {
    const { monitor, states } = createMonitor();
    const before = states.length;

    monitor.onAck(1); // пингов не было
    monitor.onAck('2'); // не число
    monitor.onAck(undefined);
    expect(states).toHaveLength(before);
    expect(monitor.getState().lastAckAt).toBeNull();
  });

  it('stop() останавливает пинги; повторный stop() безопасен', () => {
    const { monitor, pings } = createMonitor();
    monitor.start();
    vi.advanceTimersByTime(INTERVAL); // пинг seq=1

    monitor.stop();
    monitor.stop(); // повторный — без ошибок
    vi.advanceTimersByTime(INTERVAL * 3);
    expect(pings).toHaveLength(1);
  });

  it('start() дважды не дублирует таймер', () => {
    const { monitor, pings } = createMonitor();
    monitor.start();
    monitor.start();
    vi.advanceTimersByTime(INTERVAL * 2);
    expect(pings).toHaveLength(2);
  });
});