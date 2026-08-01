/**
 * Validation SQL lecture seule (MySQL / PostgreSQL).
 * Pas un parseur complet : filet de sécurité + user DB read-only.
 */

const DEFAULT_LIMIT = 500;
const MAX_LIMIT = 1000;

const ALLOWED_START =
   /^(SELECT|WITH|SHOW|DESCRIBE|DESC|EXPLAIN|TABLE)\b/i;

const FORBIDDEN =
   /\b(INSERT|UPDATE|DELETE|DROP|ALTER|CREATE|TRUNCATE|GRANT|REVOKE|REPLACE|LOAD|CALL|EXECUTE|EXEC|VACUUM|REINDEX|CLUSTER|ATTACH|DETACH|COPY|DO|HANDLER|LOCK|UNLOCK|MERGE|UPSERT|OPTIMIZE|ANALYZE|REPAIR|FLUSH|RESET|PURGE|INSTALL|UNINSTALL|SHUTDOWN|KILL)\b/i;

const FORBIDDEN_CLAUSES =
   /\b(FOR\s+UPDATE|FOR\s+SHARE|INTO\s+OUTFILE|INTO\s+DUMPFILE|INTO\s+[`'"]?\w)\b/i;

function stripComments(sql) {
   let s = String(sql || "");
   s = s.replace(/\/\*[\s\S]*?\*\//g, " ");
   s = s.replace(/--[^\n\r]*/g, " ");
   s = s.replace(/#[^\n\r]*/g, " ");
   return s.trim();
}

/**
 * @param {string} rawSql
 * @returns {{ ok: true, sql: string } | { ok: false, error: string }}
 */
function assertReadOnlySql(rawSql) {
   const stripped = stripComments(rawSql);
   if (!stripped) {
      return { ok: false, error: "Requête vide" };
   }
   if (stripped.length > 50_000) {
      return { ok: false, error: "Requête trop longue" };
   }

   // Une seule instruction (point-virgule final autorisé)
   const withoutTrailing = stripped.replace(/;+\s*$/, "");
   if (withoutTrailing.includes(";")) {
      return { ok: false, error: "Une seule instruction autorisée" };
   }

   if (!ALLOWED_START.test(withoutTrailing)) {
      return {
         ok: false,
         error: "Seules les requêtes de lecture sont autorisées (SELECT, SHOW, DESCRIBE, EXPLAIN, WITH…)",
      };
   }

   if (FORBIDDEN.test(withoutTrailing) || FORBIDDEN_CLAUSES.test(withoutTrailing)) {
      return { ok: false, error: "Mot-clé ou clause non autorisé (mode lecture seule)" };
   }

   return { ok: true, sql: withoutTrailing };
}

/**
 * Ajoute LIMIT si absent (SELECT / WITH / TABLE uniquement).
 * @param {string} sql
 * @param {'mysql'|'postgres'} engine
 * @param {number} [limit]
 */
function ensureLimit(sql, engine, limit = DEFAULT_LIMIT) {
   const capped = Math.min(Math.max(1, Number(limit) || DEFAULT_LIMIT), MAX_LIMIT);
   const upper = sql.toUpperCase();
   if (!/^(SELECT|WITH|TABLE)\b/.test(upper)) {
      return sql;
   }
   if (/\bLIMIT\s+\d+/i.test(sql)) {
      return sql;
   }
   return `${sql} LIMIT ${capped}`;
}

module.exports = {
   assertReadOnlySql,
   ensureLimit,
   DEFAULT_LIMIT,
   MAX_LIMIT,
};
