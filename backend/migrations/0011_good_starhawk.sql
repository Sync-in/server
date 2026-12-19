BEGIN NOT ATOMIC
  IF EXISTS (
    SELECT 1
    FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'files_recents'
      AND COLUMN_NAME = 'id'
      AND IS_NULLABLE = 'YES'
  ) THEN
    DELETE FROM `files_recents` WHERE `id` IS NULL;
    ALTER TABLE `files_recents` MODIFY COLUMN `id` bigint NOT NULL;
  END IF;
END;
--> statement-breakpoint
BEGIN NOT ATOMIC
  DECLARE migration_done BOOLEAN DEFAULT FALSE;
  DECLARE content_table_name VARCHAR(64);
  DECLARE has_inode_primary_key BOOLEAN;
  DECLARE content_tables CURSOR FOR
    SELECT tables_info.TABLE_NAME,
           EXISTS (
             SELECT 1
             FROM information_schema.STATISTICS AS primary_index
             WHERE primary_index.TABLE_SCHEMA = tables_info.TABLE_SCHEMA
               AND primary_index.TABLE_NAME = tables_info.TABLE_NAME
               AND primary_index.INDEX_NAME = 'PRIMARY'
             GROUP BY primary_index.INDEX_NAME
             HAVING COUNT(*) = 1 AND MIN(primary_index.COLUMN_NAME) = 'id'
           )
    FROM information_schema.TABLES AS tables_info
    WHERE tables_info.TABLE_SCHEMA = DATABASE()
      AND tables_info.TABLE_TYPE = 'BASE TABLE'
      AND BINARY tables_info.TABLE_NAME REGEXP '^files_content_(user|space|share)_[0-9]+$'
    ORDER BY tables_info.TABLE_NAME;
  DECLARE CONTINUE HANDLER FOR NOT FOUND SET migration_done = TRUE;

  OPEN content_tables;
  migrate_content_tables: LOOP
    FETCH content_tables INTO content_table_name, has_inode_primary_key;
    IF migration_done THEN
      LEAVE migrate_content_tables;
    END IF;

    EXECUTE IMMEDIATE CONCAT(
      'ALTER TABLE `', REPLACE(DATABASE(), '`', '``'), '`.`',
      REPLACE(content_table_name, '`', '``'),
      '` ADD COLUMN IF NOT EXISTS `dev` bigint unsigned DEFAULT NULL AFTER `id`,',
      ' ADD UNIQUE KEY IF NOT EXISTS `id_dev_unique` (`id`, `dev`)',
      IF(has_inode_primary_key, ', DROP PRIMARY KEY, ALGORITHM=COPY', '')
    );
  END LOOP;
  CLOSE content_tables;
END;
--> statement-breakpoint
TRUNCATE TABLE `cache`;
