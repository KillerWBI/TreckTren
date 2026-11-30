import { z } from 'zod';
import type { AthleteCard, SessionView, WorkoutAnalysis, WorkoutSetView } from '@trektren/shared';
import type { ChatMessage } from '../../ai/client.js';

export const coachNoteSchema = z.object({
  note: z.string().min(1).max(700),
  tips: z
    .array(
      z.object({
        exercise: z.string().min(1).max(80),
        advice: z.string().min(1).max(350),
      }),
    )
    .max(10)
    .default([]),
});
export type CoachNoteOutput = z.infer<typeof coachNoteSchema>;

const GOALS: Record<string, string> = {
  strength: 'сила',
  hypertrophy: 'масса',
  strength_hypertrophy: 'сила и масса',
  fat_loss: 'сушка',
  general_fitness: 'общая форма',
};

/** Правило ТЗ: не больше +5% к рабочему весу за раз, с округлением вниз до 0,5 кг. */
export const maxNextKg = (kgNow: number) => Math.floor(kgNow * 1.05 * 2) / 2;

const kg = (n: number) => String(Math.round(n * 10) / 10).replace('.', ',');

export interface CoachPromptInput {
  analysis: WorkoutAnalysis;
  sets: WorkoutSetView[];
  session: SessionView | null;
  card: AthleteCard;
  readiness: number | null;
  notes: string | null;
}

/**
 * Промпт для разбора тренировки. Модель видит не пересказ правил, а сами подходы:
 * план (подходы × повторы @ вес, запас) против факта по каждому подходу, максимумы
 * до и после, вердикт расчёта. Так совет получается про конкретное упражнение,
 * а не «молодец, продолжай».
 */
export function buildCoachNoteMessages(input: CoachPromptInput): ChatMessage[] {
  const { analysis, sets, session, card, readiness, notes } = input;
  const goals = card.goals;
  const lines: string[] = [];
  lines.push(`Цель: ${GOALS[goals?.primary ?? ''] ?? 'не указана'}.`);
  if (goals?.priorityMuscles?.length)
    lines.push(`Приоритетные мышцы: ${goals.priorityMuscles.join(', ')}.`);
  if (goals?.priorityLifts?.length)
    lines.push(`Приоритетные движения: ${goals.priorityLifts.join(', ')}.`);
  if (readiness !== null) lines.push(`Самочувствие перед тренировкой: ${readiness} из 5.`);
  if (session) lines.push(`Тренировка: ${session.title} (неделя ${session.week ?? '?'}).`);
  if (notes) lines.push(`Заметка человека: ${notes}`);
  lines.push(`Итог расчёта: ${analysis.summary}`);
  lines.push('');
  lines.push('По упражнениям:');
  for (const e of analysis.exercises) {
    const plan = session?.exercises.find((p) => p.slug === e.slug);
    const done = sets.filter((s) => s.exerciseSlug === e.slug && s.reps > 0);
    const planText = plan
      ? `${plan.sets}×${plan.repsMin}–${plan.repsMax}${plan.load.kind === 'kg' ? ` @ ${kg(plan.load.kg)} кг${plan.load.perHand ? ' (гантель)' : ''}` : ''}, запас ${plan.rir}`
      : 'вне плана';
    const doneText = done.length
      ? done.map((s) => `${kg(s.weightKg)}×${s.reps} (запас ${s.rir})`).join('; ')
      : 'не сделано';
    const max =
      e.maxBefore !== null
        ? ` Максимум ${kg(e.maxBefore)} → ${kg(e.maxAfter ?? e.maxBefore)} кг.`
        : '';
    const top = done.length ? Math.max(...done.map((s) => s.weightKg)) : 0;
    const base = plan?.load.kind === 'kg' ? Math.max(plan.load.kg, top) : top;
    const ceiling = base > 0 ? ` Потолок веса на следующую: ${kg(maxNextKg(base))} кг.` : '';
    lines.push(
      `- ${e.name}. План: ${planText}. Факт: ${doneText}. Вердикт: ${e.verdict}.${max}${e.record ? ' Рекорд.' : ''}${ceiling} ${e.text}`,
    );
  }
  if (analysis.nextChanges.length)
    lines.push('', `Уже поменяно в следующих тренировках: ${analysis.nextChanges.join(' ')}`);

  return [
    {
      role: 'system',
      content: [
        'Ты строгий, опытный тренер по силовым. Разбери тренировку по фактическим подходам.',
        'note — 2–4 предложения: главный вывод по тренировке целиком (объём, интенсивность, запас, усталость), без похвалы ради похвалы.',
        'tips — по одному совету на каждое упражнение, где есть что сказать (пропущенные — обязательно).',
        'Совет конкретный и исполнимый на следующей тренировке: вес в кг, повторы, запас, техника, отдых между подходами или замена. Объясни коротко почему — по цифрам подходов (падение повторов, запас 0, лёгкий вес, недобор подходов).',
        'Правила: вес никогда не выше «потолка» из данных (это +5%); при плохом самочувствии, пропусках или падении силы не усложнять; не предлагай препараты и добавки, кроме креатина и кофеина.',
        'Цифры бери только из данных, свои не выдумывай. По-русски: «подход», не «сет»/«сеть»; без английских слов и сокращений.',
        'Ответ — JSON {"note": "...", "tips": [{"exercise": "название", "advice": "..."}]}.',
      ].join('\n'),
    },
    { role: 'user', content: lines.join('\n') },
  ];
}

/** Потолки веса по названию упражнения: план или лучший подход +5%. */
export function weightCeilings(input: Pick<CoachPromptInput, 'analysis' | 'sets' | 'session'>) {
  const out = new Map<string, number>();
  for (const e of input.analysis.exercises) {
    const plan = input.session?.exercises.find((p) => p.slug === e.slug);
    const done = input.sets.filter((s) => s.exerciseSlug === e.slug && s.reps > 0);
    const top = done.length ? Math.max(...done.map((s) => s.weightKg)) : 0;
    const base = plan?.load.kind === 'kg' ? Math.max(plan.load.kg, top) : top;
    if (base > 0) out.set(e.name.toLowerCase(), maxNextKg(base));
  }
  return out;
}

/**
 * Проверка ответа: совет не поднимает вес выше потолка (+5%). Ошибки уходят модели
 * на одно исправление — так правило ТЗ держит код, а не надежда на промпт.
 */
export function checkTips(output: CoachNoteOutput, ceilings: Map<string, number>): string[] {
  const errors: string[] = [];
  for (const tip of output.tips) {
    const ceiling = ceilings.get(tip.exercise.toLowerCase().trim());
    if (ceiling === undefined) continue;
    for (const m of tip.advice.matchAll(/(\d+(?:[.,]\d+)?)\s*кг/g)) {
      const value = Number(m[1]!.replace(',', '.'));
      if (value > ceiling + 0.01) {
        errors.push(
          `${tip.exercise}: ${m[0]} выше потолка ${String(ceiling).replace('.', ',')} кг (+5% за раз)`,
        );
      }
    }
  }
  return errors;
}
