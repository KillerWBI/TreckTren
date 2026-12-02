import { z } from 'zod';
import type { AthleteCard, LiftRecord, WeeklyReview, WeeklyStats } from '@trektren/shared';
import type { AiProvider } from '../../ai/client.js';
import { config } from '../../config.js';
import { addDays } from '../../dates.js';
import { pool } from '../../db.js';
import { getCard } from '../card/service.js';
import { computeNorm, computeTrend, historyStepsAvg, type WeightRow } from '../day/norm.js';
import { userToday } from '../strength/service.js';
import { getProgress } from './service.js';

const r1 = (n: number) => Math.round(n * 10) / 10;
const fmt = (n: number) => String(r1(n)).replace('.', ',');
const mean = (v: number[]) => (v.length ? v.reduce((a, b) => a + b, 0) / v.length : null);

/** Сводка недели: вес, шаги, еда против нормы, тренировки, сон, силовые. */
export async function weeklyStats(userId: string, card: AthleteCard, today: string) {
  const weekStart = addDays(today, -6);
  const progress = await getProgress(userId, 14);
  const week = progress.days.filter((d) => d.date >= weekStart);
  // Еда — только по закрытым дням: сегодня записан, например, один завтрак, и это не «недоедание».
  const foodWeek = progress.days.filter((d) => d.date >= addDays(today, -7) && d.date < today);
  // Шаги, где день не вписан: своё среднее за 2 недели, а не цифра из профиля.
  const loggedSteps = progress.days.flatMap((d) =>
    d.steps !== null && d.steps > 0 ? [{ steps: d.steps }] : [],
  );

  const [weights, workouts, versions, profile] = await Promise.all([
    pool.query<WeightRow>(
      `SELECT date, time_of_day, weight_kg FROM weight_logs WHERE user_id = $1 AND date BETWEEN $2 AND $3`,
      [userId, addDays(today, -21), today],
    ),
    pool.query<{ date: string; minutes: number | null }>(
      `SELECT date, extract(epoch FROM finished_at - started_at) / 60 AS minutes
       FROM workouts WHERE user_id = $1 AND date BETWEEN $2 AND $3 AND finished_at IS NOT NULL`,
      [userId, addDays(today, -7), today],
    ),
    pool.query<{ snapshot: AthleteCard; created_at: Date }>(
      `SELECT snapshot, created_at FROM card_versions WHERE user_id = $1 ORDER BY version`,
      [userId],
    ),
    pool.query<{ calorie_adjust: number; calorie_adjust_at: string | null }>(
      'SELECT calorie_adjust, calorie_adjust_at FROM profiles WHERE user_id = $1',
      [userId],
    ),
  ]);
  const adjust = profile.rows[0]?.calorie_adjust ?? 0;
  const trend = computeTrend({
    rows: weights.rows,
    today,
    goal: card.goals?.primary ?? 'general_fitness',
    lastAdjustAt: profile.rows[0]?.calorie_adjust_at ?? null,
  });

  // Норма по каждому дню, где записана еда: шаги и тренировка того дня.
  const trainedOn = new Map(workouts.rows.map((w) => [w.date, w.minutes]));
  const norms: number[] = [];
  const eaten: number[] = [];
  const protein: number[] = [];
  let proteinNorm: number | null = null;
  for (const d of foodWeek.filter((x) => x.kcal !== null)) {
    const minutes = trainedOn.get(d.date);
    const { norm } = computeNorm({
      card,
      date: d.date,
      weightKg: trend.avg7 ?? card.basics?.weightKg ?? null,
      steps: d.steps,
      historySteps: historyStepsAvg(loggedSteps),
      trainingMinutes: minutes !== undefined ? Math.min(180, Math.max(20, minutes ?? 60)) : null,
      adjust,
    });
    if (!norm) continue;
    norms.push(norm.kcal);
    eaten.push(d.kcal!);
    protein.push(d.proteinG ?? 0);
    proteinNorm = norm.proteinG;
  }

  // Максимумы: как было в начале недели и как стало.
  const before = [...versions.rows]
    .reverse()
    .find((v) => v.created_at.toISOString().slice(0, 10) < weekStart)?.snapshot.strength?.lifts;
  const now = card.strength?.lifts ?? {};
  const names: Record<string, string> = {
    'barbell-back-squat': 'Присед',
    'bench-press': 'Жим лёжа',
    deadlift: 'Становая',
    'overhead-press': 'Жим стоя',
    'barbell-row': 'Тяга в наклоне',
  };
  const strength = Object.entries(now)
    .filter(([slug]) => names[slug])
    .flatMap(([slug, l]: [string, LiftRecord]) => {
      const was = before?.[slug]?.oneRmKg;
      return was !== undefined && Math.abs(was - l.oneRmKg) >= 0.5
        ? [{ name: names[slug]!, fromKg: was, toKg: l.oneRmKg }]
        : [];
    });

  const planned = await pool.query<{ total: number; done: number }>(
    `SELECT count(*)::int AS total,
            count(*) FILTER (WHERE EXISTS (SELECT 1 FROM workouts w WHERE w.session_id = s.id AND w.finished_at IS NOT NULL)
                             OR s.result_json IS NOT NULL)::int AS done
     FROM scheduled_sessions s JOIN training_blocks b ON b.id = s.block_id
     WHERE s.user_id = $1 AND s.date BETWEEN $2 AND $3
       AND jsonb_array_length(s.planned_json->'exercises') > 0`,
    [userId, weekStart, today],
  );
  const sessionsPlanned = planned.rows[0]?.total ?? 0;
  const sessionsDone = planned.rows[0]?.done ?? 0;
  const pastPlanned = await pool.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM scheduled_sessions s
     WHERE s.user_id = $1 AND s.date BETWEEN $2 AND $3 AND s.status = 'planned'
       AND jsonb_array_length(s.planned_json->'exercises') > 0
       AND NOT EXISTS (SELECT 1 FROM workouts w WHERE w.session_id = s.id)`,
    [userId, weekStart, addDays(today, -1)],
  );

  const stepsDays = week.filter((d) => d.steps !== null);
  const sleep = week.flatMap((d) => (d.sleepHours !== null ? [d.sleepHours] : []));
  const well = week.flatMap((d) => (d.wellbeing !== null ? [d.wellbeing] : []));
  const stats: WeeklyStats = {
    weightChangeKg: trend.weeklyChangeKg,
    weightChangePct: trend.weeklyChangePct,
    avgSteps: stepsDays.length ? Math.round(mean(stepsDays.map((d) => d.steps!))!) : null,
    stepsDays: stepsDays.length,
    avgKcal: eaten.length ? Math.round(mean(eaten)!) : null,
    avgNormKcal: norms.length ? Math.round(mean(norms)!) : null,
    avgProteinG: protein.length ? Math.round(mean(protein)!) : null,
    proteinNormG: proteinNorm,
    foodDays: eaten.length,
    sessionsPlanned,
    sessionsDone,
    sessionsMissed: pastPlanned.rows[0]?.n ?? 0,
    avgSleepHours: sleep.length ? r1(mean(sleep)!) : null,
    avgWellbeing: well.length ? r1(mean(well)!) : null,
    strength,
  };
  return { weekStart, stats, trend };
}

/**
 * Еда записана не вся: меньше 3 дней с записями или меньше половины нормы в среднем.
 * Тогда «недоедаешь» — не вывод, а артефакт пустого дневника.
 */
function partialFood(stats: WeeklyStats, pct: number) {
  return stats.foodDays < 3 || pct < 50;
}

/** Решения по неделе — кодом: калории в рамках ±300, объём вверх / держим / вниз. */
export function decide(stats: WeeklyStats, trendSuggestion: number, trendText: string) {
  const points: string[] = [];
  points.push(trendText);

  if (stats.avgKcal !== null && stats.avgNormKcal) {
    const pct = Math.round((stats.avgKcal / stats.avgNormKcal) * 100);
    points.push(
      `Калории: в среднем ${stats.avgKcal.toLocaleString('ru-RU')} из ${stats.avgNormKcal.toLocaleString('ru-RU')} (${pct}%) за ${stats.foodDays} дн. с записями.${
        partialFood(stats, pct)
          ? ' Записей мало или они неполные — по ним нельзя судить, недоедаешь ли ты. Записывай всю еду хотя бы 4 дня в неделю.'
          : pct < 90
            ? ' Недоедаешь — рост встанет.'
            : pct > 110
              ? ' Перебор — лишнее уйдёт в жир.'
              : ''
      }`,
    );
  } else {
    points.push('Еда не записана — без неё калории не сверить. Записывай хотя бы основные приёмы.');
  }
  if (stats.avgProteinG !== null && stats.proteinNormG) {
    points.push(
      `Белок: ${stats.avgProteinG} г из ${stats.proteinNormG}.${
        stats.avgKcal !== null &&
        stats.avgNormKcal &&
        partialFood(stats, Math.round((stats.avgKcal / stats.avgNormKcal) * 100))
          ? ''
          : stats.avgProteinG < stats.proteinNormG * 0.85
            ? ' Мало — мышцам не из чего расти.'
            : ''
      }`,
    );
  }
  if (stats.avgSteps !== null)
    points.push(
      `Шаги: в среднем ${stats.avgSteps.toLocaleString('ru-RU')} за ${stats.stepsDays} дн.`,
    );
  if (stats.sessionsPlanned > 0) {
    points.push(
      `Тренировки: ${stats.sessionsDone} из ${stats.sessionsPlanned}${stats.sessionsMissed ? `, пропущено ${stats.sessionsMissed}` : ''}.`,
    );
  }
  if (stats.avgSleepHours !== null) {
    points.push(
      `Сон: ${fmt(stats.avgSleepHours)} ч в среднем.${stats.avgSleepHours < 7 ? ' Меньше 7 часов — восстановление проседает.' : ''}`,
    );
  }
  for (const s of stats.strength)
    points.push(`${s.name}: максимум ${fmt(s.fromKg)} → ${fmt(s.toKg)} кг.`);

  let volume: WeeklyReview['volume'] = 'keep';
  let volumeText =
    stats.sessionsPlanned === 0
      ? 'Объём без изменений: тренировок по плану на этой неделе не было.'
      : 'Объём держим: план работает.';
  const tired =
    (stats.avgWellbeing !== null && stats.avgWellbeing <= 2.3) ||
    (stats.avgSleepHours !== null && stats.avgSleepHours < 6.5);
  if (stats.sessionsMissed >= 2 || tired) {
    volume = 'down';
    volumeText = tired
      ? 'Объём вниз на подход в подсобных упражнениях — сон и самочувствие не дают восстановиться.'
      : 'Объём вниз на подход в подсобных упражнениях: два пропуска значат, что план не влезает в неделю. Лучше меньше, но без пропусков.';
  } else if (
    stats.sessionsPlanned > 0 &&
    stats.sessionsDone >= stats.sessionsPlanned &&
    stats.strength.some((s) => s.toKg > s.fromKg) &&
    (stats.avgWellbeing ?? 3) >= 3.5
  ) {
    volume = 'up';
    volumeText =
      'Объём вверх: +1 подход в подсобных упражнениях на отстающие движения — всё сделано и силы растут.';
  }
  return { points, kcalDelta: trendSuggestion, volume, volumeText };
}

const textSchema = z.object({
  text: z.string().min(1).max(1500),
  actions: z.array(z.string().min(1).max(300)).max(6).default([]),
});

const GOAL_RU: Record<string, string> = {
  strength: 'сила',
  hypertrophy: 'масса',
  strength_hypertrophy: 'сила и масса',
  fat_loss: 'сушка',
  general_fitness: 'общая форма',
};

const WEEKDAY_RU = ['вс', 'пн', 'вт', 'ср', 'чт', 'пт', 'сб'];

/** Тренировки по плану на ближайшие 7 дней — чтобы разбор не придумывал свой график. */
async function nextWeekPlan(userId: string, today: string): Promise<string> {
  const { rows } = await pool.query<{ date: string; title: string }>(
    `SELECT s.date, s.planned_json->>'title' AS title FROM scheduled_sessions s
     JOIN training_blocks b ON b.id = s.block_id AND b.status = 'active'
     WHERE s.user_id = $1 AND s.date BETWEEN $2 AND $3
       AND jsonb_array_length(s.planned_json->'exercises') > 0
     ORDER BY s.date`,
    [userId, today, addDays(today, 6)],
  );
  if (rows.length === 0) return 'На следующие 7 дней тренировок в плане нет.';
  const days = rows.map(
    (r) => `${WEEKDAY_RU[new Date(`${r.date}T12:00:00Z`).getUTCDay()]} — ${r.title}`,
  );
  return `План на следующие 7 дней уже составлен (${rows.length} трен.): ${days.join(', ')}. Дни, упражнения, подходы и веса в нём не меняй.`;
}

/** Подходы × повторы или «3 силовые в неделю» — это работа плана, а не недельного разбора. */
const PRESCRIBES_TRAINING =
  /\d+\s*(?:подход\S*\s*)?[×xх]\s*\d+|\d+\s+(?:силов\S+\s+)?(?:сесси|тренировк)\S*\s+в\s+неделю/i;
const UNDEREATING =
  /недоеда|не\s+хватает\s+(?:энерги|калори|строител)|мало\s+(?:калори|еды)|дефицит\s+калори/i;

/**
 * Проверка ответа: не назначает свои тренировки поверх плана и не говорит «недоедаешь»,
 * когда еда записана не вся. Ошибки уходят модели на исправление.
 */
export function checkWeekly(
  output: { text: string; actions: string[] },
  partial: boolean,
): string[] {
  const errors: string[] = [];
  output.actions.forEach((a, i) => {
    if (PRESCRIBES_TRAINING.test(a)) {
      errors.push(
        `actions.${i}: не назначай подходы×повторы и число тренировок — это делает план. Про тренировки — только регулярность и техника.`,
      );
    }
  });
  if (partial && [output.text, ...output.actions].some((t) => UNDEREATING.test(t))) {
    errors.push(
      'Еда записана не вся — нельзя писать про недоедание или нехватку калорий. Скажи, что записей мало.',
    );
  }
  return errors;
}

export async function createWeeklyReview(userId: string, ai: AiProvider): Promise<WeeklyReview> {
  const today = await userToday(userId);
  const { card } = await getCard(userId);
  const { weekStart, stats, trend } = await weeklyStats(userId, card, today);
  const goal = card.goals?.primary ?? 'general_fitness';
  const decision = decide(stats, trend.kcalSuggestion, trend.text);
  const partial =
    stats.avgKcal === null ||
    !stats.avgNormKcal ||
    partialFood(stats, Math.round((stats.avgKcal / stats.avgNormKcal) * 100));

  let text = decision.points.join(' ');
  let actions: string[] | undefined;
  let source: WeeklyReview['source'] = 'rules';
  if (ai.enabled && (await underQuota(userId, today))) {
    try {
      const result = await ai.generateJson({
        name: 'weekly_review',
        task: 'review',
        schema: textSchema,
        maxTokens: 6000,
        messages: [
          {
            role: 'system',
            content: [
              'Ты строгий, опытный тренер по силовым и питанию. Разбери неделю человека.',
              'text — 4–6 предложений: свяжи цифры между собой (вес ↔ калории и белок, сила ↔ сон, самочувствие и пропуски, шаги ↔ расход). Назови главную причину, которая мешает цели, и что идёт хорошо — только если это правда.',
              'actions — 3–5 конкретных шагов на следующую неделю: с цифрами (ккал, граммы белка и из каких продуктов, часы сна, шаги). Каждый шаг исполним без уточнений.',
              'Тренировки уже расписаны в плане: не назначай свои дни, число тренировок, упражнения, подходы×повторы и веса. Про тренировки — только регулярность (не пропускать дни плана), техника, запас, восстановление.',
              'Решения по калориям и объёму уже приняты кодом — не меняй их, объясни и разложи по дням. Цифры бери ровно из сводки, свои не придумывай.',
              'Числа «максимум X → Y кг» — расчётный максимум на 1 повтор, а не рабочий вес. Рабочие веса не назначай: их считает план; про силовые говори только о технике, объёме и регулярности.',
              'Если сказано, что записей мало или они неполные — не делай выводов о недоедании, первым шагом поставь «записывать всю еду».',
              'Не советуй препараты и добавки, кроме креатина и кофеина; не опускай калории ниже 1800 ккал.',
              'По-русски, без английских сокращений и без воды. Ответ — JSON {"text": "...", "actions": ["...", "..."]}.',
            ].join('\n'),
          },
          {
            role: 'user',
            content: [
              `Цель: ${GOAL_RU[goal] ?? goal}.`,
              ...(card.goals?.priorityLifts?.length
                ? [`Приоритетные движения: ${card.goals.priorityLifts.join(', ')}.`]
                : []),
              `Изменение веса за неделю: ${stats.weightChangeKg ?? 'нет данных'} кг (${stats.weightChangePct ?? '?'}%).`,
              `Самочувствие в среднем: ${stats.avgWellbeing ?? 'не отмечено'} из 5.`,
              ...decision.points,
              `Решение по калориям: ${decision.kcalDelta === 0 ? 'не менять' : `${decision.kcalDelta > 0 ? '+' : ''}${decision.kcalDelta} ккал в день`}.`,
              `Решение по объёму: ${decision.volumeText}`,
              await nextWeekPlan(userId, today),
            ].join('\n'),
          },
        ],
        validate: (raw) => {
          const r = textSchema.safeParse(raw);
          if (!r.success) return { ok: false, errors: ['нужно поле text'] };
          const errors = checkWeekly(r.data, partial);
          return errors.length > 0 ? { ok: false, errors } : { ok: true, value: r.data };
        },
      });
      text = result.value.text;
      actions = result.value.actions;
      source = 'ai';
      await recordUsage(userId, today, result.tokens);
    } catch (err) {
      console.warn(`[ai] недельный разбор без ИИ: ${(err as Error).message}`);
    }
  }

  const output = {
    weekStart,
    weekEnd: today,
    stats,
    kcalDelta: decision.kcalDelta,
    volume: decision.volume,
    volumeText: decision.volumeText,
    points: decision.points,
    text,
    ...(actions?.length ? { actions } : {}),
    source,
  };
  const { rows } = await pool.query<{ id: string; created_at: Date }>(
    `INSERT INTO ai_reports (user_id, kind, period_start, input_json, output_json)
     VALUES ($1, 'weekly', $2, $3, $4) RETURNING id, created_at`,
    [userId, weekStart, JSON.stringify(stats), JSON.stringify(output)],
  );
  return { id: rows[0]!.id, createdAt: rows[0]!.created_at.toISOString(), ...output };
}

export async function latestWeeklyReview(userId: string): Promise<WeeklyReview | null> {
  const { rows } = await pool.query<{
    id: string;
    output_json: Omit<WeeklyReview, 'id' | 'createdAt'>;
    created_at: Date;
  }>(
    `SELECT id, output_json, created_at FROM ai_reports
     WHERE user_id = $1 AND kind = 'weekly' ORDER BY created_at DESC LIMIT 1`,
    [userId],
  );
  const r = rows[0];
  return r ? { id: r.id, createdAt: r.created_at.toISOString(), ...r.output_json } : null;
}

async function underQuota(userId: string, today: string) {
  const { rows } = await pool.query<{ requests: number }>(
    `SELECT requests FROM ai_usage WHERE user_id = $1 AND date = $2 AND kind = 'review'`,
    [userId, today],
  );
  return (rows[0]?.requests ?? 0) < config.AI_DAILY_LIMIT;
}

async function recordUsage(userId: string, today: string, tokens: number) {
  await pool.query(
    `INSERT INTO ai_usage (user_id, date, kind, requests, tokens) VALUES ($1, $2, 'review', 1, $3)
     ON CONFLICT (user_id, date, kind)
     DO UPDATE SET requests = ai_usage.requests + 1, tokens = ai_usage.tokens + EXCLUDED.tokens`,
    [userId, today, tokens],
  );
}
