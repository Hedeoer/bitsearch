import type { BackupSchedulePreset } from "../../shared/contracts.js";

export interface ParsedCronField {
  values: Set<number>;
  wildcard: boolean;
}

export interface ParsedCronExpression {
  expression: string;
  minute: ParsedCronField;
  hour: ParsedCronField;
  dayOfMonth: ParsedCronField;
  month: ParsedCronField;
  dayOfWeek: ParsedCronField;
}

export const SCHEDULE_PRESET_CRONS: Record<Exclude<BackupSchedulePreset, "custom">, string> = {
  every_6h: "0 */6 * * *",
  every_12h: "0 */12 * * *",
  daily_0300: "0 3 * * *",
};

export function inferSchedulePreset(cronExpression: string): BackupSchedulePreset {
  const normalized = cronExpression.trim().replace(/\s+/g, " ");
  for (const [preset, expr] of Object.entries(SCHEDULE_PRESET_CRONS) as Array<
    [Exclude<BackupSchedulePreset, "custom">, string]
  >) {
    if (expr === normalized) {
      return preset;
    }
  }
  return "custom";
}

export function resolveCronExpression(
  preset: BackupSchedulePreset,
  customExpression?: string,
): string {
  if (preset !== "custom") {
    return SCHEDULE_PRESET_CRONS[preset];
  }
  return (customExpression ?? "").trim().replace(/\s+/g, " ");
}

function parseInteger(token: string): number {
  if (!/^\d+$/.test(token)) {
    throw new Error(`Invalid cron integer: ${token}`);
  }
  return Number.parseInt(token, 10);
}

function parseField(
  raw: string,
  min: number,
  max: number,
  normalizeValue?: (value: number) => number,
): ParsedCronField {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error("Empty cron field");
  }

  const wildcard = trimmed === "*";
  const values = new Set<number>();
  const addValue = (val: number) => {
    if (val < min || val > max) {
      throw new Error(`Cron value out of range [${min}, ${max}]: ${val}`);
    }
    values.add(normalizeValue ? normalizeValue(val) : val);
  };

  for (const part of trimmed.split(",")) {
    const piece = part.trim();
    if (!piece) {
      throw new Error(`Empty list element in cron field: ${raw}`);
    }

    const stepParts = piece.split("/");
    if (stepParts.length > 2) {
      throw new Error(`Invalid step syntax in cron field: ${piece}`);
    }
    const base = stepParts[0];
    const step = stepParts.length === 2 ? parseInteger(stepParts[1]) : 1;
    if (step < 1) {
      throw new Error(`Cron step must be >= 1: ${piece}`);
    }

    let rangeStart: number;
    let rangeEnd: number;
    if (base === "*") {
      rangeStart = min;
      rangeEnd = max;
    } else if (base.includes("-")) {
      const bounds = base.split("-");
      if (bounds.length !== 2) {
        throw new Error(`Invalid range syntax in cron field: ${piece}`);
      }
      rangeStart = parseInteger(bounds[0]);
      rangeEnd = parseInteger(bounds[1]);
      if (rangeStart > rangeEnd) {
        throw new Error(`Cron range start exceeds end: ${piece}`);
      }
    } else {
      const single = parseInteger(base);
      if (stepParts.length === 2) {
        rangeStart = single;
        rangeEnd = max;
      } else {
        addValue(single);
        continue;
      }
    }

    if (rangeStart < min || rangeEnd > max) {
      throw new Error(`Cron range out of bounds [${min}, ${max}]: ${piece}`);
    }
    for (let current = rangeStart; current <= rangeEnd; current += step) {
      addValue(current);
    }
  }

  if (values.size === 0) {
    throw new Error(`Cron field matched no values: ${raw}`);
  }

  return { values, wildcard };
}

export function parseCronExpression(expression: string): ParsedCronExpression {
  const normalized = expression.trim().replace(/\s+/g, " ");
  const parts = normalized.split(" ");
  if (parts.length !== 5) {
    throw new Error("Cron expression must have exactly 5 fields (minute hour day-of-month month day-of-week)");
  }

  return {
    expression: normalized,
    minute: parseField(parts[0], 0, 59),
    hour: parseField(parts[1], 0, 23),
    dayOfMonth: parseField(parts[2], 1, 31),
    month: parseField(parts[3], 1, 12),
    dayOfWeek: parseField(parts[4], 0, 7, (value) => (value === 7 ? 0 : value)),
  };
}

function matchesDay(parsed: ParsedCronExpression, date: Date): boolean {
  const domMatch = parsed.dayOfMonth.values.has(date.getDate());
  const dowMatch = parsed.dayOfWeek.values.has(date.getDay());
  if (parsed.dayOfMonth.wildcard && parsed.dayOfWeek.wildcard) {
    return true;
  }
  if (parsed.dayOfMonth.wildcard) {
    return dowMatch;
  }
  if (parsed.dayOfWeek.wildcard) {
    return domMatch;
  }
  return domMatch || dowMatch;
}

export function getNextCronRun(
  expression: string,
  after: Date = new Date(),
): Date {
  const parsed = parseCronExpression(expression);
  const candidate = new Date(after.getTime());
  candidate.setSeconds(0, 0);
  candidate.setMinutes(candidate.getMinutes() + 1);

  const maxDate = new Date(after.getTime());
  maxDate.setFullYear(maxDate.getFullYear() + 4);

  while (candidate <= maxDate) {
    if (!parsed.month.values.has(candidate.getMonth() + 1)) {
      candidate.setMonth(candidate.getMonth() + 1, 1);
      candidate.setHours(0, 0, 0, 0);
      continue;
    }

    if (!matchesDay(parsed, candidate)) {
      candidate.setDate(candidate.getDate() + 1);
      candidate.setHours(0, 0, 0, 0);
      continue;
    }

    if (!parsed.hour.values.has(candidate.getHours())) {
      candidate.setHours(candidate.getHours() + 1, 0, 0, 0);
      continue;
    }

    if (!parsed.minute.values.has(candidate.getMinutes())) {
      candidate.setMinutes(candidate.getMinutes() + 1, 0, 0);
      continue;
    }

    return candidate;
  }

  throw new Error(`Cron expression has no upcoming run within 4 years: ${expression}`);
}

export function getServerTimezone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
}
