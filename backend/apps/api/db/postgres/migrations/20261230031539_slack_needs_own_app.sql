-- migrate:up
-- CI Portal does not broker Slack sign-in, so a connect routed through it fails. With local_only,
-- Memory marks Slack as needing the person's own Slack app and shows the setup steps instead.
UPDATE ci.providers SET local_only = true WHERE id = '019e3c66-b5d2-7f03-c9e5-1a4f6b9d0c08'; -- Slack

-- migrate:down
UPDATE ci.providers SET local_only = false WHERE id = '019e3c66-b5d2-7f03-c9e5-1a4f6b9d0c08';
