import mariadb from 'mariadb';

export function createPool(db) {
  return mariadb.createPool({
    host: db.host,
    port: db.port,
    user: db.user,
    password: db.password,
    database: db.database,
    connectionLimit: db.poolSize,
    minimumIdle: Math.min(2, db.poolSize),
    idleTimeout: 300,
    acquireTimeout: 10_000,
    connectTimeout: 10_000,
    // DATETIME comes back as the stored wall-clock string; amounts as exact strings ('1.00').
    dateStrings: true,
    decimalAsNumber: false,
    bigIntAsNumber: true,
    insertIdAsNumber: true,
    initSql: [
      `SET time_zone = '${db.timezone}'`, // validated as ±HH:MM in config.js
      "SET sql_mode = 'STRICT_TRANS_TABLES,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION'",
      // server default is 120s; keep pooled connections alive so the first insert after a quiet period is fast
      'SET SESSION wait_timeout = 28800',
      // no gap locks: concurrent payment requests, the matcher and the expiry job do not block or deadlock
      // each other on index ranges (needs binlog_format MIXED/ROW, the default, or binary logging off)
      'SET SESSION TRANSACTION ISOLATION LEVEL READ COMMITTED',
      // fail fast instead of holding an API request for 50 s; such errors are retried by the caller
      'SET SESSION innodb_lock_wait_timeout = 10',
      // a table another session holds (an open transaction in a SQL client, a dump): a startup migration gives up
      // and retries instead of waiting for MariaDB's default of a day
      ...(Number.isInteger(db.lockWaitSec) && db.lockWaitSec > 0 ? [`SET SESSION lock_wait_timeout = ${db.lockWaitSec}`] : []),
    ],
  });
}
