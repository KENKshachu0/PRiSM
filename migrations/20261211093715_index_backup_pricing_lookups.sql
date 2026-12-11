-- Resolve pinned session pricing from staged backup rows by key.
CREATE INDEX IF NOT EXISTS shop_data_rows_pricing_binding
  ON shop_data_rows(job_id, json_extract(payload_json, '$.session_id'))
  WHERE table_name = 'session_pricing_releases';

CREATE INDEX IF NOT EXISTS shop_data_rows_pricing_release
  ON shop_data_rows(job_id, json_extract(payload_json, '$.id'))
  WHERE table_name = 'pricing_releases';

CREATE INDEX IF NOT EXISTS shop_data_rows_pricing_version
  ON shop_data_rows(job_id, json_extract(payload_json, '$.version_id'))
  WHERE table_name = 'pricing_config_versions';
