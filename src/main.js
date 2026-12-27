import { mountChildView } from './views/childView.js';
import { mountParentView } from './views/parentView.js';
import { mountTabletView } from './views/tabletView.js';
import { ensureServiceWorker } from './utils/api.js';
import { initTheme } from './utils/theme.js';

const root = document.getElementById('app');
const boot = window.__APP_BOOT__ || { mode: 'landing' };

initTheme();
ensureServiceWorker();

if (boot.mode === 'parent') {
  mountParentView(root);
} else if (boot.mode === 'child' && boot.childToken) {
  mountChildView(root, boot.childToken);
} else if (boot.mode === 'tablet' && boot.tabletToken) {
  mountTabletView(root, boot.tabletToken);
} else if (boot.mode === 'invalid_child') {
  root.className = 'app-shell child-shell';
  root.innerHTML = `
    <div class="card" style="margin-top: 10vh; text-align: center; padding: 28px 20px;">
      <h1 class="top-title" style="margin-bottom: 8px;">잘못된 접속 링크입니다</h1>
      <p class="helper-text">부모님께 새 전용 링크를 받아서 다시 접속해 주세요.</p>
    </div>
  `;
} else {
  root.className = 'app-shell child-shell';
  root.innerHTML = `
    <div class="card" style="margin-top: 8vh; text-align: center; padding: 28px 20px;">
      <img src="/icons/parent-180.png?v=26" alt="우리 아이 약속 수첩" class="brand-mark" style="width:60px; height:60px; border-radius:16px; margin-bottom:12px;" />
      <h1 class="top-title" style="font-size: 21px; margin-bottom: 6px;">우리 아이 약속 수첩</h1>
      <p class="helper-text" style="margin-bottom: 20px;">
        가족의 미디어 · 게임 시간과 칭찬 · 용돈을 함께 관리하는 앱입니다.<br />
        자녀는 부모님이 공유해 준 <strong>전용 링크</strong>로 접속하세요.
      </p>
      <a href="/parent" class="btn btn-lg btn-primary" style="text-decoration: none;">
        부모 관리 화면 열기
      </a>
    </div>
  `;
}
