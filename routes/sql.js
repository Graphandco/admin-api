/**
 * Navigateur SQL lecture seule (MySQL + PostgreSQL)
 */
const express = require("express");
const { assertReadOnlySql, ensureLimit } = require("../lib/sql-guard");
const {
   listMysqlDatabases,
   listMysqlTables,
   queryMysql,
   listPostgresDatabases,
   listPostgresTables,
   queryPostgres,
} = require("../lib/sql-browser");

const router = express.Router();

function engineOr400(req, res) {
   const engine = String(req.query.engine || req.body?.engine || "")
      .toLowerCase()
      .trim();
   if (engine !== "mysql" && engine !== "postgres") {
      res.status(400).json({
         success: false,
         error: 'Paramètre engine requis : "mysql" ou "postgres"',
      });
      return null;
   }
   return engine;
}

/** GET /api/sql/engines */
router.get("/engines", (_req, res) => {
   res.json({
      success: true,
      engines: [
         { id: "mysql", label: "MySQL" },
         { id: "postgres", label: "PostgreSQL" },
      ],
      mode: "read-only",
   });
});

/** GET /api/sql/databases?engine=mysql|postgres */
router.get("/databases", async (req, res) => {
   const engine = engineOr400(req, res);
   if (!engine) return;
   try {
      const databases =
         engine === "mysql"
            ? await listMysqlDatabases()
            : await listPostgresDatabases();
      res.json({ success: true, engine, databases });
   } catch (err) {
      console.error("sql/databases:", err.message);
      res.status(500).json({ success: false, error: err.message });
   }
});

/** GET /api/sql/tables?engine=&database= */
router.get("/tables", async (req, res) => {
   const engine = engineOr400(req, res);
   if (!engine) return;
   const database = String(req.query.database || "").trim();
   if (!database) {
      return res
         .status(400)
         .json({ success: false, error: "Paramètre database requis" });
   }
   try {
      const tables =
         engine === "mysql"
            ? await listMysqlTables(database)
            : await listPostgresTables(database);
      res.json({ success: true, engine, database, tables });
   } catch (err) {
      console.error("sql/tables:", err.message);
      res.status(500).json({ success: false, error: err.message });
   }
});

/** POST /api/sql/query  { engine, database, sql, limit? } */
router.post("/query", async (req, res) => {
   const engine = engineOr400(req, res);
   if (!engine) return;
   const database = String(req.body?.database || "").trim();
   const rawSql = String(req.body?.sql || "");
   const limit = req.body?.limit;

   if (!database) {
      return res
         .status(400)
         .json({ success: false, error: "Champ database requis" });
   }

   const guard = assertReadOnlySql(rawSql);
   if (!guard.ok) {
      return res.status(400).json({ success: false, error: guard.error });
   }

   const sql = ensureLimit(guard.sql, engine, limit);
   const started = Date.now();

   try {
      const result =
         engine === "mysql"
            ? await queryMysql(database, sql)
            : await queryPostgres(database, sql);
      res.json({
         success: true,
         engine,
         database,
         sql,
         columns: result.columns,
         rows: result.rows,
         rowCount: result.rowCount,
         durationMs: Date.now() - started,
         mode: "read-only",
      });
   } catch (err) {
      console.error("sql/query:", err.message);
      res.status(400).json({
         success: false,
         error: err.message,
         durationMs: Date.now() - started,
      });
   }
});

module.exports = router;
