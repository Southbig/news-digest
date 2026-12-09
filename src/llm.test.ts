import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { createLlmRuntime, FAST_MODELS, generate, QUALITY_MODELS, type LlmRuntime } from "./llm.js";

const LITE = "gemini-flash-lite-latest";
const FLASH = "gemini-flash-latest";

type Reply = { status: number; text?: string } | "timeout" | "network";

/** 모델별 응답 큐를 받아 가짜 fetch 와 호출 기록을 만든다. */
function fakeRuntime(replies: Record<string, Reply[]>, startAt = 1_000_000) {
  const calls: { model: string; hasSignal: boolean }[] = [];
  const sleeps: number[] = [];
  let clock = startAt;
  const fetchStub = (async (input: string | URL | Request, init?: RequestInit) => {
    const model = String(input).match(/models\/(.+?):generateContent/)![1];
    calls.push({ model, hasSignal: init?.signal instanceof AbortSignal });
    const reply = replies[model]?.shift();
    if (!reply) throw new Error(`예상하지 못한 호출: ${model}`);
    if (reply === "timeout") throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
    if (reply === "network") throw new TypeError("fetch failed");
    if (reply.status !== 200) return new Response("{}", { status: reply.status });
    return new Response(
      JSON.stringify({ candidates: [{ content: { parts: [{ text: reply.text ?? "요약" }] } }] }),
      { status: 200 },
    );
  }) as typeof fetch;
  const runtime: LlmRuntime = createLlmRuntime({
    fetch: fetchStub,
    sleep: async (ms) => {
      sleeps.push(ms);
      clock += ms;
    },
    now: () => clock,
  });
  return { runtime, calls, sleeps, advance: (ms: number) => (clock += ms) };
}

beforeEach(() => {
  process.env.GEMINI_API_KEY = "test-key";
  delete process.env.SUMMARY_MODEL;
});

test("기사 요약은 lite 모델을 먼저 쓴다", async () => {
  const { runtime, calls } = fakeRuntime({ [LITE]: [{ status: 200, text: "lite 요약" }] });

  const text = await generate("sys", "user", {}, runtime);

  assert.equal(text, "lite 요약");
  assert.deepEqual(calls.map((c) => c.model), [LITE]);
  assert.equal(FAST_MODELS[0], LITE);
});

test("주간 리포트용 모델 순서는 flash 가 먼저다", () => {
  assert.deepEqual([...QUALITY_MODELS], [FLASH, LITE]);
});

test("모든 요청에 타임아웃 signal 을 붙인다", async () => {
  const { runtime, calls } = fakeRuntime({ [LITE]: [{ status: 200 }] });

  await generate("sys", "user", {}, runtime);

  assert.equal(calls[0].hasSignal, true);
});

test("타임아웃이면 같은 모델을 재시도하지 않고 바로 다음 모델로 넘어간다", async () => {
  const { runtime, calls, sleeps } = fakeRuntime({
    [LITE]: ["timeout"],
    [FLASH]: [{ status: 200, text: "flash 요약" }],
  });

  const text = await generate("sys", "user", {}, runtime);

  assert.equal(text, "flash 요약");
  assert.deepEqual(calls.map((c) => c.model), [LITE, FLASH]);
  assert.deepEqual(sleeps.filter((ms) => ms >= 5_000), [], "재시도 대기 없이 넘어가야 한다");
});

test("네트워크 오류도 예외로 새지 않고 다음 모델로 넘어간다", async () => {
  const { runtime, calls } = fakeRuntime({
    [LITE]: ["network"],
    [FLASH]: [{ status: 200, text: "flash 요약" }],
  });

  assert.equal(await generate("sys", "user", {}, runtime), "flash 요약");
  assert.deepEqual(calls.map((c) => c.model), [LITE, FLASH]);
});

test("기사 요약에서 429 를 받으면 기다리지 않고 다음 모델로 넘어간다", async () => {
  const { runtime, calls, sleeps } = fakeRuntime({
    [LITE]: [{ status: 429 }],
    [FLASH]: [{ status: 200, text: "flash 요약" }],
  });

  assert.equal(await generate("sys", "user", {}, runtime), "flash 요약");
  assert.deepEqual(calls.map((c) => c.model), [LITE, FLASH]);
  assert.deepEqual(sleeps.filter((ms) => ms >= 5_000), []);
});

test("503 은 같은 모델에서 5초·15초 간격으로 재시도한 뒤 다음 모델로 넘어간다", async () => {
  const { runtime, calls, sleeps } = fakeRuntime({
    [LITE]: [{ status: 503 }, { status: 503 }, { status: 503 }],
    [FLASH]: [{ status: 200, text: "flash 요약" }],
  });

  assert.equal(await generate("sys", "user", {}, runtime), "flash 요약");
  assert.deepEqual(calls.map((c) => c.model), [LITE, LITE, LITE, FLASH]);
  assert.deepEqual(sleeps.filter((ms) => ms >= 5_000), [5_000, 15_000]);
});

test("재시도 대상이 아닌 오류(400)는 즉시 실패한다", async () => {
  const { runtime, calls } = fakeRuntime({ [LITE]: [{ status: 400 }] });

  await assert.rejects(generate("sys", "user", {}, runtime), /HTTP 400/);
  assert.deepEqual(calls.map((c) => c.model), [LITE]);
});

test("연속 3번 실패한 모델은 이번 실행 동안 건너뛴다", async () => {
  const { runtime, calls } = fakeRuntime({
    [LITE]: ["timeout", "timeout", "timeout"],
    [FLASH]: [{ status: 200 }, { status: 200 }, { status: 200 }, { status: 200 }],
  });

  for (let i = 0; i < 4; i++) await generate("sys", "user", {}, runtime);

  assert.deepEqual(calls.map((c) => c.model), [LITE, FLASH, LITE, FLASH, LITE, FLASH, FLASH]);
});

test("성공하면 연속 실패 횟수가 초기화된다", async () => {
  const { runtime, calls } = fakeRuntime({
    [LITE]: ["timeout", "timeout", { status: 200 }, "timeout", { status: 200 }],
    [FLASH]: [{ status: 200 }, { status: 200 }, { status: 200 }],
  });

  for (let i = 0; i < 5; i++) await generate("sys", "user", {}, runtime);

  // 2번 실패 → 성공(초기화) → 1번 실패 → 다시 lite 를 시도해야 한다
  assert.deepEqual(calls.map((c) => c.model), [LITE, FLASH, LITE, FLASH, LITE, LITE, FLASH, LITE]);
});

test("모든 모델이 연속 실패로 빠지면 호출 없이 바로 실패한다", async () => {
  const { runtime, calls } = fakeRuntime({
    [LITE]: ["timeout", "timeout", "timeout"],
    [FLASH]: ["timeout", "timeout", "timeout"],
  });
  for (let i = 0; i < 3; i++) await assert.rejects(generate("sys", "user", {}, runtime));
  const before = calls.length;

  await assert.rejects(generate("sys", "user", {}, runtime), /사용 가능한 Gemini 모델이 없습니다/);
  assert.equal(calls.length, before);
});

test("호출 사이에 최소 간격을 둔다 (무료 등급 분당 한도 보호)", async () => {
  const { runtime, sleeps, advance } = fakeRuntime({ [LITE]: [{ status: 200 }, { status: 200 }] });

  await generate("sys", "user", {}, runtime);
  advance(2_000);
  await generate("sys", "user", {}, runtime);

  assert.deepEqual(sleeps, [4_000]);
});

test("SUMMARY_MODEL 로 기사 요약의 1순위 모델을 바꿀 수 있다", async () => {
  process.env.SUMMARY_MODEL = "custom-model";
  const { runtime, calls } = fakeRuntime({ "custom-model": [{ status: 200 }] });

  await generate("sys", "user", {}, runtime);

  assert.deepEqual(calls.map((c) => c.model), ["custom-model"]);
});

test("주간 리포트(patience long)는 429 도 같은 모델에서 재시도한다", async () => {
  const { runtime, calls, sleeps } = fakeRuntime({
    [FLASH]: [{ status: 429 }, { status: 200, text: "리포트" }],
  });

  const text = await generate("sys", "user", { patience: "long", models: QUALITY_MODELS }, runtime);

  assert.equal(text, "리포트");
  assert.deepEqual(calls.map((c) => c.model), [FLASH, FLASH]);
  assert.deepEqual(sleeps.filter((ms) => ms >= 5_000), [10_000]);
});

test("429 는 연속 실패로 세지 않는다 (분당 한도는 잠깐 뒤 풀린다)", async () => {
  const { runtime, calls } = fakeRuntime({
    [LITE]: [{ status: 429 }, { status: 429 }, { status: 429 }, { status: 200 }],
    [FLASH]: [{ status: 200 }, { status: 200 }, { status: 200 }],
  });

  for (let i = 0; i < 4; i++) await generate("sys", "user", {}, runtime);

  assert.deepEqual(calls.map((c) => c.model), [LITE, FLASH, LITE, FLASH, LITE, FLASH, LITE]);
});

test("모델을 찾을 수 없으면(404) 다음 모델로 넘어간다", async () => {
  const { runtime, calls } = fakeRuntime({
    [LITE]: [{ status: 404 }],
    [FLASH]: [{ status: 200, text: "flash 요약" }],
  });

  assert.equal(await generate("sys", "user", {}, runtime), "flash 요약");
  assert.deepEqual(calls.map((c) => c.model), [LITE, FLASH]);
});
