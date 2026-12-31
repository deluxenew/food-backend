/** Нормализация ответа Photon (OpenStreetMap) в подсказку адреса. */

export interface GeoSuggestion {
  label: string;
  lat: number;
  lon: number;
}

interface PhotonFeature {
  geometry?: { coordinates?: [number, number] };
  properties?: {
    name?: string;
    street?: string;
    housenumber?: string;
    city?: string;
    town?: string;
    village?: string;
    country?: string;
  };
}

export function normalizePhotonFeature(feature: PhotonFeature): GeoSuggestion | null {
  const coords = feature.geometry?.coordinates;
  if (!coords || coords.length < 2) return null;
  const [lon, lat] = coords;
  if (typeof lat !== 'number' || typeof lon !== 'number') return null;

  const p = feature.properties ?? {};
  const streetLine = [p.street, p.housenumber].filter(Boolean).join(', ');
  const locality = p.city ?? p.town ?? p.village;
  const labelParts = [p.name && p.name !== streetLine ? p.name : null, streetLine, locality, p.country]
    .filter((part): part is string => Boolean(part && part.trim()));
  // Убираем дубликаты соседних частей.
  const label = [...new Set(labelParts)].join(', ');
  if (!label) return null;
  return { label, lat, lon };
}
