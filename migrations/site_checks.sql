-- Monitoring sites Agence (auto-créé aussi au runtime par admin-api)
-- mysql -u USER -p DATABASE < migrations/site_checks.sql

CREATE TABLE IF NOT EXISTS site_checks (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  website_id INT NOT NULL,
  kind ENUM('site','backoffice') NOT NULL,
  checked_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  status_code INT NULL,
  response_ms INT UNSIGNED NULL,
  ok TINYINT(1) NOT NULL DEFAULT 0,
  error VARCHAR(500) NULL,
  INDEX idx_site_checks_lookup (website_id, kind, checked_at)
);

CREATE TABLE IF NOT EXISTS site_alert_state (
  website_id INT NOT NULL,
  kind ENUM('site','backoffice') NOT NULL,
  is_down TINYINT(1) NOT NULL DEFAULT 0,
  consecutive_fails INT NOT NULL DEFAULT 0,
  last_alert_at TIMESTAMP NULL,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (website_id, kind)
);

CREATE TABLE IF NOT EXISTS docker_alert_state (
  container_name VARCHAR(255) NOT NULL PRIMARY KEY,
  is_down TINYINT(1) NOT NULL DEFAULT 0,
  last_status VARCHAR(64) NULL,
  last_alert_at TIMESTAMP NULL,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS vps_alert_state (
  kind ENUM('cpu','ram','disk') NOT NULL PRIMARY KEY,
  is_alert TINYINT(1) NOT NULL DEFAULT 0,
  consecutive_high INT NOT NULL DEFAULT 0,
  `last_value` TINYINT UNSIGNED NULL,
  last_alert_at TIMESTAMP NULL,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
);
