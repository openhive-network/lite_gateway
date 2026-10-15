import pg from 'pg';

/** Thin wrapper over node-postgres: typed row arrays, one pool, explicit transactions. */
export type Queryable = {
  query<R extends pg.QueryResultRow>(text: string, params?: unknown[]): Promise<R[]>;
};

export type Db = Queryable & {
  withTransaction<T>(fn: (tx: Queryable) => Promise<T>): Promise<T>;
  end(): Promise<void>;
};

function queryable(client: pg.Pool | pg.PoolClient): Queryable {
  return {
    async query<R extends pg.QueryResultRow>(text: string, params: unknown[] = []): Promise<R[]> {
      const result = await client.query<R>(text, params);
      return result.rows;
    }
  };
}

export function createDb(connectionString: string): Db {
  const pool = new pg.Pool({ connectionString, max: 8, application_name: 'lite_gateway' });
  const base = queryable(pool);
  return {
    query: base.query,
    async withTransaction<T>(fn: (tx: Queryable) => Promise<T>): Promise<T> {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const result = await fn(queryable(client));
        await client.query('COMMIT');
        return result;
      } catch (error) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw error;
      } finally {
        client.release();
      }
    },
    end: () => pool.end()
  };
}
