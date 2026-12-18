/**
 * Транспорт Telegram (R1.2a): интерфейс + реальный (grammY) + mock для тестов/CI.
 * Без TELEGRAM_BOT_TOKEN модуль всегда использует MockTransport (no-op с записью).
 */
import { Bot } from 'grammy';

export interface TelegramTransport {
  send(chatId: string, text: string): Promise<{ messageId?: string }>;
}

export const TELEGRAM_TRANSPORT = 'TELEGRAM_TRANSPORT';

/** Записывает отправки в память — тесты/CI без сети. */
export class MockTelegramTransport implements TelegramTransport {
  readonly sent: Array<{ chatId: string; text: string }> = [];

  async send(chatId: string, text: string): Promise<{ messageId?: string }> {
    this.sent.push({ chatId, text });
    return {};
  }
}

/** Реальный транспорт: Bot API через grammY (sendMessage). */
export class RealTelegramTransport implements TelegramTransport {
  private bot: Bot | null = null;

  constructor(private readonly token: string) {}

  async send(chatId: string, text: string): Promise<{ messageId?: string }> {
    if (!this.bot) this.bot = new Bot(this.token);
    const message = await this.bot.api.sendMessage(chatId, text);
    return { messageId: String(message.message_id) };
  }
}

/** Выбор транспорта по env: mock форсит MockTransport; auto — токен решает. */
export function createTelegramTransport(token: string, mode: 'auto' | 'mock' | 'real' = 'auto'): TelegramTransport {
  if (mode === 'mock') return new MockTelegramTransport();
  if (mode === 'real') return new RealTelegramTransport(token);
  return token ? new RealTelegramTransport(token) : new MockTelegramTransport();
}
