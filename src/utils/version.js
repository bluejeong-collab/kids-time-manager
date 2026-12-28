import { escapeHtml, formatKstDateTime } from './format.js';

export function getAppVersionInfo() {
  const raw = typeof window !== 'undefined' ? window.__APP_BOOT__?.version : null;
  if (!raw || typeof raw !== 'object') {
    return { version: '', build_sha: '', build_time: '', display_version: '' };
  }
  const version = String(raw.version || '').trim();
  const buildSha = String(raw.build_sha || '').trim().slice(0, 7);
  const buildTime = String(raw.build_time || '').trim();
  const displayVersion = String(raw.display_version || (buildSha ? `${version} · ${buildSha}` : version)).trim();
  return {
    version,
    build_sha: buildSha,
    build_time: buildTime,
    display_version: displayVersion,
  };
}

export function formatBuildTimeKst(isoStr) {
  if (!isoStr) return '';
  const ms = Date.parse(isoStr);
  if (!Number.isFinite(ms)) return '';
  return `${formatKstDateTime(ms)} KST`;
}

export function formatVersionTooltip(info = getAppVersionInfo()) {
  if (!info.version) return '';
  const parts = [`배포 버전 ${info.version}`];
  if (info.build_sha) parts.push(`커밋 ${info.build_sha}`);
  const built = formatBuildTimeKst(info.build_time);
  if (built) parts.push(`빌드 ${built}`);
  return parts.join(' · ');
}

export function renderVersionPill(extraClass = '') {
  const info = getAppVersionInfo();
  if (!info.version) return '';
  const cls = extraClass ? `app-version-pill tabular ${extraClass}` : 'app-version-pill tabular';
  return `<span class="${cls}" data-app-version title="${escapeHtml(formatVersionTooltip(info))}">${escapeHtml(info.version)}</span>`;
}
