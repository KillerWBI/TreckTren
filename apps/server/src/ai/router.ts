import { config } from '../config.js';
import {
  AiError,
  type AiProvider,
  type AiTask,
  type JsonRequest,
  type JsonResult,
} from './client.js';

/**
 * Распределение запросов к ИИ: дешёвая модель — для простого, сильная — для трудного.
 *
 * standard — основная модель (сейчас бесплатный Groq / Gemini): быстрые короткие задачи,
 *            где ошибка стоит мало и легко правится руками (разбор еды — человек видит
 *            граммы и ккал до сохранения).
 * premium  — сильная модель (OpenRouter, Claude Sonnet): задачи с большим входом и анализом,
 *            где слабый ответ = пустой совет (план на блок, разбор тренировки, недельный разбор).
 *
 * Цель — максимум пользы за минимум денег: в сильную уходит ~20 запросов на человека
 * в месяц, все 90 разборов еды остаются на бесплатной.
 */
export type AiTier = 'standard' | 'premium';

export const TASK_TIER: Record<AiTask, AiTier> = {
  food: 'standard',
  plan: 'premium',
  note: 'premium',
  review: 'premium',
};

/** Кто спрашивает — пока не используется; позже здесь будет подписка. */
export interface TierContext {
  subscription?: 'free' | 'pro';
}

const TIER_ENV: Record<AiTask, AiTier | undefined> = {
  get plan() {
    return config.AI_TIER_PLAN;
  },
  get food() {
    return config.AI_TIER_FOOD;
  },
  get note() {
    return config.AI_TIER_NOTE;
  },
  get review() {
    return config.AI_TIER_REVIEW;
  },
};

/**
 * Уровень модели для задачи. Сейчас решает только трудность задачи (+ переопределение из env).
 * Подписка подключится здесь: например, free получает premium только на план.
 */
export function tierFor(task: AiTask | undefined, _ctx: TierContext = {}): AiTier {
  if (!task) return 'standard';
  return TIER_ENV[task] ?? TASK_TIER[task];
}

export interface RoutedOptions {
  standard: AiProvider;
  premium: AiProvider | null;
  tierFor?: (task: AiTask | undefined) => AiTier;
}

/**
 * Провайдер-роутер: выбирает модель по задаче. Если выбранная модель не ответила
 * (лимит, сеть, таймаут, плохой JSON), задача уходит на вторую — человек получает ответ,
 * а не «план собран по правилам».
 */
export function routedAi({
  standard,
  premium,
  tierFor: pick = tierFor,
}: RoutedOptions): AiProvider {
  const strong = premium?.enabled ? premium : null;
  if (!strong) return standard;
  return {
    enabled: true,
    model: standard.enabled ? standard.model : strong.model,
    async generateJson<T>(request: JsonRequest<T>): Promise<JsonResult<T>> {
      const tier = pick(request.task);
      const order = tier === 'premium' ? [strong, standard] : [standard, strong];
      const chain = order.filter((p) => p.enabled);
      let last: unknown;
      for (const [i, provider] of chain.entries()) {
        try {
          return await provider.generateJson(request);
        } catch (err) {
          if (!(err instanceof AiError)) throw err;
          last = err;
          if (i < chain.length - 1) {
            console.warn(
              `[ai] ${request.task ?? request.name}: ${provider.model} не ответил (${err.kind}), пробую ${chain[i + 1]!.model}`,
            );
          }
        }
      }
      throw last;
    },
  };
}
