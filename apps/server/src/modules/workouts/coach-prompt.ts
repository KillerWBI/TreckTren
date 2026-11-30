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
    lines.push(
      `- ${e.name}. План: ${planText}. Факт: ${doneText}. Вердикт: ${e.verdict}.${max}${e.record ? ' Рекорд.' : ''} ${e.text}`,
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
        'Правила: вес поднимать не больше чем на 5% за раз; при плохом самочувствии, пропусках или падении силы не усложнять; не предлагай препараты и добавки, кроме креатина и кофеина.',
        'Цифры бери только из данных, свои не выдумывай. По-русски, без английских сокращений.',
        'Ответ — JSON {"note": "...", "tips": [{"exercise": "название", "advice": "..."}]}.',
      ].join('\n'),
    },
    { role: 'user', content: lines.join('\n') },
  ];
}
