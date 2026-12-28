CREATE TABLE `accounts` (
    `id` int AUTO_INCREMENT NOT NULL,
    `balance` int NOT NULL,
    CONSTRAINT `accounts_id` PRIMARY KEY (`id`)
);
--> statement-breakpoint
INSERT INTO accounts (balance) VALUES (10), (20);
