// Somebody who has signed in, for a test that seals its own cookies. A cookie
// alone opens nothing for a person the list has never seen: signing in is what
// puts them on it, so a test does that first, once for each person and database.

import { openDatabase } from '../../scripts/database.mjs';
import { peopleStore } from '../../scripts/people-store.mjs';

const seen = new Set();

/** Sign `user` in at `databaseUrl`, as the server does when Entra hands them back. Only the first time asked. */
export async function comeIn(databaseUrl, user) {
  const key = `${databaseUrl} ${user.source} ${user.subject}`;
  if (seen.has(key)) return;
  seen.add(key);
  const pool = openDatabase(databaseUrl);
  try {
    await peopleStore(pool).signIn({
      source: user.source, subject: user.subject, name: user.name, emails: [user.email, user.username].filter(Boolean),
    });
  } finally {
    await pool.end();
  }
}

/** Somebody taken off the list signs in again, rather than going on with the cookie they had. */
export function comeBack(databaseUrl, user) {
  seen.delete(`${databaseUrl} ${user.source} ${user.subject}`);
  return comeIn(databaseUrl, user);
}
