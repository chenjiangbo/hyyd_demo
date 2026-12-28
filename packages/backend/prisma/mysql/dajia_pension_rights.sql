-- 由远程 MySQL 管理员选中目标业务库后执行。
CREATE TABLE dajia_pension_rights (
  third_unique_id VARCHAR(128) NOT NULL,
  pcc_id VARCHAR(64) NOT NULL,
  package_code VARCHAR(64) NOT NULL,
  package_name VARCHAR(128) NULL,
  contract_calculation_items VARCHAR(255) NULL,
  status TINYINT UNSIGNED NOT NULL,
  service_start_time DATETIME NOT NULL,
  service_end_time DATETIME NOT NULL,
  id_card_type VARCHAR(16) NOT NULL,
  id_card_no VARCHAR(64) NOT NULL,
  customer_name VARCHAR(80) NULL,
  customer_phone VARCHAR(21) NULL,
  revision BIGINT UNSIGNED NOT NULL,
  created_at DATETIME(3) NOT NULL,
  updated_at DATETIME(3) NOT NULL,
  synced_at DATETIME(3) NOT NULL,
  PRIMARY KEY (third_unique_id),
  UNIQUE KEY uk_dajia_rights_pcc_id (pcc_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin
  COMMENT='大家养老权益报备远程同步表';

