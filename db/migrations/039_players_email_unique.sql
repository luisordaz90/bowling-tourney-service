-- Migration 039: players.email is unique (KAN-15)
--
-- createPlayer already maps a players_email_key violation to 409 EMAIL_TAKEN, but the
-- constraint never existed, so duplicate emails were silently accepted. NULL emails are
-- still allowed (UNIQUE permits multiple NULLs); the API requires an email on create.

ALTER TABLE players ADD CONSTRAINT players_email_key UNIQUE (email);
