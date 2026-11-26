/** The last published encounter by order, keeping catalog order for ties. */
export function lastFceBossByOrder<T extends { order?: number }>(bosses: readonly T[]): T | undefined {
  return bosses.reduce<T | undefined>(
    (last, boss) => !last || (boss.order ?? 0) >= (last.order ?? 0) ? boss : last,
    undefined,
  );
}
