import { test } from 'node:test';
import assert from 'node:assert/strict';

const sp = await import('../server/speech.js');

test('speakClock: 24시간 → 자연스러운 시각 (고유어 시)', () => {
  assert.equal(sp.speakClock(14, 30), '오후 두 시 30분');
  assert.equal(sp.speakClock(19, 0), '저녁 일곱 시');
  assert.equal(sp.speakClock(21, 5), '밤 아홉 시 5분');
  assert.equal(sp.speakClock(12, 0), '낮 열두 시');
  assert.equal(sp.speakClock(0, 10), '밤 열두 시 10분');
  assert.equal(sp.speakClock(9, 0), '오전 아홉 시');
});

test('speakMinutes / speakSeconds: 시간은 고유어, 분은 숫자', () => {
  assert.equal(sp.speakMinutes(90), '한 시간 30분');
  assert.equal(sp.speakMinutes(120), '두 시간');
  assert.equal(sp.speakMinutes(45), '45분');
  assert.equal(sp.speakSeconds(40), '40초');
  assert.equal(sp.speakSeconds(130), '2분');
});

test('naturalizeSpeech: 이모지 · 괄호 · 따옴표 · 가운뎃점 · 시각 정리', () => {
  assert.equal(
    sp.naturalizeSpeech('▶️ 예정 60분 (종료 예정 14:30) · "마인크래프트"'),
    '예정 60분, 종료 예정 오후 두 시 30분, 마인크래프트.'
  );
  assert.equal(
    sp.naturalizeSpeech('예정 시간(60분, 14:30 종료)보다 1시간 5분 초과했습니다.'),
    '예정 시간, 60분, 오후 두 시 30분 종료 보다 한 시간 5분 초과했습니다.'
  );
  assert.equal(sp.naturalizeSpeech('✋ 지우 [양치하기] 달성 확인 요청'), '지우 양치하기 달성 확인 요청.');
  assert.equal(sp.naturalizeSpeech('시간 +30분'), '시간 플러스 30분.');
  assert.equal(sp.naturalizeSpeech(''), '');
});

test('buildSpeechText: 이름이 본문에 없으면 앞에 붙임', () => {
  assert.equal(sp.buildSpeechText({ childName: '지우', body: '테스트입니다' }), '지우, 테스트입니다.');
  assert.equal(sp.buildSpeechText({ childName: '지우', body: '지우 핸드폰 소리 테스트입니다.' }), '지우 핸드폰 소리 테스트입니다.');
  assert.equal(sp.buildSpeechText({ childName: '', body: '', title: '🔔 [소리 테스트] 부모 기기' }), '소리 테스트 부모 기기.');
});

test('타이머 이벤트 전용 문구 (조사 처리 포함)', () => {
  assert.equal(
    sp.speechSessionStarted({ childName: '지우', catLabel: '게임', plannedMinutes: 90, endHhmm: '14:30' }),
    '지우가 게임을 시작했어요. 한 시간 30분 동안 하고, 오후 두 시 30분에 끝나요.'
  );
  assert.equal(
    sp.speechSessionStarted({ childName: '민준', catLabel: '미디어', plannedMinutes: 60, endHhmm: '19:00' }),
    '민준이가 미디어를 시작했어요. 한 시간 동안 하고, 저녁 일곱 시에 끝나요.'
  );
  assert.equal(
    sp.speechWarning({ childName: '준우', catLabel: '게임', leftMinutes: 10, endHhmm: '21:05' }),
    '준우 게임 시간, 10분 남았어요. 밤 아홉 시 5분에 끝나요.'
  );
  assert.equal(
    sp.speechWarning({ childName: '준우', catLabel: '게임', leftMinutes: 5, endHhmm: '21:05', final: true }),
    '준우 게임 시간, 5분 남았어요. 이제 마무리할 시간이에요.'
  );
  assert.equal(
    sp.speechTimeUp({ childName: '준우', catLabel: '게임', inGrace: false, overtimeSeconds: 130 }),
    '준우 게임 시간이 2분 지났어요. 지금 종료해 주세요.'
  );
  assert.equal(
    sp.speechOvertimeRepeat({ childName: '준우', catLabel: '미디어', overMinutes: 65 }),
    '준우 미디어 시간이 한 시간 5분 넘었어요. 지금 바로 종료해 주세요.'
  );
  assert.equal(
    sp.speechSessionEnded({ childName: '지우', catLabel: '게임', durationSeconds: 5700, overtimeSeconds: 300, remainingSeconds: 4200 }),
    '지우가 게임을 마쳤어요. 한 시간 35분 사용했어요. 예정보다 5분 더 했어요. 이번 주 남은 시간은 한 시간 10분이에요.'
  );
  assert.equal(
    sp.speechSessionEnded({ childName: '지우', catLabel: '게임', durationSeconds: 3600, overtimeSeconds: 0, remainingSeconds: 0 }),
    '지우가 게임을 마쳤어요. 한 시간 사용했어요. 이번 주 시간은 모두 사용했어요.'
  );
});
