-- Step 16: Better Auth's rate-limit table, so its limiter can count requests
-- to the sign-in, sign-up and OAuth endpoints across every Worker instance
-- (its default, memory, is per instance, so on Workers it limits nothing).
-- The shape Better Auth expects for its rateLimit model: one row per client
-- IP and path, with the count in the current window.
create table "rateLimit" ("id" text not null primary key, "key" text not null unique, "count" integer not null, "lastRequest" bigint not null);
