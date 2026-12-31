/** Чистая агрегация рейтингов отзывов (без БД — для unit-тестов). */

export interface ReviewSummary {
  count: number;
  average: number; // 0..5, округление до 1 знака
  distribution: Record<1 | 2 | 3 | 4 | 5, number>;
}

export function summarizeReviews(ratings: readonly number[]): ReviewSummary {
  const distribution: Record<1 | 2 | 3 | 4 | 5, number> = { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 };
  let sum = 0;
  let count = 0;
  for (const raw of ratings) {
    const r = Math.round(raw);
    if (r < 1 || r > 5) continue;
    distribution[r as 1 | 2 | 3 | 4 | 5] += 1;
    sum += r;
    count += 1;
  }
  const average = count === 0 ? 0 : Math.round((sum / count) * 10) / 10;
  return { count, average, distribution };
}
