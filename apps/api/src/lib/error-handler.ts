import type { ErrorHandler } from 'hono';
import { HTTPException } from 'hono/http-exception';

import { conflictingColumn, isForeignKeyViolation, isUniqueViolation } from './db-errors';

// The last resort for anything a route didn't handle itself, answering in the same
// `{ error: string }` shape as every other failure so clients can show a real message. Routes still
// check for the conflicts they expect; this covers the ones they don't, and two requests racing
// past the same check.
export const handleAppError: ErrorHandler = (error, c) => {
  if (error instanceof HTTPException) {
    return error.res ? error.getResponse() : c.json({ error: error.message || 'Request failed' }, error.status);
  }
  if (isUniqueViolation(error)) {
    const column = conflictingColumn(error);
    return c.json({ error: column ? `That ${column} is already in use` : 'This already exists' }, 409);
  }
  if (isForeignKeyViolation(error)) {
    return c.req.method === 'DELETE'
      ? c.json({ error: 'Something else still depends on this' }, 409)
      : c.json({ error: 'This refers to something that does not exist' }, 400);
  }
  console.error(error);
  return c.json({ error: 'Something went wrong. Please try again.' }, 500);
};
