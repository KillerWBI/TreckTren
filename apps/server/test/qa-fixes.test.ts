import { describe, expect, it } from 'vitest';
import type { BlockTemplate, PlannedSession, SessionView } from '@trektren/shared';
import { historyStepsAvg } from '../src/modules/day/norm.js';
import { titleSaysContent } from '../src/modules/plan/normalize.js';
import { capWeeklyJump, holdAfterMisses } from '../src/modules/plan/progression.js';
import { checkWeekly } from '../src/modules/progress/weekly.js';

const template = {
  weeks: [
    { rir: 3, extraSets: 0 },
    { rir: 2, extraSets: 0 },
    { rir: 2, extraSets: 1 },
    { rir: 1, extraSets: 1 },
  ],
} as unknown as BlockTemplate;

const planned = (week: number, sets: number, rir: number): PlannedSession => ({
  week,
  phase: 'accumulation',
  templateKey: 'A',
  title: 'Низ',
  gapDays: 2,
  adjustments: [],
  exercises: [{ slug: 'leg-extension', sets, repsMin: 8, repsMax: 12, rir, loadFactor: 1 }],
});

describe('нагрузка при пропусках', () => {
  it('после 2+ пропусков подряд будущие тренировки не усложняются', () => {
    const rows = [
      { date: '2026-11-03', planned_json: planned(1, 3, 3), finished: true, missed: false },
      { date: '2026-11-10', planned_json: planned(2, 3, 2), finished: false, missed: true },
      { date: '2026-11-12', planned_json: planned(2, 3, 2), finished: false, missed: true },
      { date: '2026-11-17', planned_json: planned(3, 4, 2), finished: false, missed: false },
    ];
    const held = holdAfterMisses(rows, template, '2026-11-15');
    const next = held.get(3)!;
    expect(next.exercises[0]).toMatchObject({ sets: 3, rir: 3 });
    expect(next.adjustments.join(' ')).toContain('неделе 1');
  });

  it('без пропусков план не трогаем', () => {
    const rows = [
      { date: '2026-11-03', planned_json: planned(1, 3, 3), finished: true, missed: false },
      { date: '2026-11-17', planned_json: planned(3, 4, 2), finished: false, missed: false },
    ];
    expect(holdAfterMisses(rows, template, '2026-11-15').size).toBe(0);
  });
});

describe('потолок +5% от прошлой такой же тренировки', () => {
  const view = (date: string, kg: number): SessionView =>
    ({
      id: date,
      date,
      workout: null,
      exercises: [
        {
          slug: 'triceps-pushdown',
          repsMin: 8,
          repsMax: 12,
          load: { kind: 'kg', kg, oneRmKg: 40, basis: 'estimated', perHand: false },
        },
      ],
    }) as unknown as SessionView;

  it('22,5 → 25 кг (+11%) режется до прошлого веса', () => {
    const out = capWeeklyJump(
      [view('2026-11-10', 22.5), view('2026-11-17', 25)],
      new Map(),
      '2026-11-15',
    );
    expect(out[1]!.exercises[0]!.load).toMatchObject({ kg: 22.5 });
  });

  it('рост в пределах 5% проходит', () => {
    const out = capWeeklyJump(
      [view('2026-11-10', 100), view('2026-11-17', 102.5)],
      new Map(),
      '2026-11-15',
    );
    expect(out[1]!.exercises[0]!.load).toMatchObject({ kg: 102.5 });
  });
});

describe('шаги для нормы', () => {
  it('своё среднее — от 3 записей, иначе профиль', () => {
    expect(historyStepsAvg([{ steps: 8000 }, { steps: 10000 }])).toBeNull();
    expect(historyStepsAvg([{ steps: 8000 }, { steps: 10000 }, { steps: 9000 }])).toBe(9000);
  });
});

describe('проверка недельного разбора', () => {
  it('не назначает подходы×повторы и число тренировок', () => {
    const errors = checkWeekly(
      {
        text: 'Неделя ровная.',
        actions: [
          'Проводить 3 силовые сессии в неделю: приседания 3 подхода × 5 повторений',
          'Спать 8 часов',
        ],
      },
      false,
    );
    expect(errors).toHaveLength(1);
  });

  it('при неполном дневнике не пишет про недоедание', () => {
    expect(
      checkWeekly({ text: 'Ты недоедаешь, энергии не хватает.', actions: [] }, true),
    ).toHaveLength(1);
    expect(
      checkWeekly({ text: 'Ты недоедаешь, энергии не хватает.', actions: [] }, false),
    ).toHaveLength(0);
  });
});

describe('название тренировки от ИИ', () => {
  it('пустые названия не проходят', () => {
    for (const t of ['Тренировка A', 'День 1', 'B', 'Session B', 'Upper day']) {
      expect(titleSaysContent(t)).toBe(false);
    }
    for (const t of ['Присед', 'Жим лёжа', 'Верх 1', 'Грудь, плечи, трицепс', 'Ноги']) {
      expect(titleSaysContent(t)).toBe(true);
    }
  });
});
