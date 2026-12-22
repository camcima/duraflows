import { describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { handlePoolClientErrors } from '../../src/index.js';

describe('handlePoolClientErrors', () => {
  it('handles errors of every client the pool connects', () => {
    const pool = new EventEmitter();
    handlePoolClientErrors(pool);
    const client = new EventEmitter();
    pool.emit('connect', client);

    expect(() => client.emit('error', new Error('connection lost'))).not.toThrow();
  });

  it('reports each error to onError', () => {
    const pool = new EventEmitter();
    const onError = vi.fn();
    handlePoolClientErrors(pool, onError);
    const client = new EventEmitter();
    pool.emit('connect', client);
    const error = new Error('connection lost');
    client.emit('error', error);

    expect(onError).toHaveBeenCalledExactlyOnceWith(error);
  });
});
