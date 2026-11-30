import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { AiError, type AiProvider, type AiTask, type JsonRequest } from '../src/ai/client.js';
import { routedAi, tierFor, TASK_TIER } from '../src/ai/router.js';

const schema = z.object({ ok: z.boolean() });
const req = (task?: AiTask): JsonRequest<{ ok: boolean }> => ({
  name: 't',
  task,
  schema,
  messages: [{ role: 'user', content: 'x' }],
  validate: (raw) => ({ ok: true, value: raw as { ok: boolean } }),
});

function fake(model: string, fail?: AiError['kind']) {
  const calls: string[] = [];
  const provider: AiProvider = {
    enabled: true,
    model,
    generateJson<T>(r: JsonRequest<T>) {
      calls.push(r.task ?? r.name);
      if (fail) return Promise.reject(new AiError(fail, fail));
      return Promise.resolve({ value: { ok: true } as T, model, tokens: 10 });
    },
  };
  return { provider, calls };
}

describe('Распределение задач по моделям', () => {
  it('трудные задачи — на сильную, еда — на дешёвую', () => {
    expect(TASK_TIER).toEqual({
      food: 'standard',
      plan: 'premium',
      note: 'premium',
      review: 'premium',
    });
    expect(tierFor(undefined)).toBe('standard');
  });

  it('план, разбор тренировки и недели идут в сильную модель', async () => {
    const weak = fake('weak');
    const strong = fake('strong');
    const ai = routedAi({ standard: weak.provider, premium: strong.provider });
    for (const t of ['plan', 'note', 'review'] as const) {
      expect((await ai.generateJson(req(t))).model).toBe('strong');
    }
    expect((await ai.generateJson(req('food'))).model).toBe('weak');
    expect(weak.calls).toEqual(['food']);
  });

  it('сильная не ответила — задача уходит на дешёвую', async () => {
    const weak = fake('weak');
    const strong = fake('strong', 'rate_limited');
    const ai = routedAi({ standard: weak.provider, premium: strong.provider });
    expect((await ai.generateJson(req('plan'))).model).toBe('weak');
  });

  it('дешёвая упёрлась в лимит — еду считает сильная', async () => {
    const weak = fake('weak', 'rate_limited');
    const strong = fake('strong');
    const ai = routedAi({ standard: weak.provider, premium: strong.provider });
    expect((await ai.generateJson(req('food'))).model).toBe('strong');
  });

  it('обе упали — наружу последняя ошибка', async () => {
    const ai = routedAi({
      standard: fake('weak', 'timeout').provider,
      premium: fake('strong', 'http').provider,
    });
    await expect(ai.generateJson(req('plan'))).rejects.toMatchObject({ kind: 'timeout' });
  });

  it('без ключа сильной всё идёт на основную, как раньше', () => {
    const weak = fake('weak');
    expect(routedAi({ standard: weak.provider, premium: null })).toBe(weak.provider);
  });

  it('уровень можно переопределить своей функцией (под подписку)', async () => {
    const weak = fake('weak');
    const strong = fake('strong');
    const ai = routedAi({
      standard: weak.provider,
      premium: strong.provider,
      tierFor: () => 'standard',
    });
    expect((await ai.generateJson(req('plan'))).model).toBe('weak');
  });
});

describe('Разбор тренировки: правило +5%', () => {
  it('совет выше потолка не проходит проверку', async () => {
    const { checkTips, maxNextKg } = await import('../src/modules/workouts/coach-prompt.js');
    expect(maxNextKg(70)).toBe(73.5);
    const ceilings = new Map([['тяга штанги в наклоне', 73.5]]);
    const bad = { note: 'x', tips: [{ exercise: 'Тяга штанги в наклоне', advice: 'Бери 75 кг.' }] };
    const ok = {
      note: 'x',
      tips: [{ exercise: 'Тяга штанги в наклоне', advice: 'Бери 72,5 кг.' }],
    };
    expect(checkTips(bad, ceilings)).toHaveLength(1);
    expect(checkTips(ok, ceilings)).toEqual([]);
  });
});
