// 음성(TTS) 안내 문구 생성 유틸
// 알림 배너용 문구(이모지 · 괄호 · "14:30" · "·" 등)를 그대로 TTS로 읽으면 어색하므로,
// Home Assistant 웹훅에 귀로 듣기 자연스러운 `tts_message`를 별도로 실어 보낸다.

const NATIVE_ONES = ['', '한', '두', '세', '네', '다섯', '여섯', '일곱', '여덟', '아홉'];
const NATIVE_TENS = ['', '열', '스물', '서른', '마흔', '쉰', '예순', '일흔', '여든', '아흔'];

/** 1~99 → 고유어 수 관형형 ("한", "두", "열두", "스무" ...). 범위 밖은 숫자 그대로. */
export function nativeCount(n) {
  const num = Number(n);
  if (!Number.isInteger(num) || num < 1 || num > 99) return String(n);
  if (num === 20) return '스무';
  return `${NATIVE_TENS[Math.floor(num / 10)]}${NATIVE_ONES[num % 10]}`;
}

/** 마지막 글자에 받침이 있는지 (한글이 아니면 숫자 읽기 기준으로 추정) */
export function hasBatchim(word) {
  const s = String(word || '').trim();
  if (!s) return false;
  const code = s.charCodeAt(s.length - 1);
  if (code >= 0xac00 && code <= 0xd7a3) return (code - 0xac00) % 28 !== 0;
  // 숫자: 0(영),1(일),3(삼),6(육),7(칠),8(팔) → 받침 있음
  if (/[0-9]$/.test(s)) return '013678'.includes(s[s.length - 1]);
  return false;
}

const subj = (w) => `${w}${hasBatchim(w) ? '이가' : '가'}`; // 지우가 · 민준이가
const obj = (w) => `${w}${hasBatchim(w) ? '을' : '를'}`;
const copula = (w) => `${w}${hasBatchim(w) ? '이에요' : '예요'}`;

/** 24시간 시·분 → "오후 두 시 30분" 처럼 말하는 시각 */
export function speakClock(hour, minute = 0) {
  const h = Number(hour);
  const m = Number(minute);
  if (!Number.isFinite(h) || !Number.isFinite(m)) return '';
  const hh = ((Math.trunc(h) % 24) + 24) % 24;
  let period;
  if (hh === 0) period = '밤';
  else if (hh < 6) period = '새벽';
  else if (hh < 12) period = '오전';
  else if (hh === 12) period = '낮';
  else if (hh < 18) period = '오후';
  else if (hh < 21) period = '저녁';
  else period = '밤';
  const h12 = hh % 12 || 12;
  return `${period} ${nativeCount(h12)} 시${m > 0 ? ` ${Math.trunc(m)}분` : ''}`;
}

/** "14:30" → "오후 두 시 30분" (형식이 다르면 원문 반환) */
export function speakHhmm(hhmm) {
  const match = /^(\d{1,2}):(\d{2})$/.exec(String(hhmm || '').trim());
  if (!match) return String(hhmm || '');
  return speakClock(Number(match[1]), Number(match[2]));
}

/** 분 → "한 시간 30분" / "45분" */
export function speakMinutes(totalMinutes) {
  const abs = Math.abs(Math.round(Number(totalMinutes) || 0));
  const h = Math.floor(abs / 60);
  const m = abs % 60;
  if (h > 0 && m > 0) return `${nativeCount(h)} 시간 ${m}분`;
  if (h > 0) return `${nativeCount(h)} 시간`;
  return `${m}분`;
}

/** 초 → 1분 이상이면 분 단위로 말하고, 1분 미만이면 "40초" */
export function speakSeconds(totalSeconds) {
  const abs = Math.abs(Math.round(Number(totalSeconds) || 0));
  if (abs < 60) return `${abs}초`;
  return speakMinutes(Math.floor(abs / 60));
}

const EMOJI_RE = /[\p{Extended_Pictographic}\u{1F1E6}-\u{1F1FF}\u{1F3FB}-\u{1F3FF}\uFE0E\uFE0F\u200D\u20E3]/gu;

/**
 * 화면용 알림 문구를 TTS가 자연스럽게 읽도록 정리한다.
 * - 이모지 제거, "14:30" → "오후 두 시 30분", "2시간" → "두 시간"
 * - 괄호 · 대괄호 · 따옴표 · 가운뎃점(·) · 슬래시 등 → 쉼표 또는 제거
 */
export function naturalizeSpeech(text) {
  let s = String(text || '');
  if (!s.trim()) return '';

  s = s.replace(EMOJI_RE, ' ');
  // 시각: 14:30 → 오후 두 시 30분
  s = s.replace(/(^|[^\d])([01]?\d|2[0-3]):([0-5]\d)(?!\d)/g, (_, pre, h, m) => `${pre}${speakClock(Number(h), Number(m))}`);
  // 부호: +30분 → 플러스 30분, -5분 → 마이너스 5분
  s = s.replace(/(^|[^\w])\+\s?(?=\d)/g, '$1플러스 ');
  s = s.replace(/(^|[\s(:,])-(?=\d)/g, '$1마이너스 ');
  // 시간(기간): 2시간 → 두 시간
  s = s.replace(/(^|[^\d])(\d{1,2})\s*시간/g, (_, pre, n) => `${pre}${nativeCount(Number(n))} 시간`);
  // 시각: 8시 → 여덟 시, 20시 → 저녁 여덟 시 (시작 · 시즌 등은 제외)
  s = s.replace(/(^|[^\d])(\d{1,2})\s*시(?![간작즌험])/g, (_, pre, n) => {
    const num = Number(n);
    if (num >= 1 && num <= 12) return `${pre}${nativeCount(num)} 시`;
    if (num === 0 || (num > 12 && num <= 24)) return `${pre}${speakClock(num % 24, 0)}`;
    return `${pre}${n}시`;
  });
  // 범위: 10~20 → 10에서 20
  s = s.replace(/(\d)\s*~\s*(\d)/g, '$1에서 $2');
  s = s.replace(/&/g, ' 그리고 ');
  s = s.replace(/…/g, '.');
  // 따옴표 · 대괄호는 제거, 괄호 · 구분 기호는 쉼표(짧은 쉼)로
  s = s.replace(/["“”'‘’「」『』`]/g, '');
  s = s.replace(/[[\]{}<>《》〈〉]/g, ' ');
  s = s.replace(/\)(?=[가-힣])/g, ' ');
  s = s.replace(/[()·•|/→←↔~＝=:;]/g, ', ');

  // 쉼표 · 공백 정리
  s = s.replace(/\s+/g, ' ');
  s = s.replace(/\s*,\s*/g, ', ');
  s = s.replace(/(,\s*)+/g, ', ');
  s = s.replace(/,\s*([.!?])/g, '$1');
  s = s.replace(/([.!?])\s*,\s*/g, '$1 ');
  s = s.replace(/^[\s,.]+|[\s,]+$/g, '');
  if (s && !/[.!?]$/.test(s)) s += '.';
  return s;
}

/** 전용 문구가 없는 이벤트용: 본문을 정리하고 아이 이름을 앞에 붙인다. */
export function buildSpeechText({ childName = '', title = '', body = '' } = {}) {
  const spoken = naturalizeSpeech(body) || naturalizeSpeech(title);
  const name = String(childName || '').trim();
  if (!spoken) return name ? `${name}.` : '';
  if (name && !spoken.includes(name)) return `${name}, ${spoken}`;
  return spoken;
}

// ─── 타이머 이벤트 전용 문구 ─────────────────────────────────────────

export function speechSessionStarted({ childName, catLabel, plannedMinutes, endHhmm }) {
  return `${subj(childName)} ${obj(catLabel)} 시작했어요. ${speakMinutes(plannedMinutes)} 동안 하고, ${speakHhmm(endHhmm)}에 끝나요.`;
}

export function speechWarning({ childName, catLabel, leftMinutes, endHhmm, final = false }) {
  const tail = final ? '이제 마무리할 시간이에요.' : `${speakHhmm(endHhmm)}에 끝나요.`;
  return `${childName} ${catLabel} 시간, ${speakMinutes(leftMinutes)} 남았어요. ${tail}`;
}

export function speechTimeUp({ childName, catLabel, inGrace, overtimeSeconds }) {
  if (inGrace) {
    return `${childName} ${catLabel} 시간이 끝났어요. 1분 안에 종료하면 정상 종료로 처리돼요.`;
  }
  return `${childName} ${catLabel} 시간이 ${speakSeconds(overtimeSeconds)} 지났어요. 지금 종료해 주세요.`;
}

export function speechOvertimeRepeat({ childName, catLabel, overMinutes }) {
  return `${childName} ${catLabel} 시간이 ${speakMinutes(overMinutes)} 넘었어요. 지금 바로 종료해 주세요.`;
}

export function speechSessionEnded({ childName, catLabel, durationSeconds, overtimeSeconds, remainingSeconds }) {
  const parts = [`${subj(childName)} ${obj(catLabel)} 마쳤어요.`, `${speakSeconds(durationSeconds)} 사용했어요.`];
  if (overtimeSeconds > 0) parts.push(`예정보다 ${speakSeconds(overtimeSeconds)} 더 했어요.`);
  if (remainingSeconds > 0) parts.push(`이번 주 남은 시간은 ${copula(speakSeconds(remainingSeconds))}.`);
  else parts.push('이번 주 시간은 모두 사용했어요.');
  return parts.join(' ');
}
