// Lightweight SVG 5x7 LED Dot-Matrix Renderer for Style D (Dot Matrix)

const GLYPHS = {
  '0': [
    '.###.',
    '#...#',
    '#..##',
    '#.#.#',
    '##..#',
    '#...#',
    '.###.',
  ],
  '1': [
    '..#..',
    '.##..',
    '..#..',
    '..#..',
    '..#..',
    '..#..',
    '.###.',
  ],
  '2': [
    '.###.',
    '#...#',
    '....#',
    '..##.',
    '.#...',
    '#....',
    '#####',
  ],
  '3': [
    '.###.',
    '#...#',
    '....#',
    '..##.',
    '....#',
    '#...#',
    '.###.',
  ],
  '4': [
    '...#.',
    '..##.',
    '.#.#.',
    '#..#.',
    '#####',
    '...#.',
    '...#.',
  ],
  '5': [
    '#####',
    '#....',
    '####.',
    '....#',
    '....#',
    '#...#',
    '.###.',
  ],
  '6': [
    '.###.',
    '#....',
    '####.',
    '#...#',
    '#...#',
    '#...#',
    '.###.',
  ],
  '7': [
    '#####',
    '....#',
    '...#.',
    '..#..',
    '.#...',
    '.#...',
    '.#...',
  ],
  '8': [
    '.###.',
    '#...#',
    '#...#',
    '.###.',
    '#...#',
    '#...#',
    '.###.',
  ],
  '9': [
    '.###.',
    '#...#',
    '#...#',
    '.####',
    '....#',
    '...#.',
    '.##..',
  ],
  ':': [
    '..',
    '.#',
    '.#',
    '..',
    '.#',
    '.#',
    '..',
  ],
  '+': [
    '...',
    '.#.',
    '###',
    '.#.',
    '...',
    '...',
    '...',
  ],
  '-': [
    '...',
    '...',
    '...',
    '###',
    '...',
    '...',
    '...',
  ],
  ' ': [
    '..',
    '..',
    '..',
    '..',
    '..',
    '..',
    '..',
  ],
};

export function sanitizeDotClockText(raw) {
  const str = String(raw || '00:00').trim();
  let out = '';
  for (const ch of str) {
    out += GLYPHS[ch] ? ch : ':';
  }
  return out || '00:00';
}

export function buildDotClockSvg(rawText, { size = 'md', isAccentPunct = true } = {}) {
  const text = sanitizeDotClockText(rawText);
  const chars = [...text];
  const step = 6;
  const radius = 2.05;
  const rows = 7;

  // Compute columns with 1-col gap between characters
  const charDefs = chars.map((ch) => GLYPHS[ch] || GLYPHS[' ']);
  let totalCols = 0;
  charDefs.forEach((grid, idx) => {
    totalCols += grid[0].length;
    if (idx < charDefs.length - 1) totalCols += 1;
  });

  // Add 1 col horizontal padding + 0.5 row padding inside SVG
  const padCols = 1;
  const viewW = (totalCols + padCols * 2) * step;
  const viewH = rows * step + 4;

  const circles = [];
  let colCursor = padCols;

  charDefs.forEach((grid, charIdx) => {
    const ch = chars[charIdx];
    const isAccent = isAccentPunct && (ch === ':' || ch === '+' || ch === '-');
    const w = grid[0].length;
    for (let r = 0; r < rows; r += 1) {
      const line = grid[r];
      for (let c = 0; c < w; c += 1) {
        const cx = (colCursor + c) * step + step * 0.5;
        const cy = r * step + step * 0.5 + 2;
        const on = line[c] === '#';
        const cls = on ? (isAccent ? 'dot-px-accent' : 'dot-px-on') : 'dot-px-off';
        circles.push(`<circle class="${cls}" cx="${cx}" cy="${cy}" r="${radius}"/>`);
      }
    }
    colCursor += w;
    if (charIdx < charDefs.length - 1) {
      // Subtle gap column unlit dots for seamless LED board texture
      for (let r = 0; r < rows; r += 1) {
        const cx = colCursor * step + step * 0.5;
        const cy = r * step + step * 0.5 + 2;
        circles.push(`<circle class="dot-px-off" cx="${cx}" cy="${cy}" r="${radius}"/>`);
      }
      colCursor += 1;
    }
  });

  return `<svg class="dot-clock-svg dot-clock-${size}" viewBox="0 0 ${viewW} ${viewH}" aria-hidden="true" focusable="false">${circles.join('')}</svg>`;
}

export function renderDotClockMarkup(rawText, { size = 'md', liveAttr = '' } = {}) {
  const safeText = sanitizeDotClockText(rawText);
  const extraAttr = liveAttr ? ` ${liveAttr}` : '';
  return `<span class="dot-clock-board"${extraAttr} data-dot-clock-board="${size}" data-dot-val="${safeText}">${buildDotClockSvg(safeText, { size })}</span>`;
}

export function updateDotClockBoard(boardEl, rawText) {
  if (!boardEl) return;
  const safeText = sanitizeDotClockText(rawText);
  if (boardEl.dataset.dotVal === safeText && boardEl.firstElementChild) return;
  const size = boardEl.dataset.dotClockBoard || 'md';
  boardEl.dataset.dotVal = safeText;
  boardEl.innerHTML = buildDotClockSvg(safeText, { size });
}
