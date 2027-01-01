import {
  apiFetch,
  ensureServiceWorker,
  getCurrentPushStatus,
  subscribeWebPush,
  summarizePushTestFeedback,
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
  formatYmdDayLabel,
  parseYmdKstMidnightMs,
  getTodayKstDateStr,
  escapeHtml,
  OVERTIME_GRACE_SECONDS,
  computeOvertimeSeconds,
} from '../utils/format.js';
import { showToast } from '../components/toast.js';
import { getAppVersionInfo, formatBuildTimeKst, renderVersionPill } from '../utils/version.js';
import {
  DESIGN_STYLES,
  KOREAN_FONTS,
  applyDesignStyle,
  applyButtonTheme,
  applyColorMode,
  getDesignStylePreference,
  getButtonThemePreference,
  getColorModePreference,
  getResolvedColorScheme,
  toggleQuickDarkLight,
  renderDesignStylePicker,
  getAccentDisplayMeta,
  renderAccentColorPicker,
  updateAccentPickerDom,
  getFontPreference,
  applyFontPreference,
  applyGoogleFontPreference,
  renderFontFamilyPicker,
  getLiquidColorPreference,
  getLiquidColorMeta,
  applyLiquidColor,
  renderBrothLiquidColorPicker,
  updateBrothLiquidPickerDom,
} from '../utils/theme.js';
import { renderDotClockMarkup, updateDotClockBoard } from '../utils/dotMatrix.js';
import {
  isBrothStyleActive,
  renderBrothActiveVessel,
  renderBrothHeaderMiniPill,
  updateBrothLiveDom,
} from '../utils/brothTimer.js';
import { ICONS, STATUS_ICONS } from '../utils/icons.js';
import { createParentPraiseController } from './parentPraiseView.js';
import { formatRemindIntervalLabel } from './praiseUtils.js';
import { createWeeklyCalendarController, parseYmdUtc, formatRotatedWeekRangeKo } from './weeklyCalendar.js';

export function mountParentView(root) {
  root.className = 'app-shell parent-shell';

  const readNavPref = (key, valid, fallback) => {
    try {
      const saved = localStorage.getItem(key);
      return valid.includes(saved) ? saved : fallback;
    } catch {
      return fallback;
    }
  };
  const saveNavPref = (key, val) => {
    try {
      localStorage.setItem(key, val);
    } catch {
      // ignore storage errors
    }
  };
  const initialAppMode = readNavPref('ktm_parent_app_mode', ['timer', 'praise'], 'timer');
  const initialTimerTab = readNavPref('ktm_parent_timer_tab', ['overview', 'records', 'notifications', 'settings'], 'overview');
  const initialRecordsMode = readNavPref('ktm_parent_records_mode', ['table', 'grouped', 'calendar'], 'table');
  const initialSettingsSubTab = (() => {
    const valid = ['alerts', 'ha', 'devices', 'security', 'display'];
    try {
      const saved = localStorage.getItem('ktm_settings_subtab') || sessionStorage.getItem('ktm_settings_subtab');
      return valid.includes(saved) ? saved : 'alerts';
    } catch {
      return 'alerts';
    }
  })();

  const ui = {
    auth: null, // { authenticated, actor, pin_is_default, passkey_count }
    loginActor: localStorage.getItem('ktm_last_actor') || '아빠',
    loginPin: '',
    overview: null,
    serverOffsetMs: 0,
    sseConnected: false,
    appMode: initialAppMode, // 'timer' | 'praise'
    praiseLegendOpen: localStorage.getItem('ktm_praise_legend_open') === '1',
    prevModeIdx: initialAppMode === 'praise' ? 1 : 0,
    timerTab: initialTimerTab, // 'overview' | 'records' | 'notifications' | 'settings'
    notifPaged: null,
    notifPage: 1,
    notifChildFilter: 'all',
    notifLoading: false,
    brothFoldedByChild: {},
    brothUnfoldedChildId: null,
    pendingDeepLinkUrl: window.location.search ? `${window.location.pathname}${window.location.search}` : null,
    settingsSubTab: initialSettingsSubTab,
    prevTabIdx: ['overview', 'records', 'notifications', 'settings'].indexOf(initialTimerTab),
    prevSubIdx: Math.max(0, ['alerts', 'ha', 'devices', 'security', 'display'].indexOf(initialSettingsSubTab)),
    animateSection: true,
    weekMode: 'current', // 'current' | 'previous'
    prevWeekData: {}, // { [childId]: weekResp }
    prevWeeksLoading: false,
    prevWeeksLoaded: false,
    prevWeeksError: '',
    recordsChildFilter: 'all', // 'all' | childId
    recordsTypeFilter: 'all', // 'all' | 'session' | 'adjust'
    recordsViewMode: initialRecordsMode, // 'table' | 'grouped' | 'calendar'
    recCalDays: [],
    recCalData: null, // { sessions, holidays, adjustments }
    recCalLoading: false,
    recCalError: '',
    recCalLastKey: '',
    modal: null, // null | { type: 'adjust', childId } | { type: 'holiday', childId } | { type: 'child_settings', childId } | { type: 'sound_test', childId: null } | { type: 'tablet_settings', tabletId }
    adjustDraft: { delta_minutes: 30, sign: 1, reason: '' },
    holidayDraft: { child_ids: [], holiday_date: getTodayKstDateStr(), title: '', bonus_minutes: 60 },
    childSettingsDraft: { name: '', default_weekly_minutes: 240, weekday_allowed: false, apply_to_current_week: true },
    tabletSettingsDraft: { name: '', device_type: 'tablet', default_child_id: '', allow_switch: false },
    pushStatus: { supported: true, permission: 'default', subscribed: false },
    busy: false,
  };

  const praiseCtrl = createParentPraiseController({
    getChildren: () => (ui.overview?.children || []).map((s) => s.child),
    getOverviewSettings: () => ui.overview?.settings || null,
    getRender: () => render,
    onReloadOverview: () => loadOverview(),
  });
  if (ui.appMode === 'praise') {
    const pMap = { inbox: 0, items: 1, history: 2, allowance: 3 };
    ui.prevTabIdx = pMap[praiseCtrl.state.subTab] ?? 0;
  }
  const unbindPraiseDrag = praiseCtrl.bindRoot(root);

  const recCalCtrl = createWeeklyCalendarController({
    idPrefix: 'rec-wcal',
    initialDate: getTodayKstDateStr(),
    getTodayStr: getTodayKstDateStr,
    legendLabels: { ok: '정상', miss: '초과', mixed: '혼합', settled: '가감·휴일' },
    summaryFormatter: (info) => {
      if (!info) return '기록 없음';
      const sc = Number(info.session_count || 0);
      const ov = Number(info.overtime_count || 0);
      const adj = Number(info.adjust_count || 0);
      const parts = [];
      if (sc > 0) parts.push(`사용 ${sc}회${ov > 0 ? ` (초과 ${ov})` : ''}`);
      if (adj > 0) parts.push(`가감·휴일 ${adj}건`);
      return parts.length > 0 ? parts.join(' · ') : '기록 없음';
    },
    onToggleExpand: () => {
      patchRecCalendarSummaryDom();
    },
    onSelectDate: async (nextDate, { monthChanged, patchedInPlace }) => {
      if (monthChanged) {
        ui.recCalLastKey = '';
        await loadRecordsCalendar(true);
        return;
      }
      if (patchedInPlace) {
        patchRecCalendarSummaryDom(nextDate);
        const listEl = root.querySelector('#rec-wcal-day-list');
        if (listEl) {
          listEl.innerHTML = buildRecCalendarDayListHtml(nextDate);
          listEl.classList.remove('rb-panel-enter');
          void listEl.offsetWidth;
          listEl.classList.add('rb-panel-enter');
        }
      } else {
        render();
      }
    },
  });
  const unbindRecCalDrag = recCalCtrl.bindDragEvents(root);

  function setSettingsSubTab(subtab) {
    const valid = ['alerts', 'ha', 'devices', 'security', 'display'];
    if (!valid.includes(subtab)) return;
    ui.settingsSubTab = subtab;
    saveNavPref('ktm_settings_subtab', subtab);
  }

  let eventSource = null;
  let tickTimer = null;
  let fallbackPollTimer = null;
  let lastPhaseMap = {};
  let lastWeeklyExhaustedMap = {};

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
        const utter = new SpeechSynthesisUtterance('우리 아이 약속 수첩 부모 앱 소리 테스트입니다.');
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

  async function loadNotificationsPage(page = ui.notifPage, doRender = true) {
    ui.notifLoading = true;
    try {
      const qs = new URLSearchParams({
        page: String(Math.max(1, Number(page || 1))),
        limit: '10',
      });
      if (ui.notifChildFilter && ui.notifChildFilter !== 'all') {
        qs.set('child_id', String(ui.notifChildFilter));
      }
      const res = await apiFetch(`/api/parent/notifications?${qs.toString()}`);
      ui.notifPaged = res;
      ui.notifPage = res.page || 1;
    } catch (err) {
      showToast(err.message, true);
    } finally {
      ui.notifLoading = false;
      if (doRender) render();
    }
  }

  async function applyDeepLinkUrl(urlStr) {
    if (!urlStr) return;
    let parsed;
    try {
      parsed = new URL(urlStr, window.location.origin);
    } catch {
      return;
    }
    const params = parsed.searchParams;
    const mode = params.get('mode');
    const tab = params.get('tab');
    const subtab = params.get('subtab');
    const filter = params.get('filter');
    const focus = params.get('focus');
    const date = params.get('date');
    if (!mode && !tab && !filter && !focus) return;

    try {
      window.history.replaceState({}, '', '/parent');
    } catch {
      // ignore history errors
    }

    if (!ui.auth?.authenticated) {
      ui.pendingDeepLinkUrl = urlStr;
      return;
    }

    ui.modal = null;
    ui.animateSection = true;

    if (mode === 'praise' || tab === 'praise') {
      ui.appMode = 'praise';
      saveNavPref('ktm_parent_app_mode', 'praise');
      const targetPraiseTab = !tab || tab === 'praise' ? 'inbox' : tab;
      await praiseCtrl.navigateTo({
        tab: targetPraiseTab,
        filter,
        focus,
        date,
      });
      render();
      return;
    }

    ui.appMode = 'timer';
    saveNavPref('ktm_parent_app_mode', 'timer');
    const validTimerTabs = ['overview', 'records', 'notifications', 'settings'];
    ui.timerTab = validTimerTabs.includes(tab) ? tab : 'overview';
    saveNavPref('ktm_parent_timer_tab', ui.timerTab);
    if (ui.timerTab === 'settings' && subtab) {
      setSettingsSubTab(subtab);
    }
    if (ui.timerTab === 'notifications') {
      await loadNotificationsPage(1, false);
    }
    render();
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
      if (ui.notifChildFilter === 'all' && ui.notifPage === 1 && data.notifications_paged) {
        ui.notifPaged = data.notifications_paged;
      } else if (ui.appMode === 'timer' && ui.timerTab === 'notifications') {
        await loadNotificationsPage(ui.notifPage, false);
      }
      const parentHashes = (data.push_devices || [])
        .filter((d) => d.role === 'parent' && (!d.actor_name || d.actor_name === ui.auth.actor))
        .map((d) => d.endpoint_hash)
        .filter(Boolean);
      ui.pushStatus = await getCurrentPushStatus(parentHashes);
      if (ui.weekMode === 'previous') {
        await loadPreviousWeeks(true);
      }
      if (ui.appMode === 'timer' && ui.timerTab === 'records' && ui.recordsViewMode === 'calendar') {
        await loadRecordsCalendar(true);
      }
      if (ui.pendingDeepLinkUrl) {
        const deepUrl = ui.pendingDeepLinkUrl;
        ui.pendingDeepLinkUrl = null;
        await applyDeepLinkUrl(deepUrl);
        return;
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

  async function loadPreviousWeeks(force = false) {
    if (!ui.overview) return;
    if (!force && ui.prevWeeksLoaded && !ui.prevWeeksError) return;
    ui.prevWeeksLoading = true;
    ui.prevWeeksError = '';
    try {
      const tasks = ui.overview.previous_weeks.map(async (pw) => {
        if (!pw.summary?.week_start) {
          ui.prevWeekData[pw.child_id] = { exists: false };
          return;
        }
        const res = await apiFetch(`/api/parent/children/${pw.child_id}/week/${pw.summary.week_start}`);
        ui.prevWeekData[pw.child_id] = res;
      });
      await Promise.all(tasks);
      ui.prevWeeksLoaded = true;
    } catch (err) {
      ui.prevWeeksError = err.message || '지난주 기록을 불러오지 못했습니다.';
      showToast(ui.prevWeeksError, true);
    } finally {
      ui.prevWeeksLoading = false;
    }
  }

  async function loadRecordsCalendar(force = false) {
    const { gridStart, gridEnd } = recCalCtrl.getGridRange();
    const childKey = ui.recordsChildFilter || 'all';
    const key = `${gridStart}|${gridEnd}|${childKey}`;
    if (!force && ui.recCalLastKey === key && ui.recCalData) return;
    ui.recCalLoading = true;
    ui.recCalError = '';
    try {
      const qs = new URLSearchParams({ from: gridStart, to: gridEnd });
      if (childKey !== 'all') qs.set('child_id', String(childKey));
      const res = await apiFetch(`/api/parent/records/calendar?${qs.toString()}`);
      ui.recCalDays = res.days || [];
      ui.recCalData = {
        sessions: res.sessions || [],
        holidays: res.holidays || [],
        adjustments: res.adjustments || [],
      };
      recCalCtrl.setCalendarDays(ui.recCalDays);
      ui.recCalLastKey = key;
    } catch (err) {
      ui.recCalError = err.message || '달력 기록을 불러오지 못했습니다.';
      showToast(ui.recCalError, true);
    } finally {
      ui.recCalLoading = false;
      render();
    }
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
      if (ui.appMode === 'praise') praiseCtrl.refreshIfVisible();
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
    const weeklyExhausted = Boolean(s && remainingWeeklySec <= 0);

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
      weeklyExhausted,
    };
  }

  function tickLiveTimers() {
    if (!ui.auth?.authenticated || !ui.overview) return;
    const brothOn = isBrothStyleActive();

    let phaseChanged = false;
    for (const snap of ui.overview.children) {
      const m = computeSnapLive(snap);
      const cid = snap.child.id;
      if (lastPhaseMap[cid] !== undefined && lastPhaseMap[cid] !== m.alertPhase) {
        phaseChanged = true;
      }
      if (lastWeeklyExhaustedMap[cid] !== undefined && lastWeeklyExhaustedMap[cid] !== m.weeklyExhausted) {
        phaseChanged = true;
      }
      lastPhaseMap[cid] = m.alertPhase;
      lastWeeklyExhaustedMap[cid] = m.weeklyExhausted;

      if (brothOn && snap.active_session) {
        if (ui.brothFoldedByChild[cid]) {
          updateBrothLiveDom(root, {
            idPrefix: `p-broth-mini-${cid}`,
            session: snap.active_session,
            metrics: m,
            isMini: true,
          });
        } else if (ui.appMode === 'timer' && ui.timerTab === 'overview' && ui.weekMode === 'current') {
          updateBrothLiveDom(root, {
            idPrefix: `p-broth-${cid}`,
            session: snap.active_session,
            metrics: m,
            isMini: false,
          });
        }
      }

      if (ui.weekMode !== 'current') continue;

      const setEl = (key, text) => {
        const el = root.querySelector(`[data-parent-live="${cid}-${key}"]`);
        if (el) el.textContent = text;
      };

      setEl('weekly-remaining', formatSecondsSummary(m.remainingWeeklySec));
      setEl('weekly-exhausted-rem', formatSecondsSummary(m.remainingWeeklySec));
      setEl('weekly-remaining-clock', formatClock(m.remainingWeeklySec));
      setEl('weekly-used', formatSecondsSummary(m.totalUsedSec));
      setEl('session-elapsed', formatClock(m.activeElapsed));
      setEl('session-planned-left', formatClock(Math.max(0, m.remainingPlanned)));
      setEl('session-grace-left', formatClock(m.graceRemainingSec));
      setEl('session-overtime', `+${formatClock(m.overtimeSec)}`);
      setEl('banner-overtime', `+${formatClock(m.overtimeSec)}`);

      updateDotClockBoard(
        root.querySelector(`[data-parent-live-dot="${cid}-weekly-remaining-clock"]`),
        formatClock(m.remainingWeeklySec)
      );
      updateDotClockBoard(
        root.querySelector(`[data-parent-live-dot="${cid}-session-planned-left"]`),
        formatClock(Math.max(0, m.remainingPlanned))
      );
      updateDotClockBoard(
        root.querySelector(`[data-parent-live-dot="${cid}-session-grace-left"]`),
        formatClock(m.graceRemainingSec)
      );
      updateDotClockBoard(
        root.querySelector(`[data-parent-live-dot="${cid}-session-overtime"]`),
        `+${formatClock(m.overtimeSec)}`
      );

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

    if (phaseChanged && !ui.modal && ui.appMode === 'timer' && ui.timerTab === 'overview') {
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
            <img src="/icons/parent-180.png?v=26" alt="부모 앱 아이콘" class="brand-mark" style="width:56px; height:56px; border-radius:16px; margin-bottom: 10px;" />
            <h1 class="top-title title-with-version" style="font-size: 21px; justify-content: center;"><span>우리 아이 약속 수첩 (부모)</span>${renderVersionPill()}</h1>
            <p class="helper-text">미디어·게임 시간과 칭찬 보상 · 용돈을 함께 관리합니다.</p>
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
      const needsReconnect = Boolean(ui.pushStatus.keyMismatch || ui.pushStatus.hasBrowserSub);
      const titleText = ui.pushStatus.keyMismatch
        ? `이 기기(${escapeHtml(ui.auth.actor)}) 푸시 키 업데이트가 필요해요`
        : ui.pushStatus.hasBrowserSub
          ? `이 기기(${escapeHtml(ui.auth.actor)}) 알림이 서버에 연결되어 있지 않아요`
          : `이 기기(${escapeHtml(ui.auth.actor)}) 푸시 알림이 꺼져 있어요`;
      const descText = needsReconnect
        ? '아래 버튼을 한 번 눌러 이 기기의 알림 연결을 새로고침해 주세요.'
        : '아이들의 시작/종료/초과 알림을 실시간으로 받아보세요.';
      const btnText = needsReconnect ? '알림 재연결' : '알림 켜기';
      return `
        <div class="banner banner-info">
          <div><strong>${titleText}</strong><br />${descText}</div>
          <button type="button" class="btn btn-sm btn-primary" data-action="${needsReconnect ? 'reconnect-push' : 'enable-push'}">${btnText}</button>
        </div>
      `;
    }
    return '';
  }

  function renderSundayCarryoverSection() {
    const prompts = ui.overview.children.filter((s) => s.sunday_carryover?.eligible);
    if (prompts.length === 0) return '';

    return `
      <div class="card card-carryover">
        <div class="flex-between" style="margin-bottom: 10px;">
          <div>
            <strong class="carryover-title">${ICONS.calendar}<span>일요일 저녁 정산 · 다음 주 이월 선택</span></strong>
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
                <div class="list-item carryover-row">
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
    lastWeeklyExhaustedMap[cid] = m.weeklyExhausted;

    const { child, week, availability, active_session: s } = snap;
    const isOver = m.alertPhase === 'overtime';
    const isGrace = m.alertPhase === 'grace';
    const isWarn5 = m.alertPhase === 'warn_5';
    const pct = m.totalAllowedSec > 0 ? Math.min(100, Math.max(0, (m.totalUsedSec / m.totalAllowedSec) * 100)) : 100;
    const barClass = m.remainingWeeklySec <= 0 || isOver ? 'danger' : pct >= 80 ? 'warn' : '';

    const manualOnlyMin =
      week.manual_only_minutes !== undefined ? week.manual_only_minutes : week.manual_adjustment_minutes;
    const praiseAdjMin = Number(week.praise_adjustment_minutes || 0);
    const breakdownParts = [`기본 ${week.base_minutes}분`];
    if (week.carryover_minutes !== 0) {
      breakdownParts.push(`이월 ${week.carryover_minutes > 0 ? '+' : ''}${week.carryover_minutes}분`);
    }
    if (week.holiday_bonus_minutes > 0) {
      breakdownParts.push(`공휴일 +${week.holiday_bonus_minutes}분`);
    }
    if (praiseAdjMin !== 0) {
      breakdownParts.push(`칭찬 ${praiseAdjMin > 0 ? '+' : ''}${praiseAdjMin}분`);
    }
    if (manualOnlyMin !== 0) {
      breakdownParts.push(`가감 ${manualOnlyMin > 0 ? '+' : ''}${manualOnlyMin}분`);
    }

    let statusBadge = '';
    if (s) {
      statusBadge = isOver
        ? `<span class="badge badge-danger">${ICONS.alert}<span>시간 초과</span></span>`
        : m.weeklyExhausted
          ? `<span class="badge badge-danger">${ICONS.alert}<span>주간 시간 소진</span></span>`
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
      const exhaustedNoticeHtml =
        !isOver && m.weeklyExhausted
          ? `<div class="banner banner-danger" style="margin-bottom:10px; padding:9px 11px; font-size:12.5px;">
               <div><strong>주간 잔여 시간 모두 소진됨</strong> (잔여 <strong class="tabular" data-parent-live="${cid}-weekly-exhausted-rem">${formatSecondsSummary(m.remainingWeeklySec)}</strong>)</div>
             </div>`
          : '';

      if (isBrothStyleActive()) {
        runningBox = ui.brothFoldedByChild[cid]
          ? exhaustedNoticeHtml
          : `${exhaustedNoticeHtml}${renderBrothActiveVessel({
              idPrefix: `p-broth-${cid}`,
              childName: child.name,
              session: s,
              metrics: m,
              justUnfolded: ui.brothUnfoldedChildId === cid,
              isParent: true,
            })}`;
      } else if (isOver) {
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
              <span class="dot-clock-pair">
                <span class="tabular dot-clock-text" style="font-size:20px; font-weight:850; color:var(--danger);" data-parent-live="${cid}-session-overtime">+${formatClock(m.overtimeSec)}</span>
                ${renderDotClockMarkup(`+${formatClock(m.overtimeSec)}`, {
                  size: 'sm',
                  liveAttr: `data-parent-live-dot="${cid}-session-overtime"`,
                })}
              </span>
            </div>
            <div class="helper-text" style="color:var(--danger); margin-top:2px;">
              총 경과 <strong class="tabular" data-parent-live="${cid}-session-elapsed">${formatClock(m.activeElapsed)}</strong> (초과 경고 중)
            </div>
          </div>
        `;
      } else if (isGrace) {
        runningBox = `
          ${exhaustedNoticeHtml}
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
              <span class="tabular dot-clock-pair" style="font-size:18px; font-weight:800; color:var(--warn);">
                <span class="dot-clock-prefix">유예</span>
                <span class="dot-clock-text" data-parent-live="${cid}-session-grace-left">${formatClock(m.graceRemainingSec)}</span>
                ${renderDotClockMarkup(formatClock(m.graceRemainingSec), {
                  size: 'sm',
                  liveAttr: `data-parent-live-dot="${cid}-session-grace-left"`,
                })}
              </span>
            </div>
            <div class="helper-text" style="margin-top:2px;">
              경과 <strong class="tabular" data-parent-live="${cid}-session-elapsed">${formatClock(m.activeElapsed)}</strong>
            </div>
          </div>
        `;
      } else {
        runningBox = `
          ${exhaustedNoticeHtml}
          <div class="running-panel ${isWarn5 || m.weeklyExhausted ? 'is-caution' : ''}" style="margin-top:0; margin-bottom:12px;">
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
              <span class="tabular dot-clock-pair" style="font-size:18px; font-weight:800;">
                <span class="dot-clock-prefix">남은</span>
                <span class="dot-clock-text" data-parent-live="${cid}-session-planned-left">${formatClock(Math.max(0, m.remainingPlanned))}</span>
                ${renderDotClockMarkup(formatClock(Math.max(0, m.remainingPlanned)), {
                  size: 'sm',
                  liveAttr: `data-parent-live-dot="${cid}-session-planned-left"`,
                })}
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
            ${availability.is_holiday_today && !availability.is_weekend ? `<span class="badge badge-ok">쉬는 날${availability.today_holiday_title ? ` · ${escapeHtml(availability.today_holiday_title)}` : ''}</span>` : ''}
          </div>
        </div>

        ${runningBox}

        <div class="hero-top-flex hero-display-well" style="margin-bottom: 10px;">
          <div style="min-width:0;">
            <div class="helper-text" style="margin:0 0 2px;">이번 주 남은 시간</div>
            <strong class="tabular hero-summary-strong" style="font-size:27px; font-weight:850; letter-spacing:-0.03em; color:${m.remainingWeeklySec <= 0 ? 'var(--danger)' : 'var(--ink)'};" data-parent-live="${cid}-weekly-remaining">
              ${formatSecondsSummary(m.remainingWeeklySec)}
            </strong>
            <div class="dot-clock-board-slot">
              ${renderDotClockMarkup(formatClock(m.remainingWeeklySec), {
                size: 'md',
                liveAttr: `data-parent-live-dot="${cid}-weekly-remaining-clock"`,
              })}
            </div>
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
    if (ui.prevWeeksLoading && !data) {
      return `
        <article class="card">
          <div style="display:flex; align-items:center; gap:6px; margin-bottom:8px;">
            <h2 class="child-name" style="margin:0;">${escapeHtml(pw.child_name)}</h2>
          </div>
          <div class="empty-state">지난주 기록을 불러오는 중...</div>
        </article>
      `;
    }
    if (ui.prevWeeksError && !data) {
      return `
        <article class="card">
          <div style="display:flex; align-items:center; gap:6px; margin-bottom:8px;">
            <h2 class="child-name" style="margin:0;">${escapeHtml(pw.child_name)}</h2>
          </div>
          <div class="empty-state" style="color:var(--danger);">${escapeHtml(ui.prevWeeksError)}</div>
        </article>
      `;
    }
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

  function badgeClsForTone(tone) {
    return tone === 'danger' ? 'badge-danger' : tone === 'warn' ? 'badge-warn' : tone === 'ok' ? 'badge-ok' : 'badge-accent';
  }

  function buildTimelineItemsFromRows({ sessions = [], holidays = [], adjustments = [] }, isPrevious = false) {
    const allItems = [];
    for (const sess of sessions) {
      const cName = sess.child_name || '';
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
    for (const h of holidays) {
      const hasValidHolidayYmd = /^\d{4}-\d{2}-\d{2}$/.test(String(h.holiday_date || ''));
      const holidayDayKey = hasValidHolidayYmd ? h.holiday_date : formatKstDateKey(h.created_at);
      const holidayDayLabel = hasValidHolidayYmd ? formatYmdDayLabel(h.holiday_date) : formatKstDayLabel(h.created_at);
      const holidayMidnightMs = hasValidHolidayYmd ? parseYmdKstMidnightMs(h.holiday_date) : 0;
      allItems.push({
        ts: holidayMidnightMs > 0 ? holidayMidnightMs + (Number(h.id || 0) % 1000) : h.created_at,
        dayKey: holidayDayKey,
        dayLabel: holidayDayLabel,
        timeStr: '종일',
        kind: 'adjust',
        type: 'holiday',
        id: h.id,
        childName: h.child_name || '',
        catLabel: '공휴일',
        icon: ICONS.calendarPlus,
        iconBg: 'var(--accent-soft)',
        iconFg: 'var(--accent)',
        detail: `${h.title} (${h.holiday_date})`,
        subMeta: `${h.created_by}${h.created_at ? ` · 등록 ${formatKstDateTime(h.created_at)}` : ''}`,
        deltaText: Number(h.bonus_minutes) > 0 ? `+${h.bonus_minutes}분` : '사용 가능',
        deltaPositive: true,
        usedSeconds: 0,
        adjustMinutes: h.bonus_minutes,
        statusText: Number(h.bonus_minutes) > 0 ? '공휴일 추가' : '쉬는 날',
        tone: 'accent',
        deletable: !isPrevious,
      });
    }
    for (const a of adjustments) {
      const isPos = a.delta_minutes > 0;
      const isCarry = a.kind === 'carryover';
      const isPraise = a.kind === 'praise';
      allItems.push({
        ts: a.created_at,
        dayKey: formatKstDateKey(a.created_at),
        dayLabel: formatKstDayLabel(a.created_at),
        timeStr: formatKstTime(a.created_at),
        kind: 'adjust',
        type: 'adjustment',
        id: a.id,
        childName: a.child_name || '',
        catLabel: isCarry ? '이월' : isPraise ? (isPos ? '칭찬 보너스' : '벌칙 차감') : isPos ? '추가' : '차감',
        icon: isCarry ? ICONS.calendar : isPraise ? ICONS.star : ICONS.sliders,
        iconBg: isCarry ? 'var(--accent-soft)' : isPos ? 'var(--ok-soft)' : isPraise ? 'var(--danger-soft)' : 'var(--warn-bg)',
        iconFg: isCarry ? 'var(--accent)' : isPos ? 'var(--ok)' : isPraise ? 'var(--danger)' : 'var(--warn)',
        detail: a.reason,
        subMeta: a.created_by,
        deltaText: `${isPos ? '+' : ''}${a.delta_minutes}분`,
        deltaPositive: isPos,
        usedSeconds: 0,
        adjustMinutes: a.delta_minutes,
        statusText: isCarry ? '주간 이월' : isPraise ? '칭찬 정산' : isPos ? '수동 추가' : '수동 차감',
        tone: isCarry ? 'accent' : isPos ? 'ok' : isPraise ? 'danger' : 'warn',
        deletable: !isPrevious && a.kind === 'manual',
      });
    }
    allItems.sort((a, b) => b.ts - a.ts);
    return allItems;
  }

  function buildRecCalendarKpiHtml(selDate = recCalCtrl.getSelectedDate()) {
    const selObj = parseYmdUtc(selDate);
    const expanded = recCalCtrl.isExpanded();
    const { weekStart, weekEnd } = recCalCtrl.getSelectedWeekRange();
    const monthPrefix = String(selDate || '').slice(0, 7);
    const allItems = buildTimelineItemsFromRows(ui.recCalData || {}, true);
    const scopedItems = expanded
      ? allItems.filter((it) => String(it.dayKey || '').startsWith(monthPrefix))
      : allItems.filter((it) => it.dayKey >= weekStart && it.dayKey <= weekEnd);
    const sessionCount = scopedItems.filter((i) => i.kind === 'session').length;
    const totalUsedSec = scopedItems.reduce((acc, i) => acc + i.usedSeconds, 0);
    const totalAdjMin = scopedItems.reduce((acc, i) => acc + i.adjustMinutes, 0);
    const scopeLabel = expanded
      ? `${selObj.getUTCMonth() + 1}월 전체`
      : `선택 주간 (${formatRotatedWeekRangeKo(weekStart, 1)})`;

    return `
      <div class="records-kpi-grid" style="grid-template-columns: repeat(2, minmax(0, 1fr)); margin-bottom: 0;">
        <div class="records-kpi-card">
          <div class="records-kpi-label">${escapeHtml(scopeLabel)} 총 사용</div>
          <div class="records-kpi-val tabular">${sessionCount}회 · ${formatSecondsSummary(totalUsedSec)}</div>
        </div>
        <div class="records-kpi-card">
          <div class="records-kpi-label">${expanded ? `${selObj.getUTCMonth() + 1}월` : '선택 주간'} 가감 · 공휴일</div>
          <div class="records-kpi-val tabular">${totalAdjMin > 0 ? '+' : ''}${totalAdjMin}분</div>
        </div>
      </div>
    `;
  }

  function patchRecCalendarSummaryDom(nextDate = recCalCtrl.getSelectedDate()) {
    const kpiWrap = root.querySelector('#rec-wcal-kpi-wrap');
    if (kpiWrap) {
      kpiWrap.innerHTML = buildRecCalendarKpiHtml(nextDate);
    }
    const dayHeadTitle = root.querySelector('#rec-wcal-day-head-title');
    if (dayHeadTitle) {
      const selObj = parseYmdUtc(nextDate);
      dayHeadTitle.textContent = `${selObj.getUTCMonth() + 1}월 ${selObj.getUTCDate()}일 사용 · 가감 · 공휴일 기록`;
    }
  }

  function buildRecCalendarDayListHtml(selDate) {
    const selObj = parseYmdUtc(selDate);
    if (ui.recCalLoading && !ui.recCalData) {
      return `<div style="padding:20px 16px; text-align:center;" class="helper-text">달력 기록을 불러오는 중...</div>`;
    }
    if (ui.recCalError && !ui.recCalData) {
      return `<div style="padding:20px 16px; text-align:center; color:var(--danger);" class="helper-text">${escapeHtml(ui.recCalError)}</div>`;
    }
    const items = buildTimelineItemsFromRows(ui.recCalData || {}, true).filter(
      (it) => it.dayKey === selDate && (ui.recordsTypeFilter === 'all' || it.kind === ui.recordsTypeFilter)
    );
    if (items.length === 0) {
      return `<div style="padding:20px 16px; text-align:center;" class="helper-text">${selObj.getUTCMonth() + 1}월 ${selObj.getUTCDate()}일에는 조건에 맞는 시간 관리 기록이 없습니다.</div>`;
    }
    return items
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
            </div>
          </div>
        `
      )
      .join('');
  }

  function renderRecordsTab() {
    const filter = ui.recordsChildFilter;
    const typeFilter = ui.recordsTypeFilter;
    const viewMode = ui.recordsViewMode;
    const isPrev = ui.weekMode === 'previous';

    const weekLabel = isPrev
      ? ui.overview.previous_weeks.find((pw) => pw.summary?.week_label)?.summary?.week_label || '지난주'
      : ui.overview.children[0]?.week?.week_label || '이번 주';

    const filterBarHtml = `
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
            ${ICONS.sliders}<span>날짜별 요약</span>
          </button>
          <button type="button" class="seg-switch-btn ${viewMode === 'calendar' ? 'active' : ''}" data-action="switch-records-view" data-val="calendar">
            ${ICONS.calendar}<span>달력 조회</span>
          </button>
        </div>
      </div>

      ${
        viewMode !== 'calendar'
          ? `
        <div class="records-toolbar" style="margin-bottom: 10px;">
          <div class="chip-row" style="margin:0;">
            <button type="button" class="chip ${!isPrev ? 'active' : ''}" data-action="switch-week" data-val="current">이번 주</button>
            <button type="button" class="chip ${isPrev ? 'active' : ''}" data-action="switch-week" data-val="previous">지난주 기록</button>
          </div>
          <span class="helper-text tabular" style="margin:0;">${escapeHtml(weekLabel)}</span>
        </div>
      `
          : ''
      }

      <div class="chip-row" style="margin-bottom: 12px;">
        <button type="button" class="chip ${typeFilter === 'all' ? 'active' : ''}" data-action="filter-records-type" data-val="all">모든 내역</button>
        <button type="button" class="chip ${typeFilter === 'session' ? 'active' : ''}" data-action="filter-records-type" data-val="session">${ICONS.gamepad}<span>사용 기록만</span></button>
        <button type="button" class="chip ${typeFilter === 'adjust' ? 'active' : ''}" data-action="filter-records-type" data-val="adjust">${ICONS.sliders}<span>가감 · 공휴일만</span></button>
      </div>
    `;

    if (viewMode === 'calendar') {
      const selDate = recCalCtrl.getSelectedDate();
      const selObj = parseYmdUtc(selDate);
      return `
        <div class="${ui.animateSection ? 'rb-panel-enter' : ''}">
          ${filterBarHtml}
          <div class="praise-stack">
            <div id="rec-wcal-kpi-wrap">${buildRecCalendarKpiHtml(selDate)}</div>
            ${recCalCtrl.render()}
            <section class="card records-card">
              <div class="records-card-head">
                <strong id="rec-wcal-day-head-title" style="font-size:14.5px;">${selObj.getUTCMonth() + 1}월 ${selObj.getUTCDate()}일 사용 · 가감 · 공휴일 기록</strong>
                <span class="helper-text" style="margin:0;">날짜 클릭 시 즉시 전환</span>
              </div>
              <div id="rec-wcal-day-list" class="rb-panel-enter">
                ${buildRecCalendarDayListHtml(selDate)}
              </div>
            </section>
          </div>
        </div>
      `;
    }

    const sessions = [];
    const holidays = [];
    const adjustments = [];
    if (isPrev) {
      const pws = ui.overview.previous_weeks.filter((pw) => filter === 'all' || pw.child_id === Number(filter));
      for (const pw of pws) {
        const d = ui.prevWeekData[pw.child_id];
        if (!d?.exists) continue;
        for (const s of d.sessions || []) sessions.push({ ...s, child_name: pw.child_name });
        for (const h of d.holidays || []) holidays.push({ ...h, child_name: pw.child_name });
        for (const a of d.adjustments || []) adjustments.push({ ...a, child_name: pw.child_name });
      }
    } else {
      const snaps = ui.overview.children.filter((s) => filter === 'all' || s.child.id === Number(filter));
      for (const s of snaps) {
        const cName = s.child.name;
        for (const sess of s.sessions || []) sessions.push({ ...sess, child_name: cName });
        for (const h of s.holidays || []) holidays.push({ ...h, child_name: cName });
        for (const a of s.adjustments || []) adjustments.push({ ...a, child_name: cName });
      }
    }

    const allItems = buildTimelineItemsFromRows({ sessions, holidays, adjustments }, isPrev);
    const timeline = allItems.filter((item) => typeFilter === 'all' || item.kind === typeFilter);
    const sessionCount = allItems.filter((i) => i.kind === 'session').length;
    const totalUsedSec = allItems.reduce((acc, i) => acc + i.usedSeconds, 0);
    const totalAdjMin = allItems.reduce((acc, i) => acc + i.adjustMinutes, 0);

    let bodyHtml = '';
    if (isPrev && ui.prevWeeksLoading && !ui.prevWeeksLoaded) {
      bodyHtml = '<div class="empty-state" style="margin-bottom:16px;">지난주 기록을 불러오는 중...</div>';
    } else if (isPrev && ui.prevWeeksError && !ui.prevWeeksLoaded) {
      bodyHtml = `<div class="empty-state" style="margin-bottom:16px; color:var(--danger);">${escapeHtml(ui.prevWeeksError)}</div>`;
    } else if (timeline.length === 0) {
      bodyHtml = `<div class="empty-state" style="margin-bottom:16px;">선택한 조건에 해당하는 ${isPrev ? '지난주' : '이번 주'} 내역이 없습니다.</div>`;
    } else if (viewMode === 'table') {
      bodyHtml = `
        <section class="card records-card" style="margin-bottom: 16px;">
          <div class="records-card-head">
            <strong style="font-size: 14.5px;">${isPrev ? '지난주' : '이번 주'} 사용 · 가감 · 공휴일 표 (${escapeHtml(weekLabel)})</strong>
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
            <div class="rec-mobile-card-list">
              ${timeline
                .map(
                  (it) => `
                <article class="rec-mobile-card">
                  <div class="rec-mobile-card-top">
                    <div class="rec-mobile-card-who">
                      <strong style="font-size:13.5px;">${escapeHtml(it.childName)}</strong>
                      <span class="badge ${badgeClsForTone(it.tone)}" style="padding:2px 7px; font-size:11px;">${it.icon}<span>${escapeHtml(it.catLabel)}</span></span>
                      <span class="badge ${badgeClsForTone(it.tone)}" style="padding:2px 7px; font-size:11px;">${escapeHtml(it.statusText)}</span>
                    </div>
                    <div class="rec-mobile-card-delta tabular" style="color:${it.deltaPositive ? 'var(--ok)' : 'var(--ink)'};">
                      ${escapeHtml(it.deltaText)}
                    </div>
                  </div>
                  <div class="rec-mobile-card-body">${escapeHtml(it.detail)}</div>
                  <div class="rec-mobile-card-foot">
                    <span class="tabular">${escapeHtml(it.dayLabel)} ${escapeHtml(it.timeStr)} · ${escapeHtml(it.subMeta)}</span>
                    ${
                      it.deletable
                        ? `<button type="button" class="btn btn-xs btn-outline" data-action="delete-${it.type}" data-id="${it.id}">삭제</button>`
                        : ''
                    }
                  </div>
                </article>
              `
                )
                .join('')}
            </div>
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
      <div class="${ui.animateSection ? 'rb-panel-enter' : ''}">
        ${filterBarHtml}

        <div class="records-kpi-grid" style="grid-template-columns: repeat(2, minmax(0, 1fr));">
          <div class="records-kpi-card">
            <div class="records-kpi-label">${isPrev ? '지난주 총 사용' : '총 사용'}</div>
            <div class="records-kpi-val tabular">${sessionCount}회 · ${formatSecondsSummary(totalUsedSec)}</div>
          </div>
          <div class="records-kpi-card">
            <div class="records-kpi-label">가감 · 공휴일</div>
            <div class="records-kpi-val tabular">${totalAdjMin > 0 ? '+' : ''}${totalAdjMin}분</div>
          </div>
        </div>

        ${bodyHtml}
      </div>
    `;
  }

  function renderNotificationsTab() {
    const paged = ui.notifPaged || ui.overview.notifications_paged || {
      rows: (ui.overview.notifications || []).slice(0, 10),
      total: (ui.overview.notifications || []).length,
      page: 1,
      limit: 10,
      total_pages: Math.max(1, Math.ceil(((ui.overview.notifications || []).length || 1) / 10)),
    };
    const rows = paged.rows || [];
    const page = Number(paged.page || 1);
    const total = Number(paged.total || 0);
    const totalPages = Math.max(1, Number(paged.total_pages || 1));
    const filter = ui.notifChildFilter || 'all';

    return `
      <div class="${ui.animateSection ? 'rb-panel-enter' : ''}">
        <div class="records-toolbar" style="margin-bottom: 12px;">
          <div class="chip-row" style="margin:0;">
            <button type="button" class="chip ${filter === 'all' ? 'active' : ''}" data-action="filter-notifs" data-val="all">전체</button>
            ${ui.overview.children
              .map(
                (s) => `
                  <button type="button" class="chip ${String(filter) === String(s.child.id) ? 'active' : ''}" data-action="filter-notifs" data-val="${s.child.id}">
                    ${escapeHtml(s.child.name)}
                  </button>
                `
              )
              .join('')}
          </div>
          <span class="helper-text tabular" style="margin:0;">페이지당 10건 · 총 ${total}건</span>
        </div>

        <section class="card records-card">
          <div class="records-card-head">
            <strong style="font-size: 14.5px; display:inline-flex; align-items:center; gap:6px;">${ICONS.bell}<span>실시간 알림 발송 기록</span></strong>
            <span class="helper-text tabular" style="margin:0;">${page} / ${totalPages} 페이지</span>
          </div>
          ${
            rows.length === 0
              ? '<div class="empty-state" style="border:none; border-radius:0;">조건에 해당하는 알림 발송 기록이 없습니다.</div>'
              : `<div>
                  ${rows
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
          <div class="notif-pagination-bar">
            <button type="button" class="btn btn-xs btn-outline" data-action="notif-page" data-page="${page - 1}" ${page <= 1 || ui.notifLoading ? 'disabled' : ''}>
              ${ICONS.chevronLeft}<span>이전</span>
            </button>
            <span class="helper-text tabular" style="margin:0; font-weight:750;">
              ${page} / ${totalPages} 페이지 (총 ${total}건)
            </span>
            <button type="button" class="btn btn-xs btn-outline" data-action="notif-page" data-page="${page + 1}" ${page >= totalPages || ui.notifLoading ? 'disabled' : ''}>
              <span>다음</span>${ICONS.chevronRight}
            </button>
          </div>
        </section>
      </div>
    `;
  }

  function buildAlertRowSubHtml({ baseText, appOn, haOn, haSoundOn }) {
    const tags = [];
    if (!appOn) tags.push('<span class="alert-state-tag is-warn">앱 알림 꺼짐</span>');
    if (!haOn && !haSoundOn) tags.push('<span class="alert-state-tag is-warn">HA 꺼짐</span>');
    else if (!haOn && haSoundOn) tags.push('<span class="alert-state-tag is-soundonly">HA 소리만</span>');
    else if (haOn && !haSoundOn) tags.push('<span class="alert-state-tag is-warn">HA 무음</span>');
    const baseSpan = baseText ? `<span>${escapeHtml(baseText)}</span>` : '';
    if (tags.length === 0) return baseSpan || '<span>모두 켜짐</span>';
    return `${baseSpan}${baseSpan ? '<span aria-hidden="true">·</span>' : ''}${tags.join('<span aria-hidden="true">·</span>')}`;
  }

  function renderSettingsTab() {
    const { settings, parents = [], children, tablets = [], passkeys, push_devices } = ui.overview;
    const origin = window.location.origin;
    const curStyle = getDesignStylePreference();
    const colorPref = getColorModePreference();
    const curBtnTheme = getButtonThemePreference();
    const subOrder = ['alerts', 'ha', 'devices', 'security', 'display'];
    const activeSub = subOrder.includes(ui.settingsSubTab) ? ui.settingsSubTab : 'alerts';
    const activeSubIdx = subOrder.indexOf(activeSub);
    const animWrapCls = ui.animateSection ? 'rb-panel-enter' : '';
    const staggerCls = ui.animateSection ? 'rb-stagger' : '';

    const subTabs = [
      { id: 'alerts', label: '알림·소리', icon: ICONS.bell },
      { id: 'ha', label: 'HA 연동', icon: ICONS.home },
      { id: 'devices', label: '기기·링크', icon: ICONS.tablet },
      { id: 'security', label: '보안·PIN', icon: ICONS.fingerprint, warnDot: Boolean(settings.pin_is_default) },
      { id: 'display', label: '화면·테마', icon: ICONS.palette },
    ];

    const subNavHtml = `
      <div class="settings-subtabs" role="tablist" aria-label="설정 하위 메뉴">
        <div class="settings-subnav-slider" style="transform: translateX(${activeSubIdx * 100}%);"></div>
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

    let rowIdx = 0;
    const renderMatrixRow = ({ kind, id, name, dotColor = '', baseText, hasDedicatedHa, appOn, haOn, haSoundOn }) => `
      <div class="alert-row rb-row" style="--i:${rowIdx++};" data-alert-row="${escapeHtml(kind)}-${escapeHtml(String(id))}">
        <div class="alert-row-meta">
          <div class="alert-row-name">
            ${dotColor ? `<span class="child-dot" style="width:8px; height:8px; background:${escapeHtml(dotColor)};"></span>` : ''}
            <span>${escapeHtml(name)}</span>
            ${hasDedicatedHa ? '<span class="badge badge-neutral" style="padding:1px 6px; font-size:10px;">전용 URL</span>' : ''}
          </div>
          <div class="alert-row-sub">${buildAlertRowSubHtml({ baseText, appOn, haOn, haSoundOn })}</div>
        </div>
        <div class="alert-row-switches">
          <button
            type="button"
            role="switch"
            aria-checked="${appOn ? 'true' : 'false'}"
            aria-label="${escapeHtml(name)} 앱 알림"
            class="rb-switch"
            data-action="toggle-member-control"
            data-control="app_notify"
            data-member-kind="${escapeHtml(kind)}"
            data-member-id="${escapeHtml(String(id))}"
            data-next="${appOn ? '0' : '1'}"
            title="앱 알림 (웹 푸시)"
          ></button>
          <button
            type="button"
            role="switch"
            aria-checked="${haOn ? 'true' : 'false'}"
            aria-label="${escapeHtml(name)} HA 알림"
            class="rb-switch"
            data-action="toggle-member-control"
            data-control="ha_notify"
            data-member-kind="${escapeHtml(kind)}"
            data-member-id="${escapeHtml(String(id))}"
            data-next="${haOn ? '0' : '1'}"
            title="HA 알림 (Home Assistant 배너)"
          ></button>
          <button
            type="button"
            role="switch"
            aria-checked="${haSoundOn ? 'true' : 'false'}"
            aria-label="${escapeHtml(name)} HA 소리"
            class="rb-switch"
            data-action="toggle-member-control"
            data-control="ha_sound"
            data-member-kind="${escapeHtml(kind)}"
            data-member-id="${escapeHtml(String(id))}"
            data-next="${haSoundOn ? '0' : '1'}"
            title="HA 소리·음성 (HA 알림 꺼도 단독 사용 가능)"
          ></button>
        </div>
      </div>
    `;

    const renderAlertsSection = () => `
      <div class="list-stack ${animWrapCls}" style="gap: 14px;">
        <section class="card refero-card ${staggerCls}">
          <div class="refero-card-head is-stacked">
            <div class="refero-card-head-top">
              <h3 class="refero-card-title">${ICONS.bell}<span>알림 · 소리 제어</span></h3>
              <div style="display:flex; gap:6px; flex-shrink:0;">
                ${!ui.pushStatus.subscribed ? `<button type="button" class="btn btn-xs btn-primary" data-action="enable-push">이 기기 켜기</button>` : ''}
                <button type="button" class="btn btn-xs btn-outline" data-action="open-sound-test">${ICONS.volume}<span>테스트</span></button>
              </div>
            </div>
            <p class="refero-card-sub">앱 푸시 · HA 알림 · HA 소리를 기기별로 따로 켜고 끕니다.</p>
          </div>

          <div class="alert-matrix-head">
            <span>구성원 · 기기</span>
            <div class="alert-matrix-cols">
              <span>앱 알림</span>
              <span>HA 알림</span>
              <span>HA 소리</span>
            </div>
          </div>

          <div class="alert-group-band">부모</div>
          ${parents
            .map((p) => {
              const memberDevs = push_devices.filter((d) => d.role === 'parent' && d.actor_name === p.name);
              const baseText =
                memberDevs.length > 0
                  ? memberDevs.map((d) => d.actor_label || '기기').join(', ')
                  : '푸시 미연결';
              return renderMatrixRow({
                kind: 'parent',
                id: p.actor_key,
                name: p.name,
                baseText,
                hasDedicatedHa: Boolean(p.ha_webhook_url),
                appOn: p.app_notify_enabled !== false,
                haOn: p.ha_notify_enabled !== false,
                haSoundOn: p.ha_sound_enabled !== false,
              });
            })
            .join('')}

          <div class="alert-group-band">자녀 핸드폰</div>
          ${children
            .map((s) => {
              const c = s.child;
              const childPush = push_devices
                .filter((d) => d.role === 'child' && d.child_id === c.id)
                .map((d) => d.actor_label || `${c.name} 핸드폰`);
              const baseText = childPush.length > 0 ? childPush.join(', ') : '푸시 미연결';
              return renderMatrixRow({
                kind: 'child',
                id: c.id,
                name: `${c.name} 핸드폰`,
                dotColor: c.avatar_color,
                baseText,
                hasDedicatedHa: Boolean(c.ha_webhook_url),
                appOn: c.app_notify_enabled !== false,
                haOn: c.ha_notify_enabled !== false,
                haSoundOn: c.ha_sound_enabled !== false,
              });
            })
            .join('')}

          <div class="alert-group-band">태블릿</div>
          ${tablets
            .map((t) => {
              const tabPush = push_devices
                .filter((d) => d.role === 'tablet' && d.tablet_id === t.id)
                .map((d) => d.actor_label || t.name);
              const ownerText = t.default_child_name ? `기본: ${t.default_child_name}` : '공용';
              const baseText = tabPush.length > 0 ? `${ownerText} · ${tabPush.join(', ')}` : `${ownerText} · 미연결`;
              return renderMatrixRow({
                kind: 'tablet',
                id: t.id,
                name: t.name,
                baseText,
                hasDedicatedHa: Boolean(t.ha_webhook_url),
                appOn: t.app_notify_enabled !== false,
                haOn: t.ha_notify_enabled !== false,
                haSoundOn: t.ha_sound_enabled !== false,
              });
            })
            .join('')}
        </section>

        <section class="card refero-card">
          <div class="settings-kv-stack" style="border-top:none;">
            <div class="flex-between" style="margin-bottom:8px; gap:8px;">
              <strong style="font-size:14px; display:flex; align-items:center; gap:6px;">${ICONS.clock}<span>초과 반복 경고 간격</span></strong>
              <button type="button" class="btn btn-xs btn-primary" data-action="save-overtime-interval">저장</button>
            </div>
            <div class="chip-row" style="margin-bottom:8px;">
              ${[1, 3, 5, 10, 15]
                .map(
                  (v) => `
                <button type="button" class="chip ${settings.overtime_interval_minutes === v ? 'active' : ''}" data-action="pick-overtime-interval" data-val="${v}">
                  ${v}분${v === 5 ? ' (기본)' : ''}
                </button>
              `
                )
                .join('')}
            </div>
            <div style="display:flex; gap:8px; align-items:center;">
              <input type="number" id="overtime-interval-input" class="input tabular" min="1" max="60" value="${settings.overtime_interval_minutes}" style="max-width:100px;" />
              <span class="helper-text" style="margin:0;">분마다 초과 반복 경고 전송</span>
            </div>
          </div>

          <div class="settings-kv-stack">
            ${(() => {
              const remindEnabled = settings.praise_remind_enabled !== false;
              const remindInterval = Number(settings.praise_remind_interval_minutes || 120);
              const quietStart = settings.praise_remind_quiet_start || '22:00';
              const quietEnd = settings.praise_remind_quiet_end || '08:00';
              const pendingTotal = Number(ui.overview?.praise_pending_summary?.total || 0);
              return `
                <div class="flex-between" style="margin-bottom:6px; gap:8px;">
                  <strong style="font-size:14px; display:flex; align-items:center; gap:6px;">${ICONS.bell}<span>승인 대기 주기적 리마인드</span></strong>
                  <button
                    type="button"
                    role="switch"
                    aria-checked="${remindEnabled ? 'true' : 'false'}"
                    aria-label="승인 대기 주기적 리마인드"
                    class="rb-switch"
                    data-action="toggle-praise-remind"
                    data-next="${remindEnabled ? '0' : '1'}"
                  ></button>
                </div>
                <p class="helper-text" style="margin:0 0 8px;">
                  ${
                    remindEnabled
                      ? `미처리 ${pendingTotal}건이 남아있으면 ${escapeHtml(formatRemindIntervalLabel(remindInterval))} 요약 알림 발송 (방해금지 ${escapeHtml(quietStart)}~${escapeHtml(quietEnd)} KST)`
                      : '꺼짐 상태 — 자녀가 처음 요청할 때만 1회 알림이 발송됩니다.'
                  }
                </p>
                <div class="chip-row" style="margin-bottom:8px;">
                  ${[
                    [30, '30분'],
                    [60, '1시간'],
                    [120, '2시간 (기본)'],
                    [180, '3시간'],
                    [360, '6시간'],
                  ]
                    .map(
                      ([v, lbl]) => `
                    <button type="button" class="chip ${remindInterval === v ? 'active' : ''}" data-action="pick-praise-remind-interval" data-val="${v}" ${remindEnabled ? '' : 'disabled'}>
                      ${lbl}
                    </button>
                  `
                    )
                    .join('')}
                </div>
                <div style="display:flex; flex-wrap:wrap; gap:8px; align-items:center; margin-bottom:8px;">
                  <input type="number" id="praise-remind-interval-input" class="input tabular" min="15" max="1440" value="${remindInterval}" style="max-width:100px;" ${remindEnabled ? '' : 'disabled'} />
                  <span class="helper-text" style="margin:0;">분마다 요약 알림</span>
                </div>
                <div style="display:flex; flex-wrap:wrap; gap:8px; align-items:center;">
                  <span class="helper-text" style="margin:0; font-weight:600;">방해금지</span>
                  <input type="time" id="praise-remind-quiet-start" class="input tabular" value="${escapeHtml(quietStart)}" style="max-width:128px;" ${remindEnabled ? '' : 'disabled'} />
                  <span class="helper-text" style="margin:0;">~</span>
                  <input type="time" id="praise-remind-quiet-end" class="input tabular" value="${escapeHtml(quietEnd)}" style="max-width:128px;" ${remindEnabled ? '' : 'disabled'} />
                  <span class="helper-text" style="margin:0;">(KST)</span>
                  <button type="button" class="btn btn-xs btn-primary" style="margin-left:auto;" data-action="save-praise-remind" ${remindEnabled ? '' : 'disabled'}>저장</button>
                </div>
              `;
            })()}
          </div>

          <div class="settings-kv-stack">
            ${(() => {
              const autoEnabled = settings.praise_auto_settle_enabled !== false;
              const endDay = Number.isInteger(Number(settings.praise_cycle_end_day))
                ? Number(settings.praise_cycle_end_day)
                : Number.isInteger(Number(settings.praise_auto_settle_day))
                  ? Number(settings.praise_auto_settle_day)
                  : 0;
              const startDay = (endDay + 1) % 7;
              const openDay = Number.isInteger(Number(settings.praise_settle_open_day))
                ? Number(settings.praise_settle_open_day)
                : (endDay + 5) % 7;
              const openTime = settings.praise_settle_open_time_hhmm || '17:00';
              const autoTime = settings.praise_auto_settle_time_hhmm || '17:00';
              const dayNames = ['일', '월', '화', '수', '목', '금', '토'];
              const startKo = dayNames[startDay] || '월';
              const endKo = dayNames[endDay] || '일';
              const openKo = dayNames[openDay] || '금';
              return `
                <div class="flex-between" style="margin-bottom:6px; gap:8px; flex-wrap:wrap;">
                  <strong style="font-size:14px; display:flex; align-items:center; gap:6px;">${ICONS.wallet}<span>칭찬 주간 주기 · 자동 정산 요청</span></strong>
                  <div style="display:flex; align-items:center; gap:8px;">
                    <button
                      type="button"
                      role="switch"
                      aria-checked="${autoEnabled ? 'true' : 'false'}"
                      aria-label="주간 자동 정산 요청"
                      class="rb-switch"
                      data-action="toggle-praise-auto-settle"
                      data-next="${autoEnabled ? '0' : '1'}"
                    ></button>
                    <button type="button" class="btn btn-xs btn-primary" data-action="pp-open-auto-settle">주기 · 시각 설정</button>
                  </div>
                </div>
                <p class="helper-text" style="margin:0;">
                  주간 주기: <strong>${startKo}요일 ~ ${endKo}요일</strong> · 자녀 요청 오픈: <strong>${openKo}요일 ${escapeHtml(openTime)}</strong> · ${
                    autoEnabled
                      ? `마감일 자동 요청: <strong>${endKo}요일 ${escapeHtml(autoTime)}</strong> (KST)`
                      : '마감일 자동 요청 꺼짐'
                  }
                </p>
              `;
            })()}
          </div>

          <div class="settings-kv-row" style="background:var(--surface-subtle);">
            <strong style="font-size:13.5px; display:flex; align-items:center; gap:6px;">
              <span>연결된 웹 푸시 브라우저 (${push_devices.length}대)</span>
            </strong>
            <div style="display:flex; gap:6px; flex-wrap:wrap;">
              ${
                ui.pushStatus.supported
                  ? `<button type="button" class="btn btn-xs btn-ghost" data-action="${ui.pushStatus.subscribed ? 'reconnect-push' : 'enable-push'}">${ui.pushStatus.subscribed ? '이 기기 재연결' : '이 기기 연결'}</button>`
                  : ''
              }
              ${
                push_devices.length > 0
                  ? '<button type="button" class="btn btn-xs btn-outline" data-action="test-parent-push">부모 테스트</button>'
                  : ''
              }
            </div>
          </div>
          ${
            push_devices.length === 0
              ? '<div class="settings-kv-row compact"><span class="helper-text" style="margin:0;">아직 웹 푸시 알림을 켠 기기가 없습니다.</span></div>'
              : push_devices
                  .map((d) => {
                    const roleBadgeCls =
                      d.role === 'parent' ? 'badge-media' : d.role === 'tablet' ? 'badge-accent' : 'badge-game';
                    const roleBadgeText =
                      d.role === 'parent'
                        ? d.actor_name || '부모'
                        : d.role === 'tablet'
                          ? '태블릿'
                          : d.child_name || '자녀';
                    return `
                      <div class="settings-kv-row compact">
                        <div style="min-width:0;">
                          <div class="list-item-title" style="font-size:13px;">
                            <span class="badge ${roleBadgeCls}" style="padding:2px 7px; font-size:11px;">${escapeHtml(roleBadgeText)}</span>
                            <span>${escapeHtml(d.actor_label || '기기')}</span>
                          </div>
                          <div class="list-item-meta">연결 ${formatKstDateTime(d.last_used_at)}</div>
                        </div>
                        <div style="display:flex; align-items:center; gap:4px; flex-wrap:wrap; justify-content:flex-end;">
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
                  .join('')
          }
        </section>
      </div>
    `;

    const renderHaSection = () => {
      const hasDedicated =
        Boolean(settings.ha_webhook_url_parent) ||
        parents.some((p) => Boolean(p.ha_webhook_url)) ||
        ui.overview.children.some((s) => Boolean(s.child?.ha_webhook_url)) ||
        tablets.some((t) => Boolean(t.ha_webhook_url));
      return `
        <div class="list-stack ${animWrapCls}" style="gap: 14px;">
          <section class="card refero-card">
            <div class="refero-card-head">
              <div>
                <h3 class="refero-card-title">${ICONS.home}<span>Home Assistant 연동</span></h3>
                <p class="refero-card-sub">이벤트별 JSON 웹훅을 전송합니다. 수신·소리는 알림·소리 탭에서 제어하세요.</p>
              </div>
              <button type="button" class="btn btn-xs btn-ghost" data-action="switch-settings-subtab" data-subtab="alerts">알림·소리 ›</button>
            </div>

            <div class="settings-kv-row">
              <label style="display:flex; align-items:center; justify-content:space-between; gap:10px; font-weight:700; font-size:14px; cursor:pointer; width:100%;">
                <span>Webhook 연동 활성화</span>
                <input type="checkbox" id="ha-enabled-chk" class="rb-checkbox-switch" ${settings.ha_webhook_enabled ? 'checked' : ''} />
              </label>
            </div>

            <div class="settings-kv-stack">
              <label class="form-label" for="ha-url-input" style="font-size:12.5px;">기본 / 전체 Webhook URL (HA 단일 자동화용)</label>
              <input type="url" id="ha-url-input" class="input" placeholder="http://192.168.0.x:8123/api/webhook/kids_time_alert" value="${escapeHtml(settings.ha_webhook_url || '')}" />
              <p class="helper-text" style="margin-top:5px;">
                1개 URL만 등록하면 6개 기기별 <code>notify_*</code>·<code>sound_*</code> 값이 함께 전달됩니다.
              </p>

              <details ${hasDedicated ? 'open' : ''} style="margin-top:10px; padding:10px 12px; border-radius:12px; background:var(--surface-subtle); border:1px solid var(--border);">
                <summary style="font-size:12.5px; font-weight:700; cursor:pointer; color:var(--ink);">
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
            </div>

            <div class="settings-kv-row" style="justify-content:flex-start; flex-wrap:wrap; gap:8px;">
              <button type="button" class="btn btn-sm btn-primary" data-action="save-ha">설정 저장</button>
              <button type="button" class="btn btn-sm btn-outline" data-action="test-ha">전체 테스트 전송</button>
              <button type="button" class="btn btn-sm btn-ghost" data-action="open-sound-test">${ICONS.volume}<span>기기별 테스트 ›</span></button>
            </div>
          </section>
        </div>
      `;
    };

    const renderDevicesSection = () => {
      let devIdx = 0;
      return `
        <div class="list-stack ${animWrapCls}" style="gap: 14px;">
          <section class="card refero-card ${staggerCls}">
            <div class="refero-card-head">
              <div>
                <h3 class="refero-card-title">${ICONS.link}<span>자녀 폰 전용 접속 링크</span></h3>
                <p class="refero-card-sub">사파리 공유 → 홈 화면에 추가 · 허용 도메인: <strong>${escapeHtml(origin)}</strong></p>
              </div>
            </div>
            ${children
              .map((s) => {
                const url = `${origin}/c/${s.child.access_token}`;
                return `
                  <div class="settings-kv-stack rb-row" style="--i:${devIdx++};">
                    <div class="flex-between" style="margin-bottom:6px; gap:8px;">
                      <strong style="font-size:14px; display:flex; align-items:center; gap:7px;">
                        <span class="child-dot" style="width:8px; height:8px; background:${escapeHtml(s.child.avatar_color)};"></span>
                        <span>${escapeHtml(s.child.name)} 전용 링크</span>
                      </strong>
                      <div style="display:flex; gap:5px; flex-shrink:0;">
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
          </section>

          <section class="card refero-card ${staggerCls}">
            <div class="refero-card-head">
              <div>
                <h3 class="refero-card-title">${ICONS.tablet}<span>태블릿 접속 링크</span></h3>
                <p class="refero-card-sub">평소엔 기본 자녀 전용, 필요할 때만 공용 전환을 켜세요.</p>
              </div>
              <button type="button" class="btn btn-xs btn-outline" data-action="open-tablet-add">+ 태블릿 추가</button>
            </div>
            ${(ui.overview.tablets || [])
              .map((t) => {
                const url = `${origin}/t/${t.access_token}`;
                const typeText = t.device_type === 'ipad' ? 'iPad' : t.device_type === 'android' ? 'Android' : '태블릿';
                const ownerText = t.default_child_name ? `기본: ${t.default_child_name}` : '미지정';
                return `
                  <div class="settings-kv-stack rb-row" style="--i:${devIdx++};">
                    <div class="flex-between" style="margin-bottom:6px; flex-wrap:wrap; gap:6px;">
                      <div style="display:flex; align-items:center; gap:6px; flex-wrap:wrap;">
                        <strong style="font-size:14px;">${escapeHtml(t.name)}</strong>
                        <span class="badge badge-neutral" style="padding:2px 7px; font-size:10.5px;">${escapeHtml(typeText)}</span>
                        <span class="badge badge-media" style="padding:2px 7px; font-size:10.5px;">${escapeHtml(ownerText)}</span>
                      </div>
                      <div style="display:flex; gap:5px; flex-wrap:wrap;">
                        <button type="button" class="btn btn-xs ${t.allow_switch ? 'btn-primary' : 'btn-outline'}" data-action="toggle-tablet-switch" data-tablet-id="${t.id}">
                          ${t.allow_switch ? '공용 켜짐' : '공용 꺼짐'}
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
          </section>
        </div>
      `;
    };

    const renderSecuritySection = () => `
      <div class="list-stack ${animWrapCls}" style="gap: 14px;">
        <section class="card refero-card">
          <div class="refero-card-head">
            <div>
              <h3 class="refero-card-title">${ICONS.fingerprint}<span>지문 · Face ID 생체 인증</span></h3>
              <p class="refero-card-sub">각 부모 기기에서 등록해 두면 PIN 입력 없이 잠금 해제됩니다.</p>
            </div>
          </div>
          <div class="settings-kv-stack">
            <div style="display:flex; gap:8px; flex-wrap:wrap;">
              <input type="text" id="passkey-device-label" class="input" style="flex:1; min-width:180px;" value="${escapeHtml(detectDeviceLabel(ui.auth.actor))}" placeholder="기기 이름 (예: 아빠 폴드8)" />
              <button type="button" class="btn btn-sm btn-primary" data-action="register-passkey">이 기기 등록</button>
            </div>
          </div>
          ${
            passkeys.length > 0
              ? passkeys
                  .map(
                    (pk) => `
                  <div class="settings-kv-row compact">
                    <div>
                      <strong style="font-size:13.5px;">${escapeHtml(pk.device_label || pk.actor_name)}</strong>
                      <div class="list-item-meta">${escapeHtml(pk.actor_name)} · 등록 ${formatKstDateTime(pk.created_at)}</div>
                    </div>
                    <button type="button" class="btn btn-xs btn-ghost" data-action="delete-passkey" data-id="${escapeHtml(pk.id)}">삭제</button>
                  </div>
                `
                  )
                  .join('')
              : '<div class="settings-kv-row compact"><span class="helper-text" style="margin:0;">아직 등록된 생체 인증이 없습니다.</span></div>'
          }
        </section>

        <section class="card refero-card">
          <div class="refero-card-head">
            <div>
              <h3 class="refero-card-title">부모 PIN 변경</h3>
            </div>
            ${settings.pin_is_default ? '<span class="badge badge-warn">초기 PIN(1234) 변경 권장</span>' : ''}
          </div>
          <div class="settings-kv-stack">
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
          </div>
        </section>
      </div>
    `;

    const renderDisplaySection = () => `
      <div class="list-stack ${animWrapCls}" style="gap: 14px;">
        <section class="card">
          <h3 style="margin:0 0 6px; font-size:16px; display:flex; align-items:center; gap:7px;">${ICONS.palette}<span>화면 디자인 스타일 · 테마 (이 기기 전용)</span></h3>
          <p class="helper-text" style="margin-bottom:12px;">
            선택한 스타일, 글꼴, 밝기, 색상은 <strong>현재 기기</strong>에만 저장되며 다른 가족 기기에는 영향을 주지 않습니다.
          </p>
          <div class="form-group">
            <label class="form-label">디자인 스타일 (6가지 중 선택 · A~F안)</label>
            ${renderDesignStylePicker(curStyle)}
          </div>
          <div class="form-group">
            <label class="form-label">글꼴(폰트) 설정</label>
            ${renderFontFamilyPicker(getFontPreference())}
          </div>
          ${
            curStyle === 'broth'
              ? `<div class="form-group">
                   <label class="form-label">E안 전용 · 브로스 타이머 물 색상</label>
                   ${renderBrothLiquidColorPicker(getLiquidColorPreference())}
                 </div>`
              : ''
          }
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
            ${renderAccentColorPicker(curBtnTheme)}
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

    const verInfo = getAppVersionInfo();
    const builtKst = formatBuildTimeKst(verInfo.build_time);
    const versionBarHtml = verInfo.version
      ? `
        <section class="card settings-version-bar" aria-label="배포 버전 정보">
          <div class="settings-version-meta">
            <span>배포 버전</span>
            <strong class="tabular">${escapeHtml(verInfo.display_version || verInfo.version)}</strong>
            ${builtKst ? `<span class="tabular">· 빌드 ${escapeHtml(builtKst)}</span>` : ''}
          </div>
          <button type="button" class="btn btn-xs btn-outline" data-action="check-app-version">배포 확인</button>
        </section>
      `
      : '';

    return `
      ${subNavHtml}
      ${bodyHtml}
      ${versionBarHtml}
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
                <button type="button" class="choice-card ${ui.adjustDraft.sign === 1 ? 'selected-primary' : ''}" data-action="pick-adj-sign" data-val="1">${ICONS.plus}<span>보너스 추가</span></button>
                <button type="button" class="choice-card ${ui.adjustDraft.sign === -1 ? 'selected-danger' : ''}" data-action="pick-adj-sign" data-val="-1">${ICONS.minus}<span>시간 차감</span></button>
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
              <h2 class="modal-title">공휴일 · 쉬는 날 등록</h2>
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
                        ${checked ? ICONS.check : ''}<span>${escapeHtml(s.child.name)}</span>
                      </button>
                    `;
                  })
                  .join('')}
              </div>
            </div>
            <div class="form-group">
              <label class="form-label" for="holiday-date-input">날짜 (해당 날은 평일이어도 사용 가능)</label>
              <input type="date" id="holiday-date-input" class="input" value="${escapeHtml(ui.holidayDraft.holiday_date)}" />
              <p class="helper-text" style="margin:6px 0 0;">법정 공휴일(신정·설·추석·대체공휴일 등)은 등록하지 않아도 자동으로 사용 가능해요. 시간을 더 주거나 방학·재량휴업일을 지정할 때만 등록하세요.</p>
            </div>
            <div class="form-group">
              <label class="form-label" for="holiday-title-input">쉬는 날 이름</label>
              <input type="text" id="holiday-title-input" class="input" placeholder="예: 성탄절, 학교 재량휴업일" value="${escapeHtml(ui.holidayDraft.title)}" maxlength="60" />
            </div>
            <div class="form-group">
              <label class="form-label">추가할 시간 (분 · 0분이면 쉬는 날로만 등록)</label>
              <div class="chip-row">
                ${[0, 30, 60, 90, 120]
                  .map(
                    (m) => `
                  <button type="button" class="chip ${ui.holidayDraft.bonus_minutes === m ? 'active' : ''}" data-action="pick-holiday-min" data-val="${m}">${m === 0 ? '추가 없음' : `+${m}분`}</button>
                `
                  )
                  .join('')}
              </div>
              <input type="number" id="holiday-min-input" class="input tabular" min="0" max="1440" value="${ui.holidayDraft.bonus_minutes}" inputmode="numeric" />
            </div>
            <button type="button" class="btn btn-lg btn-primary" data-action="submit-holiday" ${ui.busy ? 'disabled' : ''}>
              ${ui.holidayDraft.bonus_minutes > 0 ? '공휴일 추가 시간 적용하기' : '쉬는 날로 등록하기'}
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
              <label style="display:flex; align-items:center; justify-content:space-between; gap:10px; font-weight:650; font-size:14px; cursor:pointer; width:100%;">
                <span>이번 주 기본 시간에도 즉시 반영</span>
                <input type="checkbox" id="cs-apply-week" class="rb-checkbox-switch" ${ui.childSettingsDraft.apply_to_current_week ? 'checked' : ''} />
              </label>
            </div>
            <div class="form-group">
              <label style="display:flex; align-items:center; justify-content:space-between; gap:10px; font-weight:650; font-size:14px; cursor:pointer; width:100%;">
                <span>평일 사용 예외 허용 (켜면 평일에도 시작 가능)</span>
                <input type="checkbox" id="cs-weekday-allowed" class="rb-checkbox-switch" ${ui.childSettingsDraft.weekday_allowed ? 'checked' : ''} />
              </label>
            </div>
            <div style="display:flex; align-items:center; justify-content:space-between; gap:8px; padding:10px 12px; border-radius:12px; background:var(--surface-subtle); border:1px solid var(--border); margin-bottom:14px;">
              <span class="helper-text" style="margin:0;">앱 알림 · HA 소리 제어는 알림·소리 탭에서 관리합니다.</span>
              <button type="button" class="btn btn-xs btn-outline" data-action="go-alert-settings">이동 ›</button>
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
      const countChildPhonePushTargets = (snap) =>
        pushDevices.filter((d) => d.role === 'child' && d.child_id === snap.child.id).length;

      const formatTargetSummary = (appOn, haOn, haSoundOn, pushCount) => {
        const parts = [`푸시 ${pushCount}대`];
        if (!appOn) parts.push('<span class="is-off">앱 꺼짐</span>');
        if (!haOn && !haSoundOn) parts.push('<span class="is-off">HA 꺼짐</span>');
        else if (!haOn && haSoundOn) parts.push('<span class="is-soundonly">HA 소리만</span>');
        else if (!haSoundOn) parts.push('<span class="is-off">HA 무음</span>');
        return `<span class="test-target-sub">${parts.join(' · ')}</span>`;
      };

      const rows = [
        ...parentsList.map((pm) => ({
          name: pm.name,
          haReady: Boolean(String(pm.ha_webhook_url || '').trim() || haParentUrl || haGlobalUrl),
          haDataAttr: `data-target="parent" data-actor-key="${escapeHtml(pm.actor_key)}"`,
          pushDataAttr: `data-target="parent" data-actor-name="${escapeHtml(pm.name)}"`,
          pushCount: countParentActorPush(pm.name),
          subHtml: formatTargetSummary(
            pm.app_notify_enabled !== false,
            pm.ha_notify_enabled !== false,
            pm.ha_sound_enabled !== false,
            countParentActorPush(pm.name)
          ),
        })),
        ...childrenList.map((s) => ({
          name: `${s.child.name} 핸드폰`,
          haReady: Boolean(String(s.child?.ha_webhook_url || '').trim() || haGlobalUrl),
          haDataAttr: `data-target="child" data-child-id="${s.child.id}"`,
          pushDataAttr: `data-target="child" data-child-id="${s.child.id}"`,
          pushCount: countChildPhonePushTargets(s),
          subHtml: formatTargetSummary(
            s.child.app_notify_enabled !== false,
            s.child.ha_notify_enabled !== false,
            s.child.ha_sound_enabled !== false,
            countChildPhonePushTargets(s)
          ),
        })),
        ...tabletsList.map((t) => {
          const tCnt = pushDevices.filter((d) => d.role === 'tablet' && d.tablet_id === t.id).length;
          return {
            name: t.name,
            haReady: Boolean(String(t.ha_webhook_url || '').trim() || haGlobalUrl),
            haDataAttr: `data-target="tablet" data-tablet-id="${t.id}"`,
            pushDataAttr: `data-target="tablet" data-tablet-id="${t.id}"`,
            pushCount: tCnt,
            subHtml: formatTargetSummary(
              t.app_notify_enabled !== false,
              t.ha_notify_enabled !== false,
              t.ha_sound_enabled !== false,
              tCnt
            ),
          };
        }),
      ];

      return `
        <div class="modal-backdrop" data-action="close-modal-backdrop">
          <div class="modal-card" role="dialog" aria-modal="true" aria-labelledby="sound-test-title">
            <div class="modal-header">
              <h2 class="modal-title" id="sound-test-title" style="display:flex; align-items:center; gap:7px;">${ICONS.volume}<span>소리 · 알림 테스트</span></h2>
              <button type="button" class="btn btn-xs btn-ghost" data-action="close-modal">닫기</button>
            </div>

            ${
              !haAllReady
                ? `<div class="banner banner-warn" style="margin-bottom:10px;">
                     <div>Home Assistant Webhook URL이 아직 등록되지 않았습니다.</div>
                     <button type="button" class="btn btn-xs btn-outline" data-action="go-ha-settings">설정하기</button>
                   </div>`
                : !haEnabled
                  ? `<div class="banner banner-info" style="margin-bottom:10px;">
                       <div>Webhook 활성화가 꺼져 있습니다. 테스트 후 실제 사용 시 켜주세요.</div>
                       <button type="button" class="btn btn-xs btn-outline" data-action="go-ha-settings">설정 열기</button>
                     </div>`
                  : ''
            }

            <div style="display:grid; grid-template-columns:1fr 1fr; gap:8px; margin-bottom:12px;">
              <button type="button" class="btn btn-sm btn-primary" data-action="test-ha-target" data-target="all" ${!haAllReady ? 'disabled' : ''}>
                ${ICONS.home}<span>전체 HA 테스트</span>
              </button>
              <button type="button" class="btn btn-sm btn-outline" data-action="test-push-target" data-target="all">
                ${ICONS.bell}<span>전체 웹 푸시 (${pushDevices.length}대)</span>
              </button>
            </div>

            <div class="test-matrix-card" style="margin-bottom:12px;">
              ${rows
                .map(
                  (r) => `
                <div class="test-matrix-row">
                  <div style="min-width:0;">
                    <div class="test-target-name">${escapeHtml(r.name)}</div>
                    ${r.subHtml}
                  </div>
                  <button type="button" class="btn btn-xs btn-outline" data-action="test-ha-target" ${r.haDataAttr} ${!r.haReady ? 'disabled' : ''}>
                    HA 테스트
                  </button>
                  <button type="button" class="btn btn-xs btn-outline" data-action="test-push-target" ${r.pushDataAttr}>
                    푸시 (${r.pushCount})
                  </button>
                </div>
              `
                )
                .join('')}
            </div>

            <div style="display:flex; gap:6px; flex-wrap:wrap;">
              <button type="button" class="btn btn-xs btn-ghost" style="flex:1; border:1px solid var(--border);" data-action="test-ha-target" data-target="parent" ${!haParentReady ? 'disabled' : ''}>
                부모 전체 HA
              </button>
              <button type="button" class="btn btn-xs btn-ghost" style="flex:1; border:1px solid var(--border);" data-action="test-push-target" data-target="parent">
                부모 전체 푸시 (${parentPushCount})
              </button>
              <button type="button" class="btn btn-xs btn-outline" style="flex:1;" data-action="test-browser-sound">
                ${ICONS.volume}<span>이 기기 소리</span>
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
              <label style="display:flex; align-items:center; justify-content:space-between; gap:10px; font-weight:650; font-size:14px; cursor:pointer; width:100%;">
                <span>공용 전환 허용 (꺼두면 기본 사용자만 사용 가능)</span>
                <input type="checkbox" id="ts-allow-switch" class="rb-checkbox-switch" ${ui.tabletSettingsDraft.allow_switch ? 'checked' : ''} />
              </label>
            </div>
            ${
              isEdit
                ? `<div style="display:flex; align-items:center; justify-content:space-between; gap:8px; padding:10px 12px; border-radius:12px; background:var(--surface-subtle); border:1px solid var(--border); margin-bottom:14px;">
                     <span class="helper-text" style="margin:0;">앱 알림 · HA 소리 제어는 알림·소리 탭에서 관리합니다.</span>
                     <button type="button" class="btn btn-xs btn-outline" data-action="go-alert-settings">이동 ›</button>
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
      document.body.classList.remove('has-parent-dock');
      root.innerHTML = renderLogin();
      return;
    }
    if (!ui.overview) return;

    document.body.classList.add('has-parent-dock');

    const overtimeChildren = ui.overview.children.filter((s) => {
      const m = computeSnapLive(s);
      return m.alertPhase === 'overtime';
    });

    const firstWeek = ui.overview.children[0]?.week;
    const weekLabel =
      ui.appMode === 'praise'
        ? firstWeek?.praise_week_label || firstWeek?.week_label || ''
        : firstWeek?.week_label || '';
    const isDark = getResolvedColorScheme() === 'dark';
    const brothOn = isBrothStyleActive();
    const pendingPraiseTotal = Number(ui.overview.praise_pending_summary?.total || 0);
    const modeIdx = ui.appMode === 'praise' ? 1 : 0;

    const timerTabMap = { overview: 0, records: 1, notifications: 2, settings: 3 };
    const praiseTabMap = { inbox: 0, items: 1, history: 2, allowance: 3 };
    const nextTabIdx =
      ui.appMode === 'praise'
        ? praiseTabMap[praiseCtrl.state.subTab] ?? 0
        : timerTabMap[ui.timerTab] ?? 0;

    const foldedHeaderPillsHtml = brothOn
      ? ui.overview.children
          .filter((s) => s.active_session && ui.brothFoldedByChild[s.child.id])
          .map((s) =>
            renderBrothHeaderMiniPill({
              idPrefix: `p-broth-mini-${s.child.id}`,
              shortName: s.child.name,
              session: s.active_session,
              metrics: computeSnapLive(s),
              brothKey: String(s.child.id),
            })
          )
          .join('')
      : '';

    const timerDockHtml = `
      <nav class="parent-dock" role="tablist" aria-label="시간 관리 주요 메뉴" style="--dock-count: 4;">
        <div class="dock-slider" style="transform: translateX(${nextTabIdx * 100}%);"></div>
        <button type="button" role="tab" aria-selected="${ui.timerTab === 'overview' ? 'true' : 'false'}" class="dock-btn ${ui.timerTab === 'overview' ? 'active' : ''}" data-action="switch-tab" data-tab="overview">
          <span class="dock-ico">${ICONS.sliders}</span>
          <span class="dock-label">현황</span>
          <span class="dock-indicator" aria-hidden="true"></span>
        </button>
        <button type="button" role="tab" aria-selected="${ui.timerTab === 'records' ? 'true' : 'false'}" class="dock-btn ${ui.timerTab === 'records' ? 'active' : ''}" data-action="switch-tab" data-tab="records">
          <span class="dock-ico">${ICONS.calendar}</span>
          <span class="dock-label">사용 이력</span>
          <span class="dock-indicator" aria-hidden="true"></span>
        </button>
        <button type="button" class="dock-center-fab" data-action="open-holiday-all" title="공휴일 · 추가 시간" aria-label="공휴일 · 추가 시간">${ICONS.plus}</button>
        <button type="button" role="tab" aria-selected="${ui.timerTab === 'notifications' ? 'true' : 'false'}" class="dock-btn ${ui.timerTab === 'notifications' ? 'active' : ''}" data-action="switch-tab" data-tab="notifications">
          <span class="dock-ico">${ICONS.bell}</span>
          <span class="dock-label">알림 기록</span>
          <span class="dock-indicator" aria-hidden="true"></span>
        </button>
        <button type="button" role="tab" aria-selected="${ui.timerTab === 'settings' ? 'true' : 'false'}" class="dock-btn ${ui.timerTab === 'settings' ? 'active' : ''}" data-action="switch-tab" data-tab="settings">
          <span class="dock-ico">${ICONS.cog}${ui.overview.settings.pin_is_default ? '<span class="dock-warn-dot" title="초기 PIN 변경 필요"></span>' : ''}</span>
          <span class="dock-label">설정</span>
          <span class="dock-indicator" aria-hidden="true"></span>
        </button>
      </nav>
    `;

    const pSub = praiseCtrl.state.subTab;
    const dockLegendMap = {
      inbox: [
        ['achieved', '달성'],
        ['missed', '미달성'],
        ['approved', '승인'],
        ['pending', '대기'],
        ['rejected', '반려'],
      ],
      items: [
        ['achieved', '칭찬'],
        ['missed', '벌금'],
      ],
      history: [
        ['achieved', '달성'],
        ['missed', '미달성'],
        ['approved', '승인'],
        ['pending', '대기'],
        ['rejected', '반려'],
      ],
      allowance: [
        ['requested', '요청'],
        ['settled', '완료'],
        ['rejected', '반려'],
      ],
    };
    const dockLegendItemsHtml = (dockLegendMap[pSub] || dockLegendMap.history)
      .map(
        ([k, lbl], idx) =>
          `<span class="praise-dock-lg-item" style="--lg-i:${idx};">${STATUS_ICONS[k] || ''}<span>${escapeHtml(lbl)}</span></span>`
      )
      .join('');
    const legendOpen = Boolean(ui.praiseLegendOpen);
    const praiseDockHtml = `
      <nav class="parent-dock praise-dock has-legend-fold ${legendOpen ? 'is-legend-open' : ''}" role="tablist" aria-label="칭찬·용돈 주요 메뉴" style="--dock-count: 4;">
        <div class="dock-row">
          <div class="dock-tabs-track">
            <div class="dock-slider" style="transform: translateX(${nextTabIdx * 100}%);"></div>
            <button type="button" role="tab" aria-selected="${pSub === 'inbox' ? 'true' : 'false'}" class="dock-btn ${pSub === 'inbox' ? 'active' : ''}" data-action="switch-praise-dock" data-tab="inbox">
              <span class="dock-ico">
                ${ICONS.shieldCheck}
                ${
                  pendingPraiseTotal > 0
                    ? `<span class="dock-badge tabular" aria-label="대기 요청 ${pendingPraiseTotal}건">${pendingPraiseTotal}</span>`
                    : ''
                }
              </span>
              <span class="dock-label">승인·체크</span>
              <span class="dock-indicator" aria-hidden="true"></span>
            </button>
            <button type="button" role="tab" aria-selected="${pSub === 'items' ? 'true' : 'false'}" class="dock-btn ${pSub === 'items' ? 'active' : ''}" data-action="switch-praise-dock" data-tab="items">
              <span class="dock-ico">${ICONS.table}</span>
              <span class="dock-label">항목·엑셀</span>
              <span class="dock-indicator" aria-hidden="true"></span>
            </button>
            <button type="button" class="dock-center-fab" data-action="clay-dock-quick-check" title="오늘 직접 체크" aria-label="오늘 직접 체크">${ICONS.plus}</button>
            <button type="button" role="tab" aria-selected="${pSub === 'history' ? 'true' : 'false'}" class="dock-btn ${pSub === 'history' ? 'active' : ''}" data-action="switch-praise-dock" data-tab="history">
              <span class="dock-ico">${ICONS.calendar}</span>
              <span class="dock-label">조회·이력</span>
              <span class="dock-indicator" aria-hidden="true"></span>
            </button>
            <button type="button" role="tab" aria-selected="${pSub === 'allowance' ? 'true' : 'false'}" class="dock-btn ${pSub === 'allowance' ? 'active' : ''}" data-action="switch-praise-dock" data-tab="allowance">
              <span class="dock-ico">${ICONS.wallet}</span>
              <span class="dock-label">용돈·지출</span>
              <span class="dock-indicator" aria-hidden="true"></span>
            </button>
          </div>
          <button type="button" class="dock-legend-toggle ${legendOpen ? 'is-open' : ''}" data-action="toggle-praise-legend" aria-expanded="${legendOpen ? 'true' : 'false'}" aria-controls="dock-legend-collapse" title="아이콘 설명 펼치기/접기" aria-label="아이콘 설명 펼치기/접기">${ICONS.chevronUp}</button>
        </div>
        <div class="dock-legend-collapse ${legendOpen ? 'is-open' : ''}" id="dock-legend-collapse" aria-hidden="${legendOpen ? 'false' : 'true'}">
          <div class="dock-legend-clip">
            <div class="dock-legend-inner" role="note" aria-label="아이콘 범례">
              ${dockLegendItemsHtml}
            </div>
          </div>
        </div>
      </nav>
    `;

    root.innerHTML = `
      <header class="top-bar">
        <div class="top-bar-left">
          <img src="/icons/parent-180.png?v=26" alt="부모 앱 아이콘" class="brand-mark" />
          <div>
            <h1 class="top-title title-with-version"><span>우리 아이 약속 수첩 (부모)</span>${renderVersionPill()}</h1>
            <div class="top-subtitle">
              <span class="live-dot${ui.sseConnected ? '' : ' offline'}" data-conn-dot></span>
              <span>${escapeHtml(ui.auth.actor)} 접속 중</span>
              <span>·</span>
              <span>${escapeHtml(weekLabel)}</span>
            </div>
          </div>
        </div>
        <div class="top-actions">
          ${foldedHeaderPillsHtml}
          <button type="button" class="btn btn-xs btn-outline" data-action="open-sound-test" style="white-space:nowrap;">
            ${ICONS.volume}<span>소리 테스트</span>
          </button>
          ${
            ui.appMode === 'praise'
              ? `<button type="button" class="icon-btn-theme" data-action="open-top-settings" aria-label="설정 열기" title="설정 열기">${ICONS.cog}</button>`
              : ''
          }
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

      <div class="mode-switcher" role="tablist" aria-label="부모 앱 모드 전환">
        <div class="mode-slider" style="transform: translateX(${modeIdx * 100}%);"></div>
        <button type="button" role="tab" aria-selected="${ui.appMode === 'timer' ? 'true' : 'false'}" class="mode-btn ${ui.appMode === 'timer' ? 'is-active' : ''}" data-action="switch-app-mode" data-mode="timer">
          ${ICONS.clock}<span>시간 관리</span>
        </button>
        <button type="button" role="tab" aria-selected="${ui.appMode === 'praise' ? 'true' : 'false'}" class="mode-btn ${ui.appMode === 'praise' ? 'is-active' : ''}" data-action="switch-app-mode" data-mode="praise">
          ${ICONS.star}<span>칭찬 · 용돈</span>
          ${pendingPraiseTotal > 0 ? `<span class="mode-badge tabular">${pendingPraiseTotal}</span>` : ''}
        </button>
      </div>

      ${ui.appMode === 'timer' && ui.timerTab === 'overview' ? renderSundayCarryoverSection() : ''}

      ${
        ui.appMode === 'praise'
          ? praiseCtrl.renderPanel()
          : ui.timerTab === 'overview'
            ? `
              <div class="${ui.animateSection ? 'rb-panel-enter' : ''}">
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
              </div>
            `
            : ui.timerTab === 'records'
              ? renderRecordsTab()
              : ui.timerTab === 'notifications'
                ? renderNotificationsTab()
                : renderSettingsTab()
      }

      ${ui.appMode === 'praise' ? praiseDockHtml : timerDockHtml}

      ${renderModals()}
      ${praiseCtrl.renderModal()}
    `;

    const modeSlider = root.querySelector('.mode-slider');
    if (modeSlider && ui.prevModeIdx !== modeIdx) {
      modeSlider.style.transition = 'none';
      modeSlider.style.transform = `translateX(${ui.prevModeIdx * 100}%)`;
      void modeSlider.offsetWidth;
      modeSlider.style.transition = '';
      modeSlider.style.transform = `translateX(${modeIdx * 100}%)`;
    }
    ui.prevModeIdx = modeIdx;

    const dockSlider = root.querySelector('.dock-slider');
    if (dockSlider && ui.prevTabIdx !== nextTabIdx) {
      dockSlider.style.transition = 'none';
      dockSlider.style.transform = `translateX(${ui.prevTabIdx * 100}%)`;
      void dockSlider.offsetWidth;
      dockSlider.style.transition = '';
      dockSlider.style.transform = `translateX(${nextTabIdx * 100}%)`;
    }
    ui.prevTabIdx = nextTabIdx;

    const subSlider = root.querySelector('.settings-subnav-slider');
    const subOrder = ['alerts', 'ha', 'devices', 'security', 'display'];
    const nextSubIdx = Math.max(0, subOrder.indexOf(ui.settingsSubTab));
    if (subSlider && ui.prevSubIdx !== nextSubIdx) {
      subSlider.style.transition = 'none';
      subSlider.style.transform = `translateX(${ui.prevSubIdx * 100}%)`;
      void subSlider.offsetWidth;
      subSlider.style.transition = '';
      subSlider.style.transform = `translateX(${nextSubIdx * 100}%)`;
    }
    if (ui.appMode === 'timer' && ui.timerTab === 'settings') {
      ui.prevSubIdx = nextSubIdx;
    }
    ui.brothUnfoldedChildId = null;
    ui.animateSection = false;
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

  async function handleApplyGoogleFont() {
    const inp = root.querySelector('[data-google-font-input]');
    const raw = inp ? inp.value : '';
    const res = await applyGoogleFontPreference(raw);
    if (!res.ok) {
      showToast(res.error, true);
      return;
    }
    showToast(`구글 폰트 '${res.family}'을(를) 이 기기에 적용했습니다.`);
    render();
  }

  root.addEventListener('keydown', async (e) => {
    if (e.key === 'Enter' && e.target.matches?.('[data-google-font-input]')) {
      e.preventDefault();
      await handleApplyGoogleFont();
    }
  });

  root.addEventListener('input', (e) => {
    if (praiseCtrl.handleInput(e)) return;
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
      ui.holidayDraft.bonus_minutes = Math.min(1440, parsed);
      root.querySelectorAll('[data-action="pick-holiday-min"]').forEach((c) => {
        c.classList.toggle('active', Number(c.dataset.val) === parsed);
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
    } else if (id === 'praise-remind-interval-input') {
      const parsed = Math.floor(Number(e.target.value) || 0);
      root.querySelectorAll('[data-action="pick-praise-remind-interval"]').forEach((c) => {
        c.classList.toggle('active', parsed >= 15 && Number(c.dataset.val) === parsed);
      });
    } else if (e.target.matches('[data-accent-input]')) {
      const applied = applyButtonTheme(e.target.value);
      updateAccentPickerDom(root, applied);
    } else if (e.target.matches('[data-liquid-input]')) {
      const hex = applyLiquidColor(e.target.value);
      updateBrothLiquidPickerDom(root, hex);
    }
  });

  root.addEventListener('change', async (e) => {
    if (await praiseCtrl.handleChange(e)) return;
    if (e.target.id === 'cs-apply-week') ui.childSettingsDraft.apply_to_current_week = e.target.checked;
    else if (e.target.id === 'cs-weekday-allowed') ui.childSettingsDraft.weekday_allowed = e.target.checked;
    else if (e.target.id === 'ts-allow-switch') ui.tabletSettingsDraft.allow_switch = e.target.checked;
    else if (e.target.matches('[data-accent-input]')) {
      const applied = applyButtonTheme(e.target.value);
      const meta = getAccentDisplayMeta(applied);
      showToast(`'${meta.label} (${meta.hex})' 색상을 이 기기에 적용했습니다.`);
      render();
    } else if (e.target.matches('[data-liquid-input]')) {
      const hex = applyLiquidColor(e.target.value);
      const meta = getLiquidColorMeta(hex);
      showToast(`브로스 타이머 물 색상을 '${meta.label} (${meta.hex})'(으)로 적용했습니다.`);
      render();
    }
  });

  root.addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-action]');
    if (!btn) return;
    const action = btn.dataset.action || '';
    if (action.startsWith('rec-wcal-') && (await recCalCtrl.handleClick(btn, root))) return;
    if (action.startsWith('pp-') && (await praiseCtrl.handleClick(btn, e))) return;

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

    if (action === 'switch-app-mode') {
      const nextMode = btn.dataset.mode === 'praise' ? 'praise' : 'timer';
      if (ui.appMode !== nextMode) {
        ui.appMode = nextMode;
        saveNavPref('ktm_parent_app_mode', nextMode);
        ui.animateSection = true;
        if (nextMode === 'praise') {
          const pMap = { inbox: 0, items: 1, history: 2, allowance: 3 };
          ui.prevTabIdx = pMap[praiseCtrl.state.subTab] ?? 0;
        } else {
          const tMap = { overview: 0, records: 1, notifications: 2, settings: 3 };
          ui.prevTabIdx = tMap[ui.timerTab] ?? 0;
        }
        render();
      }
      return;
    }

    if (action === 'switch-tab') {
      const nextTab = btn.dataset.tab || 'overview';
      if (ui.appMode !== 'timer' || ui.timerTab !== nextTab || btn.dataset.subtab) ui.animateSection = true;
      ui.appMode = 'timer';
      ui.timerTab = nextTab;
      saveNavPref('ktm_parent_app_mode', 'timer');
      saveNavPref('ktm_parent_timer_tab', nextTab);
      if (btn.dataset.subtab) setSettingsSubTab(btn.dataset.subtab);
      render();
      if (nextTab === 'notifications') {
        await loadNotificationsPage(ui.notifPage || 1, true);
      } else if (nextTab === 'records') {
        if (ui.recordsViewMode === 'calendar') {
          await loadRecordsCalendar(false);
        } else if (ui.weekMode === 'previous' && !ui.prevWeeksLoaded) {
          await loadPreviousWeeks(false);
          render();
        }
      }
      return;
    }

    if (action === 'switch-praise-dock') {
      const nextSub = btn.dataset.tab || 'inbox';
      if (ui.appMode !== 'praise' || praiseCtrl.state.subTab !== nextSub) ui.animateSection = true;
      ui.appMode = 'praise';
      saveNavPref('ktm_parent_app_mode', 'praise');
      await praiseCtrl.setSubTab(nextSub);
      return;
    }

    if (action === 'clay-dock-quick-check') {
      ui.animateSection = true;
      ui.appMode = 'praise';
      saveNavPref('ktm_parent_app_mode', 'praise');
      await praiseCtrl.navigateTo({ tab: 'inbox', date: getTodayKstDateStr() });
      return;
    }

    if (action === 'toggle-praise-legend') {
      ui.praiseLegendOpen = !ui.praiseLegendOpen;
      try {
        localStorage.setItem('ktm_praise_legend_open', ui.praiseLegendOpen ? '1' : '0');
      } catch {}
      const dock = root.querySelector('.parent-dock.has-legend-fold');
      const collapse = root.querySelector('#dock-legend-collapse');
      const open = Boolean(ui.praiseLegendOpen);
      if (dock) dock.classList.toggle('is-legend-open', open);
      if (collapse) {
        collapse.classList.toggle('is-open', open);
        collapse.setAttribute('aria-hidden', open ? 'false' : 'true');
      }
      btn.classList.toggle('is-open', open);
      btn.setAttribute('aria-expanded', open ? 'true' : 'false');
      return;
    }

    if (action === 'open-top-settings') {
      ui.animateSection = true;
      ui.appMode = 'timer';
      ui.timerTab = 'settings';
      saveNavPref('ktm_parent_app_mode', 'timer');
      saveNavPref('ktm_parent_timer_tab', 'settings');
      render();
      return;
    }

    if (action === 'check-app-version') {
      const current = getAppVersionInfo();
      try {
        const res = await fetch('/api/health', { cache: 'no-store', credentials: 'same-origin' });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || !data.version) throw new Error('서버 버전 정보를 확인하지 못했습니다.');
        const same =
          data.version === current.version &&
          String(data.build_sha || '') === String(current.build_sha || '') &&
          String(data.build_time || '') === String(current.build_time || '');
        const serverLabel = data.display_version || data.version;
        if (same) {
          showToast(`최신 배포 버전(${serverLabel})을 실행 중입니다.`);
        } else {
          showToast(`새 버전(${serverLabel})이 감지되어 새로고침합니다...`);
          setTimeout(() => window.location.reload(), 650);
        }
      } catch (err) {
        showToast(err.message || '배포 버전 확인 중 오류가 발생했습니다.', true);
      }
      return;
    }

    if (action === 'notif-page') {
      const targetPage = Math.max(1, Number(btn.dataset.page || 1));
      ui.notifPage = targetPage;
      ui.notifLoading = true;
      render();
      await loadNotificationsPage(targetPage);
      window.scrollTo({ top: 0, behavior: 'smooth' });
      return;
    }

    if (action === 'filter-notifs') {
      ui.notifChildFilter = btn.dataset.val || 'all';
      ui.notifPage = 1;
      ui.notifLoading = true;
      render();
      await loadNotificationsPage(1);
      return;
    }

    if (action === 'broth-fold') {
      const key = String(btn.dataset.brothKey || '');
      const cid = Number(key.replace('p-broth-', ''));
      if (!cid) return;
      const vessel = root.querySelector(`#p-broth-${cid}-vessel`);
      if (vessel) {
        vessel.classList.add('is-folding-out');
        setTimeout(() => {
          ui.brothFoldedByChild[cid] = true;
          render();
        }, 220);
      } else {
        ui.brothFoldedByChild[cid] = true;
        render();
      }
      return;
    }

    if (action === 'broth-unfold') {
      const cid = Number(btn.dataset.brothKey);
      if (!cid) return;
      ui.brothFoldedByChild[cid] = false;
      ui.brothUnfoldedChildId = cid;
      ui.appMode = 'timer';
      ui.timerTab = 'overview';
      saveNavPref('ktm_parent_app_mode', 'timer');
      saveNavPref('ktm_parent_timer_tab', 'overview');
      render();
      return;
    }

    if (action === 'switch-settings-subtab') {
      if (ui.appMode !== 'timer' || ui.timerTab !== 'settings' || ui.settingsSubTab !== btn.dataset.subtab) {
        ui.animateSection = true;
      }
      ui.appMode = 'timer';
      ui.timerTab = 'settings';
      saveNavPref('ktm_parent_app_mode', 'timer');
      saveNavPref('ktm_parent_timer_tab', 'settings');
      setSettingsSubTab(btn.dataset.subtab);
      render();
      return;
    }

    if (action === 'open-child-records') {
      const cid = btn.dataset.childId ? String(btn.dataset.childId) : 'all';
      ui.animateSection = true;
      ui.appMode = 'timer';
      ui.timerTab = 'records';
      saveNavPref('ktm_parent_app_mode', 'timer');
      saveNavPref('ktm_parent_timer_tab', 'records');
      ui.recordsChildFilter = cid;
      render();
      window.scrollTo({ top: 0, behavior: 'smooth' });
      if (ui.recordsViewMode === 'calendar') {
        await loadRecordsCalendar(false);
      } else if (ui.weekMode === 'previous' && !ui.prevWeeksLoaded) {
        await loadPreviousWeeks(false);
        render();
      }
      return;
    }

    if (action === 'switch-week') {
      const nextWeek = btn.dataset.val === 'previous' ? 'previous' : 'current';
      ui.weekMode = nextWeek;
      render();
      if (nextWeek === 'previous') {
        await loadPreviousWeeks(false);
        if (ui.weekMode === 'previous') render();
      }
      return;
    }

    if (action === 'filter-records') {
      ui.recordsChildFilter = btn.dataset.val;
      render();
      if (ui.recordsViewMode === 'calendar') {
        await loadRecordsCalendar(false);
      }
      return;
    }

    if (action === 'filter-records-type') {
      ui.recordsTypeFilter = btn.dataset.val;
      render();
      return;
    }

    if (action === 'switch-records-view') {
      const nextView = ['table', 'grouped', 'calendar'].includes(btn.dataset.val) ? btn.dataset.val : 'table';
      ui.recordsViewMode = nextView;
      saveNavPref('ktm_parent_records_mode', nextView);
      render();
      if (nextView === 'calendar') {
        await loadRecordsCalendar(false);
      } else if (ui.weekMode === 'previous' && !ui.prevWeeksLoaded) {
        await loadPreviousWeeks(false);
        render();
      }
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
        showToast(bonus > 0 ? '공휴일 추가 시간이 반영되었습니다.' : '쉬는 날로 등록되었습니다.');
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

      ui.busy = true;
      render();
      try {
        const res = await apiFetch(`/api/parent/children/${ui.modal.childId}/settings`, {
          method: 'PUT',
          body: {
            name,
            default_weekly_minutes: mins,
            weekday_allowed: weekdayAllowed,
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

    if (action === 'toggle-praise-remind') {
      const nextEnabled = btn.dataset.next === '1';
      try {
        await apiFetch('/api/parent/praise/reminder-settings', {
          method: 'PUT',
          body: { praise_remind_enabled: nextEnabled },
        });
        await loadOverview();
        showToast(nextEnabled ? '승인 대기 반복 알람을 켰습니다.' : '승인 대기 반복 알람을 껐습니다.');
      } catch (err) {
        showToast(err.message, true);
      }
      return;
    }

    if (action === 'pick-praise-remind-interval') {
      const inp = root.querySelector('#praise-remind-interval-input');
      if (inp) inp.value = btn.dataset.val;
      root.querySelectorAll('[data-action="pick-praise-remind-interval"]').forEach((c) => {
        c.classList.toggle('active', c.dataset.val === btn.dataset.val);
      });
      return;
    }

    if (action === 'save-praise-remind') {
      const interval = Math.floor(Number(root.querySelector('#praise-remind-interval-input')?.value));
      const quietStart = String(root.querySelector('#praise-remind-quiet-start')?.value || '').trim();
      const quietEnd = String(root.querySelector('#praise-remind-quiet-end')?.value || '').trim();
      try {
        await apiFetch('/api/parent/praise/reminder-settings', {
          method: 'PUT',
          body: {
            praise_remind_interval_minutes: interval,
            praise_remind_quiet_start: quietStart,
            praise_remind_quiet_end: quietEnd,
          },
        });
        await loadOverview();
        showToast(`승인 대기 리마인드(${formatRemindIntervalLabel(interval)}, 방해금지 ${quietStart}~${quietEnd})를 저장했습니다.`);
      } catch (err) {
        showToast(err.message, true);
      }
      return;
    }

    if (action === 'toggle-praise-auto-settle') {
      const nextEnabled = btn.dataset.next === '1';
      try {
        await apiFetch('/api/parent/praise/auto-settle-settings', {
          method: 'PUT',
          body: { praise_auto_settle_enabled: nextEnabled },
        });
        await loadOverview();
        showToast(nextEnabled ? '주간 자동 정산 요청을 켰습니다.' : '주간 자동 정산 요청을 껐습니다.');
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
      const applied = applyButtonTheme(btn.dataset.val);
      const meta = getAccentDisplayMeta(applied);
      showToast(`'${meta.label} (${meta.hex})' 색상을 이 기기에 적용했습니다.`);
      render();
      return;
    }

    if (action === 'set-font-family') {
      const applied = applyFontPreference(btn.dataset.val);
      const fontObj = KOREAN_FONTS.find((f) => f.id === applied);
      showToast(`'${fontObj?.label || applied}' 글꼴을 적용했습니다.`);
      render();
      return;
    }

    if (action === 'apply-google-font') {
      await handleApplyGoogleFont();
      return;
    }

    if (action === 'set-liquid-color') {
      const hex = applyLiquidColor(btn.dataset.val);
      const meta = getLiquidColorMeta(hex);
      showToast(`브로스 타이머 물 색상을 '${meta.label} (${meta.hex})'(으)로 변경했습니다.`);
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

      // Optimistically animate the spring switch thumb without destroying the DOM element
      const prevChecked = btn.getAttribute('aria-checked');
      const prevNext = btn.dataset.next;
      btn.setAttribute('aria-checked', nextVal ? 'true' : 'false');
      btn.dataset.next = nextVal ? '0' : '1';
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

        const rowEl = btn.closest('[data-alert-row]');
        const subEl = rowEl?.querySelector('.alert-row-sub');
        if (rowEl && subEl) {
          const devs = res.overview.push_devices || [];
          let targetObj = null;
          let baseText = '';
          if (kind === 'parent') {
            targetObj = (res.overview.parents || []).find((p) => p.actor_key === memberId);
            const mDevs = devs.filter((d) => d.role === 'parent' && d.actor_name === targetObj?.name);
            baseText = mDevs.length > 0 ? mDevs.map((d) => d.actor_label || '기기').join(', ') : '푸시 미연결';
          } else if (kind === 'tablet') {
            targetObj = (res.overview.tablets || []).find((t) => String(t.id) === String(memberId));
            const tDevs = devs.filter((d) => d.role === 'tablet' && String(d.tablet_id) === String(memberId));
            const ownerText = targetObj?.default_child_name ? `기본: ${targetObj.default_child_name}` : '공용';
            baseText =
              tDevs.length > 0
                ? `${ownerText} · ${tDevs.map((d) => d.actor_label || targetObj?.name).join(', ')}`
                : `${ownerText} · 미연결`;
          } else {
            targetObj = (res.overview.children || []).find((s) => String(s.child.id) === String(memberId))?.child;
            const cDevs = devs.filter((d) => d.role === 'child' && String(d.child_id) === String(memberId));
            baseText =
              cDevs.length > 0
                ? cDevs.map((d) => d.actor_label || `${targetObj?.name} 핸드폰`).join(', ')
                : '푸시 미연결';
          }
          if (targetObj) {
            subEl.innerHTML = buildAlertRowSubHtml({
              baseText,
              appOn: targetObj.app_notify_enabled !== false,
              haOn: targetObj.ha_notify_enabled !== false,
              haSoundOn: targetObj.ha_sound_enabled !== false,
            });
          } else {
            render();
          }
        } else {
          render();
        }
      } catch (err) {
        btn.setAttribute('aria-checked', prevChecked || 'false');
        btn.dataset.next = prevNext || '1';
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

    if (action === 'enable-push' || action === 'reconnect-push') {
      const forceResubscribe = action === 'reconnect-push';
      try {
        await subscribeWebPush('/api/parent/push/subscribe', {
          actor_label: detectDeviceLabel(ui.auth.actor),
          forceResubscribe,
        });
        await loadOverview();
        showToast(forceResubscribe ? '이 기기 알림 연결을 새로고침했습니다!' : '이 기기 알림이 활성화되었습니다!');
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
        const delivered = res.delivered_count != null ? res.delivered_count : res.count;
        const feedback = summarizePushTestFeedback(res, `${who} ${delivered}대로 테스트 알림을 보냈습니다${devList}`);
        if (res.pruned_count > 0) {
          await loadOverview();
        }
        showToast(feedback.message, feedback.isError);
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
      ui.animateSection = true;
      ui.appMode = 'timer';
      ui.timerTab = 'settings';
      saveNavPref('ktm_parent_app_mode', 'timer');
      saveNavPref('ktm_parent_timer_tab', 'settings');
      setSettingsSubTab('ha');
      render();
      return;
    }

    if (action === 'go-alert-settings') {
      ui.modal = null;
      ui.animateSection = true;
      ui.appMode = 'timer';
      ui.timerTab = 'settings';
      saveNavPref('ktm_parent_app_mode', 'timer');
      saveNavPref('ktm_parent_timer_tab', 'settings');
      setSettingsSubTab('alerts');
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

  const onSwMessage = (ev) => {
    if (ev.data?.type === 'KTM_OPEN_URL' && ev.data.url) {
      applyDeepLinkUrl(ev.data.url);
    }
  };
  navigator.serviceWorker?.addEventListener?.('message', onSwMessage);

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
    document.body.classList.remove('has-parent-dock');
    clearInterval(tickTimer);
    clearInterval(fallbackPollTimer);
    closeSse();
    unbindPraiseDrag();
    navigator.serviceWorker?.removeEventListener?.('message', onSwMessage);
    window.removeEventListener('beforeunload', closeSse);
    window.removeEventListener('pagehide', closeSse);
    window.removeEventListener('focus', onWake);
    window.removeEventListener('online', onOnline);
    document.removeEventListener('visibilitychange', onWake);
  };
}
