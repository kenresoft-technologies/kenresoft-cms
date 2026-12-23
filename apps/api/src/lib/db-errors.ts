// D1 reports a failed constraint only as text, and drizzle wraps that error as `cause` of its own
// "Failed query" one, so both levels have to be read.
function errorText(error: unknown): string {
  let text = '';
  for (let current = error, depth = 0; current instanceof Error && depth < 5; depth++) {
    text += ` ${current.message}`;
    current = current.cause;
  }
  return text;
}

const UNIQUE_VIOLATION = /UNIQUE constraint failed(?:: ([\w., ]+))?/i;

export function isUniqueViolation(error: unknown): boolean {
  return UNIQUE_VIOLATION.test(errorText(error));
}

// The value a person can change to resolve the conflict: "content_types.slug" -> "slug". Null for
// a constraint on internal columns, whose names would mean nothing to the caller.
export function conflictingColumn(error: unknown): string | null {
  const columns = UNIQUE_VIOLATION.exec(errorText(error))?.[1]?.split(',').map((column) => column.trim().split('.').at(-1)!.split(/[\s:]/)[0]!);
  const known = ['slug', 'name', 'key', 'sku', 'route', 'route_pattern', 'email'];
  return columns?.filter((column) => known.includes(column)).at(-1)?.replaceAll('_', ' ') ?? null;
}

export function isForeignKeyViolation(error: unknown): boolean {
  return /FOREIGN KEY constraint failed/i.test(errorText(error));
}
