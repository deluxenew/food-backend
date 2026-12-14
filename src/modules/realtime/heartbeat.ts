/**
 * Heartbeat-монитор одного realtime-соединения (P3 + L1: per-ping дедлайн ack).
 *
 * Протокол: сервер каждые intervalMs шлёт hb:ping { seq, t }; клиент обязан
 * ответить hb:ack { seq } с тем же seq. Свойства:
 *  - seq монотонен в рамках соединения (1, 2, 3, ...) — ack со старым seq
 *    (запоздавший ответ на прошлый пинг) игнорируется;
 *  - после каждого пинга ставится таймер дедлайна ackTimeoutMs: ack не пришёл
 *    за дедлайн → missedAcks++; ack с текущим seq в пределах дедлайна →
 *    таймер сбрасывается, missedAcks = 0;
 *  - missedAcks >= maxMissedAcks → onKicked (принудительное отключение);
 *  - тик НЕ считает пропуски (только отправляет следующий пинг и новый
 *    дедлайн) — счёт идёт исключительно по дедлайнам, двойного счёта нет.
 *
 * Детект мёртвого клиента: t_kick ≈ intervalMs × maxMissedAcks + ackTimeoutMs
 * (при 15 с / 2 пропуска / 5 с ≈ 35 с от подключения: пинги на 15 и 30 с,
 * дедлайны на 20 и 35 с). «~20 с» — момент ПЕРВОГО пропуска (первый пинг +
 * дедлайн), а не кика. Первый пинг — не в момент подключения, а через
 * intervalMs (setInterval).
 *
 * Класс не зависит от socket.io (колбэки emitPing/onKicked/onStateChange) —
 * юнит-тесты гоняют его на fake timers.
 */

/** Наблюдаемое состояние heartbeat (для реестра соединений). */
export interface HeartbeatState {
  /** Номер последнего отправленного пинга (0 — пингов ещё не было). */
  lastPingSeq: number;
  /** Подряд пропущенных пингов (дедлайн истёк без ack) до текущего момента. */
  missedAcks: number;
  lastPingAt: Date | null;
  lastAckAt: Date | null;
}

export interface HeartbeatMonitorOptions {
  intervalMs: number;
  /** Дедлайн ответа на пинг: нет ack за это время → пропуск (L1). */
  ackTimeoutMs: number;
  maxMissedAcks: number;
}

export interface HeartbeatCallbacks {
  /** Отправить пинг клиенту (payload { seq, t }). */
  emitPing: (payload: { seq: number; t: number }) => void;
  /** Лимит пропусков исчерпан — сервер отключает соединение. */
  onKicked: () => void;
  /** Состояние изменилось (пинг/ack/пропуск) — обновить реестр. */
  onStateChange: (state: HeartbeatState) => void;
}

export class HeartbeatMonitor {
  private seq = 0;
  private missedAcks = 0;
  private lastPingAt: Date | null = null;
  private lastAckAt: Date | null = null;
  /** Пинг отправлен и ждёт ack (до дедлайна). */
  private awaitingAck = false;
  private timer: ReturnType<typeof setInterval> | null = null;
  /** Таймер дедлайна ack текущего пинга. */
  private ackTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private readonly options: HeartbeatMonitorOptions,
    private readonly callbacks: HeartbeatCallbacks,
  ) {}

  /** Запустить периодический пинг. Повторный start() игнорируется. */
  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => this.tick(), this.options.intervalMs);
  }

  /** Остановить таймеры (disconnect соединения). Повторный stop() безопасен. */
  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.clearAckTimer();
  }

  /**
   * Обработать hb:ack. Засчитывается только ack с seq ПОСЛЕДНЕГО пинга:
   * запоздавший ack старого пинга игнорируется (дедлайн текущего не лечится).
   * Ack в пределах дедлайна сбрасывает таймер и обнуляет счётчик пропусков.
   */
  onAck(seq: unknown): void {
    if (typeof seq !== 'number' || seq !== this.seq || !this.awaitingAck) return;
    this.awaitingAck = false;
    this.clearAckTimer();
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

  /** Тик интервала: отправить следующий пинг и поставить дедлайн ack. */
  private tick(): void {
    // Дедлайн прошлого пинга (если ещё жив) заменяется новым: пропуски
    // считает ТОЛЬКО дедлайн, тик их не суммирует — иначе двойной счёт.
    this.clearAckTimer();
    this.awaitingAck = true;
    this.seq += 1;
    this.lastPingAt = new Date();
    this.callbacks.emitPing({ seq: this.seq, t: this.lastPingAt.getTime() });
    this.callbacks.onStateChange(this.getState());
    this.ackTimer = setTimeout(() => this.onAckDeadline(), this.options.ackTimeoutMs);
  }

  /** Дедлайн пинга истёк без ack: пропуск; лимит подряд → кик. */
  private onAckDeadline(): void {
    this.ackTimer = null;
    if (!this.awaitingAck) return; // ack пришёл в срок — нечего считать
    this.awaitingAck = false;
    this.missedAcks += 1;
    if (this.missedAcks >= this.options.maxMissedAcks) {
      this.stop();
      this.callbacks.onStateChange(this.getState());
      this.callbacks.onKicked();
      return;
    }
    this.callbacks.onStateChange(this.getState());
  }

  private clearAckTimer(): void {
    if (this.ackTimer) {
      clearTimeout(this.ackTimer);
      this.ackTimer = null;
    }
  }
}