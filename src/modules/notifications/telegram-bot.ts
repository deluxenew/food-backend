/**
 * Telegram-бот (R1.1b длинная часть): long-polling grammY в worker-процессе.
 * /start <token> → TelegramService.consumeLinkToken → ответ пользователю.
 * В API-процессе бот НЕ запускается (только worker.ts при наличии токена).
 */
import { Bot } from 'grammy';
import type { TelegramService } from './telegram.service';

export function createTelegramBot(service: TelegramService, token: string): Bot {
  const bot = new Bot(token);

  bot.command('start', async (ctx) => {
    const linkToken = typeof ctx.match === 'string' ? ctx.match.trim() : '';
    const chatId = ctx.chat?.id;
    if (!linkToken || chatId === undefined) {
      await ctx.reply('Отправьте ссылку привязки из кабинета (кнопка «Привязать Telegram»).');
      return;
    }
    try {
      await service.consumeLinkToken(linkToken, String(chatId));
      await ctx.reply('Telegram привязан. Теперь сюда будут приходить уведомления о заказах.');
    } catch {
      await ctx.reply('Ссылка недействительна или истекла. Получите новую в кабинете.');
    }
  });

  bot.on('message:text', async (ctx) => {
    if (!ctx.message.text.startsWith('/start')) {
      await ctx.reply('Для привязки откройте ссылку из кабинета — бот сам подхватит её.');
    }
  });

  return bot;
}
