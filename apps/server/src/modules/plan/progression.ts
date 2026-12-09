import type { BlockTemplate, PlannedSession, SessionView } from '@trektren/shared';
import type { Exercise } from '../exercises/repo.js';

/** Сколько пропусков подряд замораживают нагрузку на уровне последней сделанной недели. */
const FREEZE_AFTER_MISSES = 2;
/** Правило ТЗ: рабочий вес растёт не больше чем на 5% от прошлой такой же тренировки. */
const MAX_STEP = 1.05;

interface Row {
  date: string;
  planned_json: PlannedSession;
  /** Тренировка по сессии завершена: её цифры уже история, не трогаем. */
  finished: boolean;
  missed: boolean;
}

/**
 * При пропусках не усложняем (ТЗ). Будущие тренировки получают подходы и запас недели,
 * до которой человек реально дошёл: после 2+ пропусков подряд — той же недели, иначе
 * не дальше следующей за последней сделанной. Возвращает новый planned_json для строк,
 * которые пришлось придержать.
 */
export function holdAfterMisses(
  rows: Row[],
  template: BlockTemplate,
  today: string,
): Map<number, PlannedSession> {
  const out = new Map<number, PlannedSession>();
  const training = rows.filter((r) => r.planned_json.exercises.length > 0);
  if (!training.some((r) => r.missed)) return out;

  const lastTrainedWeek = Math.max(
    0,
    ...training.filter((r) => r.finished).map((r) => r.planned_json.week ?? 0),
  );
  let streak = 0;
  for (const r of [...training].reverse()) {
    if (r.date >= today) continue;
    if (!r.missed) break;
    streak += 1;
  }
  const allowed = Math.max(
    1,
    streak >= FREEZE_AFTER_MISSES ? lastTrainedWeek : lastTrainedWeek + 1,
  );

  rows.forEach((r, i) => {
    const p = r.planned_json;
    if (r.date < today || r.finished || p.phase !== 'accumulation') return;
    const week = p.week ?? 1;
    if (week <= allowed) return;
    const rules = template.weeks;
    const now = rules[Math.min(week, rules.length) - 1];
    const keep = rules[Math.min(allowed, rules.length) - 1];
    if (!now || !keep) return;
    const extraSets = now.extraSets - keep.extraSets;
    const extraRir = Math.max(0, keep.rir - now.rir);
    if (extraSets <= 0 && extraRir === 0) return;
    out.set(i, {
      ...p,
      adjustments: [
        ...p.adjustments,
        `Были пропуски — нагрузка как на неделе ${allowed}: не усложняю, пока не вернёшься в ритм.`,
      ],
      exercises: p.exercises.map((x) => ({
        ...x,
        sets: Math.max(1, x.sets - Math.max(0, extraSets)),
        rir: x.rir + extraRir,
      })),
    });
  });
  return out;
}

/**
 * Потолок +5% к весу прошлой такой же тренировки: на лёгких весах шаг снаряда даёт
 * скачки вроде 22,5 → 25 кг (+11%). Тогда оставляем прошлый вес — повторы добавят нагрузку.
 */
export function capWeeklyJump(
  sessions: SessionView[],
  exercises: Map<string, Exercise>,
  today: string,
): SessionView[] {
  const last = new Map<string, number>();
  return sessions.map((s) => {
    const capped = s.exercises.map((x) => {
      const load = x.load;
      if (load.kind !== 'kg' || load.basis === 'target') return x;
      // Один и тот же диапазон повторов: 4–6 и 8–12 в разных днях — разные веса по замыслу.
      const key = `${x.slug}:${x.repsMin}-${x.repsMax}`;
      const prev = last.get(key);
      let kg = load.kg;
      if (
        prev !== undefined &&
        s.date >= today &&
        !s.workout?.finished &&
        kg > prev * MAX_STEP + 1e-9
      ) {
        const step = exercises.get(x.slug)?.weightStepKg ?? 2.5;
        kg = Math.max(prev, Math.floor((prev * MAX_STEP) / step) * step);
      }
      last.set(key, kg);
      return kg === load.kg ? x : { ...x, load: { ...load, kg: Math.round(kg * 100) / 100 } };
    });
    return { ...s, exercises: capped };
  });
}
