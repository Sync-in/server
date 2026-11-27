-- Validate historical identifiers that could collide under the target collations before the first DDL statement.
BEGIN NOT ATOMIC
  IF EXISTS (
    SELECT 1
    FROM (
      SELECT CONVERT(`email` USING utf8mb4) COLLATE utf8mb4_uca1400_as_ci AS `identityValue`
      FROM `users`
      GROUP BY `identityValue`
      HAVING COUNT(*) > 1
    ) AS `duplicateEmails`
  ) THEN
    SIGNAL SQLSTATE '45000'
      SET MESSAGE_TEXT = 'Migration 0009: emails collide under the target collation';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM (
      SELECT CONVERT(`login` USING utf8mb4) COLLATE utf8mb4_uca1400_as_ci AS `identityValue`
      FROM `users`
      GROUP BY `identityValue`
      HAVING COUNT(*) > 1
    ) AS `duplicateLogins`
  ) THEN
    SIGNAL SQLSTATE '45000'
      SET MESSAGE_TEXT = 'Migration 0009: logins collide under the target collation';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM (
      SELECT CONVERT(`name` USING utf8mb4) COLLATE utf8mb4_uca1400_as_ci AS `identityValue`
      FROM `groups`
      GROUP BY `identityValue`
      HAVING COUNT(*) > 1
    ) AS `duplicateGroupNames`
  ) THEN
    SIGNAL SQLSTATE '45000'
      SET MESSAGE_TEXT = 'Migration 0009: group names collide under the target collation';
  END IF;
END;--> statement-breakpoint
ALTER TABLE `users`
  MODIFY COLUMN `email` varchar(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_uca1400_as_ci NOT NULL,
  MODIFY COLUMN `login` varchar(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_uca1400_as_ci NOT NULL,
  MODIFY COLUMN `externalId` varchar(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_nopad_bin,
  MODIFY COLUMN `firstName` varchar(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_uca1400_as_ci,
  MODIFY COLUMN `lastName` varchar(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_uca1400_as_ci;--> statement-breakpoint
ALTER TABLE `groups`
  MODIFY COLUMN `name` varchar(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_uca1400_as_ci NOT NULL,
  MODIFY COLUMN `description` varchar(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_uca1400_as_ci;--> statement-breakpoint
ALTER TABLE `links`
  MODIFY COLUMN `uuid` varchar(32) CHARACTER SET utf8mb4 COLLATE utf8mb4_nopad_bin NOT NULL,
  MODIFY COLUMN `name` varchar(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_uca1400_as_ci NOT NULL,
  MODIFY COLUMN `email` varchar(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_uca1400_as_ci;--> statement-breakpoint
-- Cache entries are disposable and may use keys produced with the previous identity rules.
TRUNCATE TABLE `cache`;
