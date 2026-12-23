CREATE INDEX IF NOT EXISTS `idx_order_rounds_status_date_closes` ON `order_rounds` (`status`,`order_date`,`closes_at`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `idx_order_rounds_order_date_id` ON `order_rounds` (`order_date`,`id`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `idx_orders_round_id_account` ON `orders` (`round_id`,`account`);
