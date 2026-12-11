-- 0013: which draft an order came from (step 11, Durable Objects).
--
-- submit_draft saves the draft held in the user's UserState Durable Object
-- as an order here, then clears the draft. Those are two systems, so the
-- reply can be lost after Neon has committed (a dropped connection, the
-- Worker cut off). The draft is still there, and submitting it again must
-- not make a second order.
--
-- So each draft has an id (draft_id, a UUID made by the Durable Object),
-- the order records it, and a company can have only one order per draft.
-- submit_draft looks the draft_id up first and returns the order it
-- already made. Orders from create_order have no draft: draft_id is null,
-- and the unique index skips nulls.
--
-- No new grant: stockroom_app already inserts into orders (0005), and the
-- row-level security policy on orders (0006) covers the new column too.

alter table orders add column draft_id text
  check (draft_id is null or char_length(draft_id) between 1 and 64);

create unique index orders_org_draft_id on orders (org_id, draft_id) where draft_id is not null;
