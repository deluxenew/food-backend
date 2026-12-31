import { Injectable, Logger } from '@nestjs/common';
import { normalizePhotonFeature, type GeoSuggestion } from './geo-normalize';

/**
 * Геоподсказки адреса для checkout. Источник — Photon (OpenStreetMap),
 * бесплатный без ключа (решение проекта по стеку). Внешний сбой/оффлайн
 * не роняет checkout: возвращаем пустой список, клиент даёт ввести адрес вручную.
 */
@Injectable()
export class GeoService {
  private readonly logger = new Logger(GeoService.name);
  private static readonly PHOTON = 'https://photon.komoot.io/api/';

  async autocomplete(query: string, limit = 5): Promise<GeoSuggestion[]> {
    const q = query.trim();
    if (q.length < 2) return [];
    const url = `${GeoService.PHOTON}?q=${encodeURIComponent(q)}&limit=${Math.min(10, Math.max(1, limit))}`;
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 4000);
      const res = await fetch(url, { signal: controller.signal });
      clearTimeout(timer);
      if (!res.ok) return [];
      const json = (await res.json()) as { features?: unknown[] };
      return (json.features ?? [])
        .map((f) => normalizePhotonFeature(f as Parameters<typeof normalizePhotonFeature>[0]))
        .filter((s): s is GeoSuggestion => s !== null);
    } catch (error) {
      this.logger.warn(`Photon autocomplete недоступен: ${error instanceof Error ? error.message : 'unknown'}`);
      return [];
    }
  }
}
