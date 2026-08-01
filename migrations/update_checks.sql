-- Compteurs de mises à jour (cloche / sidebar)
-- Créé aussi automatiquement au runtime par lib/update-checks.js
-- mysql -u USER -p DATABASE < migrations/update_checks.sql

CREATE TABLE IF NOT EXISTS update_checks (
  kind ENUM('apt','docker','wordpress') NOT NULL PRIMARY KEY,
  count INT NOT NULL DEFAULT 0,
  payload JSON NULL,
  checked_at TIMESTAMP NULL,
  error VARCHAR(500) NULL,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
);
