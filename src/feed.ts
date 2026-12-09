import { XMLParser } from "fast-xml-parser";
import type { FeedItem, SourceConfig } from "./types.js";

const parser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: "@_",
});

function asArray<T>(value: T | T[] | undefined | null): T[] {
  if (value == null) return [];
  return Array.isArray(value) ? value : [value];
}

// 속성이 있는 노드는 파서가 객체({ "#text": ... })로 만들기 때문에 양쪽 다 처리
function text(node: unknown): string {
  if (node == null) return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (typeof node === "object" && "#text" in (node as Record<string, unknown>)) {
    return String((node as Record<string, unknown>)["#text"]);
  }
  return "";
}

export function feedUrl(source: SourceConfig): string {
  if (source.type === "github-release") {
    return `https://github.com/${source.repo}/releases.atom`;
  }
  return source.url!;
}

const FEED_TIMEOUT_MS = 30_000;
/** 429·5xx·타임아웃 뒤 다시 시도하기 전 대기. Google 뉴스 429 는 무작위로 나서 대부분 재시도로 통과한다. */
const FEED_RETRY_DELAYS_MS: readonly number[] = [10_000, 20_000];
const TRANSIENT_STATUS = new Set([429, 500, 502, 503, 504]);
/** 소스 49개가 같은 호스트를 연달아 두드리는 곳만 간격을 둔다. */
const THROTTLED_HOSTS = new Set(["news.google.com"]);
const MIN_HOST_INTERVAL_MS = 1_000;
/** 기다린다고 풀리지 않는 연결 오류 — 도메인 소멸·서버 없음·인증서 문제. 실행 실패로 알려야 한다. */
const PERMANENT_NETWORK_CODES = new Set([
  "ENOTFOUND",
  "ECONNREFUSED",
  "CERT_HAS_EXPIRED",
  "ERR_TLS_CERT_ALTNAME_INVALID",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "DEPTH_ZERO_SELF_SIGNED_CERT",
]);

/**
 * 재시도까지 다 써도 풀리지 않은 일시 오류(429·5xx·타임아웃·네트워크).
 * 기준점을 건드리지 않으니 다음 실행에서 자연히 다시 가져온다 — 실행 실패로 볼 일이 아니다.
 */
export class TransientFeedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TransientFeedError";
  }
}

/** 한 실행(프로세스) 동안 유지되는 요청 상태. 테스트에서는 가짜 fetch·시계를 넣는다. */
export interface FeedRuntime {
  fetch: typeof fetch;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  /** 호스트별 마지막 요청 시각 */
  lastRequestAt: Map<string, number>;
  /** 재시도를 다 쓴 호스트 — 장애 중이면 남은 소스마다 30초씩 기다리지 않도록 이후엔 한 번만 요청 */
  degradedHosts: Set<string>;
}

export function createFeedRuntime(overrides: Partial<FeedRuntime> = {}): FeedRuntime {
  return {
    fetch: (input, init) => fetch(input, init),
    sleep: (ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
    now: Date.now,
    lastRequestAt: new Map(),
    degradedHosts: new Set(),
    ...overrides,
  };
}

const defaultRuntime = createFeedRuntime();

type RequestResult = { ok: true; text: string } | { ok: false; transient: boolean; reason: string };

async function requestOnce(url: string, host: string, runtime: FeedRuntime): Promise<RequestResult> {
  if (THROTTLED_HOSTS.has(host)) {
    const wait = (runtime.lastRequestAt.get(host) ?? -Infinity) + MIN_HOST_INTERVAL_MS - runtime.now();
    if (wait > 0) await runtime.sleep(wait);
    runtime.lastRequestAt.set(host, runtime.now());
  }
  try {
    const res = await runtime.fetch(url, {
      headers: { "user-agent": "news-digest (github.com/Southbig/news-digest)" },
      signal: AbortSignal.timeout(FEED_TIMEOUT_MS),
    });
    if (!res.ok) return { ok: false, transient: TRANSIENT_STATUS.has(res.status), reason: `HTTP ${res.status}` };
    return { ok: true, text: await res.text() };
  } catch (error) {
    // Node fetch 는 원인을 cause 에 담아 "fetch failed" 로만 던진다
    const code = (error as { cause?: { code?: unknown } })?.cause?.code;
    const reason =
      (error instanceof Error ? `${error.name}: ${error.message}` : String(error)) +
      (typeof code === "string" ? ` (${code})` : "");
    return { ok: false, transient: !(typeof code === "string" && PERMANENT_NETWORK_CODES.has(code)), reason };
  }
}

async function fetchText(url: string, runtime: FeedRuntime): Promise<string> {
  const host = new URL(url).host;
  const delays = runtime.degradedHosts.has(host) ? [] : FEED_RETRY_DELAYS_MS;
  for (let attempt = 0; ; attempt++) {
    const result = await requestOnce(url, host, runtime);
    if (result.ok) {
      runtime.degradedHosts.delete(host); // 회복했으면 다시 재시도 기회를 준다
      return result.text;
    }
    if (!result.transient) throw new Error(`피드 요청 실패 (${result.reason}): ${url}`);
    const delay = delays[attempt];
    if (delay === undefined) {
      runtime.degradedHosts.add(host);
      throw new TransientFeedError(`피드 요청 실패 (${result.reason}, ${attempt + 1}회 시도): ${url}`);
    }
    console.warn(`피드 ${result.reason} — ${delay / 1000}초 후 재시도: ${url}`);
    await runtime.sleep(delay);
  }
}

/** Atom / RSS 2.0 피드를 파싱해 최신순 항목 목록을 반환 */
export async function fetchFeed(url: string, runtime: FeedRuntime = defaultRuntime): Promise<FeedItem[]> {
  const doc = parser.parse(await fetchText(url, runtime));

  // Atom (GitHub Releases 등)
  if (doc.feed) {
    return asArray<any>(doc.feed.entry).map((entry) => {
      const links = asArray<any>(entry.link);
      const alt = links.find((l) => l["@_rel"] === "alternate") ?? links[0];
      const href = alt?.["@_href"] ?? "";
      return {
        id: text(entry.id) || href,
        title: text(entry.title),
        link: href,
        published: text(entry.updated) || text(entry.published),
        content: text(entry.content) || text(entry.summary),
      };
    });
  }

  // RSS 2.0 (블로그/뉴스 대부분)
  if (doc.rss) {
    return asArray<any>(doc.rss.channel?.item).map((item) => ({
      id: text(item.guid) || text(item.link),
      title: text(item.title),
      link: text(item.link),
      published: text(item.pubDate),
      content: text(item["content:encoded"]) || text(item.description),
    }));
  }

  throw new Error(`알 수 없는 피드 형식: ${url}`);
}
