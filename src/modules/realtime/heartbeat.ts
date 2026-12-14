/**
 * Heartbeat-монитор одного realtime-соединения (P3).
 *
 * Протокол: сервер каждые intervalMs шлёт hb:ping { seq, t }; клиент обязан
 * ответить hb:ack { seq } с тем же seq. Свойства:
 *  - seq монотонен в рамках соединения (1, 2, 3, ...) — ack со старым seq
 *    (запоздавший ответ на прошлый пинг) игнорируется: пропуск считается;
 *  - каждый пинг имеет свой «счётчик ожидания»: пинг отправлен, ack не пришёл
 *    до следующего тика → missedAcks++;
 *  - missedAcks >= maxMissedAcks подряд → onKicked (принудительное отключение);
 *  - ack с текущим seq обнуляет missedAcks и фиксирует lastAckAt.
 *
 * Класс не зависит от socket.io (колбэки emitPing/onKicked/onStateChange) —
 * юнит-тесты гоняют его на fake timers.
 */

/** Наблюдаемое состояние heartbeat (для реестра соединений). */
export interface HeartbeatState {
  /** Номер последнего отправленного пинга (0 — пингов ещё не было). */
  lastPingSeq: number;
  /** Подряд пропущенных пингов (без ack) до текущего момента. */
  missedAcks: number;
  lastPingAt: Date | null;
  lastAckAt: Date | null;
}

export interface HeartbeatMonitorOptions {
  intervalMs: number;
  maxMissedAcks: number;
}

export interface HeartbeatCallbacks {
  /** Отправить пинг клиенту (payload { seq, t }). */
  emitPing: (payload: { seq: number; t: number }) => void;
  /** Лимит пропусков исчерпан — сервер отключает соединение. */
  onKicked: () => void;
  /** Состояние изменилось (пинг/ack) — обновить реестр. */
  onStateChange: (state: HeartbeatState) => void;
}

export class HeartbeatMonitor {
  private seq = 0;
  private missedAcks = 0;
  private lastPingAt: Date | null = null;
  private lastAckAt: Date | null = null;
  /** Пинг отправлен и ждёт ack (до следующего тика). */
  private awaitingAck = false;
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(
    private readonly options: HeartbeatMonitorOptions,
    private readonly callbacks: HeartbeatCallbacks,
  ) {}

  /** Запустить периодический пинг. Повторный start() игнорируется. */
  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => this.tick(), this.options.intervalMs);
  }

  /** Остановить таймер (disconnect соединения). Повторный stop() безопасен. */
  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  /**
   * Обработать hb:ack. Засчитывается только ack с seq ПОСЛЕДНЕГО пинга:
   * запоздавший ack старого пинга игнорируется (пропуск текущего не лечится).
   */
  onAck(seq: unknown): void {
    if (typeof seq !== 'number' || seq !== this.seq || !this.awaitingAck) return;
    this.awaitingAck = false;
    this.missedAcks = 0;
    this.lastAckAt = new Date();
    this.callbacks.onStateChange(this.getState());
  }

  getState(): HeartbeatState {
    return {
      lastPingSeq: this.seq,
      missedAcks: this.missedAcks,
      lastPingAt: this.lastPingAt,
      lastAckAt: this.lastAckAt,
    };
  }

  /** Тик интервала: проверить пропуск прошлого пинга, затем отправить новый. */
  private tick(): void {
    if (this.awaitingAck) {
      // Аck на прошлый пинг не пришёл — один пропуск подряд.
      this.missedAcks += 1;
      if (this.missedAcks >= this.options.maxMissedAcks) {
        this.stop();
        this.callbacks.onStateChange(this.getState());
        this.callbacks.onKicked();
        return;
      }
    }
    this.awaitingAck = true;
    this.seq += 1;
    this.lastPingAt = new Date();
    this.callbacks.emitPing({ seq: this.seq, t: this.lastPingAt.getTime() });
    this.callbacks.onStateChange(this.getState());
  }
}