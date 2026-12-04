/**
 * Pools SQL lecture seule (dashboard_readonly) — MySQL + PostgreSQL.
 */
const mysql = require("mysql2/promise");
const { Pool } = require("pg");
const {
   SQL_MYSQL_HOST,
   SQL_MYSQL_PORT,
   SQL_MYSQL_USER,
   SQL_MYSQL_PASSWORD,
   SQL_POSTGRES_HOST,
   SQL_POSTGRES_PORT,
   SQL_POSTGRES_USER,
   SQL_POSTGRES_PASSWORD,
} = require("../config");

const MYSQL_SYSTEM = new Set([
   "information_schema",
   "performance_schema",
   "mysql",
   "sys",
]);

const PG_SYSTEM = new Set(["template0", "template1"]);

let mysqlPool = null;
/** @type {Map<string, import('pg').Pool>} */
const pgPools = new Map();

function getMysqlPool() {
   if (!SQL_MYSQL_USER) {
      throw new Error("SQL_MYSQL_USER non configuré");
   }
   if (!mysqlPool) {
      mysqlPool = mysql.createPool({
         host: SQL_MYSQL_HOST,
         port: SQL_MYSQL_PORT,
         user: SQL_MYSQL_USER,
         password: SQL_MYSQL_PASSWORD || undefined,
         waitForConnections: true,
         connectionLimit: 5,
         queueLimit: 20,
         // Pas de database par défaut : on sélectionne à la requête
         multipleStatements: false,
         dateStrings: true,
         allowPublicKeyRetrieval: true,
      });
   }
   return mysqlPool;
}

function getPgPool(database) {
   if (!SQL_POSTGRES_USER) {
      throw new Error("SQL_POSTGRES_USER non configuré");
   }
   const db = database || "postgres";
   if (!pgPools.has(db)) {
      pgPools.set(
         db,
         new Pool({
            host: SQL_POSTGRES_HOST,
            port: SQL_POSTGRES_PORT,
            user: SQL_POSTGRES_USER,
            password: SQL_POSTGRES_PASSWORD || undefined,
            database: db,
            max: 5,
            idleTimeoutMillis: 30_000,
            connectionTimeoutMillis: 10_000,
            statement_timeout: 15_000,
         }),
      );
   }
   return pgPools.get(db);
}

async function listMysqlDatabases() {
   const pool = getMysqlPool();
   const [rows] = await pool.query(
      `SELECT SCHEMA_NAME AS name
       FROM information_schema.SCHEMATA
       ORDER BY SCHEMA_NAME`,
   );
   return rows
      .map((r) => r.name)
      .filter((name) => !MYSQL_SYSTEM.has(name));
}

async function listMysqlTables(database) {
   const pool = getMysqlPool();
   const [rows] = await pool.query(
      `SELECT TABLE_NAME AS name, TABLE_TYPE AS type, TABLE_ROWS AS approxRows
       FROM information_schema.TABLES
       WHERE TABLE_SCHEMA = ?
       ORDER BY TABLE_NAME`,
      [database],
   );
   return rows.map((r) => ({
      name: r.name,
      type: r.type,
      approxRows: r.approxRows,
   }));
}

async function queryMysql(database, sql) {
   const pool = getMysqlPool();
   const conn = await pool.getConnection();
   try {
      await conn.query(`USE \`${database.replace(/`/g, "")}\``);
      await conn.query("SET SESSION MAX_EXECUTION_TIME = 15000");
      const [rows, fields] = await conn.query({ sql, timeout: 15_000 });
      if (!Array.isArray(rows)) {
         return { columns: [], rows: [], rowCount: 0 };
      }
      const columns = (fields || []).map((f) => f.name);
      const data = rows.map((row) => {
         const obj = {};
         for (const col of columns) {
            const v = row[col];
            obj[col] =
               v === null || v === undefined
                  ? null
                  : Buffer.isBuffer(v)
                    ? `<binary ${v.length}b>`
                    : typeof v === "object"
                      ? JSON.stringify(v)
                      : v;
         }
         return obj;
      });
      return { columns, rows: data, rowCount: data.length };
   } finally {
      conn.release();
   }
}

async function listPostgresDatabases() {
   const pool = getPgPool("postgres");
   const { rows } = await pool.query(
      `SELECT datname AS name
       FROM pg_database
       WHERE datallowconn = true
       ORDER BY datname`,
   );
   return rows.map((r) => r.name).filter((name) => !PG_SYSTEM.has(name));
}

async function listPostgresTables(database) {
   const pool = getPgPool(database);
   const { rows } = await pool.query(
      `SELECT table_schema AS schema,
              table_name AS name,
              table_type AS type
       FROM information_schema.tables
       WHERE table_schema NOT IN ('pg_catalog', 'information_schema')
       ORDER BY table_schema, table_name`,
   );
   return rows.map((r) => ({
      schema: r.schema,
      name: r.name,
      type: r.type,
   }));
}

async function queryPostgres(database, sql) {
   const pool = getPgPool(database);
   const result = await pool.query(sql);
   const columns = (result.fields || []).map((f) => f.name);
   const data = (result.rows || []).map((row) => {
      const obj = {};
      for (const col of columns) {
         const v = row[col];
         obj[col] =
            v === null || v === undefined
               ? null
               : typeof v === "object"
                 ? JSON.stringify(v)
                 : v;
      }
      return obj;
   });
   return { columns, rows: data, rowCount: data.length };
}

module.exports = {
   listMysqlDatabases,
   listMysqlTables,
   queryMysql,
   listPostgresDatabases,
   listPostgresTables,
   queryPostgres,
};
