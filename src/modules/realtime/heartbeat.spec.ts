/**
 * Юнит: HeartbeatMonitor (P3 + L1: per-ping дедлайн ack) на fake timers.
 * Покрывает: монотонный seq, ack в пределах дедлайна держит соединение,
 * истечение дедлайна = пропуск, сброс по ack, игнор stale-ack,
 * кик по лимиту пропущенных дедлайнов, остановку таймеров.
 *
 * ВАЖНО: счётчики возвращаются геттером (getKicked) — деструктуризация
 * примитива снимает значение один раз и закрытие счётчика не видит.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HeartbeatMonitor, type HeartbeatState } from './heartbeat';

const INTERVAL = 15_000;
const ACK_TIMEOUT = 5_000;
const MAX_MISSED = 2;

function createMonitor(overrides?: Partial<{ intervalMs: number; ackTimeoutMs: number; maxMissedAcks: number }>) {
  const pings: Array<{ seq: number; t: number }> = [];
  const states: HeartbeatState[] = [];
  let kickedCount = 0;
  const monitor = new HeartbeatMonitor(
    {
      intervalMs: overrides?.intervalMs ?? INTERVAL,
      ackTimeoutMs: overrides?.ackTimeoutMs ?? ACK_TIMEOUT,
      maxMissedAcks: overrides?.maxMissedAcks ?? MAX_MISSED,
    },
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

  it('шлёт пинги с монотонно растущим seq; ack в срок держит соединение живым', () => {
    const { monitor, pings, getKicked } = createMonitor();
    const t0 = Date.now(); // fake-часы стартуют с реального «сейчас»
    monitor.start();

    for (const seq of [1, 2, 3]) {
      vi.advanceTimersByTime(INTERVAL); // тик → пинг seq
      monitor.onAck(seq); // ack сразу — дедлайн сброшен, кика нет
    }

    expect(pings.map((p) => p.seq)).toEqual([1, 2, 3]);
    expect(pings[0]!.t).toBe(t0 + INTERVAL);
    expect(pings[2]!.t).toBe(t0 + INTERVAL * 3);
    expect(monitor.getState().lastPingSeq).toBe(3);
    expect(getKicked()).toBe(0);
  });

  it('ack в пределах 5с дедлайна (за 1 мс до срабатывания) — пропусков нет', () => {
    const { monitor, getKicked } = createMonitor();
    monitor.start();

    vi.advanceTimersByTime(INTERVAL); // тик → пинг seq=1
    vi.advanceTimersByTime(ACK_TIMEOUT - 1); // почти дедлайн
    monitor.onAck(1); // ack в срок — таймер сброшен
    vi.advanceTimersByTime(1); // дедлайн бы сработал, но таймер очищен

    expect(monitor.getState().missedAcks).toBe(0);
    expect(getKicked()).toBe(0);
  });

  it('ack с текущим seq: missedAcks=0, lastAckAt зафиксирован; дедлайн сброшен', () => {
    const { monitor } = createMonitor();
    monitor.start();

    vi.advanceTimersByTime(INTERVAL); // пинг seq=1
    monitor.onAck(1);

    const state = monitor.getState();
    expect(state.missedAcks).toBe(0);
    expect(state.lastAckAt).toBeInstanceOf(Date);
    expect(state.lastPingAt).toBeInstanceOf(Date);

    // Дедлайн сброшен ack'ом: проходит дедлайн старого пинга — ничего не происходит.
    vi.advanceTimersByTime(ACK_TIMEOUT); // t=20с
    expect(monitor.getState().missedAcks).toBe(0);

    // Следующий тик (t=30с) — новый пинг, счётчик всё ещё 0 (ожидает свой ack;
    // его дедлайн 35с ещё не наступил).
    vi.advanceTimersByTime(INTERVAL - ACK_TIMEOUT);
    expect(monitor.getState().lastPingSeq).toBe(2);
    expect(monitor.getState().missedAcks).toBe(0);
  });

  it('дедлайн истёк без ack → missedAcks++; старый пинг не спасает новым тиком', () => {
    const { monitor } = createMonitor();
    monitor.start();

    vi.advanceTimersByTime(INTERVAL); // пинг seq=1
    vi.advanceTimersByTime(ACK_TIMEOUT); // дедлайн → missed=1
    expect(monitor.getState().missedAcks).toBe(1);
    expect(monitor.getState().lastAckAt).toBeNull();
  });

  it('stale-ack (старый seq) игнорируется — соединение не спасается', () => {
    const { monitor, pings, getKicked } = createMonitor();
    monitor.start();

    vi.advanceTimersByTime(INTERVAL); // t=15с: пинг seq=1
    vi.advanceTimersByTime(ACK_TIMEOUT); // t=20с: дедлайн 1 → missed=1
    vi.advanceTimersByTime(INTERVAL - ACK_TIMEOUT); // t=30с: тик → пинг seq=2 (+дедлайн 35с)
    monitor.onAck(1); // запоздавший ack seq=1 — игнор: ждём ack seq=2
    expect(monitor.getState().missedAcks).toBe(1); // не спасён

    vi.advanceTimersByTime(ACK_TIMEOUT); // t=35с: дедлайн 2 → missed=2 → кик
    expect(monitor.getState().missedAcks).toBe(2);
    expect(getKicked()).toBe(1);
    expect(pings).toHaveLength(2);
  });

  it('два пропущенных дедлайна подряд → onKicked, таймеры остановлены', () => {
    const { monitor, pings, getKicked } = createMonitor();
    monitor.start();

    vi.advanceTimersByTime(INTERVAL); // t=15с: пинг seq=1 без ack
    vi.advanceTimersByTime(ACK_TIMEOUT); // t=20с: дедлайн 1 → missed=1
    vi.advanceTimersByTime(INTERVAL - ACK_TIMEOUT); // t=30с: тик → пинг seq=2
    vi.advanceTimersByTime(ACK_TIMEOUT); // t=35с: дедлайн 2 → missed=2 → кик

    expect(getKicked()).toBe(1);
    expect(pings).toHaveLength(2); // после кика пингов нет
    expect(monitor.getState().missedAcks).toBe(MAX_MISSED);

    // Таймеры остановлены: движение времени не даёт новых пингов/дедлайнов/киков.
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

  it('stop() останавливает пинги и дедлайн ack; повторный stop() безопасен', () => {
    const { monitor, pings, getKicked } = createMonitor();
    monitor.start();
    vi.advanceTimersByTime(INTERVAL); // пинг seq=1

    monitor.stop();
    monitor.stop(); // повторный — без ошибок
    // Дедлайн тоже очищен: пропуск не засчитывается, кика нет.
    vi.advanceTimersByTime(ACK_TIMEOUT + INTERVAL * 3);
    expect(pings).toHaveLength(1);
    expect(getKicked()).toBe(0);
    expect(monitor.getState().missedAcks).toBe(0);
  });

  it('start() дважды не дублирует таймер', () => {
    const { monitor, pings } = createMonitor();
    monitor.start();
    monitor.start();
    vi.advanceTimersByTime(INTERVAL * 2);
    expect(pings).toHaveLength(2);
  });
});