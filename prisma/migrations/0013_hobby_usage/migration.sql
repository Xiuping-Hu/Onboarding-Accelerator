-- Shared by all replicas. A new month creates one row without a reset job.
CREATE TABLE "hobby_usage" (
    "usage_month" DATE PRIMARY KEY,
    "usage_day" DATE NOT NULL,
    "daily_count" INTEGER NOT NULL CHECK ("daily_count" >= 0),
    "monthly_count" INTEGER NOT NULL CHECK ("monthly_count" >= 0)
);
