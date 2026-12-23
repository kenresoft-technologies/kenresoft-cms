// D1 accepts at most 100 bound parameters in one statement, so a longer id list has to be split up.
// 90 leaves room for the statement's other values.
export const MAX_IDS_PER_STATEMENT = 90;

export function chunk<T>(items: T[], size = MAX_IDS_PER_STATEMENT): T[][] {
  const chunks: T[][] = [];
  for (let start = 0; start < items.length; start += size) chunks.push(items.slice(start, start + size));
  return chunks;
}
