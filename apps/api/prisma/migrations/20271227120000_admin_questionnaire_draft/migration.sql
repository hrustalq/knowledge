-- Working copy only. No publication or attempt references this table.
CREATE TABLE "admin_questionnaire_draft" (
    "id" INTEGER PRIMARY KEY CHECK ("id" = 1),
    "revision" UUID NOT NULL,
    "questions" JSONB NOT NULL,
    "updated_by" UUID NOT NULL,
    "updated_at" TIMESTAMPTZ NOT NULL
);
