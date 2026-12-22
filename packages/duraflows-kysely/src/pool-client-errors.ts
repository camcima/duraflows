/** The part of a `pg.Pool` that {@link handlePoolClientErrors} uses. */
export interface PoolClientEvents {
  on(
    event: 'connect',
    listener: (client: { on(event: 'error', listener: (error: Error) => void): unknown }) => void,
  ): unknown;
}

/**
 * Keeps a lost connection from ending the process. Call it once on the
 * `pg.Pool` you give to `PostgresDialect`, before the first query.
 *
 * `pg` emits an `error` event on a client whose connection drops. The pool
 * listens for it only while the client is idle, and Kysely does not expose the
 * client, so a connection lost during a transaction, while a command awaits an
 * HTTP call for instance, is an unhandled `error` event: Node.js exits. With a
 * listener attached, the transaction's next query rejects instead.
 *
 * `onError` receives each error, for logging. The `pg.Pool` still emits its
 * own `error` event for idle clients; keep your `pool.on('error', ...)` handler.
 */
export function handlePoolClientErrors(
  pool: PoolClientEvents,
  onError: (error: Error) => void = () => {},
): void {
  pool.on('connect', (client) => {
    client.on('error', onError);
  });
}
