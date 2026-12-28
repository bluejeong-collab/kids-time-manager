import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const VERSION_FILE = path.join(__dirname, '..', 'version.json');

function readBaseVersion() {
  try {
    const raw = JSON.parse(fs.readFileSync(VERSION_FILE, 'utf8'));
    const v = String(raw?.version || '').trim();
    if (v) return v;
  } catch {
    // Fallback handled below
  }
  return 'v0';
}

const BASE_VERSION = readBaseVersion();
const RAW_SHA = String(process.env.APP_BUILD_SHA || '').trim();
const BUILD_SHA = RAW_SHA ? RAW_SHA.slice(0, 7) : '';
const BUILD_TIME = String(process.env.APP_BUILD_TIME || '').trim();
const DISPLAY_VERSION = BUILD_SHA ? `${BASE_VERSION} · ${BUILD_SHA}` : BASE_VERSION;

export function getAppVersionInfo() {
  return {
    version: BASE_VERSION,
    build_sha: BUILD_SHA,
    build_time: BUILD_TIME,
    display_version: DISPLAY_VERSION,
  };
}
