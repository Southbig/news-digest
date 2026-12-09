import fs from "node:fs";

const STATE_FILE = "state.json";

/** 소스 이름 → 마지막으로 처리한 피드 항목 id */
export type State = Record<string, string>;

export function loadState(): State {
  if (!fs.existsSync(STATE_FILE)) return {};
  return JSON.parse(fs.readFileSync(STATE_FILE, "utf8"));
}

/**
 * 임시 파일에 쓴 뒤 이름을 바꾼다 — 기준점이 바뀔 때마다 저장하므로, 쓰는 도중 프로세스가
 * 끊겨도(단계 타임아웃) 반쯤 쓰인 state.json 이 커밋되어 다음 실행부터 파싱에 실패하는 일이 없다.
 */
export function saveState(state: State): void {
  const tmp = `${STATE_FILE}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2) + "\n");
  fs.renameSync(tmp, STATE_FILE);
}
