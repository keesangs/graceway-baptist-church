CREATE TABLE `discord_channel_preferences` (
	`id` int NOT NULL,
	`channels` json NOT NULL,
	`updatedAtMs` bigint NOT NULL,
	CONSTRAINT `discord_channel_preferences_id` PRIMARY KEY(`id`)
);
