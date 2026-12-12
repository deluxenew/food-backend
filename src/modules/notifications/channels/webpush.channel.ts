import webpush from 'web-push';
import { Injectable } from '@nestjs/common';
import { configuration } from '../../../config/configuration';
import { db } from '../../../database/connection';
import { pushSubscriptions } from '../../../database/schema/public/push-subscriptions';
import { and, eq } from 'drizzle-orm';

export interface PushPayload {
  title: string;
  body: string;
  url?: string;
}

let vapidConfigured = false;

function ensureVapid(): boolean {
  const cfg = configuration();
  if (!cfg.VAPID_PUBLIC_KEY || !cfg.VAPID_PRIVATE_KEY) return false;
  if (!vapidConfigured) {
    webpush.setVapidDetails(cfg.VAPID_SUBJECT, cfg.VAPID_PUBLIC_KEY, cfg.VAPID_PRIVATE_KEY);
    vapidConfigured = true;
  }
  return true;
}

/** Канал Web Push: рассылка по подпискам, мёртвые подписки удаляются. */
@Injectable()
export class WebPushChannel {
  readonly name = 'PUSH';

  async send(tenantId: string, payload: PushPayload, customerId: string | null, userId: string | null): Promise<{ sent: number; failed: number }> {
    if (!ensureVapid()) return { sent: 0, failed: 0 };

    const conditions = customerId
      ? and(eq(pushSubscriptions.tenantId, tenantId), eq(pushSubscriptions.customerId, customerId))
      : and(eq(pushSubscriptions.tenantId, tenantId), eq(pushSubscriptions.userId, userId ?? ''));
    const tenantSubs = await db.select().from(pushSubscriptions).where(conditions);

    let sent = 0;
    let failed = 0;
    for (const sub of tenantSubs) {
      try {
        await webpush.sendNotification(
          { endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } },
          JSON.stringify(payload),
        );
        sent += 1;
      } catch (err) {
        // 404/410 — подписка истекла: удаляем, чтобы не слать в пустоту.
        const statusCode = (err as { statusCode?: number }).statusCode;
        if (statusCode === 404 || statusCode === 410) {
          await db.delete(pushSubscriptions).where(eq(pushSubscriptions.id, sub.id));
        }
        failed += 1;
      }
    }
    return { sent, failed };
  }
}