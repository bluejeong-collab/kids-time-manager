import {
  apiFetch,
  ensureServiceWorker,
  getCurrentPushStatus,
  subscribeWebPush,
  detectDeviceLabel,
  isIosDevice,
  isStandalonePwa,
  isWebAuthnSupported,
  registerPasskeyBiometric,
  loginWithPasskeyBiometric,
} from '../utils/api.js';
import {
  formatClock,
  formatMinutesLabel,
  formatSecondsSummary,
  formatKstTime,
  formatKstDateTime,
  formatKstDateKey,
  formatKstDayLabel,
  getTodayKstDateStr,
  escapeHtml,
  OVERTIME_GRACE_SECONDS,
  computeOvertimeSeconds,
} from '../utils/format.js';
import { showToast } from '../components/toast.js';
import {
  DESIGN_STYLES,
  BUTTON_THEMES,
  applyDesignStyle,
  applyButtonTheme,
  applyColorMode,
  getDesignStylePreference,
  getButtonThemePreference,
  getColorModePreference,
  getResolvedColorScheme,
  toggleQuickDarkLight,
} from '../utils/theme.js';
import { ICONS } from '../utils/icons.js';

export function mountParentView(root) {
  root.className = 'app-shell';

  const ui = {
    auth: null, // { authenticated, actor, pin_is_default, passkey_count }
    loginActor: localStorage.getItem('ktm_last_actor') || '아빠',
    loginPin: '',
    overview: null,
    serverOffsetMs: 0,
    sseConnected: false,
    activeTab: 'overview', // 'overview' | 'records' | 'settings'
    settingsSubTab: (() => {
      try {
        const saved = sessionStorage.getItem('ktm_settings_subtab');
        return ['alerts', 'ha', 'devices', 'security', 'display'].includes(saved) ? saved : 'alerts';
      } catch {
        return 'alerts';
      }
    })(),
    prevTabIdx: 0,
    weekMode: 'current', // 'current' | 'previous'
    prevWeekData: {}, // { [childId]: weekResp }
    recordsChildFilter: 'all', // 'all' | childId
    recordsTypeFilter: 'all', // 'all' | 'session' | 'adjust'
    recordsViewMode: 'table', // 'table' | 'grouped'
    modal: null, // null | { type: 'adjust', childId } | { type: 'holiday', childId } | { type: 'child_settings', childId } | { type: 'sound_test', childId: null } | { type: 'tablet_settings', tabletId }
    adjustDraft: { delta_minutes: 30, sign: 1, reason: '' },
    holidayDraft: { child_ids: [], holiday_date: getTodayKstDateStr(), title: '', bonus_minutes: 60 },
    childSettingsDraft: { name: '', default_weekly_minutes: 240, weekday_allowed: false, apply_to_current_week: true },
    tabletSettingsDraft: { name: '', device_type: 'tablet', default_child_id: '', allow_switch: false },
    pushStatus: { supported: true, permission: 'default', subscribed: false },
    busy: false,
  };

  function setSettingsSubTab(subtab) {
    const valid = ['alerts', 'ha', 'devices', 'security', 'display'];
    if (!valid.includes(subtab)) return;
    ui.settingsSubTab = subtab;
    try {
      sessionStorage.setItem('ktm_settings_subtab', subtab);
    } catch {
      // ignore storage errors
    }
  }

  let eventSource = null;
  let tickTimer = null;
  let fallbackPollTimer = null;
  let lastPhaseMap = {};

  function nowServerMs() {
    return Date.now() + ui.serverOffsetMs;
  }

  function playParentBrowserSoundTest() {
    let playedAudio = false;
    try {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (AudioCtx) {
        const ctx = new AudioCtx();
        const now = ctx.currentTime;
        const playTone = (freq, startOffset, dur) => {
          const osc = ctx.createOscillator();
          const gain = ctx.createGain();
          osc.type = 'sine';
          osc.frequency.setValueAtTime(freq, now + startOffset);
          gain.gain.setValueAtTime(0.001, now + startOffset);
          gain.gain.exponentialRampToValueAtTime(0.22, now + startOffset + 0.02);
          gain.gain.exponentialRampToValueAtTime(0.001, now + startOffset + dur);
          osc.connect(gain);
          gain.connect(ctx.destination);
          osc.start(now + startOffset);
          osc.stop(now + startOffset + dur);
        };
        playTone(659.25, 0, 0.16);
        playTone(880, 0.18, 0.24);
        setTimeout(() => ctx.close().catch(() => {}), 800);
        playedAudio = true;
      }
    } catch {
      // ignore blocked Web Audio
    }

    let spoke = false;
    try {
      if ('speechSynthesis' in window && typeof SpeechSynthesisUtterance !== 'undefined') {
        window.speechSynthesis.cancel();
        const utter = new SpeechSynthesisUtterance('주말 시간 관리 부모 앱 소리 테스트입니다.');
        utter.lang = 'ko-KR';
        utter.rate = 1.0;
        window.speechSynthesis.speak(utter);
        spoke = true;
      }
    } catch {
      // ignore speech synthesis errors
    }

    if (playedAudio || spoke) {
      showToast('이 기기에서 테스트 알림음과 음성을 재생했습니다.');
    } else {
      showToast('이 브라우저에서는 소리 재생이 제한되어 있습니다.', true);
    }
  }

  async function refreshAuthAndData() {
    try {
      const auth = await apiFetch('/api/parent/auth/status');
      ui.auth = auth;
      if (auth.authenticated) {
        await loadOverview();
        connectSse();
      } else {
        render();
      }
    } catch (err) {
      showToast(err.message, true);
    }
  }

  async function loadOverview() {
    try {
      const data = await apiFetch('/api/parent/overview');
      ui.overview = data;
      ui.serverOffsetMs = (data.server_now_ms || Date.now()) - Date.now();
      ui.pushStatus = await getCurrentPushStatus();
      if (ui.weekMode === 'previous') {
        await loadPreviousWeeks();
      }
      render();
    } catch (err) {
      if (err.status === 401) {
        ui.auth = { ...ui.auth, authenticated: false };
        if (eventSource) eventSource.close();
        render();
      } else {
        showToast(err.message, true);
      }
    }
  }

  async function loadPreviousWeeks() {
    if (!ui.overview) return;
    const tasks = ui.overview.previous_weeks.map(async (pw) => {
      if (!pw.summary?.week_start) {
        ui.prevWeekData[pw.child_id] = { exists: false };
        return;
      }
      const res = await apiFetch(`/api/parent/children/${pw.child_id}/week/${pw.summary.week_start}`);
      ui.prevWeekData[pw.child_id] = res;
    });
    await Promise.all(tasks);
  }

  function connectSse() {
    if (eventSource) eventSource.close();
    eventSource = new EventSource('/api/parent/events');
    eventSource.addEventListener('ready', () => {
      ui.sseConnected = true;
      const dot = root.querySelector('[data-conn-dot]');
      if (dot) dot.className = 'live-dot';
    });
    eventSource.addEventListener('update', () => {
      loadOverview();
    });
    eventSource.onerror = () => {
      ui.sseConnected = false;
      const dot = root.querySelector('[data-conn-dot]');
      if (dot) dot.className = 'live-dot offline';
    };
  }

  function ensureSseConnected() {
    if (!ui.auth?.authenticated) return;
    if (!eventSource || eventSource.readyState === EventSource.CLOSED || !ui.sseConnected) {
      connectSse();
    }
  }

  function computeSnapLive(snap) {
    const now = nowServerMs();
    const s = snap.active_session;
    let activeElapsed = 0;
    let remainingPlanned = 0;
    let rawOverSec = 0;
    let overtimeSec = 0;
    let isGrace = false;
    let graceRemainingSec = 0;
    let alertPhase = 'normal';

    if (s) {
      activeElapsed = Math.max(0, Math.floor((now - s.started_at) / 1000));
      const plannedSec = s.planned_minutes * 60;
      remainingPlanned = plannedSec - activeElapsed;
      rawOverSec = Math.max(0, activeElapsed - plannedSec);
      overtimeSec = computeOvertimeSeconds(activeElapsed, s.planned_minutes);
      const isOvertime = overtimeSec > 0;
      isGrace = remainingPlanned <= 0 && !isOvertime;
      graceRemainingSec = isGrace ? Math.max(0, OVERTIME_GRACE_SECONDS - rawOverSec) : 0;
      if (isOvertime) alertPhase = 'overtime';
      else if (isGrace) alertPhase = 'grace';
      else if (remainingPlanned <= 300) alertPhase = 'warn_5';
      else if (remainingPlanned <= 600 && s.planned_minutes > 10) alertPhase = 'warn_10';
    }

    const totalAllowedSec = snap.week.total_allowed_minutes * 60;
    const totalUsedSec = snap.week.completed_used_seconds + activeElapsed;
    const remainingWeeklySec = totalAllowedSec - totalUsedSec;

    return {
      activeElapsed,
      remainingPlanned,
      rawOverSec,
      overtimeSec,
      isGrace,
      graceRemainingSec,
      alertPhase,
      totalAllowedSec,
      totalUsedSec,
      remainingWeeklySec,
    };
  }

  function tickLiveTimers() {
    if (!ui.auth?.authenticated || !ui.overview || ui.weekMode !== 'current') return;

    let phaseChanged = false;
    for (const snap of ui.overview.children) {
      const m = computeSnapLive(snap);
      const cid = snap.child.id;
      if (lastPhaseMap[cid] !== undefined && lastPhaseMap[cid] !== m.alertPhase) {
        phaseChanged = true;
      }
      lastPhaseMap[cid] = m.alertPhase;

      const setEl = (key, text) => {
        const el = root.querySelector(`[data-parent-live="${cid}-${key}"]`);
        if (el) el.textContent = text;
      };

      setEl('weekly-remaining', formatSecondsSummary(m.remainingWeeklySec));
      setEl('weekly-used', formatSecondsSummary(m.totalUsedSec));
      setEl('session-elapsed', formatClock(m.activeElapsed));
      setEl('session-planned-left', formatClock(Math.max(0, m.remainingPlanned)));
      setEl('session-grace-left', formatClock(m.graceRemainingSec));
      setEl('session-overtime', `+${formatClock(m.overtimeSec)}`);
      setEl('banner-overtime', `+${formatClock(m.overtimeSec)}`);

      const bar = root.querySelector(`[data-parent-live="${cid}-progress"]`);
      if (bar && m.totalAllowedSec > 0) {
        const pct = Math.min(100, Math.max(0, (m.totalUsedSec / m.totalAllowedSec) * 100));
        bar.style.width = `${pct.toFixed(1)}%`;
      }

      const ring = root.querySelector(`[data-parent-live="${cid}-ring"]`);
      const ringTxt = root.querySelector(`[data-parent-live="${cid}-ring-pct"]`);
      if (ring && m.totalAllowedSec > 0) {
        const remRatio = Math.min(1, Math.max(0, m.remainingWeeklySec / m.totalAllowedSec));
        const circ = 163.36;
        ring.style.strokeDashoffset = (circ * (1 - remRatio)).toFixed(2);
        if (ringTxt) ringTxt.textContent = `${Math.round(remRatio * 100)}%`;
      }
    }

    if (phaseChanged && !ui.modal && ui.activeTab === 'overview') {
      render();
    }
  }

  function renderLogin() {
    const { pin_is_default, passkey_count } = ui.auth || {};
    const isDark = getResolvedColorScheme() === 'dark';
    return `
      <div class="login-wrap">
        <div class="card" style="padding: 24px 20px;">
          <div class="aurora-orb blue"></div>
          <div style="display:flex; justify-content:flex-end; margin-bottom:2px;">
            <button type="button" class="icon-btn-theme" data-action="toggle-theme" aria-label="화면 테마 전환" title="${isDark ? '라이트 모드로' : '다크 모드로'}">
              ${isDark ? ICONS.sun : ICONS.moon}
            </button>
          </div>
          <div style="text-align:center; margin-bottom: 18px;">
            <img src="/icons/parent-180.png" alt="부모 앱 아이콘" class="brand-mark" style="width:56px; height:56px; border-radius:16px; margin-bottom: 10px;" />
            <h1 class="top-title" style="font-size: 21px;">주말 시간 관리 (부모)</h1>
            <p class="helper-text">지우 · 준우의 주말 미디어·게임 시간을 관리합니다.</p>
          </div>

          ${
            pin_is_default
              ? `<div class="banner banner-info" style="font-size:12.5px;">
                   <div>초기 PIN은 <strong>1234</strong>입니다. 로그인 후 설정에서 PIN 변경 및 지문/Face ID를 등록해 주세요.</div>
                 </div>`
              : ''
          }

          <div class="form-group">
            <label class="form-label">사용자 선택 (기록에 표시됩니다)</label>
            <div class="choice-grid-2">
              <button type="button" class="choice-card ${ui.loginActor === '아빠' ? 'selected-primary' : ''}" data-action="pick-login-actor" data-val="아빠">
                ${ICONS.user}<span>아빠</span>
              </button>
              <button type="button" class="choice-card ${ui.loginActor === '엄마' ? 'selected-primary' : ''}" data-action="pick-login-actor" data-val="엄마">
                ${ICONS.user}<span>엄마</span>
              </button>
            </div>
          </div>

          <form id="pin-login-form">
            <div class="form-group">
              <label class="form-label" for="parent-pin-input">부모 PIN 번호</label>
              <input
                type="password"
                id="parent-pin-input"
                class="input pin-input"
                inputmode="numeric"
                pattern="[0-9]*"
                maxlength="8"
                placeholder="••••"
                value="${escapeHtml(ui.loginPin)}"
                autocomplete="current-password"
              />
            </div>

            <button type="submit" class="btn btn-lg btn-primary" ${ui.busy ? 'disabled' : ''}>
              ${ui.busy ? '확인 중...' : 'PIN으로 잠금 해제'}
            </button>
          </form>

          ${
            passkey_count > 0 && isWebAuthnSupported()
              ? `
                <div class="divider"></div>
                <button type="button" class="btn btn-lg btn-outline" id="passkey-login-btn" data-action="passkey-login" style="width:100%;">
                  ${ICONS.fingerprint}<span>지문 / Face ID로 잠금 해제</span>
                </button>
              `
              : ''
          }
        </div>
      </div>
    `;
  }

  function renderPushBanner() {
    if (ui.pushStatus.subscribed) return '';
    if (isIosDevice() && !isStandalonePwa()) {
      return `
        <div class="banner banner-info">
          <div>
            <strong>아이폰 알림을 받으려면 홈 화면에 추가해 주세요</strong><br />
            사파리 공유 버튼(□↑) → <strong>홈 화면에 추가</strong> 후 홈 화면 아이콘에서 열면 실시간 알림을 받을 수 있어요.
          </div>
        </div>
      `;
    }
    if (ui.pushStatus.supported && ui.pushStatus.permission !== 'denied') {
      return `
        <div class="banner banner-info">
          <div><strong>이 기기(${escapeHtml(ui.auth.actor)}) 푸시 알림이 꺼져 있어요</strong><br />아이들의 시작/종료/초과 알림을 실시간으로 받아보세요.</div>
          <button type="button" class="btn btn-sm btn-primary" data-action="enable-push">알림 켜기</button>
        </div>
      `;
    }
    return '';
  }

  function renderSundayCarryoverSection() {
    const prompts = ui.overview.children.filter((s) => s.sunday_carryover?.eligible);
    if (prompts.length === 0) return '';

    return `
      <div class="card" style="margin-bottom: 14px; border-color: #93c5fd; background: #f8fbff;">
        <div class="flex-between" style="margin-bottom: 10px;">
          <div>
            <strong style="font-size: 15px; color: #1e3a8a;">📅 일요일 저녁 정산 · 다음 주 이월 선택</strong>
            <div class="helper-text" style="margin-top:2px;">월요일 00:00 리셋 시 최종 잔여/초과 시간 기준으로 반영됩니다. (미선택 시 이월 안 함)</div>
          </div>
        </div>
        <div class="list-stack">
          ${prompts
            .map((s) => {
              const proj = s.sunday_carryover.projected_minutes;
              const choice = s.sunday_carryover.current_choice;
              const label = proj > 0 ? `+${proj}분 남음` : `${proj}분 초과`;
              return `
                <div class="list-item" style="align-items: center;">
                  <div class="list-item-main">
                    <div class="list-item-title">
                      <span>${escapeHtml(s.child.name)}</span>
                      <span class="badge ${proj > 0 ? 'badge-ok' : 'badge-danger'} tabular">${label}</span>
                    </div>
                    <div class="list-item-meta">
                      현재 선택: ${
                        choice === 'apply'
                          ? `다음 주 이월 적용 (${escapeHtml(s.sunday_carryover.decided_by || '부모')})`
                          : choice === 'skip'
                            ? `이월 안 함 (${escapeHtml(s.sunday_carryover.decided_by || '부모')})`
                            : '아직 미선택 (기본: 이월 안 함)'
                      }
                    </div>
                  </div>
                  <div style="display:flex; gap:6px; flex-wrap:wrap; justify-content:flex-end;">
                    <button type="button" class="btn btn-xs ${choice === 'apply' ? 'btn-primary' : 'btn-outline'}" data-action="set-carryover" data-child-id="${s.child.id}" data-choice="apply">
                      ${proj > 0 ? '이월 적용' : '차감 이월'}
                    </button>
                    <button type="button" class="btn btn-xs ${choice === 'skip' ? 'btn-primary' : 'btn-outline'}" data-action="set-carryover" data-child-id="${s.child.id}" data-choice="skip">
                      이월 안 함
                    </button>
                  </div>
                </div>
              `;
            })
            .join('')}
        </div>
      </div>
    `;
  }

  function renderChildCardCurrent(snap) {
    const m = computeSnapLive(snap);
    const cid = snap.child.id;
    lastPhaseMap[cid] = m.alertPhase;

    const { child, week, availability, active_session: s } = snap;
    const isOver = m.alertPhase === 'overtime';
    const isGrace = m.alertPhase === 'grace';
    const isWarn5 = m.alertPhase === 'warn_5';
    const pct = m.totalAllowedSec > 0 ? Math.min(100, Math.max(0, (m.totalUsedSec / m.totalAllowedSec) * 100)) : 100;
    const barClass = m.remainingWeeklySec <= 0 || isOver ? 'danger' : pct >= 80 ? 'warn' : '';

    const breakdownParts = [`기본 ${week.base_minutes}분`];
    if (week.carryover_minutes !== 0) {
      breakdownParts.push(`이월 ${week.carryover_minutes > 0 ? '+' : ''}${week.carryover_minutes}분`);
    }
    if (week.holiday_bonus_minutes > 0) {
      breakdownParts.push(`공휴일 +${week.holiday_bonus_minutes}분`);
    }
    if (week.manual_adjustment_minutes !== 0) {
      breakdownParts.push(`가감 ${week.manual_adjustment_minutes > 0 ? '+' : ''}${week.manual_adjustment_minutes}분`);
    }

    let statusBadge = '';
    if (s) {
      statusBadge = isOver
        ? `<span class="badge badge-danger">${ICONS.alert}<span>시간 초과</span></span>`
        : isGrace
          ? `<span class="badge badge-warn">${ICONS.clock}<span>종료 확인 중</span></span>`
          : isWarn5
            ? `<span class="badge badge-warn">${ICONS.clock}<span>5분 전</span></span>`
            : `<span class="badge badge-ok">${ICONS.play}<span>사용 중</span></span>`;
    } else if (availability.can_start) {
      statusBadge = '<span class="badge badge-neutral">대기 중 (사용 가능)</span>';
    } else {
      statusBadge = `<span class="badge badge-neutral">${availability.is_weekend || availability.is_holiday_today ? '시간 소진' : '평일 잠금'}</span>`;
    }

    let runningBox = '';
    if (s) {
      const catBadge =
        s.category === 'game'
          ? `<span class="badge badge-game">${ICONS.gamepad}<span>게임</span></span>`
          : `<span class="badge badge-media">${ICONS.tv}<span>미디어</span></span>`;
      const devBadge = s.started_device_label
        ? `<span class="badge badge-neutral" style="padding:2px 7px; font-size:11px;">${ICONS.tablet}<span>${escapeHtml(s.started_device_label)}</span></span>`
        : '';

      if (isOver) {
        runningBox = `
          <div style="background:var(--danger-soft); border:1.5px solid var(--danger-border); border-radius:14px; padding:12px; margin-bottom:12px;">
            <div class="flex-between" style="flex-wrap:wrap; gap:6px;">
              <div style="display:flex; align-items:center; gap:6px; flex-wrap:wrap;">
                ${catBadge}
                <strong style="color:var(--danger); font-size:14px;">${escapeHtml(s.planned_detail)}</strong>
                ${devBadge}
              </div>
              <button type="button" class="btn btn-xs btn-danger" data-action="force-end" data-session-id="${s.id}" data-child-name="${escapeHtml(child.name)}">
                원격 종료
              </button>
            </div>
            <div class="flex-between" style="margin-top:8px;">
              <span style="font-size:12.5px; color:var(--danger);">예정 ${s.planned_minutes}분 (${formatKstTime(s.planned_end_at)} 종료 예정)</span>
              <span class="tabular" style="font-size:20px; font-weight:850; color:var(--danger);" data-parent-live="${cid}-session-overtime">
                +${formatClock(m.overtimeSec)}
              </span>
            </div>
            <div class="helper-text" style="color:var(--danger); margin-top:2px;">
              총 경과 <strong class="tabular" data-parent-live="${cid}-session-elapsed">${formatClock(m.activeElapsed)}</strong> (초과 경고 중)
            </div>
          </div>
        `;
      } else if (isGrace) {
        runningBox = `
          <div class="running-panel is-caution" style="margin-top:0; margin-bottom:12px;">
            <div class="flex-between" style="flex-wrap:wrap; gap:6px;">
              <div style="display:flex; align-items:center; gap:6px; flex-wrap:wrap;">
                ${catBadge}
                <strong style="font-size:13.5px;">${escapeHtml(s.planned_detail)}</strong>
                ${devBadge}
              </div>
              <button type="button" class="btn btn-xs btn-outline" data-action="force-end" data-session-id="${s.id}" data-child-name="${escapeHtml(child.name)}">
                원격 종료
              </button>
            </div>
            <div class="flex-between" style="margin-top:8px;">
              <span class="helper-text" style="margin:0; color:var(--warn-ink);">예정 ${s.planned_minutes}분 종료 · 1분 내 종료 시 정상</span>
              <span class="tabular" style="font-size:18px; font-weight:800; color:var(--warn);">
                유예 <span data-parent-live="${cid}-session-grace-left">${formatClock(m.graceRemainingSec)}</span>
              </span>
            </div>
            <div class="helper-text" style="margin-top:2px;">
              경과 <strong class="tabular" data-parent-live="${cid}-session-elapsed">${formatClock(m.activeElapsed)}</strong>
            </div>
          </div>
        `;
      } else {
        runningBox = `
          <div class="running-panel ${isWarn5 ? 'is-caution' : ''}" style="margin-top:0; margin-bottom:12px;">
            <div class="flex-between" style="flex-wrap:wrap; gap:6px;">
              <div style="display:flex; align-items:center; gap:6px; flex-wrap:wrap;">
                ${catBadge}
                <strong style="font-size:13.5px;">${escapeHtml(s.planned_detail)}</strong>
                ${devBadge}
              </div>
              <button type="button" class="btn btn-xs btn-outline" data-action="force-end" data-session-id="${s.id}" data-child-name="${escapeHtml(child.name)}">
                원격 종료
              </button>
            </div>
            <div class="flex-between" style="margin-top:8px;">
              <span class="helper-text" style="margin:0;">목표 ${s.planned_minutes}분 (종료 ${formatKstTime(s.planned_end_at)})</span>
              <span class="tabular" style="font-size:18px; font-weight:800;">
                남은 <span data-parent-live="${cid}-session-planned-left">${formatClock(Math.max(0, m.remainingPlanned))}</span>
              </span>
            </div>
            <div class="helper-text" style="margin-top:2px;">
              경과 <strong class="tabular" data-parent-live="${cid}-session-elapsed">${formatClock(m.activeElapsed)}</strong>
            </div>
          </div>
        `;
      }
    }

    const remRatio = m.totalAllowedSec > 0 ? Math.min(1, Math.max(0, m.remainingWeeklySec / m.totalAllowedSec)) : 0;
    const remPct = Math.round(remRatio * 100);
    const ringCirc = 163.36;
    const ringOffset = (ringCirc * (1 - remRatio)).toFixed(2);
    const ringStroke = isOver || m.remainingWeeklySec <= 0 ? 'var(--danger)' : barClass === 'warn' ? '#f59e0b' : (child.avatar_color || 'var(--accent)');
    const orbClass = child.avatar_color === '#0D9488' ? 'teal' : 'blue';

    const appOn = child.app_notify_enabled !== false;
    const haOn = child.ha_notify_enabled !== false;
    const haSoundOn = child.ha_sound_enabled !== false;
    const alertStateBadge =
      !appOn && !haOn && !haSoundOn
        ? `<span class="badge badge-warn" style="padding:2px 7px; font-size:11px;">${ICONS.bellOff}<span>알림 꺼짐</span></span>`
        : !haOn && haSoundOn
          ? `<span class="badge badge-neutral" style="padding:2px 7px; font-size:11px;">${ICONS.volume}<span>HA 소리만</span></span>`
          : !haOn
            ? `<span class="badge badge-neutral" style="padding:2px 7px; font-size:11px;">${ICONS.bellOff}<span>HA 꺼짐</span></span>`
            : !haSoundOn
              ? `<span class="badge badge-neutral" style="padding:2px 7px; font-size:11px;">${ICONS.volumeOff}<span>HA 무음</span></span>`
              : !appOn
                ? `<span class="badge badge-neutral" style="padding:2px 7px; font-size:11px;">${ICONS.bellOff}<span>앱 알림 꺼짐</span></span>`
                : '';

    return `
      <article class="card card-clickable ${isOver ? 'card-overtime' : ''}" data-child-card="${cid}" data-action="open-child-records" data-child-id="${cid}" title="${escapeHtml(child.name)} 기록 · 알림 보기">
        <div class="aurora-orb ${orbClass}"></div>
        <div class="child-card-head">
          <div class="child-identity">
            <span class="child-dot" style="background:${escapeHtml(child.avatar_color)}; box-shadow: 0 0 8px ${escapeHtml(child.avatar_color)};"></span>
            <h2 class="child-name" style="margin:0;">${escapeHtml(child.name)}</h2>
            <span class="card-records-hint">기록 ›</span>
          </div>
          <div style="display:flex; align-items:center; gap:5px; flex-wrap:wrap; justify-content:flex-end;">
            ${alertStateBadge}
            ${statusBadge}
          </div>
        </div>

        ${runningBox}

        <div class="hero-top-flex" style="margin-bottom: 10px;">
          <div>
            <div class="helper-text" style="margin:0 0 2px;">이번 주 남은 시간</div>
            <strong class="tabular" style="font-size:27px; font-weight:850; letter-spacing:-0.03em; color:${m.remainingWeeklySec <= 0 ? 'var(--danger)' : 'var(--ink)'};" data-parent-live="${cid}-weekly-remaining">
              ${formatSecondsSummary(m.remainingWeeklySec)}
            </strong>
          </div>
          <svg class="ring-gauge" viewBox="0 0 64 64" aria-hidden="true">
            <circle class="ring-track" cx="32" cy="32" r="26" />
            <circle
              class="ring-fill"
              data-parent-live="${cid}-ring"
              cx="32" cy="32" r="26"
              stroke="${ringStroke}"
              stroke-dasharray="${ringCirc}"
              stroke-dashoffset="${ringOffset}"
              transform="rotate(-90 32 32)"
            />
            <text class="ring-pct-text tabular" data-parent-live="${cid}-ring-pct" x="32" y="36" text-anchor="middle">${remPct}%</text>
          </svg>
        </div>

        <div class="progress-track" style="margin: 0 0 12px;">
          <div class="progress-fill ${barClass}" data-parent-live="${cid}-progress" style="width:${pct.toFixed(1)}%"></div>
        </div>

        <div class="stats-row">
          <div class="stat-box">
            <div class="stat-box-label">총 시간</div>
            <div class="stat-box-val tabular">${formatMinutesLabel(week.total_allowed_minutes)}</div>
          </div>
          <div class="stat-box">
            <div class="stat-box-label">사용함</div>
            <div class="stat-box-val tabular" data-parent-live="${cid}-weekly-used">${formatSecondsSummary(m.totalUsedSec)}</div>
          </div>
          <div class="stat-box">
            <div class="stat-box-label">평일 허용</div>
            <div class="stat-box-val">${child.weekday_allowed ? '허용 중' : '잠금'}</div>
          </div>
        </div>

        <div class="card-footer-stack">
          <div class="breakdown-line">
            ${breakdownParts.map((p) => `<span>${escapeHtml(p)}</span>`).join('<span>·</span>')}
          </div>

          <div class="quick-actions-grid">
            <button type="button" class="btn btn-sm btn-outline" data-action="open-adjust-modal" data-child-id="${cid}">
              ${ICONS.sliders}<span>가감</span>
            </button>
            <button type="button" class="btn btn-sm btn-outline" data-action="open-holiday-modal" data-child-id="${cid}">
              ${ICONS.calendarPlus}<span>휴일</span>
            </button>
            <button type="button" class="btn btn-sm btn-outline" data-action="open-child-settings" data-child-id="${cid}">
              ${ICONS.cog}<span>설정</span>
            </button>
          </div>
        </div>
      </article>
    `;
  }

  function renderChildCardPrevious(pw) {
    const data = ui.prevWeekData[pw.child_id];
    const summary = pw.summary;
    if (!summary || !data?.exists) {
      return `
        <article class="card card-clickable" data-action="open-child-records" data-child-id="${pw.child_id}">
          <div style="display:flex; align-items:center; gap:6px; margin-bottom:8px;">
            <h2 class="child-name" style="margin:0;">${escapeHtml(pw.child_name)}</h2>
            <span class="card-records-hint">기록 ›</span>
          </div>
          <div class="empty-state">지난주 기록이 아직 없습니다.</div>
        </article>
      `;
    }

    const carryText =
      summary.carryover_choice_next_week === 'apply'
        ? `다음 주 이월 적용 (${summary.final_remaining_minutes ?? 0}분)`
        : summary.carryover_choice_next_week === 'skip'
          ? '이월 안 함'
          : '자동 종료됨';

    return `
      <article class="card card-clickable" data-action="open-child-records" data-child-id="${pw.child_id}">
        <div class="child-card-head">
          <div style="display:flex; align-items:center; gap:6px;">
            <h2 class="child-name" style="margin:0;">${escapeHtml(pw.child_name)}</h2>
            <span class="card-records-hint">기록 ›</span>
          </div>
          <span class="badge badge-neutral">${escapeHtml(summary.week_label)}</span>
        </div>
        <div class="stats-row" style="margin:10px 0;">
          <div class="stat-box">
            <div class="stat-box-label">총 가능</div>
            <div class="stat-box-val tabular">${formatMinutesLabel(data.total_allowed_minutes)}</div>
          </div>
          <div class="stat-box">
            <div class="stat-box-label">사용함</div>
            <div class="stat-box-val tabular">${formatSecondsSummary(data.used_seconds)}</div>
          </div>
          <div class="stat-box">
            <div class="stat-box-label">마감 잔여</div>
            <div class="stat-box-val tabular">${formatSecondsSummary(data.remaining_seconds)}</div>
          </div>
        </div>
        <div class="helper-text" style="margin-bottom:10px;">정산 결과: <strong>${escapeHtml(carryText)}</strong></div>
        <div class="list-stack">
          ${
            data.sessions.length === 0
              ? '<div class="empty-state">지난주 사용 기록 없음</div>'
              : data.sessions
                  .slice(0, 6)
                  .map(
                    (s) => `
                <div class="list-item" style="padding:9px 11px;">
                  <div class="list-item-main">
                    <div class="list-item-title">
                      <span class="badge ${(s.final_category || s.category) === 'game' ? 'badge-game' : 'badge-media'}">${(s.final_category || s.category) === 'game' ? '게임' : '미디어'}</span>
                      <span>${escapeHtml(s.final_detail || s.planned_detail)}</span>
                    </div>
                    <div class="list-item-meta">${formatKstDateTime(s.started_at)}</div>
                  </div>
                  <div class="list-item-right">
                    <strong class="tabular">${formatSecondsSummary(s.duration_seconds)}</strong>
                  </div>
                </div>
              `
                  )
                  .join('')
          }
        </div>
      </article>
    `;
  }

  function renderRecordsTab() {
    const filter = ui.recordsChildFilter;
    const typeFilter = ui.recordsTypeFilter;
    const viewMode = ui.recordsViewMode;
    const snaps = ui.overview.children.filter((s) => filter === 'all' || s.child.id === Number(filter));

    const allItems = [];
    for (const s of snaps) {
      const cName = s.child.name;
      for (const sess of s.sessions) {
        const cat = sess.final_category || sess.category;
        const detail = sess.final_detail || sess.planned_detail || '-';
        const over = sess.status !== 'running' ? computeOvertimeSeconds(sess.duration_seconds, sess.planned_minutes) : 0;
        const isGame = cat === 'game';
        const statusText = sess.status === 'running' ? '진행 중' : over > 0 ? `+${formatSecondsSummary(over)} 초과` : '정상 종료';
        const tone = sess.status === 'running' ? 'accent' : over > 0 ? 'danger' : 'ok';
        const devStr = sess.started_device_label
          ? ` · ${sess.started_device_label}${sess.ended_device_label && sess.ended_device_label !== sess.started_device_label && sess.ended_by === 'child' ? `→${sess.ended_device_label}` : ''}`
          : '';
        allItems.push({
          ts: sess.started_at,
          dayKey: formatKstDateKey(sess.started_at),
          dayLabel: formatKstDayLabel(sess.started_at),
          timeStr: `${formatKstTime(sess.started_at)}~${sess.ended_at ? formatKstTime(sess.ended_at) : '진행중'}`,
          kind: 'session',
          type: 'session',
          id: sess.id,
          childName: cName,
          catLabel: isGame ? '게임' : '미디어',
          icon: isGame ? ICONS.gamepad : ICONS.tv,
          iconBg: isGame ? 'var(--game-soft)' : 'var(--media-soft)',
          iconFg: isGame ? 'var(--game)' : 'var(--media)',
          detail,
          subMeta: `예정 ${sess.planned_minutes}분${devStr}${sess.ended_by && sess.ended_by !== 'child' ? ` · ${sess.ended_by} 종료` : ''}`,
          deltaText: sess.status === 'running' ? '사용 중' : `-${formatSecondsSummary(sess.duration_seconds)}`,
          deltaPositive: false,
          usedSeconds: sess.duration_seconds || 0,
          adjustMinutes: 0,
          statusText,
          tone,
          deletable: false,
        });
      }
      for (const h of s.holidays) {
        allItems.push({
          ts: h.created_at,
          dayKey: formatKstDateKey(h.created_at),
          dayLabel: formatKstDayLabel(h.created_at),
          timeStr: formatKstTime(h.created_at),
          kind: 'adjust',
          type: 'holiday',
          id: h.id,
          childName: cName,
          catLabel: '공휴일',
          icon: ICONS.calendarPlus,
          iconBg: 'var(--accent-soft)',
          iconFg: 'var(--accent)',
          detail: `${h.title} (${h.holiday_date})`,
          subMeta: h.created_by,
          deltaText: `+${h.bonus_minutes}분`,
          deltaPositive: true,
          usedSeconds: 0,
          adjustMinutes: h.bonus_minutes,
          statusText: '공휴일 추가',
          tone: 'accent',
          deletable: true,
        });
      }
      for (const a of s.adjustments) {
        const isPos = a.delta_minutes > 0;
        const isCarry = a.kind === 'carryover';
        allItems.push({
          ts: a.created_at,
          dayKey: formatKstDateKey(a.created_at),
          dayLabel: formatKstDayLabel(a.created_at),
          timeStr: formatKstTime(a.created_at),
          kind: 'adjust',
          type: 'adjustment',
          id: a.id,
          childName: cName,
          catLabel: isCarry ? '이월' : isPos ? '추가' : '차감',
          icon: isCarry ? ICONS.calendar : ICONS.sliders,
          iconBg: isPos ? 'var(--ok-soft)' : 'var(--warn-bg)',
          iconFg: isPos ? 'var(--ok)' : 'var(--warn)',
          detail: a.reason,
          subMeta: a.created_by,
          deltaText: `${isPos ? '+' : ''}${a.delta_minutes}분`,
          deltaPositive: isPos,
          usedSeconds: 0,
          adjustMinutes: a.delta_minutes,
          statusText: isCarry ? '주간 이월' : isPos ? '수동 추가' : '수동 차감',
          tone: isCarry ? 'accent' : isPos ? 'ok' : 'warn',
          deletable: a.kind === 'manual',
        });
      }
    }
    allItems.sort((a, b) => b.ts - a.ts);

    const timeline = allItems.filter((item) => typeFilter === 'all' || item.kind === typeFilter);
    const sessionCount = allItems.filter((i) => i.kind === 'session').length;
    const totalUsedSec = allItems.reduce((acc, i) => acc + i.usedSeconds, 0);
    const totalAdjMin = allItems.reduce((acc, i) => acc + i.adjustMinutes, 0);

    const notifs = ui.overview.notifications.filter(
      (n) => filter === 'all' || n.child_id === null || n.child_id === Number(filter)
    );

    const badgeClsForTone = (tone) =>
      tone === 'danger' ? 'badge-danger' : tone === 'warn' ? 'badge-warn' : tone === 'ok' ? 'badge-ok' : 'badge-accent';

    let bodyHtml = '';
    if (timeline.length === 0) {
      bodyHtml = '<div class="empty-state" style="margin-bottom:16px;">선택한 조건에 해당하는 이번 주 내역이 없습니다.</div>';
    } else if (viewMode === 'table') {
      bodyHtml = `
        <section class="card records-card" style="margin-bottom: 16px;">
          <div class="records-card-head">
            <strong style="font-size: 14.5px;">이번 주 사용 · 가감 · 공휴일 표</strong>
            <span class="helper-text" style="margin:0;">${timeline.length}건</span>
          </div>

          <div class="records-table-desktop">
            <table class="rec-table desktop">
              <thead>
                <tr>
                  <th>일시</th>
                  <th>자녀</th>
                  <th>구분</th>
                  <th style="min-width:170px;">내용 · 사유</th>
                  <th style="text-align:right;">변동 시간</th>
                  <th>상태</th>
                  <th style="text-align:right;">관리</th>
                </tr>
              </thead>
              <tbody>
                ${timeline
                  .map(
                    (it) => `
                  <tr>
                    <td class="tabular" style="white-space:nowrap; color:var(--ink-muted);">${escapeHtml(it.dayLabel)} ${escapeHtml(it.timeStr)}</td>
                    <td style="white-space:nowrap; font-weight:750;">${escapeHtml(it.childName)}</td>
                    <td style="white-space:nowrap;">
                      <span class="badge ${badgeClsForTone(it.tone)}">${it.icon}<span>${escapeHtml(it.catLabel)}</span></span>
                    </td>
                    <td style="min-width:170px;">
                      <span style="font-weight:600;">${escapeHtml(it.detail)}</span>
                      <span class="helper-text" style="margin-left:4px;">(${escapeHtml(it.subMeta)})</span>
                    </td>
                    <td class="tabular" style="white-space:nowrap; text-align:right; font-weight:800; color:${it.deltaPositive ? 'var(--ok)' : 'var(--ink)'};">
                      ${escapeHtml(it.deltaText)}
                    </td>
                    <td style="white-space:nowrap;">
                      <span class="badge ${badgeClsForTone(it.tone)}">${escapeHtml(it.statusText)}</span>
                    </td>
                    <td style="white-space:nowrap; text-align:right;">
                      ${
                        it.deletable
                          ? `<button type="button" class="btn btn-xs btn-ghost" data-action="delete-${it.type}" data-id="${it.id}">삭제</button>`
                          : '<span style="color:var(--ink-muted);">-</span>'
                      }
                    </td>
                  </tr>
                `
                  )
                  .join('')}
              </tbody>
            </table>
          </div>

          <div class="records-table-mobile">
            <table class="rec-table mobile">
              <thead>
                <tr>
                  <th style="width:30%;">자녀 · 일시</th>
                  <th style="width:46%;">구분 · 내용</th>
                  <th style="width:24%; text-align:right;">변동</th>
                </tr>
              </thead>
              <tbody>
                ${timeline
                  .map(
                    (it) => `
                  <tr>
                    <td>
                      <div style="font-weight:800;">${escapeHtml(it.childName)}</div>
                      <div class="tabular" style="font-size:11px; color:var(--ink-muted); margin-top:2px; line-height:1.35;">
                        ${escapeHtml(it.dayLabel)}<br />${escapeHtml(it.timeStr)}
                      </div>
                    </td>
                    <td>
                      <div style="display:flex; flex-wrap:wrap; gap:4px; margin-bottom:4px;">
                        <span class="badge ${badgeClsForTone(it.tone)}" style="padding:2px 7px; font-size:11px;">${it.icon}<span>${escapeHtml(it.catLabel)}</span></span>
                        <span class="badge ${badgeClsForTone(it.tone)}" style="padding:2px 7px; font-size:11px;">${escapeHtml(it.statusText)}</span>
                      </div>
                      <div style="font-weight:600; line-height:1.35;">${escapeHtml(it.detail)}</div>
                      <div style="font-size:11px; color:var(--ink-muted); margin-top:2px;">${escapeHtml(it.subMeta)}</div>
                    </td>
                    <td style="text-align:right;">
                      <div class="tabular" style="font-weight:850; white-space:nowrap; color:${it.deltaPositive ? 'var(--ok)' : 'var(--ink)'};">
                        ${escapeHtml(it.deltaText)}
                      </div>
                      ${
                        it.deletable
                          ? `<button type="button" class="btn btn-xs btn-ghost" style="margin-top:6px;" data-action="delete-${it.type}" data-id="${it.id}">삭제</button>`
                          : ''
                      }
                    </td>
                  </tr>
                `
                  )
                  .join('')}
              </tbody>
            </table>
          </div>
        </section>
      `;
    } else {
      const groups = new Map();
      for (const it of timeline) {
        if (!groups.has(it.dayKey)) {
          groups.set(it.dayKey, { dayLabel: it.dayLabel, items: [] });
        }
        groups.get(it.dayKey).items.push(it);
      }
      bodyHtml = `
        <div style="margin-bottom: 16px;">
          ${Array.from(groups.values())
            .map(
              (g) => `
            <section class="card records-card rec-day-group">
              <div class="rec-day-head">
                <span>${escapeHtml(g.dayLabel)}</span>
                <span style="color:var(--ink-muted); font-weight:700;">${g.items.length}건</span>
              </div>
              <div>
                ${g.items
                  .map(
                    (it) => `
                  <div class="rec-day-row">
                    <div style="display:flex; align-items:flex-start; gap:10px; min-width:0; flex:1;">
                      <span class="rec-cat-icon" style="background:${it.iconBg}; color:${it.iconFg};">${it.icon}</span>
                      <div style="min-width:0;">
                        <div style="display:flex; flex-wrap:wrap; align-items:center; gap:6px; font-size:13.5px;">
                          <strong>${escapeHtml(it.childName)}</strong>
                          <span style="font-weight:600;">${escapeHtml(it.detail)}</span>
                        </div>
                        <div class="list-item-meta tabular">${escapeHtml(it.timeStr)} · ${escapeHtml(it.subMeta)}</div>
                      </div>
                    </div>
                    <div class="list-item-right">
                      <strong class="tabular" style="color:${it.deltaPositive ? 'var(--ok)' : 'var(--ink)'};">${escapeHtml(it.deltaText)}</strong>
                      <span class="badge ${badgeClsForTone(it.tone)}" style="font-size:11px; padding:2px 7px;">${escapeHtml(it.statusText)}</span>
                      ${
                        it.deletable
                          ? `<button type="button" class="btn btn-xs btn-ghost" data-action="delete-${it.type}" data-id="${it.id}">삭제</button>`
                          : ''
                      }
                    </div>
                  </div>
                `
                  )
                  .join('')}
              </div>
            </section>
          `
            )
            .join('')}
        </div>
      `;
    }

    return `
      <div class="records-toolbar">
        <div class="chip-row" style="margin:0;">
          <button type="button" class="chip ${filter === 'all' ? 'active' : ''}" data-action="filter-records" data-val="all">전체</button>
          ${ui.overview.children
            .map(
              (s) => `
            <button type="button" class="chip ${Number(filter) === s.child.id ? 'active' : ''}" data-action="filter-records" data-val="${s.child.id}">
              ${escapeHtml(s.child.name)}
            </button>
          `
            )
            .join('')}
        </div>

        <div class="seg-switch" role="group" aria-label="기록 보기 방식">
          <button type="button" class="seg-switch-btn ${viewMode === 'table' ? 'active' : ''}" data-action="switch-records-view" data-val="table">
            ${ICONS.table}<span>전체 표</span>
          </button>
          <button type="button" class="seg-switch-btn ${viewMode === 'grouped' ? 'active' : ''}" data-action="switch-records-view" data-val="grouped">
            ${ICONS.calendar}<span>날짜별 요약</span>
          </button>
        </div>
      </div>

      <div class="chip-row" style="margin-bottom: 12px;">
        <button type="button" class="chip ${typeFilter === 'all' ? 'active' : ''}" data-action="filter-records-type" data-val="all">모든 내역</button>
        <button type="button" class="chip ${typeFilter === 'session' ? 'active' : ''}" data-action="filter-records-type" data-val="session">${ICONS.gamepad}<span>사용 기록만</span></button>
        <button type="button" class="chip ${typeFilter === 'adjust' ? 'active' : ''}" data-action="filter-records-type" data-val="adjust">${ICONS.sliders}<span>가감 · 공휴일만</span></button>
      </div>

      <div class="records-kpi-grid">
        <div class="records-kpi-card">
          <div class="records-kpi-label">총 사용</div>
          <div class="records-kpi-val tabular">${sessionCount}회 · ${formatSecondsSummary(totalUsedSec)}</div>
        </div>
        <div class="records-kpi-card">
          <div class="records-kpi-label">가감 · 공휴일</div>
          <div class="records-kpi-val tabular">${totalAdjMin > 0 ? '+' : ''}${totalAdjMin}분</div>
        </div>
        <div class="records-kpi-card">
          <div class="records-kpi-label">실시간 알림</div>
          <div class="records-kpi-val tabular">${notifs.length}건</div>
        </div>
      </div>

      ${bodyHtml}

      <section class="card records-card">
        <div class="records-card-head">
          <strong style="font-size: 14.5px; display:inline-flex; align-items:center; gap:6px;">${ICONS.bell}<span>실시간 알림 발송 기록</span></strong>
          <span class="helper-text" style="margin:0;">최근 ${notifs.length}건</span>
        </div>
        ${
          notifs.length === 0
            ? '<div class="empty-state" style="border:none; border-radius:0;">알림 기록이 없습니다.</div>'
            : `<div>
                ${notifs
                  .map(
                    (n) => `
                  <div class="rec-day-row">
                    <div style="min-width:0; flex:1;">
                      <div style="font-size:13.5px; font-weight:750;">${escapeHtml(n.title)}</div>
                      <div class="list-item-desc">${escapeHtml(n.body)}</div>
                    </div>
                    <div class="tabular" style="font-size:11.5px; color:var(--ink-muted); white-space:nowrap;">${formatKstDateTime(n.created_at)}</div>
                  </div>
                `
                  )
                  .join('')}
              </div>`
        }
      </section>
    `;
  }

  function renderSettingsTab() {
    const { settings, parents = [], children, tablets = [], passkeys, push_devices } = ui.overview;
    const origin = window.location.origin;
    const curStyle = getDesignStylePreference();
    const colorPref = getColorModePreference();
    const curBtnTheme = getButtonThemePreference();
    const activeSub = ['alerts', 'ha', 'devices', 'security', 'display'].includes(ui.settingsSubTab)
      ? ui.settingsSubTab
      : 'alerts';

    const subTabs = [
      { id: 'alerts', label: '알림·소리', icon: ICONS.bell },
      { id: 'ha', label: 'HA 연동', icon: ICONS.home },
      { id: 'devices', label: '기기·링크', icon: ICONS.tablet },
      { id: 'security', label: '보안·PIN', icon: ICONS.fingerprint, warnDot: Boolean(settings.pin_is_default) },
      { id: 'display', label: '화면·테마', icon: ICONS.palette },
    ];

    const subNavHtml = `
      <div class="settings-subtabs" role="tablist" aria-label="설정 하위 메뉴">
        ${subTabs
          .map(
            (st) => `
          <button
            type="button"
            role="tab"
            aria-selected="${activeSub === st.id ? 'true' : 'false'}"
            class="settings-subtab-btn ${activeSub === st.id ? 'active' : ''}"
            data-action="switch-settings-subtab"
            data-subtab="${st.id}"
          >
            ${st.icon}
            <span>${st.label}</span>
            ${st.warnDot ? '<span class="settings-subtab-dot" title="초기 PIN 변경 필요"></span>' : ''}
          </button>
        `
          )
          .join('')}
      </div>
    `;

    const formatStatusNote = (appOn, haOn, haSoundOn) => {
      const notes = [];
      if (!appOn) notes.push('앱 알림 꺼짐');
      if (!haOn && !haSoundOn) notes.push('HA 꺼짐');
      else if (!haOn && haSoundOn) notes.push('HA 소리만');
      else if (haOn && !haSoundOn) notes.push('HA 무음');
      return notes.length > 0 ? ` · ${notes.join(', ')}` : '';
    };

    const renderThreeSwitches = ({ kind, id, appOn, haOn, haSoundOn }) => `
        <div class="member-alert-toggles">
          <button
            type="button"
            role="switch"
            aria-checked="${appOn ? 'true' : 'false'}"
            class="switch-box"
            data-action="toggle-member-control"
            data-control="app_notify"
            data-member-kind="${escapeHtml(kind)}"
            data-member-id="${escapeHtml(String(id))}"
            data-next="${appOn ? '0' : '1'}"
            title="브라우저·PWA 웹 푸시 알림"
          >
            <span class="switch-box-label">${appOn ? ICONS.bell : ICONS.bellOff}<span>앱 알림</span></span>
            <span class="switch-pill" aria-hidden="true"></span>
          </button>
          <button
            type="button"
            role="switch"
            aria-checked="${haOn ? 'true' : 'false'}"
            class="switch-box"
            data-action="toggle-member-control"
            data-control="ha_notify"
            data-member-kind="${escapeHtml(kind)}"
            data-member-id="${escapeHtml(String(id))}"
            data-next="${haOn ? '0' : '1'}"
            title="Home Assistant 알림 수신"
          >
            <span class="switch-box-label">${haOn ? ICONS.home : ICONS.bellOff}<span>HA 알림</span></span>
            <span class="switch-pill" aria-hidden="true"></span>
          </button>
          <button
            type="button"
            role="switch"
            aria-checked="${haSoundOn ? 'true' : 'false'}"
            class="switch-box"
            data-action="toggle-member-control"
            data-control="ha_sound"
            data-member-kind="${escapeHtml(kind)}"
            data-member-id="${escapeHtml(String(id))}"
            data-next="${haSoundOn ? '0' : '1'}"
            title="Home Assistant 알림음·음성 (HA 알림 꺼도 단독 사용 가능)"
          >
            <span class="switch-box-label">${haSoundOn ? ICONS.volume : ICONS.volumeOff}<span>HA 소리</span></span>
            <span class="switch-pill" aria-hidden="true"></span>
          </button>
        </div>
      `;

    const renderAlertsSection = () => `
      <div class="list-stack" style="gap: 14px;">
        <section class="card">
          <h3 style="margin:0 0 6px; font-size:16px; display:flex; align-items:center; gap:7px;">${ICONS.users}<span>가족 · 기기별 알림 · HA 소리 제어</span></h3>
          <p class="helper-text" style="margin-bottom:12px;">
            부모 화면에서만 설정할 수 있습니다. <strong>앱 알림</strong>(웹 푸시), <strong>HA 알림</strong>(Home Assistant 수신), <strong>HA 소리</strong>(알림음·음성) 3가지를 서로 독립적으로 켜고 끌 수 있습니다.
          </p>
          <div class="member-alert-list">
            ${parents
              .map((p) => {
                const appOn = p.app_notify_enabled !== false;
                const haOn = p.ha_notify_enabled !== false;
                const haSoundOn = p.ha_sound_enabled !== false;
                const memberDevs = push_devices.filter((d) => d.role === 'parent' && d.actor_name === p.name);
                const devText =
                  memberDevs.length > 0
                    ? memberDevs.map((d) => d.actor_label || '기기').join(', ')
                    : '연결된 푸시 기기 없음';
                const statusNote = formatStatusNote(appOn, haOn, haSoundOn);
                return `
                  <div class="member-alert-row">
                    <div class="member-alert-info">
                      <div class="member-alert-title">
                        <span class="badge badge-media">부모</span>
                        <span>${escapeHtml(p.name)}</span>
                        ${p.ha_webhook_url ? '<span class="badge badge-neutral" style="padding:2px 7px; font-size:10.5px;">전용 HA URL</span>' : ''}
                      </div>
                      <div class="member-alert-devices">${escapeHtml(devText)}${escapeHtml(statusNote)}</div>
                    </div>
                    ${renderThreeSwitches({ kind: 'parent', id: p.actor_key, appOn, haOn, haSoundOn })}
                  </div>
                `;
              })
              .join('')}
            ${children
              .map((s) => {
                const c = s.child;
                const appOn = c.app_notify_enabled !== false;
                const haOn = c.ha_notify_enabled !== false;
                const haSoundOn = c.ha_sound_enabled !== false;
                const childPush = push_devices
                  .filter((d) => d.role === 'child' && d.child_id === c.id)
                  .map((d) => d.actor_label || `${c.name} 핸드폰`);
                const devText = childPush.length > 0 ? childPush.join(', ') : '웹 푸시 미연결 (HA 앱 사용 가능)';
                const statusNote = formatStatusNote(appOn, haOn, haSoundOn);
                return `
                  <div class="member-alert-row">
                    <div class="member-alert-info">
                      <div class="member-alert-title">
                        <span class="child-dot" style="background:${escapeHtml(c.avatar_color)}; box-shadow: 0 0 6px ${escapeHtml(c.avatar_color)};"></span>
                        <span class="badge badge-game">자녀폰</span>
                        <span>${escapeHtml(c.name)} 핸드폰</span>
                        ${c.ha_webhook_url ? '<span class="badge badge-neutral" style="padding:2px 7px; font-size:10.5px;">전용 HA URL</span>' : ''}
                      </div>
                      <div class="member-alert-devices">${escapeHtml(devText)}${escapeHtml(statusNote)}</div>
                    </div>
                    ${renderThreeSwitches({ kind: 'child', id: c.id, appOn, haOn, haSoundOn })}
                  </div>
                `;
              })
              .join('')}
            ${tablets
              .map((t) => {
                const appOn = t.app_notify_enabled !== false;
                const haOn = t.ha_notify_enabled !== false;
                const haSoundOn = t.ha_sound_enabled !== false;
                const tabPush = push_devices
                  .filter((d) => d.role === 'tablet' && d.tablet_id === t.id)
                  .map((d) => d.actor_label || t.name);
                const ownerText = t.default_child_name ? `기본: ${t.default_child_name}` : '공용';
                const devText = tabPush.length > 0 ? `${ownerText} · ${tabPush.join(', ')}` : `${ownerText} · 웹 푸시 미연결`;
                const statusNote = formatStatusNote(appOn, haOn, haSoundOn);
                return `
                  <div class="member-alert-row">
                    <div class="member-alert-info">
                      <div class="member-alert-title">
                        <span class="badge badge-accent">태블릿</span>
                        <span>${escapeHtml(t.name)}</span>
                        ${t.ha_webhook_url ? '<span class="badge badge-neutral" style="padding:2px 7px; font-size:10.5px;">전용 HA URL</span>' : ''}
                      </div>
                      <div class="member-alert-devices">${escapeHtml(devText)}${escapeHtml(statusNote)}</div>
                    </div>
                    ${renderThreeSwitches({ kind: 'tablet', id: t.id, appOn, haOn, haSoundOn })}
                  </div>
                `;
              })
              .join('')}
          </div>
        </section>

        <section class="card">
          <div class="flex-between" style="margin-bottom:8px; flex-wrap:wrap; gap:8px;">
            <h3 style="margin:0; font-size:15.5px; white-space:nowrap; display:flex; align-items:center; gap:7px;">${ICONS.bell}<span>연결된 알림 기기 (${push_devices.length})</span></h3>
            <div style="display:flex; gap:6px; flex-shrink:0;">
              ${!ui.pushStatus.subscribed ? `<button type="button" class="btn btn-xs btn-primary" data-action="enable-push">이 기기 켜기</button>` : ''}
              <button type="button" class="btn btn-xs btn-outline" data-action="test-parent-push">테스트 알림</button>
            </div>
          </div>
          ${
            push_devices.length === 0
              ? '<div class="empty-state">아직 알림을 켠 기기가 없습니다.</div>'
              : `<div class="list-stack">
                  ${push_devices
                    .map((d) => {
                      const roleBadgeCls =
                        d.role === 'parent' ? 'badge-media' : d.role === 'tablet' ? 'badge-accent' : 'badge-game';
                      const roleBadgeText =
                        d.role === 'parent'
                          ? d.actor_name || '부모'
                          : d.role === 'tablet'
                            ? '태블릿'
                            : d.child_name || '자녀';
                      const ownerMuted =
                        d.role === 'parent'
                          ? d.actor_name
                            ? parents.find((p) => p.name === d.actor_name)?.app_notify_enabled === false
                            : parents.every((p) => p.app_notify_enabled === false)
                          : d.role === 'tablet'
                            ? tablets.find((t) => t.id === d.tablet_id)?.app_notify_enabled === false
                            : d.child_id
                              ? children.find((s) => s.child.id === d.child_id)?.child?.app_notify_enabled === false
                              : false;
                      return `
                    <div class="list-item" style="padding:9px 12px; align-items:center;">
                      <div>
                        <div class="list-item-title">
                          <span class="badge ${roleBadgeCls}">${escapeHtml(roleBadgeText)}</span>
                          <span>${escapeHtml(d.actor_label || '기기')}</span>
                          ${ownerMuted ? `<span class="badge badge-warn" style="padding:2px 7px; font-size:10.5px;">앱 알림 꺼짐</span>` : ''}
                        </div>
                        <div class="list-item-meta">연결 ${formatKstDateTime(d.last_used_at)}</div>
                      </div>
                      <div style="display:flex; align-items:center; gap:5px; flex-wrap:wrap; justify-content:flex-end;">
                        ${
                          d.role === 'parent'
                            ? parents
                                .map(
                                  (pm) => `
                                <button
                                  type="button"
                                  class="btn btn-xs ${d.actor_name === pm.name ? 'btn-primary' : 'btn-outline'}"
                                  data-action="assign-push-actor"
                                  data-id="${d.id}"
                                  data-actor-name="${escapeHtml(pm.name)}"
                                  title="이 기기를 ${escapeHtml(pm.name)} 기기로 지정"
                                >
                                  ${escapeHtml(pm.name)}
                                </button>
                              `
                                )
                                .join('')
                            : ''
                        }
                        <button type="button" class="btn btn-xs btn-ghost" data-action="delete-push" data-id="${d.id}">해제</button>
                      </div>
                    </div>
                  `;
                    })
                    .join('')}
                </div>`
          }
        </section>

        <section class="card">
          <h3 style="margin:0 0 10px; font-size:16px; display:flex; align-items:center; gap:7px;">${ICONS.clock}<span>초과 시간 반복 경고 간격</span></h3>
          <div class="chip-row">
            ${[1, 3, 5, 10, 15]
              .map(
                (v) => `
              <button type="button" class="chip ${settings.overtime_interval_minutes === v ? 'active' : ''}" data-action="pick-overtime-interval" data-val="${v}">
                ${v}분마다${v === 5 ? ' (기본)' : ''}
              </button>
            `
              )
              .join('')}
          </div>
          <div style="display:flex; gap:8px; align-items:center;">
            <input type="number" id="overtime-interval-input" class="input tabular" min="1" max="60" value="${settings.overtime_interval_minutes}" style="max-width:120px;" />
            <span class="helper-text" style="margin:0;">분마다 반복 경고 발송</span>
            <button type="button" class="btn btn-sm btn-primary" data-action="save-overtime-interval" style="margin-left:auto;">저장</button>
          </div>
        </section>
      </div>
    `;

    const renderHaSection = () => {
      const hasDedicated =
        Boolean(settings.ha_webhook_url_parent) ||
        parents.some((p) => Boolean(p.ha_webhook_url)) ||
        ui.overview.children.some((s) => Boolean(s.child?.ha_webhook_url)) ||
        tablets.some((t) => Boolean(t.ha_webhook_url));
      const memberBadges = [
        ...parents.map((p) => ({
          name: p.name,
          haOn: p.ha_notify_enabled !== false,
          soundOn: p.ha_sound_enabled !== false,
        })),
        ...children.map((s) => ({
          name: `${s.child.name} 폰`,
          haOn: s.child.ha_notify_enabled !== false,
          soundOn: s.child.ha_sound_enabled !== false,
        })),
        ...tablets.map((t) => ({
          name: t.name,
          haOn: t.ha_notify_enabled !== false,
          soundOn: t.ha_sound_enabled !== false,
        })),
      ];
      return `
        <div class="list-stack" style="gap: 14px;">
          <section class="card">
            <h3 style="margin:0 0 6px; font-size:16px; display:flex; align-items:center; gap:7px;">${ICONS.home}<span>Home Assistant Webhook 연동 (선택)</span></h3>
            <p class="helper-text" style="margin-bottom:12px;">
              시작, 10분/5분 전, 종료·초과 경고 발생 시 같은 NAS의 Home Assistant로 JSON 이벤트를 전송합니다.
            </p>
            <div class="ha-sound-summary">
              <div>
                <div style="font-size:12px; font-weight:750; margin-bottom:5px; color:var(--ink-secondary);">현재 기기별 HA 알림 · 소리 상태</div>
                <div class="ha-sound-pills">
                  ${memberBadges
                    .map((mb) => {
                      const cls =
                        !mb.haOn && !mb.soundOn ? 'badge-warn' : !mb.haOn || !mb.soundOn ? 'badge-neutral' : 'badge-ok';
                      const label =
                        !mb.haOn && !mb.soundOn
                          ? 'HA 꺼짐'
                          : !mb.haOn
                            ? 'HA 소리만'
                            : !mb.soundOn
                              ? 'HA 무음'
                              : '알림·소리 켜짐';
                      return `<span class="badge ${cls}" style="font-size:11px; padding:2px 8px;">${escapeHtml(mb.name)} · ${label}</span>`;
                    })
                    .join('')}
                </div>
              </div>
              <button type="button" class="btn btn-xs btn-outline" data-action="switch-settings-subtab" data-subtab="alerts">알림·소리에서 변경</button>
            </div>
            <div class="form-group" style="margin-bottom:10px;">
              <label style="display:flex; align-items:center; gap:8px; font-weight:650; font-size:14px; cursor:pointer;">
                <input type="checkbox" id="ha-enabled-chk" ${settings.ha_webhook_enabled ? 'checked' : ''} style="width:18px; height:18px;" />
                Webhook 연동 활성화
              </label>
            </div>
            <div class="form-group" style="margin-bottom:10px;">
              <label class="form-label" for="ha-url-input" style="font-size:12.5px;">기본 / 전체 Webhook URL (HA 단일 자동화용)</label>
              <input type="url" id="ha-url-input" class="input" placeholder="http://192.168.0.x:8123/api/webhook/kids_time_alert" value="${escapeHtml(settings.ha_webhook_url || '')}" />
              <p class="helper-text" style="margin-top:5px;">
                1개 URL만 등록하면 HA 자동화에 6개 기기별 <code>notify_*</code>·<code>sound_*</code> 값을 모두 함께 전달합니다.
              </p>
            </div>
            <details ${hasDedicated ? 'open' : ''} style="margin-bottom:12px; padding:10px 12px; border-radius:12px; background:var(--surface-soft); border:1px solid var(--border);">
              <summary style="font-size:13px; font-weight:700; cursor:pointer; color:var(--ink);">
                대상별 개별 Webhook URL (선택 · 비워두면 기본 URL 사용)
              </summary>
              <div style="margin-top:10px; display:flex; flex-direction:column; gap:8px;">
                <div>
                  <label class="form-label" for="ha-url-parent-input" style="font-size:12px;">부모 공용 Webhook URL (아빠·엄마 공통 fallback)</label>
                  <input type="url" id="ha-url-parent-input" class="input" placeholder="예: http://192.168.0.x:8123/api/webhook/kids_time_parent" value="${escapeHtml(settings.ha_webhook_url_parent || '')}" />
                </div>
                ${parents
                  .map(
                    (pm) => `
                  <div>
                    <label class="form-label" for="ha-url-parent-${escapeHtml(pm.actor_key)}" style="font-size:12px;">${escapeHtml(pm.name)} 기기 전용 Webhook URL</label>
                    <input type="url" id="ha-url-parent-${escapeHtml(pm.actor_key)}" class="input ha-parent-url-input" data-actor-key="${escapeHtml(pm.actor_key)}" placeholder="예: http://192.168.0.x:8123/api/webhook/kids_time_${escapeHtml(pm.actor_key)}" value="${escapeHtml(pm.ha_webhook_url || '')}" />
                  </div>
                `
                  )
                  .join('')}
                ${ui.overview.children
                  .map(
                    (s) => `
                  <div>
                    <label class="form-label" for="ha-url-child-${s.child.id}" style="font-size:12px;">${escapeHtml(s.child.name)} 핸드폰 전용 Webhook URL</label>
                    <input type="url" id="ha-url-child-${s.child.id}" class="input ha-child-url-input" data-child-id="${s.child.id}" placeholder="예: http://192.168.0.x:8123/api/webhook/kids_time_${s.child.id}" value="${escapeHtml(s.child.ha_webhook_url || '')}" />
                  </div>
                `
                  )
                  .join('')}
                ${tablets
                  .map(
                    (t) => `
                  <div>
                    <label class="form-label" for="ha-url-tablet-${t.id}" style="font-size:12px;">${escapeHtml(t.name)} 전용 Webhook URL</label>
                    <input type="url" id="ha-url-tablet-${t.id}" class="input ha-tablet-url-input" data-tablet-id="${t.id}" placeholder="예: http://192.168.0.x:8123/api/webhook/kids_time_tablet_${t.id}" value="${escapeHtml(t.ha_webhook_url || '')}" />
                  </div>
                `
                  )
                  .join('')}
              </div>
            </details>
            <div style="display:flex; gap:8px; flex-wrap:wrap;">
              <button type="button" class="btn btn-sm btn-primary" data-action="save-ha">설정 저장</button>
              <button type="button" class="btn btn-sm btn-outline" data-action="test-ha">전체 테스트 전송</button>
              <button type="button" class="btn btn-sm btn-outline" data-action="open-sound-test">${ICONS.volume}<span>기기별 소리 테스트</span></button>
            </div>
          </section>
        </div>
      `;
    };

    const renderDevicesSection = () => `
      <div class="list-stack" style="gap: 14px;">
        <section class="card">
          <h3 style="margin:0 0 6px; font-size:16px; display:flex; align-items:center; gap:7px;">${ICONS.link}<span>자녀 폰 전용 접속 링크 (아이폰 12 미니 설치용)</span></h3>
          <p class="helper-text" style="margin-bottom:12px;">
            각 자녀의 아이폰 사파리에서 해당 전용 주소를 열고 <strong>공유 → 홈 화면에 추가</strong>해 주세요.<br />
            스크린 타임 <em>웹 콘텐츠 &gt; 허용된 웹사이트만</em>에는 <strong>${escapeHtml(origin)}</strong>만 등록하면 됩니다.
          </p>
          <div class="list-stack">
            ${children
              .map((s) => {
                const url = `${origin}/c/${s.child.access_token}`;
                return `
                  <div style="border:1px solid var(--border); border-radius:12px; padding:12px;">
                    <div class="flex-between" style="margin-bottom:6px;">
                      <strong>${escapeHtml(s.child.name)} 전용 링크</strong>
                      <div style="display:flex; gap:6px;">
                        <button type="button" class="btn btn-xs btn-primary" data-action="copy-url" data-url="${escapeHtml(url)}">복사</button>
                        <a href="${escapeHtml(url)}" target="_blank" rel="noopener" class="btn btn-xs btn-outline" style="text-decoration:none;">열기</a>
                        <button type="button" class="btn btn-xs btn-ghost" data-action="rotate-token" data-child-id="${s.child.id}">재발급</button>
                      </div>
                    </div>
                    <div class="mono-link">${escapeHtml(url)}</div>
                  </div>
                `;
              })
              .join('')}
          </div>
        </section>

        <section class="card">
          <div class="flex-between" style="margin-bottom:6px; flex-wrap:wrap; gap:8px;">
            <h3 style="margin:0; font-size:16px; display:flex; align-items:center; gap:7px;">${ICONS.tablet}<span>태블릿 접속 링크 (아이패드 · 안드로이드 패드)</span></h3>
            <button type="button" class="btn btn-xs btn-outline" data-action="open-tablet-add">+ 태블릿 추가</button>
          </div>
          <p class="helper-text" style="margin-bottom:12px;">
            태블릿은 평소 지정된 자녀 전용으로 동작하며, 필요할 때만 부모가 <strong>공용 전환</strong>을 켜서 함께 쓸 수 있습니다.
          </p>
          <div class="list-stack">
            ${(ui.overview.tablets || [])
              .map((t) => {
                const url = `${origin}/t/${t.access_token}`;
                const typeText = t.device_type === 'ipad' ? 'iPad' : t.device_type === 'android' ? 'Android' : '태블릿';
                const ownerText = t.default_child_name ? `기본: ${t.default_child_name}` : '미지정';
                return `
                  <div style="border:1px solid var(--border); border-radius:12px; padding:12px;">
                    <div class="flex-between" style="margin-bottom:6px; flex-wrap:wrap; gap:6px;">
                      <div style="display:flex; align-items:center; gap:6px; flex-wrap:wrap;">
                        <strong>${escapeHtml(t.name)}</strong>
                        <span class="badge badge-neutral" style="padding:2px 7px; font-size:11px;">${escapeHtml(typeText)}</span>
                        <span class="badge badge-media" style="padding:2px 7px; font-size:11px;">${escapeHtml(ownerText)}</span>
                        <span class="badge ${t.allow_switch ? 'badge-ok' : 'badge-neutral'}" style="padding:2px 7px; font-size:11px;">${t.allow_switch ? '공용 켜짐' : '공용 꺼짐'}</span>
                      </div>
                      <div style="display:flex; gap:6px; flex-wrap:wrap;">
                        <button type="button" class="btn btn-xs ${t.allow_switch ? 'btn-primary' : 'btn-outline'}" data-action="toggle-tablet-switch" data-tablet-id="${t.id}">
                          ${t.allow_switch ? '공용 끄기' : '공용 켜기'}
                        </button>
                        <button type="button" class="btn btn-xs btn-primary" data-action="copy-url" data-url="${escapeHtml(url)}">복사</button>
                        <a href="${escapeHtml(url)}" target="_blank" rel="noopener" class="btn btn-xs btn-outline" style="text-decoration:none;">열기</a>
                        <button type="button" class="btn btn-xs btn-outline" data-action="open-tablet-settings" data-tablet-id="${t.id}">설정</button>
                        <button type="button" class="btn btn-xs btn-ghost" data-action="rotate-tablet-token" data-tablet-id="${t.id}">재발급</button>
                      </div>
                    </div>
                    <div class="mono-link">${escapeHtml(url)}</div>
                  </div>
                `;
              })
              .join('')}
          </div>
        </section>
      </div>
    `;

    const renderSecuritySection = () => `
      <div class="list-stack" style="gap: 14px;">
        <section class="card">
          <h3 style="margin:0 0 6px; font-size:16px; display:flex; align-items:center; gap:7px;">${ICONS.fingerprint}<span>지문 · Face ID 생체 인증</span></h3>
          <p class="helper-text" style="margin-bottom:12px;">
            아빠(갤럭시 폴드8 지문)와 엄마(아이폰 16 프로 Face ID) 각 기기에서 등록해 두면 PIN 없이 바로 잠금 해제됩니다.
          </p>
          <div style="display:flex; gap:8px; flex-wrap:wrap; margin-bottom: 12px;">
            <input type="text" id="passkey-device-label" class="input" style="flex:1; min-width:180px;" value="${escapeHtml(detectDeviceLabel(ui.auth.actor))}" placeholder="기기 이름 (예: 아빠 폴드8)" />
            <button type="button" class="btn btn-sm btn-primary" data-action="register-passkey">이 기기 생체 인증 등록</button>
          </div>

          ${
            passkeys.length > 0
              ? `<div class="list-stack">
                  ${passkeys
                    .map(
                      (pk) => `
                    <div class="list-item" style="padding:9px 12px; align-items:center;">
                      <div>
                        <strong style="font-size:13.5px;">${escapeHtml(pk.device_label || pk.actor_name)}</strong>
                        <div class="list-item-meta">${escapeHtml(pk.actor_name)} · 등록 ${formatKstDateTime(pk.created_at)}</div>
                      </div>
                      <button type="button" class="btn btn-xs btn-ghost" data-action="delete-passkey" data-id="${escapeHtml(pk.id)}">삭제</button>
                    </div>
                  `
                    )
                    .join('')}
                </div>`
              : '<div class="helper-text">아직 등록된 생체 인증이 없습니다.</div>'
          }
        </section>

        <section class="card">
          <div class="flex-between" style="margin-bottom:8px; gap:8px; flex-wrap:wrap;">
            <h3 style="margin:0; font-size:16px;">부모 PIN 변경</h3>
            ${settings.pin_is_default ? '<span class="badge badge-warn">초기 PIN(1234) 변경 권장</span>' : ''}
          </div>
          <div style="display:grid; grid-template-columns:1fr 1fr; gap:8px; margin-bottom:10px;">
            <div>
              <label class="form-label" for="current-pin-input">현재 PIN</label>
              <input type="password" id="current-pin-input" class="input" inputmode="numeric" maxlength="8" placeholder="현재 PIN" />
            </div>
            <div>
              <label class="form-label" for="new-pin-input">새 PIN (4~8자리 숫자)</label>
              <input type="password" id="new-pin-input" class="input" inputmode="numeric" maxlength="8" placeholder="새 PIN" />
            </div>
          </div>
          <button type="button" class="btn btn-sm btn-outline" data-action="save-pin">부모 PIN 변경하기</button>
        </section>
      </div>
    `;

    const renderDisplaySection = () => `
      <div class="list-stack" style="gap: 14px;">
        <section class="card">
          <h3 style="margin:0 0 6px; font-size:16px; display:flex; align-items:center; gap:7px;">${ICONS.palette}<span>화면 디자인 스타일 · 테마 (이 기기 전용)</span></h3>
          <p class="helper-text" style="margin-bottom:12px;">
            선택한 스타일, 밝기, 버튼 색상은 <strong>현재 기기</strong>에만 저장되며 다른 가족 기기에는 영향을 주지 않습니다.
          </p>
          <div class="form-group">
            <label class="form-label">2026 디자인 스타일 (A / B / C)</label>
            <div class="style-picker-grid">
              ${DESIGN_STYLES.map(
                (st) => `
                <button type="button" class="style-option-card ${curStyle === st.id ? 'active' : ''}" data-action="set-design-style" data-val="${st.id}">
                  <span class="style-option-badge">${escapeHtml(st.badge)}</span>
                  <div class="style-option-title">${escapeHtml(st.label)}</div>
                  <div class="style-option-desc">${escapeHtml(st.desc)}</div>
                </button>
              `
              ).join('')}
            </div>
          </div>
          <div class="form-group">
            <label class="form-label">화면 밝기</label>
            <div class="choice-grid-3">
              <button type="button" class="choice-card ${colorPref === 'system' ? 'selected-primary' : ''}" data-action="set-color-mode" data-val="system">
                자동
              </button>
              <button type="button" class="choice-card ${colorPref === 'light' ? 'selected-primary' : ''}" data-action="set-color-mode" data-val="light">
                ${ICONS.sun}<span>라이트</span>
              </button>
              <button type="button" class="choice-card ${colorPref === 'dark' ? 'selected-primary' : ''}" data-action="set-color-mode" data-val="dark">
                ${ICONS.moon}<span>다크</span>
              </button>
            </div>
          </div>
          <div>
            <label class="form-label">버튼 · 포인트 색상</label>
            <div class="theme-swatch-grid">
              ${BUTTON_THEMES.map(
                (t) => `
                  <button type="button" class="theme-swatch-btn ${curBtnTheme === t.id ? 'active' : ''}" data-action="set-button-theme" data-val="${t.id}">
                    <span class="theme-swatch-dot" style="background:${t.color};"></span>
                    <span>${escapeHtml(t.label.split(' ')[1] || t.label)}</span>
                  </button>
                `
              ).join('')}
            </div>
          </div>
        </section>
      </div>
    `;

    const bodyHtml =
      activeSub === 'ha'
        ? renderHaSection()
        : activeSub === 'devices'
          ? renderDevicesSection()
          : activeSub === 'security'
            ? renderSecuritySection()
            : activeSub === 'display'
              ? renderDisplaySection()
              : renderAlertsSection();

    return `
      ${subNavHtml}
      ${bodyHtml}
    `;
  }

  function renderModals() {
    if (!ui.modal) return '';
    const { type, childId } = ui.modal;
    const snap = ui.overview.children.find((c) => c.child.id === childId);

    if (type === 'adjust' && snap) {
      return `
        <div class="modal-backdrop" data-action="close-modal-backdrop">
          <div class="modal-card">
            <div class="modal-header">
              <h2 class="modal-title">${escapeHtml(snap.child.name)} 시간 가감</h2>
              <button type="button" class="btn btn-xs btn-ghost" data-action="close-modal">닫기</button>
            </div>
            <div class="form-group">
              <label class="form-label">구분</label>
              <div class="choice-grid-2">
                <button type="button" class="choice-card ${ui.adjustDraft.sign === 1 ? 'selected-primary' : ''}" data-action="pick-adj-sign" data-val="1">➕ 보너스 추가</button>
                <button type="button" class="choice-card ${ui.adjustDraft.sign === -1 ? 'selected-danger' : ''}" data-action="pick-adj-sign" data-val="-1">➖ 시간 차감</button>
              </div>
            </div>
            <div class="form-group">
              <label class="form-label">시간 (분)</label>
              <div class="chip-row">
                ${[10, 20, 30, 60, 90, 120]
                  .map(
                    (m) => `
                  <button type="button" class="chip ${ui.adjustDraft.delta_minutes === m ? 'active' : ''}" data-action="pick-adj-min" data-val="${m}">${m}분</button>
                `
                  )
                  .join('')}
              </div>
              <input type="number" id="adj-minutes-input" class="input tabular" min="1" max="1440" value="${ui.adjustDraft.delta_minutes > 0 ? ui.adjustDraft.delta_minutes : ''}" inputmode="numeric" />
            </div>
            <div class="form-group">
              <label class="form-label" for="adj-reason-input">가감 사유 (필수)</label>
              <input type="text" id="adj-reason-input" class="input" placeholder="예: 방 청소 칭찬, 종료 미입력 차감" value="${escapeHtml(ui.adjustDraft.reason)}" maxlength="120" />
            </div>
            <button type="button" class="btn btn-lg ${ui.adjustDraft.sign === -1 ? 'btn-danger' : 'btn-primary'}" data-action="submit-adjust" ${ui.busy ? 'disabled' : ''}>
              ${
                ui.adjustDraft.delta_minutes >= 1
                  ? ui.adjustDraft.sign === 1
                    ? `+${ui.adjustDraft.delta_minutes}분 추가 저장`
                    : `-${ui.adjustDraft.delta_minutes}분 차감 저장`
                  : ui.adjustDraft.sign === 1
                    ? '추가할 시간(분) 입력'
                    : '차감할 시간(분) 입력'
              }
            </button>
          </div>
        </div>
      `;
    }

    if (type === 'holiday') {
      return `
        <div class="modal-backdrop" data-action="close-modal-backdrop">
          <div class="modal-card">
            <div class="modal-header">
              <h2 class="modal-title">공휴일 · 쉬는 날 추가 시간</h2>
              <button type="button" class="btn btn-xs btn-ghost" data-action="close-modal">닫기</button>
            </div>
            <div class="form-group">
              <label class="form-label">적용 대상 (개별 또는 모두 선택)</label>
              <div class="choice-grid-2">
                ${ui.overview.children
                  .map((s) => {
                    const checked = ui.holidayDraft.child_ids.includes(s.child.id);
                    return `
                      <button type="button" class="choice-card ${checked ? 'selected-primary' : ''}" data-action="toggle-holiday-child" data-child-id="${s.child.id}">
                        ${checked ? '✅ ' : ''}${escapeHtml(s.child.name)}
                      </button>
                    `;
                  })
                  .join('')}
              </div>
            </div>
            <div class="form-group">
              <label class="form-label" for="holiday-date-input">날짜 (해당 날은 평일이어도 사용 가능)</label>
              <input type="date" id="holiday-date-input" class="input" value="${escapeHtml(ui.holidayDraft.holiday_date)}" />
            </div>
            <div class="form-group">
              <label class="form-label" for="holiday-title-input">쉬는 날 이름</label>
              <input type="text" id="holiday-title-input" class="input" placeholder="예: 성탄절, 학교 재량휴업일" value="${escapeHtml(ui.holidayDraft.title)}" maxlength="60" />
            </div>
            <div class="form-group">
              <label class="form-label">추가할 시간 (분)</label>
              <div class="chip-row">
                ${[30, 60, 90, 120]
                  .map(
                    (m) => `
                  <button type="button" class="chip ${ui.holidayDraft.bonus_minutes === m ? 'active' : ''}" data-action="pick-holiday-min" data-val="${m}">+${m}분</button>
                `
                  )
                  .join('')}
              </div>
              <input type="number" id="holiday-min-input" class="input tabular" min="1" max="1440" value="${ui.holidayDraft.bonus_minutes}" inputmode="numeric" />
            </div>
            <button type="button" class="btn btn-lg btn-primary" data-action="submit-holiday" ${ui.busy ? 'disabled' : ''}>
              공휴일 추가 시간 적용하기
            </button>
          </div>
        </div>
      `;
    }

    if (type === 'child_settings' && snap) {
      return `
        <div class="modal-backdrop" data-action="close-modal-backdrop">
          <div class="modal-card">
            <div class="modal-header">
              <h2 class="modal-title">${escapeHtml(snap.child.name)} 시간 설정</h2>
              <button type="button" class="btn btn-xs btn-ghost" data-action="close-modal">닫기</button>
            </div>
            <div class="form-group">
              <label class="form-label" for="cs-name-input">자녀 이름</label>
              <input type="text" id="cs-name-input" class="input" value="${escapeHtml(ui.childSettingsDraft.name)}" maxlength="20" />
            </div>
            <div class="form-group">
              <label class="form-label" for="cs-min-input">매주 기본 주말 시간 (분)</label>
              <div class="chip-row">
                ${[120, 180, 240, 300, 360]
                  .map(
                    (m) => `
                  <button type="button" class="chip ${ui.childSettingsDraft.default_weekly_minutes === m ? 'active' : ''}" data-action="pick-cs-min" data-val="${m}">${formatMinutesLabel(m)}</button>
                `
                  )
                  .join('')}
              </div>
              <input type="number" id="cs-min-input" class="input tabular" min="0" max="3000" value="${ui.childSettingsDraft.default_weekly_minutes}" inputmode="numeric" />
            </div>
            <div class="form-group">
              <label style="display:flex; align-items:center; gap:8px; font-weight:650; font-size:14px; cursor:pointer;">
                <input type="checkbox" id="cs-apply-week" ${ui.childSettingsDraft.apply_to_current_week ? 'checked' : ''} style="width:18px; height:18px;" />
                이번 주 기본 시간에도 즉시 반영
              </label>
            </div>
            <div class="form-group">
              <label style="display:flex; align-items:center; gap:8px; font-weight:650; font-size:14px; cursor:pointer;">
                <input type="checkbox" id="cs-weekday-allowed" ${ui.childSettingsDraft.weekday_allowed ? 'checked' : ''} style="width:18px; height:18px;" />
                평일 사용 예외 허용 (켜면 평일에도 시작 가능)
              </label>
            </div>
            <div class="divider"></div>
            <div class="form-group">
              <label style="display:flex; align-items:center; gap:8px; font-weight:650; font-size:14px; cursor:pointer;">
                <input type="checkbox" id="cs-app-notify" ${ui.childSettingsDraft.app_notify_enabled ? 'checked' : ''} style="width:18px; height:18px;" />
                ${escapeHtml(snap.child.name)} 핸드폰 앱 알림 (웹 푸시)
              </label>
            </div>
            <div class="form-group">
              <label style="display:flex; align-items:center; gap:8px; font-weight:650; font-size:14px; cursor:pointer;">
                <input type="checkbox" id="cs-ha-notify" ${ui.childSettingsDraft.ha_notify_enabled ? 'checked' : ''} style="width:18px; height:18px;" />
                ${escapeHtml(snap.child.name)} 핸드폰 HA 알림 (Home Assistant)
              </label>
            </div>
            <div class="form-group">
              <label style="display:flex; align-items:center; gap:8px; font-weight:650; font-size:14px; cursor:pointer;">
                <input type="checkbox" id="cs-ha-sound" ${ui.childSettingsDraft.ha_sound_enabled ? 'checked' : ''} style="width:18px; height:18px;" />
                Home Assistant 소리·음성(TTS) 켜기
              </label>
            </div>
            <button type="button" class="btn btn-lg btn-primary" data-action="submit-child-settings" ${ui.busy ? 'disabled' : ''}>
              설정 저장하기
            </button>
          </div>
        </div>
      `;
    }

    if (type === 'sound_test') {
      const settingsObj = ui.overview?.settings || {};
      const haGlobalUrl = String(settingsObj.ha_webhook_url || '').trim();
      const haParentUrl = String(settingsObj.ha_webhook_url_parent || '').trim();
      const haEnabled = Boolean(settingsObj.ha_webhook_enabled);
      const parentsList = ui.overview?.parents || [];
      const childrenList = ui.overview?.children || [];
      const tabletsList = ui.overview?.tablets || [];
      const hasAnyDedicatedHa =
        Boolean(haParentUrl) ||
        parentsList.some((p) => Boolean(String(p.ha_webhook_url || '').trim())) ||
        childrenList.some((s) => Boolean(String(s.child?.ha_webhook_url || '').trim())) ||
        tabletsList.some((t) => Boolean(String(t.ha_webhook_url || '').trim()));
      const haAllReady = Boolean(haGlobalUrl || hasAnyDedicatedHa);
      const haParentReady = Boolean(
        haParentUrl || haGlobalUrl || parentsList.some((p) => Boolean(String(p.ha_webhook_url || '').trim()))
      );

      const pushDevices = ui.overview?.push_devices || [];
      const parentPushCount = pushDevices.filter((d) => d.role === 'parent').length;
      const countParentActorPush = (actorName) =>
        pushDevices.filter((d) => d.role === 'parent' && d.actor_name === actorName).length;

      const busyTabletsByOther = new Map();
      for (const s of childrenList) {
        if (s.active_session?.started_tablet_id) {
          busyTabletsByOther.set(s.active_session.started_tablet_id, s.child.id);
        }
      }

      const countChildPhonePushTargets = (snap) =>
        pushDevices.filter((d) => d.role === 'child' && d.child_id === snap.child.id).length;

      const formatHaHint = (haOn, haSoundOn) => {
        if (!haOn && !haSoundOn) return '<span class="test-target-sub is-off">HA 꺼짐</span>';
        if (!haOn && haSoundOn) return '<span class="test-target-sub">HA 소리만</span>';
        if (!haSoundOn) return '<span class="test-target-sub is-off">HA 무음</span>';
        return '';
      };

      return `
        <div class="modal-backdrop" data-action="close-modal-backdrop">
          <div class="modal-card" role="dialog" aria-modal="true" aria-labelledby="sound-test-title">
            <div class="modal-header">
              <h2 class="modal-title" id="sound-test-title" style="display:flex; align-items:center; gap:7px;">${ICONS.volume}<span>소리 · 알림 테스트</span></h2>
              <button type="button" class="btn btn-xs btn-ghost" data-action="close-modal">닫기</button>
            </div>

            <div class="form-group">
              <label class="form-label">1. 가족 기기 음성·알람 테스트 (Home Assistant)</label>
              ${
                !haAllReady
                  ? `<div class="banner banner-warn" style="margin-bottom:8px;">
                       <div>Home Assistant Webhook URL이 아직 등록되지 않았습니다.</div>
                       <button type="button" class="btn btn-xs btn-outline" data-action="go-ha-settings">설정하기</button>
                     </div>`
                  : !haEnabled
                    ? `<div class="banner banner-info" style="margin-bottom:8px;">
                         <div>Webhook 활성화가 꺼져 있습니다. 테스트 전송 후 실제 사용 시 설정에서 켜주세요.</div>
                         <button type="button" class="btn btn-xs btn-outline" data-action="go-ha-settings">설정 열기</button>
                       </div>`
                    : `<p class="helper-text" style="margin-bottom:8px;">
                         ${
                           hasAnyDedicatedHa
                             ? '설정된 전용/기본 Webhook URL로 선택한 대상에게만 음성·알람 테스트를 보냅니다.'
                             : '단일 Webhook 사용 시 6개 기기별 <code>notify_*</code>·<code>sound_*</code> 값을 전송합니다.'
                         }
                       </p>`
              }
              <button type="button" class="btn btn-lg btn-primary" style="width:100%; margin-bottom:8px;" data-action="test-ha-target" data-target="all" ${!haAllReady ? 'disabled' : ''}>
                ${ICONS.volume}<span>전체 가족 기기 소리 테스트</span>
              </button>
              <div class="test-target-grid">
                ${parentsList
                  .map((pm) => {
                    const pReady = Boolean(String(pm.ha_webhook_url || '').trim() || haParentUrl || haGlobalUrl);
                    const hint = formatHaHint(pm.ha_notify_enabled !== false, pm.ha_sound_enabled !== false);
                    return `
                  <button type="button" class="btn btn-sm btn-outline test-target-btn" data-action="test-ha-target" data-target="parent" data-actor-key="${escapeHtml(pm.actor_key)}" ${!pReady ? 'disabled' : ''}>
                    <span>${escapeHtml(pm.name)}</span>
                    ${hint}
                  </button>
                `;
                  })
                  .join('')}
                ${childrenList
                  .map((s) => {
                    const cReady = Boolean(String(s.child?.ha_webhook_url || '').trim() || haGlobalUrl);
                    const hint = formatHaHint(s.child.ha_notify_enabled !== false, s.child.ha_sound_enabled !== false);
                    return `
                  <button type="button" class="btn btn-sm btn-outline test-target-btn" data-action="test-ha-target" data-target="child" data-child-id="${s.child.id}" ${!cReady ? 'disabled' : ''}>
                    <span>${escapeHtml(s.child.name)} 핸드폰</span>
                    ${hint}
                  </button>
                `;
                  })
                  .join('')}
                ${tabletsList
                  .map((t) => {
                    const tReady = Boolean(String(t.ha_webhook_url || '').trim() || haGlobalUrl);
                    const hint = formatHaHint(t.ha_notify_enabled !== false, t.ha_sound_enabled !== false);
                    return `
                  <button type="button" class="btn btn-sm btn-outline test-target-btn" data-action="test-ha-target" data-target="tablet" data-tablet-id="${t.id}" ${!tReady ? 'disabled' : ''}>
                    <span>${escapeHtml(t.name)}</span>
                    ${hint}
                  </button>
                `;
                  })
                  .join('')}
              </div>
              <button type="button" class="btn btn-xs btn-ghost" style="width:100%; margin-top:8px; border:1px solid var(--border);" data-action="test-ha-target" data-target="parent" ${!haParentReady ? 'disabled' : ''}>
                부모 전체 기기 테스트
              </button>
            </div>

            <div class="divider"></div>

            <div class="form-group">
              <label class="form-label">2. 기기별 앱 웹 푸시 알림 테스트</label>
              <p class="helper-text" style="margin-bottom:8px;">
                Home Assistant 없이도 이 앱에 <strong>알림 켜기</strong>가 연결된 각 기기로 테스트 푸시를 보냅니다.
              </p>
              <button type="button" class="btn btn-sm btn-outline" style="width:100%; margin-bottom:8px;" data-action="test-push-target" data-target="all">
                ${ICONS.bell}<span>전체 등록 기기 푸시 전송 (${pushDevices.length}대)</span>
              </button>
              <div class="test-target-grid" style="margin-bottom:8px;">
                ${parentsList
                  .map((pm) => {
                    const cnt = countParentActorPush(pm.name);
                    const offNote = pm.app_notify_enabled === false ? '<span class="test-target-sub is-off">앱 알림 꺼짐</span>' : '';
                    return `
                  <button type="button" class="btn btn-sm btn-outline test-target-btn" data-action="test-push-target" data-target="parent" data-actor-name="${escapeHtml(pm.name)}">
                    <span>${escapeHtml(pm.name)} (${cnt}대)</span>
                    ${offNote}
                  </button>
                `;
                  })
                  .join('')}
                ${childrenList
                  .map((s) => {
                    const cnt = countChildPhonePushTargets(s);
                    const offNote = s.child.app_notify_enabled === false ? '<span class="test-target-sub is-off">앱 알림 꺼짐</span>' : '';
                    return `
                  <button type="button" class="btn btn-sm btn-outline test-target-btn" data-action="test-push-target" data-target="child" data-child-id="${s.child.id}">
                    <span>${escapeHtml(s.child.name)} 폰 (${cnt}대)</span>
                    ${offNote}
                  </button>
                `;
                  })
                  .join('')}
                ${tabletsList
                  .map((t) => {
                    const tCnt = pushDevices.filter((d) => d.role === 'tablet' && d.tablet_id === t.id).length;
                    const offNote = t.app_notify_enabled === false ? '<span class="test-target-sub is-off">앱 알림 꺼짐</span>' : '';
                    return `
                  <button type="button" class="btn btn-sm btn-outline test-target-btn" data-action="test-push-target" data-target="tablet" data-tablet-id="${t.id}">
                    <span>${escapeHtml(t.name)} (${tCnt}대)</span>
                    ${offNote}
                  </button>
                `;
                  })
                  .join('')}
              </div>
              <button type="button" class="btn btn-xs btn-ghost" style="width:100%; border:1px solid var(--border);" data-action="test-push-target" data-target="parent">
                부모 전체 (${parentPushCount}대)
              </button>
            </div>

            <div class="divider"></div>

            <div class="form-group" style="margin-bottom:4px;">
              <label class="form-label">3. 현재 이 기기(브라우저) 직접 소리 재생</label>
              <button type="button" class="btn btn-sm btn-outline" style="width:100%;" data-action="test-browser-sound">
                ${ICONS.volume}<span>이 기기 스피커·음성 테스트</span>
              </button>
            </div>
          </div>
        </div>
      `;
    }

    if (type === 'tablet_settings') {
      const isEdit = ui.modal?.tabletId != null;
      const childrenList = ui.overview?.children || [];
      return `
        <div class="modal-backdrop" data-action="close-modal-backdrop">
          <div class="modal-card">
            <div class="modal-header">
              <h2 class="modal-title">${isEdit ? '태블릿 설정' : '새 태블릿 추가'}</h2>
              <button type="button" class="btn btn-xs btn-ghost" data-action="close-modal">닫기</button>
            </div>
            <div class="form-group">
              <label class="form-label" for="ts-name-input">태블릿 이름</label>
              <input type="text" id="ts-name-input" class="input" placeholder="예: 아이패드, 안드로이드 패드" value="${escapeHtml(ui.tabletSettingsDraft.name)}" maxlength="30" />
            </div>
            <div class="form-group">
              <label class="form-label">기기 종류</label>
              <div class="choice-grid-3">
                <button type="button" class="choice-card ${ui.tabletSettingsDraft.device_type === 'ipad' ? 'selected-primary' : ''}" data-action="pick-ts-type" data-val="ipad">iPad</button>
                <button type="button" class="choice-card ${ui.tabletSettingsDraft.device_type === 'android' ? 'selected-primary' : ''}" data-action="pick-ts-type" data-val="android">Android</button>
                <button type="button" class="choice-card ${ui.tabletSettingsDraft.device_type === 'tablet' ? 'selected-primary' : ''}" data-action="pick-ts-type" data-val="tablet">기타 패드</button>
              </div>
            </div>
            <div class="form-group">
              <label class="form-label">기본 사용자</label>
              <div class="choice-grid-3">
                ${childrenList
                  .map(
                    (s) => `
                  <button type="button" class="choice-card ${String(ui.tabletSettingsDraft.default_child_id) === String(s.child.id) ? 'selected-primary' : ''}" data-action="pick-ts-child" data-val="${s.child.id}">
                    ${escapeHtml(s.child.name)}
                  </button>
                `
                  )
                  .join('')}
                <button type="button" class="choice-card ${!ui.tabletSettingsDraft.default_child_id ? 'selected-primary' : ''}" data-action="pick-ts-child" data-val="">
                  미지정
                </button>
              </div>
            </div>
            <div class="form-group">
              <label style="display:flex; align-items:center; gap:8px; font-weight:650; font-size:14px; cursor:pointer;">
                <input type="checkbox" id="ts-allow-switch" ${ui.tabletSettingsDraft.allow_switch ? 'checked' : ''} style="width:18px; height:18px;" />
                공용 전환 허용 (꺼두면 기본 사용자만 사용 가능)
              </label>
            </div>
            ${
              isEdit
                ? `<div class="divider"></div>
                   <div class="form-group">
                     <label style="display:flex; align-items:center; gap:8px; font-weight:650; font-size:14px; cursor:pointer;">
                       <input type="checkbox" id="ts-app-notify" ${ui.tabletSettingsDraft.app_notify_enabled ? 'checked' : ''} style="width:18px; height:18px;" />
                       태블릿 앱 알림 (웹 푸시)
                     </label>
                   </div>
                   <div class="form-group">
                     <label style="display:flex; align-items:center; gap:8px; font-weight:650; font-size:14px; cursor:pointer;">
                       <input type="checkbox" id="ts-ha-notify" ${ui.tabletSettingsDraft.ha_notify_enabled ? 'checked' : ''} style="width:18px; height:18px;" />
                       태블릿 HA 알림 (Home Assistant)
                     </label>
                   </div>
                   <div class="form-group">
                     <label style="display:flex; align-items:center; gap:8px; font-weight:650; font-size:14px; cursor:pointer;">
                       <input type="checkbox" id="ts-ha-sound" ${ui.tabletSettingsDraft.ha_sound_enabled ? 'checked' : ''} style="width:18px; height:18px;" />
                       Home Assistant 소리·음성(TTS) 켜기
                     </label>
                   </div>`
                : ''
            }
            <div style="display:flex; gap:8px;">
              <button type="button" class="btn btn-lg btn-primary" data-action="submit-tablet-settings" ${ui.busy ? 'disabled' : ''}>
                ${isEdit ? '설정 저장하기' : '태블릿 등록하기'}
              </button>
              ${
                isEdit
                  ? `<button type="button" class="btn btn-lg btn-outline" style="width:auto; padding:0 16px; color:var(--danger); border-color:var(--danger-border);" data-action="delete-tablet" data-tablet-id="${ui.modal.tabletId}">삭제</button>`
                  : ''
              }
            </div>
          </div>
        </div>
      `;
    }

    return '';
  }

  function renderTabletQuickSwitchBar() {
    const tablets = ui.overview?.tablets || [];
    if (tablets.length === 0) return '';
    return `
      <section class="card tablet-quick-card" aria-label="태블릿 공용 모드 제어">
        <div class="flex-between" style="margin-bottom: 10px; flex-wrap:wrap; gap:6px;">
          <div style="display:flex; align-items:center; gap:7px;">
            ${ICONS.tablet}
            <strong style="font-size:14.5px;">태블릿 공용 사용</strong>
          </div>
          <span class="helper-text" style="margin:0;">평소엔 기본 자녀 전용 · 필요할 때만 켜세요</span>
        </div>
        <div class="tablet-quick-grid">
          ${tablets
            .map((t) => {
              const ownerLabel = t.default_child_name ? `기본: ${t.default_child_name}` : '공용 전용';
              const isOn = Boolean(t.allow_switch);
              return `
                <div class="tablet-quick-item">
                  <div style="min-width:0;">
                    <div style="display:flex; align-items:center; gap:6px; flex-wrap:wrap;">
                      <strong style="font-size:13.5px;">${escapeHtml(t.name)}</strong>
                      <span class="badge badge-neutral" style="padding:2px 7px; font-size:11px;">${escapeHtml(ownerLabel)}</span>
                    </div>
                  </div>
                  <button
                    type="button"
                    class="btn btn-xs ${isOn ? 'btn-primary' : 'btn-outline'}"
                    data-action="toggle-tablet-switch"
                    data-tablet-id="${t.id}"
                  >
                    ${ICONS.users}<span>${isOn ? '공용 켜짐' : '공용 꺼짐'}</span>
                  </button>
                </div>
              `;
            })
            .join('')}
        </div>
      </section>
    `;
  }

  function render() {
    if (!ui.auth) return;
    if (!ui.auth.authenticated) {
      root.innerHTML = renderLogin();
      return;
    }
    if (!ui.overview) return;

    const overtimeChildren = ui.overview.children.filter((s) => {
      const m = computeSnapLive(s);
      return m.alertPhase === 'overtime';
    });

    const weekLabel = ui.overview.children[0]?.week?.week_label || '';
    const isDark = getResolvedColorScheme() === 'dark';
    const tabMap = { overview: 0, records: 1, settings: 2 };
    const nextTabIdx = tabMap[ui.activeTab] ?? 0;

    root.innerHTML = `
      <header class="top-bar">
        <div class="top-bar-left">
          <img src="/icons/parent-180.png" alt="부모 앱 아이콘" class="brand-mark" />
          <div>
            <h1 class="top-title">주말 시간 관리 (부모)</h1>
            <div class="top-subtitle">
              <span class="live-dot${ui.sseConnected ? '' : ' offline'}" data-conn-dot></span>
              <span>${escapeHtml(ui.auth.actor)} 접속 중</span>
              <span>·</span>
              <span>${escapeHtml(weekLabel)}</span>
            </div>
          </div>
        </div>
        <div class="top-actions">
          <button type="button" class="btn btn-xs btn-outline" data-action="open-sound-test" style="white-space:nowrap;">
            ${ICONS.volume}<span>소리 테스트</span>
          </button>
          <button type="button" class="icon-btn-theme" data-action="toggle-theme" aria-label="화면 테마 전환" title="${isDark ? '라이트 모드로' : '다크 모드로'}">
            ${isDark ? ICONS.sun : ICONS.moon}
          </button>
          <button type="button" class="btn btn-xs btn-ghost" data-action="logout">로그아웃</button>
        </div>
      </header>

      ${renderPushBanner()}

      ${
        ui.overview.settings.pin_is_default
          ? `<div class="banner banner-warn">
               <div>초기 PIN(1234)을 사용 중입니다. <strong>설정 · 연동</strong>에서 PIN을 변경해 주세요.</div>
               <button type="button" class="btn btn-xs btn-outline" data-action="switch-tab" data-tab="settings" data-subtab="security">설정 열기</button>
             </div>`
          : ''
      }

      ${overtimeChildren
        .map((s) => {
          const m = computeSnapLive(s);
          return `
            <div class="banner banner-danger">
              <div style="display:flex; align-items:center; gap:6px; flex-wrap:wrap;">
                ${ICONS.alert}<strong>${escapeHtml(s.child.name)}</strong> 예정 시간 초과 중!
                (<span class="tabular" data-parent-live="${s.child.id}-banner-overtime">+${formatClock(m.overtimeSec)}</span>)
              </div>
              <button type="button" class="btn btn-xs" style="background:#ffffff; color:#991B1B;" data-action="force-end" data-session-id="${s.active_session.id}" data-child-name="${escapeHtml(s.child.name)}">
                원격 종료
              </button>
            </div>
          `;
        })
        .join('')}

      ${renderSundayCarryoverSection()}

      <div class="tabs" role="tablist" style="--tab-count: 3;">
        <div class="nav-slider" style="transform: translateX(${nextTabIdx * 100}%);"></div>
        <button type="button" class="tab-btn ${ui.activeTab === 'overview' ? 'active' : ''}" data-action="switch-tab" data-tab="overview">현황 관리</button>
        <button type="button" class="tab-btn ${ui.activeTab === 'records' ? 'active' : ''}" data-action="switch-tab" data-tab="records">기록 · 알림</button>
        <button type="button" class="tab-btn ${ui.activeTab === 'settings' ? 'active' : ''}" data-action="switch-tab" data-tab="settings">설정 · 연동</button>
      </div>

      ${
        ui.activeTab === 'overview'
          ? `
            <div class="flex-between" style="margin-bottom: 10px;">
              <div class="chip-row" style="margin:0;">
                <button type="button" class="chip ${ui.weekMode === 'current' ? 'active' : ''}" data-action="switch-week" data-val="current">이번 주</button>
                <button type="button" class="chip ${ui.weekMode === 'previous' ? 'active' : ''}" data-action="switch-week" data-val="previous">지난주 기록</button>
              </div>
              ${
                ui.weekMode === 'current'
                  ? `<button type="button" class="btn btn-xs btn-primary" data-action="open-holiday-all">${ICONS.calendarPlus}<span>두 아이 공휴일 추가</span></button>`
                  : ''
              }
            </div>
            <div class="children-grid">
              ${
                ui.weekMode === 'current'
                  ? ui.overview.children.map(renderChildCardCurrent).join('')
                  : ui.overview.previous_weeks.map(renderChildCardPrevious).join('')
              }
            </div>
            ${ui.weekMode === 'current' ? renderTabletQuickSwitchBar() : ''}
          `
          : ui.activeTab === 'records'
            ? renderRecordsTab()
            : renderSettingsTab()
      }

      ${renderModals()}
    `;

    const slider = root.querySelector('.nav-slider');
    if (slider && ui.prevTabIdx !== nextTabIdx) {
      slider.style.transition = 'none';
      slider.style.transform = `translateX(${ui.prevTabIdx * 100}%)`;
      void slider.offsetWidth;
      slider.style.transition = '';
      slider.style.transform = `translateX(${nextTabIdx * 100}%)`;
    }
    ui.prevTabIdx = nextTabIdx;
  }

  root.addEventListener('submit', async (e) => {
    if (e.target.id === 'pin-login-form') {
      e.preventDefault();
      const pinVal = String(root.querySelector('#parent-pin-input')?.value || ui.loginPin).trim();
      if (!pinVal) {
        showToast('PIN 번호를 입력해 주세요.', true);
        return;
      }
      ui.busy = true;
      render();
      try {
        localStorage.setItem('ktm_last_actor', ui.loginActor);
        const res = await apiFetch('/api/parent/auth/login-pin', {
          method: 'POST',
          body: { pin: pinVal, actor_name: ui.loginActor },
        });
        ui.loginPin = '';
        ui.auth = { ...ui.auth, authenticated: true, actor: res.actor };
        await loadOverview();
        connectSse();
      } catch (err) {
        showToast(err.message, true);
      } finally {
        ui.busy = false;
        render();
      }
    }
  });

  root.addEventListener('input', (e) => {
    const id = e.target.id;
    if (id === 'parent-pin-input') ui.loginPin = e.target.value;
    else if (id === 'adj-minutes-input') {
      const raw = String(e.target.value || '').trim();
      const parsed = raw === '' ? 0 : Math.max(0, Math.floor(Number(raw) || 0));
      ui.adjustDraft.delta_minutes = parsed;
      root.querySelectorAll('[data-action="pick-adj-min"]').forEach((c) => {
        c.classList.toggle('active', parsed >= 1 && Number(c.dataset.val) === parsed);
      });
      const submitBtn = root.querySelector('[data-action="submit-adjust"]');
      if (submitBtn) {
        submitBtn.textContent =
          parsed >= 1
            ? ui.adjustDraft.sign === 1
              ? `+${parsed}분 추가 저장`
              : `-${parsed}분 차감 저장`
            : ui.adjustDraft.sign === 1
              ? '추가할 시간(분) 입력'
              : '차감할 시간(분) 입력';
      }
    } else if (id === 'adj-reason-input') ui.adjustDraft.reason = e.target.value;
    else if (id === 'holiday-date-input') ui.holidayDraft.holiday_date = e.target.value;
    else if (id === 'holiday-title-input') ui.holidayDraft.title = e.target.value;
    else if (id === 'holiday-min-input') {
      const raw = String(e.target.value || '').trim();
      const parsed = raw === '' ? 0 : Math.max(0, Math.floor(Number(raw) || 0));
      ui.holidayDraft.bonus_minutes = parsed >= 1 ? parsed : 1;
      root.querySelectorAll('[data-action="pick-holiday-min"]').forEach((c) => {
        c.classList.toggle('active', parsed >= 1 && Number(c.dataset.val) === parsed);
      });
    } else if (id === 'cs-name-input') ui.childSettingsDraft.name = e.target.value;
    else if (id === 'ts-name-input') ui.tabletSettingsDraft.name = e.target.value;
    else if (id === 'cs-min-input') {
      const raw = String(e.target.value || '').trim();
      const parsed = raw === '' ? -1 : Math.max(0, Math.floor(Number(raw) || 0));
      ui.childSettingsDraft.default_weekly_minutes = Math.max(0, parsed);
      root.querySelectorAll('[data-action="pick-cs-min"]').forEach((c) => {
        c.classList.toggle('active', parsed >= 0 && Number(c.dataset.val) === parsed);
      });
    } else if (id === 'overtime-interval-input') {
      const parsed = Math.floor(Number(e.target.value) || 0);
      root.querySelectorAll('[data-action="pick-overtime-interval"]').forEach((c) => {
        c.classList.toggle('active', parsed >= 1 && Number(c.dataset.val) === parsed);
      });
    }
  });

  root.addEventListener('change', (e) => {
    if (e.target.id === 'cs-apply-week') ui.childSettingsDraft.apply_to_current_week = e.target.checked;
    else if (e.target.id === 'cs-weekday-allowed') ui.childSettingsDraft.weekday_allowed = e.target.checked;
    else if (e.target.id === 'cs-app-notify') ui.childSettingsDraft.app_notify_enabled = e.target.checked;
    else if (e.target.id === 'cs-ha-notify') ui.childSettingsDraft.ha_notify_enabled = e.target.checked;
    else if (e.target.id === 'cs-ha-sound') ui.childSettingsDraft.ha_sound_enabled = e.target.checked;
    else if (e.target.id === 'ts-allow-switch') ui.tabletSettingsDraft.allow_switch = e.target.checked;
    else if (e.target.id === 'ts-app-notify') ui.tabletSettingsDraft.app_notify_enabled = e.target.checked;
    else if (e.target.id === 'ts-ha-notify') ui.tabletSettingsDraft.ha_notify_enabled = e.target.checked;
    else if (e.target.id === 'ts-ha-sound') ui.tabletSettingsDraft.ha_sound_enabled = e.target.checked;
  });

  root.addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-action]');
    if (!btn) return;
    const action = btn.dataset.action;

    if (action === 'pick-login-actor') {
      ui.loginActor = btn.dataset.val;
      localStorage.setItem('ktm_last_actor', ui.loginActor);
      render();
      return;
    }

    if (action === 'passkey-login') {
      try {
        const res = await loginWithPasskeyBiometric();
        ui.auth = { ...ui.auth, authenticated: true, actor: res.actor };
        await loadOverview();
        connectSse();
        showToast(`${res.actor} 생체 인증 로그인 성공!`);
      } catch (err) {
        showToast(err.message, true);
      }
      return;
    }

    if (action === 'logout') {
      await apiFetch('/api/parent/auth/logout', { method: 'POST', body: {} });
      if (eventSource) eventSource.close();
      ui.auth = { ...ui.auth, authenticated: false, actor: null };
      ui.overview = null;
      render();
      return;
    }

    if (action === 'switch-tab') {
      ui.activeTab = btn.dataset.tab;
      if (btn.dataset.subtab) setSettingsSubTab(btn.dataset.subtab);
      render();
      return;
    }

    if (action === 'switch-settings-subtab') {
      ui.activeTab = 'settings';
      setSettingsSubTab(btn.dataset.subtab);
      render();
      return;
    }

    if (action === 'open-child-records') {
      const cid = btn.dataset.childId ? String(btn.dataset.childId) : 'all';
      ui.activeTab = 'records';
      ui.recordsChildFilter = cid;
      render();
      window.scrollTo({ top: 0, behavior: 'smooth' });
      return;
    }

    if (action === 'switch-week') {
      ui.weekMode = btn.dataset.val;
      if (ui.weekMode === 'previous') {
        await loadPreviousWeeks();
      }
      render();
      return;
    }

    if (action === 'filter-records') {
      ui.recordsChildFilter = btn.dataset.val;
      render();
      return;
    }

    if (action === 'filter-records-type') {
      ui.recordsTypeFilter = btn.dataset.val;
      render();
      return;
    }

    if (action === 'switch-records-view') {
      ui.recordsViewMode = btn.dataset.val;
      render();
      return;
    }

    if (action === 'close-modal') {
      ui.modal = null;
      render();
      return;
    }

    if (action === 'close-modal-backdrop' && e.target === btn) {
      ui.modal = null;
      render();
      return;
    }

    if (action === 'open-adjust-modal') {
      ui.adjustDraft = { delta_minutes: 30, sign: 1, reason: '' };
      ui.modal = { type: 'adjust', childId: Number(btn.dataset.childId) };
      render();
      return;
    }

    if (action === 'pick-adj-sign') {
      ui.adjustDraft.sign = Number(btn.dataset.val);
      render();
      return;
    }

    if (action === 'pick-adj-min') {
      ui.adjustDraft.delta_minutes = Number(btn.dataset.val);
      render();
      return;
    }

    if (action === 'submit-adjust') {
      const adjEl = root.querySelector('#adj-minutes-input');
      const rawMins = adjEl ? adjEl.value.trim() : String(ui.adjustDraft.delta_minutes || '');
      const mins = rawMins === '' ? 0 : Number(rawMins);
      const reason = String(root.querySelector('#adj-reason-input')?.value || ui.adjustDraft.reason).trim();
      if (!Number.isInteger(mins) || mins < 1) return showToast('1분 이상의 정수로 입력해 주세요.', true);
      if (!reason) return showToast('가감 사유를 반드시 입력해 주세요.', true);

      ui.busy = true;
      render();
      try {
        const res = await apiFetch('/api/parent/adjustments', {
          method: 'POST',
          body: { child_id: ui.modal.childId, delta_minutes: mins * ui.adjustDraft.sign, reason },
        });
        ui.overview = res.overview;
        ui.modal = null;
        showToast('시간 가감이 반영되었습니다.');
      } catch (err) {
        showToast(err.message, true);
      } finally {
        ui.busy = false;
        render();
      }
      return;
    }

    if (action === 'open-holiday-modal' || action === 'open-holiday-all') {
      const allIds = ui.overview.children.map((s) => s.child.id);
      const picked = action === 'open-holiday-all' ? allIds : [Number(btn.dataset.childId)];
      ui.holidayDraft = {
        child_ids: picked,
        holiday_date: getTodayKstDateStr(),
        title: '',
        bonus_minutes: 60,
      };
      ui.modal = { type: 'holiday' };
      render();
      return;
    }

    if (action === 'toggle-holiday-child') {
      const cid = Number(btn.dataset.childId);
      const idx = ui.holidayDraft.child_ids.indexOf(cid);
      if (idx >= 0) ui.holidayDraft.child_ids.splice(idx, 1);
      else ui.holidayDraft.child_ids.push(cid);
      render();
      return;
    }

    if (action === 'pick-holiday-min') {
      ui.holidayDraft.bonus_minutes = Number(btn.dataset.val);
      render();
      return;
    }

    if (action === 'submit-holiday') {
      const holidayDate = root.querySelector('#holiday-date-input')?.value || ui.holidayDraft.holiday_date;
      const title = String(root.querySelector('#holiday-title-input')?.value || ui.holidayDraft.title).trim();
      const bonus = Number(root.querySelector('#holiday-min-input')?.value || ui.holidayDraft.bonus_minutes);
      if (ui.holidayDraft.child_ids.length === 0) return showToast('대상 자녀를 1명 이상 선택해 주세요.', true);
      if (!title) return showToast('쉬는 날 이름을 입력해 주세요.', true);

      ui.busy = true;
      render();
      try {
        const res = await apiFetch('/api/parent/holidays', {
          method: 'POST',
          body: {
            child_ids: ui.holidayDraft.child_ids,
            holiday_date: holidayDate,
            title,
            bonus_minutes: bonus,
          },
        });
        ui.overview = res.overview;
        ui.modal = null;
        showToast('공휴일 추가 시간이 반영되었습니다.');
      } catch (err) {
        showToast(err.message, true);
      } finally {
        ui.busy = false;
        render();
      }
      return;
    }

    if (action === 'open-child-settings') {
      const cid = Number(btn.dataset.childId);
      const snap = ui.overview.children.find((s) => s.child.id === cid);
      if (!snap) return;
      ui.childSettingsDraft = {
        name: snap.child.name,
        default_weekly_minutes: snap.child.default_weekly_minutes,
        weekday_allowed: snap.child.weekday_allowed,
        app_notify_enabled: snap.child.app_notify_enabled !== false,
        ha_notify_enabled: snap.child.ha_notify_enabled !== false,
        ha_sound_enabled: snap.child.ha_sound_enabled !== false,
        apply_to_current_week: true,
      };
      ui.modal = { type: 'child_settings', childId: cid };
      render();
      return;
    }

    if (action === 'pick-cs-min') {
      ui.childSettingsDraft.default_weekly_minutes = Number(btn.dataset.val);
      render();
      return;
    }

    if (action === 'submit-child-settings') {
      const name = String(root.querySelector('#cs-name-input')?.value || ui.childSettingsDraft.name).trim();
      const mins = Number(root.querySelector('#cs-min-input')?.value ?? ui.childSettingsDraft.default_weekly_minutes);
      const applyWeek = Boolean(root.querySelector('#cs-apply-week')?.checked);
      const weekdayAllowed = Boolean(root.querySelector('#cs-weekday-allowed')?.checked);
      const appNotifyEnabled = Boolean(root.querySelector('#cs-app-notify')?.checked);
      const haNotifyEnabled = Boolean(root.querySelector('#cs-ha-notify')?.checked);
      const haSoundEl = root.querySelector('#cs-ha-sound');
      const haSoundEnabled = haSoundEl ? Boolean(haSoundEl.checked) : ui.childSettingsDraft.ha_sound_enabled;

      ui.busy = true;
      render();
      try {
        const res = await apiFetch(`/api/parent/children/${ui.modal.childId}/settings`, {
          method: 'PUT',
          body: {
            name,
            default_weekly_minutes: mins,
            weekday_allowed: weekdayAllowed,
            app_notify_enabled: appNotifyEnabled,
            ha_notify_enabled: haNotifyEnabled,
            ha_sound_enabled: haSoundEnabled,
            apply_to_current_week: applyWeek,
          },
        });
        ui.overview = res.overview;
        ui.modal = null;
        showToast('자녀 시간 설정이 저장되었습니다.');
      } catch (err) {
        showToast(err.message, true);
      } finally {
        ui.busy = false;
        render();
      }
      return;
    }

    if (action === 'force-end') {
      const sid = Number(btn.dataset.sessionId);
      const cName = btn.dataset.childName;
      if (!confirm(`${cName}의 현재 사용을 원격으로 종료할까요?`)) return;
      try {
        const res = await apiFetch(`/api/parent/sessions/${sid}/force-end`, { method: 'POST', body: {} });
        ui.overview = res.overview;
        showToast(`${cName} 세션을 원격 종료했습니다.`);
        render();
      } catch (err) {
        showToast(err.message, true);
      }
      return;
    }

    if (action === 'set-carryover') {
      try {
        const res = await apiFetch('/api/parent/carryover', {
          method: 'POST',
          body: { child_id: Number(btn.dataset.childId), choice: btn.dataset.choice },
        });
        ui.overview = res.overview;
        showToast('다음 주 이월 선택이 저장되었습니다.');
        render();
      } catch (err) {
        showToast(err.message, true);
      }
      return;
    }

    if (action === 'delete-holiday') {
      if (!confirm('이 공휴일 추가 내역을 삭제할까요?')) return;
      const res = await apiFetch(`/api/parent/holidays/${btn.dataset.id}`, { method: 'DELETE' });
      ui.overview = res.overview;
      showToast('삭제되었습니다.');
      render();
      return;
    }

    if (action === 'delete-adjustment') {
      if (!confirm('이 시간 가감 내역을 삭제할까요?')) return;
      const res = await apiFetch(`/api/parent/adjustments/${btn.dataset.id}`, { method: 'DELETE' });
      ui.overview = res.overview;
      showToast('삭제되었습니다.');
      render();
      return;
    }

    if (action === 'copy-url') {
      try {
        await navigator.clipboard.writeText(btn.dataset.url);
        showToast('전용 주소를 복사했습니다.');
      } catch {
        prompt('아래 주소를 복사해 주세요:', btn.dataset.url);
      }
      return;
    }

    if (action === 'rotate-token') {
      if (!confirm('기존 자녀 링크는 즉시 무효화됩니다. 새 링크를 발급할까요?')) return;
      const res = await apiFetch(`/api/parent/children/${btn.dataset.childId}/rotate-token`, {
        method: 'POST',
        body: {},
      });
      ui.overview = res.overview;
      showToast('새 전용 링크가 발급되었습니다.');
      render();
      return;
    }

    if (action === 'toggle-tablet-switch') {
      const tid = Number(btn.dataset.tabletId);
      const t = ui.overview?.tablets?.find((x) => x.id === tid);
      if (!t) return;
      try {
        const res = await apiFetch(`/api/parent/tablets/${tid}`, {
          method: 'PUT',
          body: { allow_switch: !t.allow_switch },
        });
        ui.overview = res.overview;
        showToast(
          !t.allow_switch
            ? `${t.name} 공용 모드를 켰습니다. 이제 다른 자녀도 선택해 사용할 수 있어요.`
            : `${t.name} 공용 모드를 껐습니다. 기본 자녀 전용으로 잠겼습니다.`
        );
        render();
      } catch (err) {
        showToast(err.message, true);
      }
      return;
    }

    if (action === 'open-tablet-settings') {
      const tid = Number(btn.dataset.tabletId);
      const t = ui.overview?.tablets?.find((x) => x.id === tid);
      if (!t) return;
      ui.tabletSettingsDraft = {
        name: t.name,
        device_type: t.device_type || 'tablet',
        default_child_id: t.default_child_id ? String(t.default_child_id) : '',
        allow_switch: Boolean(t.allow_switch),
        app_notify_enabled: t.app_notify_enabled !== false,
        ha_notify_enabled: t.ha_notify_enabled !== false,
        ha_sound_enabled: t.ha_sound_enabled !== false,
      };
      ui.modal = { type: 'tablet_settings', tabletId: tid };
      render();
      return;
    }

    if (action === 'open-tablet-add') {
      ui.tabletSettingsDraft = {
        name: '',
        device_type: 'tablet',
        default_child_id: ui.overview?.children?.[0]?.child?.id ? String(ui.overview.children[0].child.id) : '',
        allow_switch: false,
        app_notify_enabled: true,
        ha_notify_enabled: true,
        ha_sound_enabled: true,
      };
      ui.modal = { type: 'tablet_settings', tabletId: null };
      render();
      return;
    }

    if (action === 'pick-ts-type') {
      ui.tabletSettingsDraft.device_type = btn.dataset.val;
      render();
      return;
    }

    if (action === 'pick-ts-child') {
      ui.tabletSettingsDraft.default_child_id = btn.dataset.val;
      render();
      return;
    }

    if (action === 'submit-tablet-settings') {
      const name = String(root.querySelector('#ts-name-input')?.value ?? ui.tabletSettingsDraft.name).trim();
      const allowSwitch = Boolean(root.querySelector('#ts-allow-switch')?.checked);
      const defChild = ui.tabletSettingsDraft.default_child_id ? Number(ui.tabletSettingsDraft.default_child_id) : null;
      if (!name) return showToast('태블릿 이름을 입력해 주세요.', true);

      const isEdit = ui.modal?.tabletId != null;
      const appNotifyEnabled = isEdit
        ? Boolean(root.querySelector('#ts-app-notify')?.checked ?? ui.tabletSettingsDraft.app_notify_enabled)
        : true;
      const haNotifyEnabled = isEdit
        ? Boolean(root.querySelector('#ts-ha-notify')?.checked ?? ui.tabletSettingsDraft.ha_notify_enabled)
        : true;
      const haSoundEl = root.querySelector('#ts-ha-sound');
      const haSoundEnabled = isEdit
        ? haSoundEl
          ? Boolean(haSoundEl.checked)
          : ui.tabletSettingsDraft.ha_sound_enabled
        : true;

      ui.busy = true;
      render();
      try {
        const res = await apiFetch(isEdit ? `/api/parent/tablets/${ui.modal.tabletId}` : '/api/parent/tablets', {
          method: isEdit ? 'PUT' : 'POST',
          body: {
            name,
            device_type: ui.tabletSettingsDraft.device_type,
            default_child_id: defChild,
            allow_switch: allowSwitch,
            ...(isEdit
              ? {
                  app_notify_enabled: appNotifyEnabled,
                  ha_notify_enabled: haNotifyEnabled,
                  ha_sound_enabled: haSoundEnabled,
                }
              : {}),
          },
        });
        ui.overview = res.overview;
        ui.modal = null;
        showToast(isEdit ? '태블릿 설정을 저장했습니다.' : '새 태블릿을 추가했습니다.');
      } catch (err) {
        showToast(err.message, true);
      } finally {
        ui.busy = false;
        render();
      }
      return;
    }

    if (action === 'delete-tablet') {
      const tid = Number(btn.dataset.tabletId);
      const t = ui.overview?.tablets?.find((x) => x.id === tid);
      if (!t || !confirm(`'${t.name}' 태블릿 등록을 삭제할까요? 해당 접속 링크는 즉시 무효화됩니다.`)) return;
      try {
        const res = await apiFetch(`/api/parent/tablets/${tid}`, { method: 'DELETE' });
        ui.overview = res.overview;
        ui.modal = null;
        showToast('태블릿을 삭제했습니다.');
        render();
      } catch (err) {
        showToast(err.message, true);
      }
      return;
    }

    if (action === 'rotate-tablet-token') {
      if (!confirm('기존 태블릿 접속 링크는 즉시 무효화됩니다. 새 링크를 발급할까요?')) return;
      try {
        const res = await apiFetch(`/api/parent/tablets/${btn.dataset.tabletId}/rotate-token`, {
          method: 'POST',
          body: {},
        });
        ui.overview = res.overview;
        showToast('새 태블릿 링크가 발급되었습니다.');
        render();
      } catch (err) {
        showToast(err.message, true);
      }
      return;
    }

    if (action === 'pick-overtime-interval') {
      const inp = root.querySelector('#overtime-interval-input');
      if (inp) inp.value = btn.dataset.val;
      root.querySelectorAll('[data-action="pick-overtime-interval"]').forEach((c) => {
        c.classList.toggle('active', c.dataset.val === btn.dataset.val);
      });
      return;
    }

    if (action === 'save-overtime-interval') {
      const val = Number(root.querySelector('#overtime-interval-input')?.value);
      try {
        const res = await apiFetch('/api/parent/settings', {
          method: 'PUT',
          body: { overtime_interval_minutes: val },
        });
        ui.overview = res.overview;
        showToast(`초과 경고 간격을 ${val}분으로 저장했습니다.`);
        render();
      } catch (err) {
        showToast(err.message, true);
      }
      return;
    }

    if (action === 'toggle-theme') {
      const next = toggleQuickDarkLight();
      showToast(next === 'dark' ? '다크 모드로 전환했습니다.' : '라이트 모드로 전환했습니다.');
      render();
      return;
    }

    if (action === 'set-design-style') {
      const st = applyDesignStyle(btn.dataset.val);
      const stObj = DESIGN_STYLES.find((s) => s.id === st);
      showToast(`${stObj?.label || st} 디자인으로 변경했습니다.`);
      render();
      return;
    }

    if (action === 'set-color-mode') {
      const mode = btn.dataset.val;
      applyColorMode(mode);
      showToast(
        mode === 'dark' ? '다크 모드로 설정했습니다.' : mode === 'light' ? '라이트 모드로 설정했습니다.' : '기기 자동 밝기로 설정했습니다.'
      );
      render();
      return;
    }

    if (action === 'set-button-theme') {
      const themeId = btn.dataset.val;
      const applied = applyButtonTheme(themeId);
      const themeObj = BUTTON_THEMES.find((t) => t.id === applied);
      showToast(`'${themeObj?.label || applied}' 색상을 이 기기에 적용했습니다.`);
      render();
      return;
    }

    if (action === 'register-passkey') {
      const label = String(root.querySelector('#passkey-device-label')?.value || '').trim();
      try {
        await registerPasskeyBiometric(ui.auth.actor, label);
        await loadOverview();
        showToast('지문 / Face ID 생체 인증이 등록되었습니다!');
      } catch (err) {
        showToast(err.message, true);
      }
      return;
    }

    if (action === 'delete-passkey') {
      if (!confirm('등록된 생체 인증을 삭제할까요?')) return;
      await apiFetch(`/api/parent/webauthn/${encodeURIComponent(btn.dataset.id)}`, { method: 'DELETE' });
      await loadOverview();
      showToast('생체 인증을 삭제했습니다.');
      return;
    }

    if (action === 'save-pin') {
      const cur = String(root.querySelector('#current-pin-input')?.value || '').trim();
      const nw = String(root.querySelector('#new-pin-input')?.value || '').trim();
      try {
        const res = await apiFetch('/api/parent/settings', {
          method: 'PUT',
          body: { current_pin: cur, new_pin: nw },
        });
        ui.overview = res.overview;
        showToast('부모 PIN 번호가 변경되었습니다.');
        render();
      } catch (err) {
        showToast(err.message, true);
      }
      return;
    }

    if (action === 'toggle-member-control' || action === 'toggle-member-notify' || action === 'toggle-member-sound') {
      const kind = btn.dataset.memberKind;
      const memberId = btn.dataset.memberId;
      const nextVal = btn.dataset.next === '1';
      const control =
        btn.dataset.control || (action === 'toggle-member-sound' ? 'ha_sound' : 'app_notify');
      const endpoint =
        kind === 'parent'
          ? `/api/parent/parents/${encodeURIComponent(memberId)}/settings`
          : kind === 'tablet'
            ? `/api/parent/tablets/${encodeURIComponent(memberId)}/settings`
            : `/api/parent/children/${encodeURIComponent(memberId)}/settings`;
      const payload =
        control === 'app_notify'
          ? { app_notify_enabled: nextVal }
          : control === 'ha_notify'
            ? { ha_notify_enabled: nextVal }
            : { ha_sound_enabled: nextVal };
      const memberName =
        kind === 'parent'
          ? ui.overview?.parents?.find((p) => p.actor_key === memberId)?.name || memberId
          : kind === 'tablet'
            ? ui.overview?.tablets?.find((t) => String(t.id) === String(memberId))?.name || '태블릿'
            : `${ui.overview?.children?.find((s) => String(s.child.id) === String(memberId))?.child?.name || '자녀'} 핸드폰`;
      try {
        const res = await apiFetch(endpoint, { method: 'PUT', body: payload });
        ui.overview = res.overview;
        const msg =
          control === 'app_notify'
            ? `${memberName} 앱 알림을 ${nextVal ? '켰습니다' : '껐습니다'}.`
            : control === 'ha_notify'
              ? `${memberName} Home Assistant 알림을 ${nextVal ? '켰습니다' : '껐습니다'}.`
              : `${memberName} Home Assistant 소리알림을 ${nextVal ? '켰습니다' : '껐습니다'}.`;
        showToast(msg);
        render();
      } catch (err) {
        showToast(err.message, true);
      }
      return;
    }

    if (action === 'assign-push-actor') {
      const id = Number(btn.dataset.id);
      const actorName = btn.dataset.actorName;
      try {
        const res = await apiFetch(`/api/parent/push/${id}`, {
          method: 'PUT',
          body: { actor_name: actorName },
        });
        ui.overview = res.overview;
        showToast(`이 알림 기기를 ${actorName} 기기로 지정했습니다.`);
        render();
      } catch (err) {
        showToast(err.message, true);
      }
      return;
    }

    if (action === 'enable-push') {
      try {
        await subscribeWebPush('/api/parent/push/subscribe', {
          actor_label: detectDeviceLabel(ui.auth.actor),
        });
        await loadOverview();
        showToast('이 기기 알림이 활성화되었습니다!');
      } catch (err) {
        showToast(err.message, true);
      }
      return;
    }

    if (action === 'test-parent-push' || action === 'test-push-target') {
      const target = action === 'test-parent-push' ? 'parent' : btn.dataset.target || 'parent';
      const childId = btn.dataset.childId ? Number(btn.dataset.childId) : null;
      const tabletId = btn.dataset.tabletId ? Number(btn.dataset.tabletId) : null;
      const actorName = btn.dataset.actorName || '';
      try {
        const res = await apiFetch('/api/parent/push/test', {
          method: 'POST',
          body: { target, child_id: childId, tablet_id: tabletId, ...(actorName ? { actor_name: actorName } : {}) },
        });
        const who =
          res.target === 'parent'
            ? res.actor_name
              ? `${res.actor_name} 기기`
              : '부모 기기'
            : res.target === 'child'
              ? `${res.child_name} 기기`
              : res.target === 'tablet'
                ? res.tablet_name
                : '전체 등록 기기';
        const devList = Array.isArray(res.devices) && res.devices.length > 0 ? ` (${res.devices.join(', ')})` : '';
        showToast(`${who} ${res.count}대로 테스트 알림을 보냈습니다${devList}`);
      } catch (err) {
        showToast(err.message, true);
      }
      return;
    }

    if (action === 'delete-push') {
      await apiFetch(`/api/parent/push/${btn.dataset.id}`, { method: 'DELETE' });
      await loadOverview();
      showToast('기기 알림 연결을 해제했습니다.');
      return;
    }

    if (action === 'save-ha') {
      const enabled = Boolean(root.querySelector('#ha-enabled-chk')?.checked);
      const url = String(root.querySelector('#ha-url-input')?.value || '').trim();
      const parentUrl = String(root.querySelector('#ha-url-parent-input')?.value || '').trim();
      const parentHaWebhooks = {};
      root.querySelectorAll('.ha-parent-url-input').forEach((inp) => {
        if (inp.dataset.actorKey) {
          parentHaWebhooks[inp.dataset.actorKey] = String(inp.value || '').trim();
        }
      });
      const childHaWebhooks = {};
      root.querySelectorAll('.ha-child-url-input').forEach((inp) => {
        if (inp.dataset.childId) {
          childHaWebhooks[inp.dataset.childId] = String(inp.value || '').trim();
        }
      });
      const tabletHaWebhooks = {};
      root.querySelectorAll('.ha-tablet-url-input').forEach((inp) => {
        if (inp.dataset.tabletId) {
          tabletHaWebhooks[inp.dataset.tabletId] = String(inp.value || '').trim();
        }
      });
      try {
        const res = await apiFetch('/api/parent/settings', {
          method: 'PUT',
          body: {
            ha_webhook_enabled: enabled,
            ha_webhook_url: url,
            ha_webhook_url_parent: parentUrl,
            parent_ha_webhooks: parentHaWebhooks,
            child_ha_webhooks: childHaWebhooks,
            tablet_ha_webhooks: tabletHaWebhooks,
          },
        });
        ui.overview = res.overview;
        showToast('Home Assistant Webhook 설정을 저장했습니다.');
        render();
      } catch (err) {
        showToast(err.message, true);
      }
      return;
    }

    if (action === 'open-sound-test') {
      ui.modal = { type: 'sound_test', childId: null };
      render();
      return;
    }

    if (action === 'go-ha-settings') {
      ui.modal = null;
      ui.activeTab = 'settings';
      setSettingsSubTab('ha');
      render();
      return;
    }

    if (action === 'test-browser-sound') {
      playParentBrowserSoundTest();
      return;
    }

    if (action === 'test-ha-target') {
      const target = btn.dataset.target || 'all';
      const childId = btn.dataset.childId ? Number(btn.dataset.childId) : null;
      const tabletId = btn.dataset.tabletId ? Number(btn.dataset.tabletId) : null;
      const actorKey = btn.dataset.actorKey || '';
      try {
        const res = await apiFetch('/api/parent/settings/test-webhook', {
          method: 'POST',
          body: {
            target,
            child_id: childId,
            tablet_id: tabletId,
            ...(actorKey ? { actor_key: actorKey } : {}),
          },
        });
        const label =
          res.target === 'parent'
            ? res.actor_name
              ? `${res.actor_name} 기기`
              : '부모 기기'
            : res.target === 'child'
              ? `${res.child_name} 핸드폰`
              : res.target === 'tablet'
                ? res.tablet_name
                : '전체 가족 기기';
        const viaNote = res.delivery_mode === 'dedicated_url' ? ' (전용 URL)' : '';
        showToast(res.ok ? `${label}${viaNote} HA 테스트 전송 완료!` : `HA 응답 코드 ${res.status}`, !res.ok);
      } catch (err) {
        showToast(err.message, true);
      }
      return;
    }

    if (action === 'test-ha') {
      const url = String(root.querySelector('#ha-url-input')?.value || '').trim();
      const parentUrl = String(root.querySelector('#ha-url-parent-input')?.value || '').trim();
      const parentHaWebhooks = {};
      root.querySelectorAll('.ha-parent-url-input').forEach((inp) => {
        if (inp.dataset.actorKey) {
          parentHaWebhooks[inp.dataset.actorKey] = String(inp.value || '').trim();
        }
      });
      const childHaWebhooks = {};
      root.querySelectorAll('.ha-child-url-input').forEach((inp) => {
        if (inp.dataset.childId) {
          childHaWebhooks[inp.dataset.childId] = String(inp.value || '').trim();
        }
      });
      const tabletHaWebhooks = {};
      root.querySelectorAll('.ha-tablet-url-input').forEach((inp) => {
        if (inp.dataset.tabletId) {
          tabletHaWebhooks[inp.dataset.tabletId] = String(inp.value || '').trim();
        }
      });
      try {
        const res = await apiFetch('/api/parent/settings/test-webhook', {
          method: 'POST',
          body: {
            ha_webhook_url: url,
            ha_webhook_url_parent: parentUrl,
            parent_ha_webhooks: parentHaWebhooks,
            child_ha_webhooks: childHaWebhooks,
            tablet_ha_webhooks: tabletHaWebhooks,
            target: 'all',
          },
        });
        showToast(res.ok ? `Webhook 전체 소리 테스트 성공 (HTTP ${res.status})` : `응답 코드 ${res.status}`, !res.ok);
      } catch (err) {
        showToast(err.message, true);
      }
    }
  });

  ensureServiceWorker();
  refreshAuthAndData();
  tickTimer = setInterval(tickLiveTimers, 1000);
  fallbackPollTimer = setInterval(() => {
    if (ui.auth?.authenticated && !ui.sseConnected && document.visibilityState === 'visible') {
      loadOverview();
      ensureSseConnected();
    }
  }, 30_000);

  const closeSse = () => {
    if (eventSource) {
      eventSource.close();
      eventSource = null;
    }
  };
  const onWake = () => {
    if (document.visibilityState === 'visible' && ui.auth?.authenticated) {
      loadOverview();
      ensureSseConnected();
    }
  };
  const onOnline = () => {
    if (ui.auth?.authenticated) {
      loadOverview();
      ensureSseConnected();
    }
  };

  window.addEventListener('beforeunload', closeSse);
  window.addEventListener('pagehide', closeSse);
  window.addEventListener('focus', onWake);
  window.addEventListener('online', onOnline);
  document.addEventListener('visibilitychange', onWake);

  return () => {
    clearInterval(tickTimer);
    clearInterval(fallbackPollTimer);
    closeSse();
    window.removeEventListener('beforeunload', closeSse);
    window.removeEventListener('pagehide', closeSse);
    window.removeEventListener('focus', onWake);
    window.removeEventListener('online', onOnline);
    document.removeEventListener('visibilitychange', onWake);
  };
}
