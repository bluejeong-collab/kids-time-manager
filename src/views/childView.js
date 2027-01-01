import {
  apiFetch,
  ensureServiceWorker,
  getCurrentPushStatus,
  subscribeWebPush,
  summarizePushTestFeedback,
  listenForPushDiag,
  sendLocalTestNotification,
  detectDeviceType,
  isIosDevice,
  isStandalonePwa,
} from '../utils/api.js';
import {
  formatClock,
  formatMinutesLabel,
  formatSecondsSummary,
  formatKstTime,
  formatKstDateTime,
  escapeHtml,
  OVERTIME_GRACE_SECONDS,
  computeOvertimeSeconds,
} from '../utils/format.js';
import { showToast } from '../components/toast.js';
import { renderVersionPill } from '../utils/version.js';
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
  renderBrothIdleOrderCard,
} from '../utils/brothTimer.js';
import { ICONS } from '../utils/icons.js';
import { createChildPraiseController } from './childPraiseView.js';

export function mountChildView(root, token) {
  root.className = 'app-shell child-shell';

  const readChildNav = (key, valid, fallback) => {
    try {
      const saved = localStorage.getItem(key);
      return valid.includes(saved) ? saved : fallback;
    } catch {
      return fallback;
    }
  };
  const saveChildNav = (key, val) => {
    try {
      localStorage.setItem(key, val);
    } catch {
      // ignore storage errors
    }
  };
  const MODE_KEY = `ktm_child_app_mode_${token}`;
  const TAB_KEY = `ktm_child_timer_tab_${token}`;
  const initialAppMode = readChildNav(MODE_KEY, ['timer', 'praise'], 'timer');
  const initialTimerTab = readChildNav(TAB_KEY, ['sessions', 'ledger'], 'sessions');

  const ui = {
    state: null,
    serverOffsetMs: 0,
    sseConnected: false,
    appMode: initialAppMode, // 'timer' | 'praise'
    prevModeIdx: initialAppMode === 'praise' ? 1 : 0,
    timerTab: initialTimerTab, // 'sessions' | 'ledger'
    prevTabIdx: initialTimerTab === 'ledger' ? 1 : 0,
    brothFolded: false,
    brothJustUnfolded: false,
    brothMenuOpen: false,
    pendingDeepLinkUrl: window.location.search ? `${window.location.pathname}${window.location.search}` : null,
    modal: null, // null | 'start' | 'end' | 'theme'
    startDraft: { category: 'media', planned_minutes: 30, planned_detail: '' },
    endDraft: { category: 'media', detail: '' },
    pushStatus: { supported: true, permission: 'default', subscribed: false },
    pushDiag: null,
    busy: false,
  };

  const praiseCtrl = createChildPraiseController({
    getApiBase: () => `/api/child/${encodeURIComponent(token)}`,
    getChildInfo: () => ui.state?.child || null,
    getRender: () => render,
    isTablet: false,
    sectionStorageKey: `ktm_child_praise_section_${token}`,
  });
  const unbindPraiseDrag = praiseCtrl.bindRoot(root);

  let eventSource = null;
  let tickTimer = null;
  let fallbackPollTimer = null;
  let lastAlertPhase = null;
  let lastWeeklyExhausted = null;
  let activePushDiagCleanup = null;

  function nowServerMs() {
    return Date.now() + ui.serverOffsetMs;
  }

  async function refreshPushStatus() {
    ui.pushStatus = await getCurrentPushStatus(ui.state?.push_endpoint_hashes || null);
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
    const section = params.get('section');
    const date = params.get('date');
    const focus = params.get('focus');
    if (!mode && !tab && !section && !focus) return;

    try {
      window.history.replaceState({}, '', window.location.pathname);
    } catch {
      // ignore history errors
    }

    if (!ui.state) {
      ui.pendingDeepLinkUrl = urlStr;
      return;
    }

    ui.modal = null;
    if (mode === 'praise' || tab === 'praise' || section) {
      ui.appMode = 'praise';
      saveChildNav(MODE_KEY, 'praise');
      await praiseCtrl.navigateTo({
        section: section || 'checklist',
        date,
        focus,
      });
      render();
      return;
    }

    ui.appMode = 'timer';
    ui.timerTab = tab === 'ledger' ? 'ledger' : 'sessions';
    saveChildNav(MODE_KEY, 'timer');
    saveChildNav(TAB_KEY, ui.timerTab);
    render();
  }

  async function loadState() {
    try {
      const data = await apiFetch(`/api/child/${encodeURIComponent(token)}/state`);
      ui.state = data;
      ui.serverOffsetMs = (data.server_now_ms || Date.now()) - Date.now();
      await refreshPushStatus();
      if (ui.pendingDeepLinkUrl) {
        const deepUrl = ui.pendingDeepLinkUrl;
        ui.pendingDeepLinkUrl = null;
        await applyDeepLinkUrl(deepUrl);
        return;
      }
      render();
    } catch (err) {
      root.innerHTML = `
        <div class="card" style="margin-top: 24px; text-align: center;">
          <h1 class="top-title" style="margin-bottom: 8px;">접속할 수 없습니다</h1>
          <p class="helper-text">${escapeHtml(err.message)}</p>
        </div>
      `;
    }
  }

  function connectSse() {
    if (eventSource) eventSource.close();
    eventSource = new EventSource(`/api/child/${encodeURIComponent(token)}/events`);
    eventSource.addEventListener('ready', () => {
      ui.sseConnected = true;
      updateConnectionDot();
    });
    eventSource.addEventListener('update', () => {
      loadState();
      if (ui.appMode === 'praise') praiseCtrl.loadAll(true);
    });
    eventSource.onerror = () => {
      ui.sseConnected = false;
      updateConnectionDot();
    };
  }

  function ensureSseConnected() {
    if (!eventSource || eventSource.readyState === EventSource.CLOSED || !ui.sseConnected) {
      connectSse();
    }
  }

  function updateConnectionDot() {
    const dot = root.querySelector('[data-conn-dot]');
    if (dot) {
      dot.className = `live-dot${ui.sseConnected ? '' : ' offline'}`;
    }
  }

  function computeLiveMetrics() {
    const st = ui.state;
    if (!st) return null;
    const now = nowServerMs();
    const s = st.active_session;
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

      if (isOvertime) {
        alertPhase = 'overtime';
      } else if (isGrace) {
        alertPhase = 'grace';
      } else if (remainingPlanned <= 300) {
        alertPhase = 'warn_5';
      } else if (remainingPlanned <= 600 && s.planned_minutes > 10) {
        alertPhase = 'warn_10';
      }
    }

    const totalAllowedSec = st.week.total_allowed_minutes * 60;
    const totalUsedSec = st.week.completed_used_seconds + activeElapsed;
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

  function updateBodyTheme(alertPhase) {
    const isOver = alertPhase === 'overtime';
    document.body.classList.toggle('is-overtime-screen', isOver);
    document.body.classList.toggle('is-caution-screen', alertPhase === 'warn_5' || alertPhase === 'grace');
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) {
      if (isOver) meta.setAttribute('content', '#991B1B');
      else applyColorMode(getColorModePreference());
    }
  }

  function tickLiveTimers() {
    const m = computeLiveMetrics();
    if (!m) return;

    // If phase transitioned across 10m / 5m / grace / overtime boundary or weekly budget exhausted mid-session, re-render structural UI cleanly
    const phaseChanged = lastAlertPhase !== null && lastAlertPhase !== m.alertPhase;
    const exhaustedChanged = lastWeeklyExhausted !== null && lastWeeklyExhausted !== m.weeklyExhausted;
    if (phaseChanged || exhaustedChanged) {
      lastAlertPhase = m.alertPhase;
      lastWeeklyExhausted = m.weeklyExhausted;
      updateBodyTheme(m.alertPhase);
      if (!ui.modal) {
        render();
        return;
      }
    }
    lastAlertPhase = m.alertPhase;
    lastWeeklyExhausted = m.weeklyExhausted;
    updateBodyTheme(m.alertPhase);

    if (isBrothStyleActive() && ui.state?.active_session && m.alertPhase !== 'overtime') {
      if (ui.brothFolded) {
        updateBrothLiveDom(root, {
          idPrefix: 'c-broth-mini',
          session: ui.state.active_session,
          metrics: m,
          isMini: true,
        });
      } else if (ui.appMode === 'timer') {
        updateBrothLiveDom(root, {
          idPrefix: 'c-broth',
          session: ui.state.active_session,
          metrics: m,
          isMini: false,
        });
      }
    }

    const setEl = (sel, text) => {
      const el = root.querySelector(sel);
      if (el) el.textContent = text;
    };

    setEl('[data-live="weekly-remaining"]', formatSecondsSummary(m.remainingWeeklySec));
    setEl('[data-live="weekly-exhausted-rem"]', formatSecondsSummary(m.remainingWeeklySec));
    setEl('[data-live="weekly-remaining-clock"]', formatClock(m.remainingWeeklySec));
    setEl('[data-live="weekly-used"]', formatSecondsSummary(m.totalUsedSec));
    setEl('[data-live="session-elapsed"]', formatClock(m.activeElapsed));
    setEl('[data-live="session-planned-left"]', formatClock(Math.max(0, m.remainingPlanned)));
    setEl('[data-live="session-grace-left"]', formatClock(m.graceRemainingSec));
    setEl('[data-live="session-overtime"]', `+${formatClock(m.overtimeSec)}`);
    setEl('[data-live="session-overtime-summary"]', formatSecondsSummary(m.overtimeSec));

    updateDotClockBoard(
      root.querySelector('[data-live-dot="weekly-remaining-clock"]'),
      formatClock(m.remainingWeeklySec)
    );
    updateDotClockBoard(
      root.querySelector('[data-live-dot="session-planned-left"]'),
      formatClock(Math.max(0, m.remainingPlanned))
    );
    updateDotClockBoard(
      root.querySelector('[data-live-dot="session-grace-left"]'),
      formatClock(m.graceRemainingSec)
    );

    const bar = root.querySelector('[data-live="progress-bar"]');
    if (bar && m.totalAllowedSec > 0) {
      const pct = Math.min(100, Math.max(0, (m.totalUsedSec / m.totalAllowedSec) * 100));
      bar.style.width = `${pct.toFixed(1)}%`;
    }

    const ring = root.querySelector('[data-live="ring-progress"]');
    const ringTxt = root.querySelector('[data-live="ring-pct"]');
    if (ring && m.totalAllowedSec > 0) {
      const remRatio = Math.min(1, Math.max(0, m.remainingWeeklySec / m.totalAllowedSec));
      const circ = 163.36;
      ring.style.strokeDashoffset = (circ * (1 - remRatio)).toFixed(2);
      if (ringTxt) ringTxt.textContent = `${Math.round(remRatio * 100)}%`;
    }
  }

  function renderPushNotice() {
    const { supported, permission, subscribed, keyMismatch, hasBrowserSub } = ui.pushStatus;
    if (subscribed) return '';

    if (isIosDevice() && !isStandalonePwa()) {
      return `
        <div class="banner banner-info">
          <div>
            <strong>홈 화면에 추가해 주세요</strong><br />
            사파리 공유 버튼(□↑) → <strong>홈 화면에 추가</strong> 후 실행해야 시간 경고 알림이 울립니다.
          </div>
        </div>
      `;
    }

    if (supported && permission !== 'denied') {
      const needsReconnect = Boolean(keyMismatch || hasBrowserSub);
      const titleText = keyMismatch
        ? '푸시 키 업데이트가 필요해요'
        : hasBrowserSub
          ? '이 기기 알림이 서버에 연결되어 있지 않아요'
          : '시간 알림이 꺼져 있어요';
      const descText = needsReconnect
        ? '아래 버튼을 눌러 알림 연결을 새로고침해 주세요.'
        : '10분·5분 전 및 초과 경고를 받으려면 켜주세요.';
      return `
        <div class="banner banner-info">
          <div><strong>${titleText}</strong><br />${descText}</div>
          <button class="btn btn-sm btn-primary" data-action="${needsReconnect ? 'reconnect-push' : 'enable-push'}">${needsReconnect ? '알림 재연결' : '알림 켜기'}</button>
        </div>
      `;
    }

    if (permission === 'denied') {
      return `
        <div class="banner banner-warn">
          <div>기기 설정 &gt; 알림에서 이 앱의 알림을 허용해 주세요.</div>
        </div>
      `;
    }

    return '';
  }

  function renderStartModal() {
    const st = ui.state;
    const maxMin = Math.max(1, Math.floor(st.week.remaining_seconds / 60));
    const presets = [15, 30, 45, 60, 90].filter((v) => v <= maxMin);
    if (ui.startDraft.planned_minutes > maxMin) {
      ui.startDraft.planned_minutes = Math.min(30, maxMin);
    }

    const plannedEndPreview = formatKstTime(nowServerMs() + ui.startDraft.planned_minutes * 60_000);

    return `
      <div class="modal-backdrop" data-action="close-modal-backdrop">
        <div class="modal-card" role="dialog" aria-modal="true" aria-labelledby="start-modal-title">
          <div class="modal-header">
            <h2 class="modal-title" id="start-modal-title">사용 시작 정보 입력</h2>
            <button class="btn btn-xs btn-ghost" data-action="close-modal">닫기</button>
          </div>

          <div class="form-group">
            <label class="form-label">무엇을 할 건가요?</label>
            <div class="choice-grid-2">
              <button type="button" class="choice-card ${ui.startDraft.category === 'media' ? 'selected-media' : ''}" data-action="pick-start-cat" data-val="media">
                ${ICONS.tv}<span>미디어</span>
              </button>
              <button type="button" class="choice-card ${ui.startDraft.category === 'game' ? 'selected-game' : ''}" data-action="pick-start-cat" data-val="game">
                ${ICONS.gamepad}<span>게임</span>
              </button>
            </div>
          </div>

          <div class="form-group">
            <label class="form-label">얼마나 사용할까요? (최대 ${formatMinutesLabel(maxMin)})</label>
            <div class="chip-row">
              ${presets
                .map(
                  (m) => `
                <button type="button" class="chip ${ui.startDraft.planned_minutes === m ? 'active' : ''}" data-action="pick-start-min" data-val="${m}">${m}분</button>
              `
                )
                .join('')}
            </div>
            <input
              type="number"
              class="input tabular"
              id="start-minutes-input"
              min="1"
              max="${maxMin}"
              value="${ui.startDraft.planned_minutes}"
              inputmode="numeric"
            />
            <div class="helper-text">지금 시작하면 <strong data-planned-end-preview>${plannedEndPreview}</strong>에 종료 알림이 울려요.</div>
          </div>

          <div class="form-group">
            <label class="form-label" for="start-detail-input">자세한 내용</label>
            <input
              type="text"
              class="input"
              id="start-detail-input"
              placeholder="예: 유튜브 과학 영상, 브롤스타즈"
              value="${escapeHtml(ui.startDraft.planned_detail)}"
              maxlength="100"
            />
          </div>

          <button type="button" class="btn btn-lg btn-primary" id="submit-start-btn" data-action="submit-start" ${ui.busy ? 'disabled' : ''}>
            ${ICONS.play}<span>${ui.busy ? '시작하는 중...' : '사용 시작하기'}</span>
          </button>
        </div>
      </div>
    `;
  }

  function renderEndModal() {
    const m = computeLiveMetrics();
    const s = ui.state.active_session;
    if (!s || !m) return '';
    const isOver = m.overtimeSec > 0;

    return `
      <div class="modal-backdrop" data-action="close-modal-backdrop">
        <div class="modal-card" role="dialog" aria-modal="true" aria-labelledby="end-modal-title">
          <div class="modal-header">
            <h2 class="modal-title" id="end-modal-title">사용 종료 확인</h2>
            <button class="btn btn-xs btn-ghost" data-action="close-modal">닫기</button>
          </div>

          <div class="stat-box" style="margin-bottom: 14px; text-align: left; padding: 12px;">
            <div class="flex-between">
              <span class="helper-text" style="margin:0;">이번 사용 시간</span>
              <strong class="tabular" style="font-size:16px;">${formatSecondsSummary(m.activeElapsed)}</strong>
            </div>
            ${
              isOver
                ? `<div class="flex-between" style="margin-top:4px; color: var(--danger);">
                     <span>예정(${s.planned_minutes}분) 초과</span>
                     <strong class="tabular">+${formatSecondsSummary(m.overtimeSec)}</strong>
                   </div>`
                : m.isGrace
                  ? `<div class="flex-between" style="margin-top:4px; color: var(--warn);">
                       <span>종료 후 1분 이내 종료</span>
                       <strong class="tabular">정상 종료 처리</strong>
                     </div>`
                  : ''
            }
          </div>

          <div class="form-group">
            <label class="form-label">항목 확인 (필요 시 수정 가능)</label>
            <div class="choice-grid-2">
              <button type="button" class="choice-card ${ui.endDraft.category === 'media' ? 'selected-media' : ''}" data-action="pick-end-cat" data-val="media">
                ${ICONS.tv}<span>미디어</span>
              </button>
              <button type="button" class="choice-card ${ui.endDraft.category === 'game' ? 'selected-game' : ''}" data-action="pick-end-cat" data-val="game">
                ${ICONS.gamepad}<span>게임</span>
              </button>
            </div>
          </div>

          <div class="form-group">
            <label class="form-label" for="end-detail-input">자세한 내용 (시작 시 내용 미리 입력됨)</label>
            <textarea
              class="textarea"
              id="end-detail-input"
              maxlength="200"
              placeholder="무엇을 했는지 확인하거나 수정해 주세요"
            >${escapeHtml(ui.endDraft.detail)}</textarea>
          </div>

          <button type="button" class="btn btn-lg ${isOver ? 'btn-danger' : 'btn-primary'}" id="submit-end-btn" data-action="submit-end" ${ui.busy ? 'disabled' : ''}>
            ${ICONS.stop}<span>${ui.busy ? '저장 중...' : '사용 종료 확정'}</span>
          </button>
        </div>
      </div>
    `;
  }

  function renderThemeModal() {
    const curStyle = getDesignStylePreference();
    const curMode = getColorModePreference();
    const curAccent = getButtonThemePreference();

    return `
      <div class="modal-backdrop" data-action="close-modal-backdrop">
        <div class="modal-card" role="dialog" aria-modal="true" aria-labelledby="theme-modal-title">
          <div class="modal-header">
            <h2 class="modal-title" id="theme-modal-title" style="display:flex; align-items:center; gap:8px;">
              ${ICONS.palette}<span>내 화면 테마 꾸미기</span>
            </h2>
            <button type="button" class="btn btn-xs btn-ghost" data-action="close-modal">닫기</button>
          </div>
          <p class="helper-text" style="margin-top:0; margin-bottom:14px;">
            이 기기에만 저장되며 다른 가족 기기 화면에는 영향을 주지 않아요.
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
              <button type="button" class="choice-card ${curMode === 'system' ? 'selected-primary' : ''}" data-action="set-color-mode" data-val="system">
                자동
              </button>
              <button type="button" class="choice-card ${curMode === 'light' ? 'selected-primary' : ''}" data-action="set-color-mode" data-val="light">
                ${ICONS.sun}<span>라이트</span>
              </button>
              <button type="button" class="choice-card ${curMode === 'dark' ? 'selected-primary' : ''}" data-action="set-color-mode" data-val="dark">
                ${ICONS.moon}<span>다크</span>
              </button>
            </div>
          </div>

          <div>
            <label class="form-label">버튼 · 포인트 색상</label>
            ${renderAccentColorPicker(curAccent)}
          </div>

          <div style="margin-top:16px; padding-top:14px; border-top:1px solid var(--border);">
            <div class="flex-between" style="gap:8px; flex-wrap:wrap;">
              <div>
                <div style="font-size:13px; font-weight:700;">이 기기 웹 푸시 연결</div>
                <div class="helper-text" style="margin:2px 0 0;">
                  권한: ${escapeHtml(ui.pushStatus.permission || 'unknown')} · 실행: ${isStandalonePwa() ? 'PWA 앱' : '브라우저'} · 구독: ${ui.pushStatus.hasBrowserSub ? '있음' : '없음'} · 서버: ${ui.pushStatus.registeredOnServer ? '연결됨' : '미연결'}
                </div>
              </div>
              <div style="display:flex; gap:6px; flex-wrap:wrap;">
                ${
                  ui.pushStatus.supported
                    ? `<button type="button" class="btn btn-xs btn-outline" data-action="local-test-push">직접 알림</button>`
                    : ''
                }
                ${
                  ui.pushStatus.supported
                    ? `<button type="button" class="btn btn-xs btn-outline" data-action="reconnect-push">알림 재연결</button>`
                    : ''
                }
                ${
                  ui.pushStatus.subscribed
                    ? `<button type="button" class="btn btn-xs btn-primary" data-action="test-push">푸시 테스트</button>`
                    : ''
                }
              </div>
            </div>
            ${
              ui.pushDiag
                ? `<div class="helper-text push-diag-row" style="margin-top:8px; padding:8px 10px; border-radius:10px; background:rgba(148,163,184,0.12); color:${
                    ui.pushDiag.type === 'error'
                      ? 'var(--danger)'
                      : ui.pushDiag.type === 'ok'
                        ? 'var(--ok, #16a34a)'
                        : ui.pushDiag.type === 'warn'
                          ? 'var(--warn-ink, #b45309)'
                          : 'var(--ink-secondary)'
                  }; line-height:1.45;">${
                    ui.pushDiag.type === 'ok'
                      ? ICONS.check
                      : ui.pushDiag.type === 'error'
                        ? ICONS.xMark
                        : ui.pushDiag.type === 'warn'
                          ? ICONS.alert
                          : ICONS.clock
                  }<span>${escapeHtml(ui.pushDiag.text)}</span></div>`
                : ''
            }
          </div>
        </div>
      </div>
    `;
  }

  function render() {
    const st = ui.state;
    if (!st) return;

    const m = computeLiveMetrics();
    lastAlertPhase = m.alertPhase;
    lastWeeklyExhausted = m.weeklyExhausted;
    updateBodyTheme(m.alertPhase);

    const { child, week, availability, active_session: s, holidays, adjustments, sessions } = st;
    if (!s) ui.brothFolded = false;
    const brothOn = isBrothStyleActive();
    const isOvertime = m.alertPhase === 'overtime';
    const isGrace = m.alertPhase === 'grace';
    const isCaution5 = m.alertPhase === 'warn_5';
    const isCaution10 = m.alertPhase === 'warn_10';

    const pct = m.totalAllowedSec > 0 ? Math.min(100, Math.max(0, (m.totalUsedSec / m.totalAllowedSec) * 100)) : 100;
    const barClass = m.remainingWeeklySec <= 0 || isOvertime ? 'danger' : pct >= 80 ? 'warn' : '';

    const manualOnlyMin =
      week.manual_only_minutes !== undefined ? week.manual_only_minutes : week.manual_adjustment_minutes;
    const praiseAdjMin = Number(week.praise_adjustment_minutes || 0);
    const breakdownParts = [`기본 ${formatMinutesLabel(week.base_minutes)}`];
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

    let activeBlockHtml = '';
    if (s) {
      const catBadge =
        s.category === 'game'
          ? `<span class="badge badge-game">${ICONS.gamepad}<span>게임</span></span>`
          : `<span class="badge badge-media">${ICONS.tv}<span>미디어</span></span>`;
      const deviceBadge = s.started_device_label
        ? `<span class="badge badge-neutral">${ICONS.tablet}<span>${escapeHtml(s.started_device_label)}에서 시작</span></span>`
        : '';

      if (isOvertime) {
        activeBlockHtml = `
          <div class="overtime-hero-box" id="overtime-alert-screen">
            <div class="overtime-hero-title" style="display:flex; align-items:center; justify-content:center; gap:6px;">
              ${ICONS.alert}<span>예정 시간 초과 경고!</span>
            </div>
            <div style="display:flex; align-items:center; justify-content:center; gap:6px; flex-wrap:wrap;">
              ${catBadge}
              <span style="font-size:13px; opacity:0.92;">예정 ${s.planned_minutes}분 종료 (${formatKstTime(s.planned_end_at)})</span>
              ${s.started_device_label ? `<span class="badge" style="background:rgba(255,255,255,0.2); color:#fff;">${escapeHtml(s.started_device_label)}</span>` : ''}
            </div>
            <div class="overtime-big-clock tabular" data-live="session-overtime">+${formatClock(m.overtimeSec)}</div>
            <div class="overtime-subinfo">
              초과 중 · 총 사용 <strong class="tabular" data-live="session-elapsed">${formatClock(m.activeElapsed)}</strong><br />
              주간 남은 시간: <strong class="tabular" data-live="weekly-remaining">${formatSecondsSummary(m.remainingWeeklySec)}</strong>
            </div>
            <div style="margin-top: 14px;">
              <button type="button" class="btn btn-lg" style="background:#ffffff; color:#991B1B;" id="open-end-modal-btn" data-action="open-end-modal">
                ${ICONS.stop}<span>지금 사용 종료하기</span>
              </button>
            </div>
          </div>
        `;
      } else {
        const weeklyExhaustedBanner = m.weeklyExhausted
          ? `<div class="banner banner-danger" style="margin-bottom:10px;"><div><strong style="display:inline-flex; align-items:center; gap:5px;">${ICONS.alert}<span>이번 주 남은 시간이 모두 소진되었어요!</span></strong> (주간 잔여 <strong class="tabular" data-live="weekly-exhausted-rem">${formatSecondsSummary(m.remainingWeeklySec)}</strong>) 지금 마무리해 주세요.</div></div>`
          : '';
        const phaseBanner = isGrace
          ? `<div class="banner banner-warn" style="margin-bottom:10px;"><strong style="display:inline-flex; align-items:center; gap:5px;">${ICONS.clock}<span>종료 시간!</span></strong> 예정 시간 종료 후 1분 이내에 종료하면 <strong>정상 종료</strong>로 처리돼요.</div>`
          : isCaution5
            ? `<div class="banner banner-warn" style="margin-bottom:10px;"><strong style="display:inline-flex; align-items:center; gap:5px;">${ICONS.clock}<span>5분 전!</span></strong> 곧 끝날 시간이에요. 마무리해 주세요.</div>`
            : isCaution10
              ? `<div class="banner banner-info" style="margin-bottom:10px;"><strong style="display:inline-flex; align-items:center; gap:5px;">${ICONS.bell}<span>10분 전</span></strong> 예정 종료 10분 전입니다.</div>`
              : '';
        const noticeBanner = `${weeklyExhaustedBanner}${phaseBanner}`;

        if (brothOn) {
          activeBlockHtml = ui.brothFolded
            ? noticeBanner
            : `${noticeBanner}${renderBrothActiveVessel({
                idPrefix: 'c-broth',
                childName: child.name,
                session: s,
                metrics: m,
                justUnfolded: ui.brothJustUnfolded,
                isParent: false,
              })}`;
        } else {
          activeBlockHtml = `
            <div class="card" style="margin-bottom: 12px;">
              ${noticeBanner}
              <div class="flex-between" style="flex-wrap:wrap; gap:6px;">
                <div style="display:flex; align-items:center; gap:6px; flex-wrap:wrap;">
                  ${catBadge}
                  <strong style="font-size:14.5px;">${escapeHtml(s.planned_detail)}</strong>
                  ${deviceBadge}
                </div>
                ${
                  m.weeklyExhausted
                    ? '<span class="badge badge-danger">주간 시간 소진</span>'
                    : isGrace
                      ? '<span class="badge badge-warn">종료 대기</span>'
                      : '<span class="badge badge-ok">사용 중</span>'
                }
              </div>
              <div class="running-panel ${isCaution5 || isGrace || m.weeklyExhausted ? 'is-caution' : ''}">
                <div class="flex-between">
                  <span class="helper-text" style="margin:0;">종료 예정 ${formatKstTime(s.planned_end_at)} (목표 ${s.planned_minutes}분)</span>
                  <span class="helper-text" style="margin:0;">경과 <strong class="tabular" data-live="session-elapsed">${formatClock(m.activeElapsed)}</strong></span>
                </div>
                <div class="running-clock-row">
                  <span style="font-size:13px; color:var(--ink-secondary); font-weight:650;">${isGrace ? '정상 종료 유예' : '남은 예정 시간'}</span>
                  ${
                    isGrace
                      ? `<span class="dot-clock-pair">
                           <span class="running-clock-big tabular dot-clock-text" data-live="session-grace-left">${formatClock(m.graceRemainingSec)}</span>
                           ${renderDotClockMarkup(formatClock(m.graceRemainingSec), {
                             size: 'md',
                             liveAttr: 'data-live-dot="session-grace-left"',
                           })}
                         </span>`
                      : `<span class="dot-clock-pair">
                           <span class="running-clock-big tabular dot-clock-text" data-live="session-planned-left">${formatClock(Math.max(0, m.remainingPlanned))}</span>
                           ${renderDotClockMarkup(formatClock(Math.max(0, m.remainingPlanned)), {
                             size: 'md',
                             liveAttr: 'data-live-dot="session-planned-left"',
                           })}
                         </span>`
                  }
                </div>
              </div>
              <div style="margin-top: 12px;">
                <button type="button" class="btn btn-lg btn-danger" id="open-end-modal-btn" data-action="open-end-modal">
                  ${ICONS.stop}<span>사용 종료하기</span>
                </button>
              </div>
            </div>
          `;
        }
      }
    }

    const sessionsHtml =
      sessions.length === 0
        ? '<div class="empty-state">이번 주 사용 기록이 아직 없어요.</div>'
        : `<div class="list-stack">
            ${sessions
              .map((item) => {
                const cat = item.final_category || item.category;
                const detail = item.final_detail || item.planned_detail || '-';
                const catBadge =
                  cat === 'game'
                    ? `<span class="badge badge-game">${ICONS.gamepad}<span>게임</span></span>`
                    : `<span class="badge badge-media">${ICONS.tv}<span>미디어</span></span>`;
                const isRun = item.status === 'running';
                const overtime = !isRun ? computeOvertimeSeconds(item.duration_seconds, item.planned_minutes) : 0;
                const devInfo = item.started_device_label
                  ? ` · ${escapeHtml(item.started_device_label)}${item.ended_device_label && item.ended_device_label !== item.started_device_label && item.ended_by === 'child' ? `→${escapeHtml(item.ended_device_label)}` : ''}`
                  : '';
                return `
                  <div class="list-item">
                    <div class="list-item-main">
                      <div class="list-item-title">
                        ${catBadge}
                        <span>${escapeHtml(detail)}</span>
                      </div>
                      <div class="list-item-meta">
                        ${formatKstDateTime(item.started_at)} ~ ${item.ended_at ? formatKstTime(item.ended_at) : '진행 중'}
                        · 예정 ${item.planned_minutes}분${devInfo}
                        ${item.ended_by && item.ended_by !== 'child' ? ` · ${escapeHtml(item.ended_by)} 종료` : ''}
                      </div>
                    </div>
                    <div class="list-item-right">
                      <strong class="tabular">${isRun ? '사용 중' : formatSecondsSummary(item.duration_seconds)}</strong>
                      ${overtime > 0 ? `<span class="badge badge-danger">+${formatSecondsSummary(overtime)} 초과</span>` : ''}
                    </div>
                  </div>
                `;
              })
              .join('')}
          </div>`;

    const ledgerItems = [
      ...holidays.map((h) => ({
        ts: h.created_at,
        kind: 'holiday',
        icon: ICONS.calendarPlus,
        title: `${h.holiday_date} ${h.title}`,
        delta: h.bonus_minutes,
        by: h.created_by,
        desc: '공휴일 · 쉬는 날 추가 시간',
      })),
      ...adjustments.map((a) => ({
        ts: a.created_at,
        kind: a.kind,
        icon: a.kind === 'carryover' ? ICONS.calendar : a.kind === 'praise' ? ICONS.star : ICONS.sliders,
        title:
          a.kind === 'carryover'
            ? '지난주 이월 반영'
            : a.kind === 'praise'
              ? a.delta_minutes > 0
                ? '칭찬 보상 시간 반영'
                : '벌칙 시간 차감 반영'
              : a.delta_minutes > 0
                ? '시간 추가'
                : '시간 차감',
        delta: a.delta_minutes,
        by: a.created_by,
        desc: a.reason,
      })),
    ].sort((a, b) => b.ts - a.ts);

    const ledgerHtml =
      ledgerItems.length === 0
        ? '<div class="empty-state">이번 주 공휴일 추가나 시간 가감 내역이 없어요.</div>'
        : `<div class="list-stack">
            ${ledgerItems
              .map((row) => {
                const sign = row.delta > 0 ? `+${row.delta}분` : `${row.delta}분`;
                const badgeCls = row.delta > 0 ? 'badge-ok' : 'badge-danger';
                return `
                  <div class="list-item">
                    <div class="list-item-main">
                      <div class="list-item-title">${row.icon}<span>${escapeHtml(row.title)}</span></div>
                      <div class="list-item-desc">${escapeHtml(row.desc)}</div>
                      <div class="list-item-meta">${formatKstDateTime(row.ts)} · ${escapeHtml(row.by)}</div>
                    </div>
                    <div class="list-item-right">
                      <span class="badge ${badgeCls} tabular">${sign}</span>
                    </div>
                  </div>
                `;
              })
              .join('')}
          </div>`;

    const remRatio = m.totalAllowedSec > 0 ? Math.min(1, Math.max(0, m.remainingWeeklySec / m.totalAllowedSec)) : 0;
    const remPct = Math.round(remRatio * 100);
    const ringCirc = 163.36;
    const ringOffset = (ringCirc * (1 - remRatio)).toFixed(2);
    const ringStroke = isOvertime || m.remainingWeeklySec <= 0 ? 'var(--danger)' : barClass === 'warn' ? '#f59e0b' : 'var(--accent)';
    const orbClass = child.avatar_color === '#0D9488' ? 'teal' : 'blue';
    const modeIdx = ui.appMode === 'praise' ? 1 : 0;
    const nextTabIdx = ui.timerTab === 'ledger' ? 1 : 0;
    const isDark = getResolvedColorScheme() === 'dark';
    const maxStartMin = Math.max(1, Math.floor(week.remaining_seconds / 60));

    const headerMiniPillHtml =
      brothOn && s && ui.brothFolded && !isOvertime
        ? renderBrothHeaderMiniPill({
            idPrefix: 'c-broth-mini',
            shortName: '',
            session: s,
            metrics: m,
            brothKey: 'child',
          })
        : '';

    root.innerHTML = `
      <header class="top-bar">
        <div class="top-bar-left">
          <img src="/icons/child-180.png?v=26" alt="아이콘" class="brand-mark" />
          <div>
            <h1 class="top-title title-with-version"><span>${escapeHtml(child.name)} 약속 수첩</span>${renderVersionPill()}</h1>
            <div class="top-subtitle">
              <span class="live-dot${ui.sseConnected ? '' : ' offline'}" data-conn-dot></span>
              <span>${escapeHtml(
                ui.appMode === 'praise'
                  ? praiseCtrl.state.data?.praise_week_label || week.praise_week_label || week.week_label
                  : week.week_label
              )}</span>
              ${availability.is_holiday_today ? `<span class="badge badge-ok">오늘 쉬는 날${availability.today_holiday_title ? ` · ${escapeHtml(availability.today_holiday_title)}` : ''}</span>` : ''}
            </div>
          </div>
        </div>
        <div class="top-actions">
          ${headerMiniPillHtml}
          <button type="button" class="icon-btn-theme" data-action="open-theme-modal" aria-label="테마 · 알림 설정" title="테마 · 글꼴 · 알림 테스트">
            ${ICONS.palette}
          </button>
          <button type="button" class="icon-btn-theme" data-action="toggle-theme" aria-label="화면 테마 전환" title="${isDark ? '라이트 모드로' : '다크 모드로'}">
            ${isDark ? ICONS.sun : ICONS.moon}
          </button>
          ${
            !ui.pushStatus.subscribed
              ? `<button class="btn btn-xs btn-ghost btn-ghost-light" data-action="enable-push">알림 켜기</button>`
              : ''
          }
        </div>
      </header>

      ${renderPushNotice()}

      <div class="mode-switcher" role="tablist" aria-label="자녀 앱 모드 전환">
        <div class="mode-slider" style="transform: translateX(${modeIdx * 100}%);"></div>
        <button type="button" role="tab" aria-selected="${ui.appMode === 'timer' ? 'true' : 'false'}" class="mode-btn ${ui.appMode === 'timer' ? 'is-active' : ''}" data-action="switch-app-mode" data-mode="timer">
          ${ICONS.clock}<span>시간 관리</span>
        </button>
        <button type="button" role="tab" aria-selected="${ui.appMode === 'praise' ? 'true' : 'false'}" class="mode-btn ${ui.appMode === 'praise' ? 'is-active' : ''}" data-action="switch-app-mode" data-mode="praise">
          ${ICONS.star}<span>칭찬 · 용돈</span>
        </button>
      </div>

      ${
        ui.appMode === 'praise'
          ? `
            ${isOvertime ? activeBlockHtml : ''}
            <section class="rb-panel-enter">
              ${praiseCtrl.renderPanel()}
            </section>
          `
          : `
            ${activeBlockHtml}

            <section class="card card-hero" aria-label="주간 시간 요약">
              <div class="aurora-orb ${orbClass}"></div>
              <div class="hero-remaining">
                <div class="hero-top-flex hero-display-well">
                  <div style="min-width:0;">
                    <div class="hero-label">이번 주 남은 사용 시간</div>
                    <div class="hero-time tabular ${m.remainingWeeklySec <= 0 ? 'is-negative' : ''}" data-live="weekly-remaining">
                      ${formatSecondsSummary(m.remainingWeeklySec)}
                    </div>
                    <div class="dot-clock-pair" style="margin-top:4px;">
                      <div class="helper-text tabular dot-clock-text" data-live="weekly-remaining-clock" style="margin:0;">
                        ${formatClock(m.remainingWeeklySec)}
                      </div>
                      ${renderDotClockMarkup(formatClock(m.remainingWeeklySec), {
                        size: 'lg',
                        liveAttr: 'data-live-dot="weekly-remaining-clock"',
                      })}
                    </div>
                  </div>
                  <svg class="ring-gauge lg" viewBox="0 0 64 64" aria-hidden="true">
                    <circle class="ring-track" cx="32" cy="32" r="26" />
                    <circle
                      class="ring-fill"
                      data-live="ring-progress"
                      cx="32" cy="32" r="26"
                      stroke="${ringStroke}"
                      stroke-dasharray="${ringCirc}"
                      stroke-dashoffset="${ringOffset}"
                      transform="rotate(-90 32 32)"
                    />
                    <text class="ring-pct-text tabular" data-live="ring-pct" x="32" y="36" text-anchor="middle">${remPct}%</text>
                  </svg>
                </div>
                <div class="progress-track">
                  <div class="progress-fill ${barClass}" data-live="progress-bar" style="width:${pct.toFixed(1)}%"></div>
                </div>
                <div class="stats-row">
                  <div class="stat-box">
                    <div class="stat-box-label">총 가능 시간</div>
                    <div class="stat-box-val tabular">${formatMinutesLabel(week.total_allowed_minutes)}</div>
                  </div>
                  <div class="stat-box">
                    <div class="stat-box-label">사용한 시간</div>
                    <div class="stat-box-val tabular" data-live="weekly-used">${formatSecondsSummary(m.totalUsedSec)}</div>
                  </div>
                  <div class="stat-box">
                    <div class="stat-box-label">상태</div>
                    <div class="stat-box-val">${s ? (isOvertime ? '초과 중' : '사용 중') : availability.can_start ? '사용 가능' : '잠금'}</div>
                  </div>
                </div>
                <div class="breakdown-line">
                  ${breakdownParts.map((p) => `<span>${escapeHtml(p)}</span>`).join('<span>·</span>')}
                </div>
              </div>

              ${
                !s
                  ? availability.can_start
                    ? brothOn
                      ? renderBrothIdleOrderCard({ maxMin: maxStartMin, menuOpen: ui.brothMenuOpen })
                      : `<button type="button" class="btn btn-lg btn-primary btn-cta-hero" id="open-start-modal-btn" data-action="open-start-modal" style="margin-top:8px;">
                           ${ICONS.play}<span>미디어 · 게임 사용 시작</span>
                         </button>`
                    : `<div class="banner banner-warn" style="margin-top:8px; margin-bottom:0; justify-content:center; text-align:center;">
                         ${escapeHtml(availability.block_reason)}
                       </div>`
                  : ''
              }
            </section>

            <div class="tabs" role="tablist" style="--tab-count: 2;">
              <div class="nav-slider" style="transform: translateX(${nextTabIdx * 100}%);"></div>
              <button type="button" class="tab-btn ${ui.timerTab === 'sessions' ? 'active' : ''}" data-action="switch-tab" data-tab="sessions">
                사용 기록 (${sessions.length})
              </button>
              <button type="button" class="tab-btn ${ui.timerTab === 'ledger' ? 'active' : ''}" data-action="switch-tab" data-tab="ledger">
                추가·가감 (${ledgerItems.length})
              </button>
            </div>

            <section>
              ${ui.timerTab === 'ledger' ? ledgerHtml : sessionsHtml}
            </section>
          `
      }

      ${ui.modal === 'start' ? renderStartModal() : ''}
      ${ui.modal === 'end' ? renderEndModal() : ''}
      ${ui.modal === 'theme' ? renderThemeModal() : ''}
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

    const slider = root.querySelector('.nav-slider');
    if (slider && ui.prevTabIdx !== nextTabIdx) {
      slider.style.transition = 'none';
      slider.style.transform = `translateX(${ui.prevTabIdx * 100}%)`;
      void slider.offsetWidth;
      slider.style.transition = '';
      slider.style.transform = `translateX(${nextTabIdx * 100}%)`;
    }
    if (ui.appMode === 'timer') {
      ui.prevTabIdx = nextTabIdx;
    }
    ui.brothJustUnfolded = false;
  }

  async function handleApplyGoogleFont() {
    const inp = root.querySelector('[data-google-font-input]');
    const raw = inp ? inp.value : '';
    const res = await applyGoogleFontPreference(raw);
    if (!res.ok) {
      showToast(res.error, true);
      return;
    }
    showToast(`구글 폰트 '${res.family}'을(를) 적용했습니다.`);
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
    if (e.target.id === 'start-minutes-input') {
      const maxMin = Math.max(1, Math.floor((ui.state?.week.remaining_seconds || 60) / 60));
      const val = Number(e.target.value);
      if (Number.isFinite(val)) {
        ui.startDraft.planned_minutes = Math.max(1, Math.min(maxMin, Math.floor(val)));
      }
      const preview = root.querySelector('[data-planned-end-preview]');
      if (preview && ui.startDraft.planned_minutes >= 1) {
        preview.textContent = formatKstTime(nowServerMs() + ui.startDraft.planned_minutes * 60_000);
      }
      root.querySelectorAll('[data-action="pick-start-min"]').forEach((chip) => {
        chip.classList.toggle('active', Number(chip.dataset.val) === ui.startDraft.planned_minutes);
      });
    } else if (e.target.id === 'start-detail-input') {
      ui.startDraft.planned_detail = e.target.value;
    } else if (e.target.id === 'end-detail-input') {
      ui.endDraft.detail = e.target.value;
    } else if (e.target.matches('[data-accent-input]')) {
      const applied = applyButtonTheme(e.target.value);
      updateAccentPickerDom(root, applied);
    } else if (e.target.matches('[data-liquid-input]')) {
      const hex = applyLiquidColor(e.target.value);
      updateBrothLiquidPickerDom(root, hex);
    }
  });

  root.addEventListener('change', (e) => {
    if (praiseCtrl.handleInput(e)) return;
    if (e.target.matches('[data-accent-input]')) {
      const applied = applyButtonTheme(e.target.value);
      const meta = getAccentDisplayMeta(applied);
      showToast(`'${meta.label} (${meta.hex})' 색상으로 변경했습니다.`);
      render();
    } else if (e.target.matches('[data-liquid-input]')) {
      const hex = applyLiquidColor(e.target.value);
      const meta = getLiquidColorMeta(hex);
      showToast(`브로스 타이머 물 색상을 '${meta.label} (${meta.hex})'(으)로 변경했습니다.`);
      render();
    }
  });

  root.addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-action]');
    if (!btn) return;
    const action = btn.dataset.action || '';
    if (action.startsWith('cp-') && (await praiseCtrl.handleClick(btn, e))) return;

    if (action === 'open-theme-modal') {
      ui.modal = 'theme';
      render();
      return;
    }
    if (action === 'set-design-style') {
      const st = applyDesignStyle(btn.dataset.val);
      const stObj = DESIGN_STYLES.find((s) => s.id === st);
      showToast(`${stObj?.label || st} 스타일로 변경했습니다.`);
      render();
      return;
    }
    if (action === 'set-color-mode') {
      const mode = btn.dataset.val;
      applyColorMode(mode);
      showToast(mode === 'dark' ? '다크 모드로 설정했습니다.' : mode === 'light' ? '라이트 모드로 설정했습니다.' : '기기 자동 밝기로 설정했습니다.');
      render();
      return;
    }
    if (action === 'set-button-theme') {
      const applied = applyButtonTheme(btn.dataset.val);
      const meta = getAccentDisplayMeta(applied);
      showToast(`'${meta.label} (${meta.hex})' 색상으로 변경했습니다.`);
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
    if (action === 'toggle-theme') {
      const next = toggleQuickDarkLight();
      showToast(next === 'dark' ? '다크 모드로 전환했습니다.' : '라이트 모드로 전환했습니다.');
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
    if (action === 'switch-app-mode') {
      const nextMode = btn.dataset.mode === 'praise' ? 'praise' : 'timer';
      if (ui.appMode !== nextMode) {
        ui.appMode = nextMode;
        saveChildNav(MODE_KEY, nextMode);
        render();
      }
      return;
    }
    if (action === 'switch-tab') {
      ui.appMode = 'timer';
      ui.timerTab = btn.dataset.tab === 'ledger' ? 'ledger' : 'sessions';
      saveChildNav(MODE_KEY, 'timer');
      saveChildNav(TAB_KEY, ui.timerTab);
      render();
      return;
    }
    if (action === 'broth-fold') {
      const vessel = root.querySelector('#c-broth-vessel');
      if (vessel) {
        vessel.classList.add('is-folding-out');
        setTimeout(() => {
          ui.brothFolded = true;
          render();
        }, 220);
      } else {
        ui.brothFolded = true;
        render();
      }
      return;
    }
    if (action === 'broth-unfold') {
      ui.brothFolded = false;
      ui.brothJustUnfolded = true;
      ui.appMode = 'timer';
      saveChildNav(MODE_KEY, 'timer');
      render();
      return;
    }
    if (action === 'broth-toggle-menu') {
      ui.brothMenuOpen = !ui.brothMenuOpen;
      render();
      return;
    }
    if (action === 'broth-quick-start') {
      if (ui.busy) return;
      const minVal = Number(btn.dataset.min || 30);
      const catVal = btn.dataset.cat === 'game' ? 'game' : 'media';
      const detailVal = String(btn.dataset.title || `${minVal}분 코스`).trim();
      ui.busy = true;
      render();
      try {
        const res = await apiFetch(`/api/child/${encodeURIComponent(token)}/sessions/start`, {
          method: 'POST',
          body: {
            category: catVal,
            planned_minutes: minVal,
            planned_detail: detailVal,
            device_label: detectDeviceType(),
          },
        });
        ui.state = { ...ui.state, ...res.state };
        ui.serverOffsetMs = (res.state.server_now_ms || Date.now()) - Date.now();
        ui.brothMenuOpen = false;
        ui.brothFolded = false;
        showToast('브로스 타이머를 시작했습니다!');
      } catch (err) {
        showToast(err.message, true);
      } finally {
        ui.busy = false;
        render();
      }
      return;
    }
    if (action === 'open-start-modal') {
      const maxMin = Math.max(1, Math.floor((ui.state?.week.remaining_seconds || 60) / 60));
      ui.startDraft = {
        category: 'media',
        planned_minutes: Math.min(30, maxMin),
        planned_detail: '',
      };
      ui.modal = 'start';
      render();
      return;
    }
    if (action === 'pick-start-cat') {
      ui.startDraft.category = btn.dataset.val;
      render();
      return;
    }
    if (action === 'pick-start-min') {
      ui.startDraft.planned_minutes = Number(btn.dataset.val);
      render();
      return;
    }
    if (action === 'open-end-modal') {
      const s = ui.state?.active_session;
      if (!s) return;
      ui.endDraft = {
        category: s.category,
        detail: s.planned_detail || '',
      };
      ui.modal = 'end';
      render();
      return;
    }
    if (action === 'pick-end-cat') {
      ui.endDraft.category = btn.dataset.val;
      render();
      return;
    }
    if (action === 'submit-start') {
      if (ui.busy) return;
      const maxMin = Math.max(1, Math.floor((ui.state?.week.remaining_seconds || 60) / 60));
      const minVal = Number(root.querySelector('#start-minutes-input')?.value || ui.startDraft.planned_minutes);
      const detailVal = String(root.querySelector('#start-detail-input')?.value || ui.startDraft.planned_detail).trim();

      if (!Number.isInteger(minVal) || minVal < 1 || minVal > maxMin) {
        showToast(`1분 ~ ${maxMin}분 사이로 입력해 주세요.`, true);
        return;
      }
      if (!detailVal) {
        showToast('무엇을 할지 자세한 내용을 입력해 주세요.', true);
        return;
      }

      ui.busy = true;
      render();
      try {
        const res = await apiFetch(`/api/child/${encodeURIComponent(token)}/sessions/start`, {
          method: 'POST',
          body: {
            category: ui.startDraft.category,
            planned_minutes: minVal,
            planned_detail: detailVal,
            device_label: detectDeviceType(),
          },
        });
        ui.state = { ...ui.state, ...res.state };
        ui.serverOffsetMs = (res.state.server_now_ms || Date.now()) - Date.now();
        ui.modal = null;
        ui.brothMenuOpen = false;
        ui.brothFolded = false;
        showToast('타이머를 시작했습니다!');
      } catch (err) {
        showToast(err.message, true);
      } finally {
        ui.busy = false;
        render();
      }
      return;
    }
    if (action === 'submit-end') {
      if (ui.busy) return;
      const s = ui.state?.active_session;
      if (!s) return;
      const detailVal = String(root.querySelector('#end-detail-input')?.value ?? ui.endDraft.detail).trim();
      if (!detailVal) {
        showToast('자세한 내용을 입력해 주세요.', true);
        return;
      }

      ui.busy = true;
      render();
      try {
        const res = await apiFetch(`/api/child/${encodeURIComponent(token)}/sessions/${s.id}/end`, {
          method: 'POST',
          body: {
            category: ui.endDraft.category,
            detail: detailVal,
            device_label: detectDeviceType(),
          },
        });
        ui.state = { ...ui.state, ...res.state };
        ui.serverOffsetMs = (res.state.server_now_ms || Date.now()) - Date.now();
        ui.modal = null;
        ui.brothFolded = false;
        showToast('사용을 종료하고 기록했습니다.');
      } catch (err) {
        showToast(err.message, true);
      } finally {
        ui.busy = false;
        render();
      }
      return;
    }
    if (action === 'enable-push' || action === 'reconnect-push') {
      const forceResubscribe =
        action === 'reconnect-push' || Boolean(ui.pushStatus.keyMismatch || ui.pushStatus.hasBrowserSub);
      try {
        ui.pushDiag = null;
        await subscribeWebPush(`/api/child/${encodeURIComponent(token)}/push/subscribe`, {
          device_label: detectDeviceType(),
          forceResubscribe,
        });
        await loadState();
        showToast(action === 'reconnect-push' ? '이 기기의 알림 연결을 새로고침했습니다!' : '알림이 켜졌습니다!');
      } catch (err) {
        showToast(err.message, true);
      }
      return;
    }
    if (action === 'local-test-push') {
      try {
        const res = await sendLocalTestNotification(ui.state?.child?.name || '이 기기');
        const modeLabel = res.standalone ? 'PWA 앱' : 'Chrome/브라우저';
        ui.pushDiag = {
          type: 'ok',
          text: `${modeLabel}에서 OS로 직접 알림 전달됨(보관 ${res.activeCount}개${res.fallbackUsed ? ', 기본모드' : ''}). 상단창에 '알림 없음'이면 OS 알림 차단 설정을 확인하세요.`,
        };
        if (ui.modal === 'theme') render();
        showToast('브라우저 직접 알림을 보냈습니다. 상단 알림창을 확인해 주세요.');
      } catch (err) {
        ui.pushDiag = { type: 'error', text: `직접 알림 실패: ${err.message}` };
        if (ui.modal === 'theme') render();
        showToast(err.message, true);
      }
      return;
    }
    if (action === 'test-push') {
      if (activePushDiagCleanup) {
        activePushDiagCleanup();
        activePushDiagCleanup = null;
      }
      let diagResolved = false;
      let diagTimer = null;
      let stopListen = null;
      const cleanupDiag = () => {
        if (diagTimer) {
          clearTimeout(diagTimer);
          diagTimer = null;
        }
        if (stopListen) {
          stopListen();
          stopListen = null;
        }
        if (activePushDiagCleanup === cleanupDiag) {
          activePushDiagCleanup = null;
        }
      };
      activePushDiagCleanup = cleanupDiag;
      try {
        stopListen = listenForPushDiag((msg) => {
          if (msg.phase === 'shown') {
            diagResolved = true;
            cleanupDiag();
            ui.pushDiag = {
              type: 'ok',
              text: `이 기기 SW가 푸시 수신 및 알림 호출 완료(보관 ${msg.activeCount ?? 0}개${msg.fallbackUsed ? ', 기본모드' : ''}).`,
            };
            if (ui.modal === 'theme') render();
            showToast('이 기기에서 푸시 수신이 확인되었습니다!');
          } else if (msg.phase === 'error') {
            diagResolved = true;
            cleanupDiag();
            ui.pushDiag = {
              type: 'error',
              text: `푸시는 도착했으나 알림 표시 실패: ${msg.error || '알 수 없음'}`,
            };
            if (ui.modal === 'theme') render();
            showToast(`푸시 표시 실패: ${msg.error || '알 수 없음'}`, true);
          }
        });

        const res = await apiFetch(`/api/child/${encodeURIComponent(token)}/push/test`, { method: 'POST', body: {} });
        const delivered = res.delivered_count != null ? res.delivered_count : res.count || 1;
        const feedback = summarizePushTestFeedback(res, `테스트 알림을 ${delivered}대로 보냈습니다.`);
        if (res.pruned_count > 0) {
          await loadState();
        }
        if (delivered > 0 && !diagResolved) {
          ui.pushDiag = {
            type: 'info',
            text: `서버 전송 완료(${delivered}대) · 이 기기 SW 수신 대기 중(최대 5초)...`,
          };
          if (ui.modal === 'theme') render();
          diagTimer = setTimeout(() => {
            if (diagResolved) return;
            cleanupDiag();
            ui.pushDiag = {
              type: 'warn',
              text: '서버(FCM) 201 전송 완료 · 5초 내 이 기기 SW 미수신 — [직접 알림]으로 OS 차단 여부를 확인해 주세요.',
            };
            if (ui.modal === 'theme') render();
          }, 5000);
        } else {
          cleanupDiag();
        }
        showToast(feedback.message, feedback.isError);
      } catch (err) {
        cleanupDiag();
        ui.pushDiag = { type: 'error', text: `푸시 테스트 실패: ${err.message}` };
        if (ui.modal === 'theme') render();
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
  loadState();
  connectSse();
  tickTimer = setInterval(tickLiveTimers, 1000);
  fallbackPollTimer = setInterval(() => {
    if (!ui.sseConnected && document.visibilityState === 'visible') {
      loadState();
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
    if (document.visibilityState === 'visible') {
      loadState();
      ensureSseConnected();
    }
  };
  const onOnline = () => {
    loadState();
    ensureSseConnected();
  };

  window.addEventListener('beforeunload', closeSse);
  window.addEventListener('pagehide', closeSse);
  window.addEventListener('focus', onWake);
  window.addEventListener('online', onOnline);
  document.addEventListener('visibilitychange', onWake);

  return () => {
    clearInterval(tickTimer);
    clearInterval(fallbackPollTimer);
    if (activePushDiagCleanup) {
      activePushDiagCleanup();
      activePushDiagCleanup = null;
    }
    closeSse();
    unbindPraiseDrag();
    navigator.serviceWorker?.removeEventListener?.('message', onSwMessage);
    window.removeEventListener('beforeunload', closeSse);
    window.removeEventListener('pagehide', closeSse);
    window.removeEventListener('focus', onWake);
    window.removeEventListener('online', onOnline);
    document.removeEventListener('visibilitychange', onWake);
    document.body.classList.remove('is-overtime-screen', 'is-caution-screen');
  };
}
