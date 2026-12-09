import { test } from "node:test";
import assert from "node:assert/strict";
import { createFeedRuntime, fetchFeed, TransientFeedError, type FeedRuntime } from "./feed.js";

const GOOGLE = "https://news.google.com/rss/search?q=반도체&hl=ko&gl=KR&ceid=KR:ko";
const GOOGLE_2 = "https://news.google.com/rss/search?q=조선&hl=ko&gl=KR&ceid=KR:ko";
const GITHUB = "https://github.com/vitejs/vite/releases.atom";

const RSS = `<?xml version="1.0"?><rss><channel>
<item><guid>a1</guid><title>기사 1</title><link>https://example.com/1</link><pubDate>Tue, 08 Dec 2026 10:00:00 GMT</pubDate></item>
</channel></rss>`;

type Reply = number | "timeout" | "network" | "dns";

function fakeRuntime(replies: Reply[], startAt = 1_000_000) {
  const urls: string[] = [];
  const signals: boolean[] = [];
  const sleeps: number[] = [];
  let clock = startAt;
  const fetchStub = (async (input: string | URL | Request, init?: RequestInit) => {
    urls.push(String(input));
    signals.push(init?.signal instanceof AbortSignal);
    const reply = replies.shift();
    if (reply === undefined) throw new Error("예상하지 못한 호출");
    if (reply === "timeout") throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
    if (reply === "network") throw new TypeError("fetch failed");
    if (reply === "dns") {
      const cause = Object.assign(new Error("getaddrinfo ENOTFOUND gone.example"), { code: "ENOTFOUND" });
      throw new TypeError("fetch failed", { cause });
    }
    return new Response(reply === 200 ? RSS : "", { status: reply });
  }) as typeof fetch;
  const runtime: FeedRuntime = createFeedRuntime({
    fetch: fetchStub,
    sleep: async (ms) => {
      sleeps.push(ms);
      clock += ms;
    },
    now: () => clock,
  });
  return { runtime, urls, signals, sleeps, advance: (ms: number) => (clock += ms) };
}

test("정상 응답이면 항목을 파싱해 돌려주고 타임아웃 signal 을 붙인다", async () => {
  const { runtime, signals } = fakeRuntime([200]);

  const items = await fetchFeed(GOOGLE, runtime);

  assert.equal(items[0].title, "기사 1");
  assert.deepEqual(signals, [true]);
});

test("429 를 받으면 10초 뒤 다시 시도한다", async () => {
  const { runtime, urls, sleeps } = fakeRuntime([429, 200]);

  const items = await fetchFeed(GOOGLE, runtime);

  assert.equal(items.length, 1);
  assert.equal(urls.length, 2);
  assert.deepEqual(sleeps, [10_000]);
});

test("재시도까지 모두 일시적 오류면 TransientFeedError 를 던진다", async () => {
  const { runtime, urls, sleeps } = fakeRuntime([429, 503, "timeout"]);

  await assert.rejects(fetchFeed(GOOGLE, runtime), TransientFeedError);
  assert.equal(urls.length, 3);
  assert.deepEqual(sleeps, [10_000, 20_000]);
});

test("네트워크 오류도 일시적 오류로 보고 재시도한다", async () => {
  const { runtime, urls } = fakeRuntime(["network", 200]);

  await fetchFeed(GITHUB, runtime);

  assert.equal(urls.length, 2);
});

test("404 같은 오류는 재시도하지 않고 일반 오류로 던진다 (설정 문제)", async () => {
  const { runtime, urls } = fakeRuntime([404]);

  await assert.rejects(fetchFeed(GITHUB, runtime), (error: unknown) => {
    assert.ok(error instanceof Error);
    assert.ok(!(error instanceof TransientFeedError));
    assert.match(error.message, /HTTP 404/);
    return true;
  });
  assert.equal(urls.length, 1);
});

test("재시도를 다 쓴 호스트는 이번 실행 동안 재시도 없이 한 번만 요청한다", async () => {
  const { runtime, urls } = fakeRuntime([503, 503, 503, 503]);
  await assert.rejects(fetchFeed(GOOGLE, runtime), TransientFeedError);

  await assert.rejects(fetchFeed(GOOGLE_2, runtime), TransientFeedError);

  assert.equal(urls.length, 4);
});

test("Google 뉴스 요청 사이에는 최소 1초 간격을 둔다", async () => {
  const { runtime, sleeps, advance } = fakeRuntime([200, 200]);

  await fetchFeed(GOOGLE, runtime);
  advance(300);
  await fetchFeed(GOOGLE_2, runtime);

  assert.deepEqual(sleeps, [700]);
});

test("Google 뉴스가 아닌 피드는 간격을 두지 않는다", async () => {
  const { runtime, sleeps } = fakeRuntime([200, 200]);

  await fetchFeed(GITHUB, runtime);
  await fetchFeed(GITHUB, runtime);

  assert.deepEqual(sleeps, []);
});

test("도메인이 없어진 피드(DNS 실패)는 일시 오류가 아니라 실패로 알린다", async () => {
  const { runtime, urls } = fakeRuntime(["dns"]);

  await assert.rejects(fetchFeed(GITHUB, runtime), (error: unknown) => {
    assert.ok(error instanceof Error && !(error instanceof TransientFeedError));
    assert.match(error.message, /ENOTFOUND/);
    return true;
  });
  assert.equal(urls.length, 1);
});

test("재시도를 다 쓴 호스트도 한 번 성공하면 다시 재시도한다", async () => {
  const { runtime, urls } = fakeRuntime([503, 503, 503, 200, 429, 200]);
  await assert.rejects(fetchFeed(GOOGLE, runtime), TransientFeedError);
  await fetchFeed(GOOGLE_2, runtime);

  await fetchFeed(GOOGLE, runtime);

  assert.equal(urls.length, 6);
});
