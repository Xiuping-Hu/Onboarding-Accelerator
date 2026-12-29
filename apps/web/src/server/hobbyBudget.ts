import { Prisma } from '@/generated/prisma/client';
import { isHobbyProfile } from './deploymentProfile';
import type { PrismaDatabase } from './infrastructure/prisma/prismaTypes';

type Level = 'normal' | 'warning' | 'limited' | 'paused' | 'unavailable';
export type BudgetDecision = { allowed: boolean; state: Level };
type Counters = { daily_count: number; monthly_count: number };

function readLimit(name: string, maximum: number, fallback = maximum) {
  const value = process.env[name];
  if (value === undefined) return fallback;
  const parsed = Number(value);
  if (!/^(0|[1-9]\d*)$/.test(value) || parsed > maximum || parsed < (fallback === 0 ? 0 : 1)) {
    throw new Error('Invalid Hobby budget setting');
  }
  return parsed;
}

function level(percent: number): Level {
  if (percent >= 95) return 'paused';
  if (percent >= 85) return 'limited';
  if (percent >= 70) return 'warning';
  return 'normal';
}

// Count attempts before starting expensive work, including retries. This is a
// local application allowance, not a measurement of Vercel CPU time or spend.
export async function reserveHobbyAction(
  db: Pick<PrismaDatabase, '$queryRaw'> | undefined,
  kind: 'background' | 'interactive',
): Promise<BudgetDecision | null> {
  if (!isHobbyProfile()) return null;
  try {
    const daily = readLimit('HOBBY_DAILY_ACTIONS', 100);
    const monthly = readLimit('HOBBY_MONTHLY_ACTIONS', 1000);
    const reported = readLimit('HOBBY_USAGE_PERCENT', 100, 0);
    const threshold = kind === 'background' ? 85 : 95;
    if (reported >= threshold) return { allowed: false, state: level(reported) };
    if (!db) return { allowed: false, state: 'unavailable' };

    // The database clock and ON CONFLICT row lock keep replicas in agreement.
    // Never move the day backwards if a waiting statement crosses UTC midnight.
    const [row] = await db.$queryRaw<Counters[]>(Prisma.sql`
      INSERT INTO hobby_usage AS usage (usage_month, usage_day, daily_count, monthly_count)
      SELECT date_trunc('month', utc_now)::date, utc_now::date, 1, 1
      FROM (SELECT statement_timestamp() AT TIME ZONE 'UTC' AS utc_now) AS clock
      ON CONFLICT (usage_month) DO UPDATE SET
        usage_day = GREATEST(usage.usage_day, EXCLUDED.usage_day),
        daily_count = CASE WHEN usage.usage_day < EXCLUDED.usage_day THEN 1 ELSE usage.daily_count + 1 END,
        monthly_count = usage.monthly_count + 1
      WHERE usage.monthly_count < ${Math.ceil((monthly * threshold) / 100)}
        AND (usage.usage_day < EXCLUDED.usage_day OR usage.daily_count < ${Math.ceil((daily * threshold) / 100)})
      RETURNING daily_count, monthly_count
    `);
    if (!row) return { allowed: false, state: level(threshold) };
    const pressure = (offset: number) =>
      level(
        Math.max(
          reported,
          ((row.daily_count - offset) * 100) / daily,
          ((row.monthly_count - offset) * 100) / monthly,
        ),
      );
    const state = pressure(0);
    if (state !== 'normal' && (state !== pressure(1) || row.daily_count === 1)) {
      console.warn(JSON.stringify({ event: 'hobby_budget', state, ...row }));
    }
    return { allowed: true, state };
  } catch {
    // A missing migration or a disconnected database cannot open a bypass.
    return { allowed: false, state: 'unavailable' };
  }
}
