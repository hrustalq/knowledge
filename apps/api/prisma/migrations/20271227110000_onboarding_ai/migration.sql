BEGIN;

-- Independent of workspace providers on both new and upgraded installations.
CREATE TABLE "onboarding_ai" (
    "id" INTEGER PRIMARY KEY CHECK (id = 1),
    "revision" INTEGER NOT NULL DEFAULT 1,
    "enabled" BOOLEAN NOT NULL DEFAULT false,
    "base_url" TEXT NOT NULL DEFAULT '',
    "model" TEXT NOT NULL DEFAULT '',
    "api_key_cipher" TEXT,
    "monthly_cents" INTEGER NOT NULL DEFAULT 0,
    "request_cents" INTEGER NOT NULL DEFAULT 0,
    "per_minute" INTEGER NOT NULL DEFAULT 0,
    "budget_month" TIMESTAMPTZ,
    "reserved_cents" INTEGER NOT NULL DEFAULT 0 CHECK (reserved_cents >= 0),
    CHECK (NOT enabled OR (base_url <> '' AND model <> '' AND api_key_cipher IS NOT NULL
        AND monthly_cents >= request_cents AND request_cents > 0 AND per_minute > 0))
);
INSERT INTO "onboarding_ai" (id) VALUES (1);

-- No identity, prompt, response or link back to a review in the spend ledger.
CREATE TABLE "onboarding_ai_reservations" (
    "id" UUID PRIMARY KEY,
    "reserved_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "cents" INTEGER NOT NULL CHECK (cents > 0)
);
CREATE INDEX "onboarding_ai_reservations_reserved_at_idx" ON "onboarding_ai_reservations" ("reserved_at");

-- One outstanding review per attempt. The random nonce only goes to the reviewer.
CREATE TABLE "onboarding_ai_reviews" (
    "attempt_id" UUID PRIMARY KEY REFERENCES "questionnaire_attempts"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    "digest" TEXT NOT NULL,
    "expires_at" TIMESTAMPTZ NOT NULL
);
COMMIT;
