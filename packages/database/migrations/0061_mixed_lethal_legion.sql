ALTER TABLE `webhook_deliveries` ADD `retried_at` integer;--> statement-breakpoint
CREATE INDEX `webhook_deliveries_retry_idx` ON `webhook_deliveries` (`success`,`retried_at`);--> statement-breakpoint
-- Failed deliveries recorded before this column existed were retried on every run, so a deployment
-- can hold a large backlog. Mark them all handled: they stay in the log but are never resent.
UPDATE `webhook_deliveries` SET `retried_at` = unixepoch() WHERE `success` = 0;
