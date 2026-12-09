// Gemini 호출 한 군데. 요약(summarize)과 주간 리포트(weekly)가 공유한다.
// 시스템 프롬프트와 모델 순서는 호출자가 넘긴다 — 용도마다 목소리와 우선순위가 다르다.

// "-latest" 별칭은 항상 최신 모델을 가리킴 — 모델 단종에 영향받지 않음.
const LITE = "gemini-flash-lite-latest";
const FLASH = "gemini-flash-latest";

/**
 * 기사 요약용 — lite 먼저. 2026-11~12 로그 기준 flash 는 첫 시도의 70% 가 429(무료 한도),
 * 17% 가 503 이었고 성공해도 중앙값 95초가 걸렸다. lite 는 1,330건 중 429 0건, 중앙값 1초.
 */
export const FAST_MODELS: readonly string[] = [LITE, FLASH];
/** 주간 리포트용 — 주 1회라 기다릴 여유가 있으니 품질이 나은 flash 먼저. */
export const QUALITY_MODELS: readonly string[] = [FLASH, LITE];

type Patience = "short" | "long";

interface RetryPolicy {
  /** 일시 오류(5xx)에서 같은 모델을 다시 부르기 전 대기 */
  delaysMs: readonly number[];
  /** 요청 하나의 응답 대기 상한. 없으면 Node 기본값(5분)까지 멈춘다. */
  timeoutMs: number;
  /** 429(한도 초과)도 같은 모델에서 재시도할지. 짧은 호출은 기다리지 않고 다음 모델로 넘어간다. */
  retryOnQuota: boolean;
}

/** 기사 요약은 건당 호출이라 짧게, 주간 리포트는 긴 출력을 주 1회 만들어 길게 기다린다. */
const POLICIES: Record<Patience, RetryPolicy> = {
  short: { delaysMs: [5_000, 15_000], timeoutMs: 30_000, retryOnQuota: false },
  long: { delaysMs: [10_000, 30_000, 60_000, 120_000], timeoutMs: 240_000, retryOnQuota: true },
};

/** 과부하·일시 오류는 같은 모델에서 재시도한다. */
const RETRY_STATUS = new Set([500, 502, 503, 504]);
/**
 * 이만큼 연달아 포기한 모델은 이번 실행 동안 건너뛴다 — 장애 중에 건마다 기다리지 않도록.
 * 429 는 세지 않는다: 분당 한도는 곧 풀리고, 429 응답은 즉시 와서 다시 시도해도 비용이 거의 없다.
 */
const MAX_CONSECUTIVE_FAILURES = 3;
/** 같은 모델을 부르는 최소 간격(분당 10회) — 무료 등급 분당 한도 보호. */
const MIN_CALL_INTERVAL_MS = 6_000;

export interface GenerateOptions {
  maxOutputTokens?: number;
  /** long: 주간 리포트처럼 실패 비용이 큰 호출 (기본 short) */
  patience?: Patience;
  /** 시도할 모델 순서 (기본: 기사 요약용 FAST_MODELS, SUMMARY_MODEL 로 1순위 변경 가능) */
  models?: readonly string[];
}

/** 한 실행(프로세스) 동안 유지되는 호출 상태. 테스트에서는 가짜 fetch·시계를 넣는다. */
export interface LlmRuntime {
  fetch: typeof fetch;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  /** 모델별 연속 실패 횟수 */
  failures: Map<string, number>;
  /** 모델별 마지막 호출 시각 */
  lastCallAt: Map<string, number>;
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export function createLlmRuntime(overrides: Partial<LlmRuntime> = {}): LlmRuntime {
  return {
    fetch: (input, init) => fetch(input, init),
    sleep,
    now: Date.now,
    failures: new Map(),
    lastCallAt: new Map(),
    ...overrides,
  };
}

const defaultRuntime = createLlmRuntime();

export function hasApiKey(): boolean {
  return Boolean(process.env.GEMINI_API_KEY);
}

function summaryModels(): readonly string[] {
  const custom = process.env.SUMMARY_MODEL;
  return custom ? [custom, ...FAST_MODELS.filter((m) => m !== custom)] : FAST_MODELS;
}

type CallResult =
  | { ok: true; text: string }
  /** status 0: 타임아웃·네트워크 오류처럼 응답 자체를 받지 못한 경우 */
  | { ok: false; status: number; detail: string };

async function callModel(
  runtime: LlmRuntime,
  model: string,
  apiKey: string,
  body: string,
  timeoutMs: number,
): Promise<CallResult> {
  const wait = (runtime.lastCallAt.get(model) ?? -Infinity) + MIN_CALL_INTERVAL_MS - runtime.now();
  if (wait > 0) await runtime.sleep(wait);
  runtime.lastCallAt.set(model, runtime.now());

  try {
    const res = await runtime.fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`,
      {
        method: "POST",
        headers: { "content-type": "application/json", "x-goog-api-key": apiKey },
        body,
        signal: AbortSignal.timeout(timeoutMs),
      },
    );
    if (!res.ok) {
      return { ok: false, status: res.status, detail: (await res.text()).slice(0, 300) };
    }
    const data = (await res.json()) as {
      candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
    };
    const parts = data.candidates?.[0]?.content?.parts ?? [];
    return { ok: true, text: parts.map((p) => p.text ?? "").join("").trim() };
  } catch (error) {
    // 응답 본문을 읽다 멈춘 경우까지 같은 signal 이 끊어준다
    const detail = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
    return { ok: false, status: 0, detail };
  }
}

/** 실패 응답을 보고 같은 모델 재시도 / 다음 모델 / 즉시 실패 중 하나를 고른다. */
function nextStep(status: number, policy: RetryPolicy): "retry" | "next" | "fatal" {
  if (status === 0) return "next"; // 30초를 또 기다려봐야 같은 결과일 가능성이 크다
  if (status === 429) return policy.retryOnQuota ? "retry" : "next";
  if (status === 404) return "next"; // 별칭이 바뀌었거나 없어진 모델 — 다른 모델은 될 수 있다
  if (RETRY_STATUS.has(status)) return "retry";
  return "fatal";
}

function recordFailure(runtime: LlmRuntime, model: string): void {
  const count = (runtime.failures.get(model) ?? 0) + 1;
  runtime.failures.set(model, count);
  if (count === MAX_CONSECUTIVE_FAILURES) {
    console.warn(`${model} 연속 ${count}회 실패 — 이번 실행에서는 건너뜀`);
  }
}

export async function generate(
  system: string,
  user: string,
  options: GenerateOptions = {},
  runtime: LlmRuntime = defaultRuntime,
): Promise<string> {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) throw new Error("GEMINI_API_KEY가 설정되지 않았습니다");
  const policy = POLICIES[options.patience ?? "short"];
  const available = (options.models ?? summaryModels()).filter(
    (m) => (runtime.failures.get(m) ?? 0) < MAX_CONSECUTIVE_FAILURES,
  );
  if (available.length === 0) {
    throw new Error("사용 가능한 Gemini 모델이 없습니다 (연속 실패로 이번 실행에서 제외됨)");
  }
  const body = JSON.stringify({
    system_instruction: { parts: [{ text: system }] },
    contents: [{ role: "user", parts: [{ text: user }] }],
    generationConfig: { maxOutputTokens: options.maxOutputTokens ?? 8192 },
  });

  let lastError = "";
  for (const model of available) {
    for (let attempt = 0; ; attempt++) {
      const result = await callModel(runtime, model, apiKey, body, policy.timeoutMs);
      if (result.ok) {
        runtime.failures.set(model, 0);
        return result.text;
      }

      lastError = `${model} ${result.status ? `HTTP ${result.status}` : "응답 없음"}: ${result.detail}`;
      const step = nextStep(result.status, policy);
      if (step === "fatal") throw new Error(`Gemini API 오류 (${lastError})`);
      const delay = step === "retry" ? policy.delaysMs[attempt] : undefined;
      if (delay === undefined) {
        console.warn(`Gemini ${lastError.slice(0, 120)} — 다음 모델로 전환`);
        if (result.status !== 429) recordFailure(runtime, model);
        break;
      }
      console.warn(`Gemini ${result.status} (${model}) — ${delay / 1000}초 후 재시도 (${attempt + 1}/${policy.delaysMs.length})`);
      await runtime.sleep(delay);
    }
  }
  throw new Error(`Gemini API 오류 (${lastError})`);
}
