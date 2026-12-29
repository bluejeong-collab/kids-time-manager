import zlib from 'node:zlib';
import { db, getAllChildren } from './db.js';
import {
  getAllPraiseItems,
  getPraiseItemById,
  createPraiseItem,
  updatePraiseItem,
  archivePraiseItem,
  computeDiff,
  createPraiseError,
  isValidDateStr,
} from './praise.js';
import { getKstParts } from './time.js';

// Pure Node.js OOXML (.xlsx) Reader & Writer (Zero External Dependencies)
// Produces real Excel 2007+ .xlsx ZIP archives compatible with MS Excel, LibreOffice, Numbers, and Google Sheets.
// Includes: UTF-8 Korean support, styled header row, frozen pane, column widths, #,##0 number format,
// Excel dataValidation dropdowns, multi-sheet export ('칭찬항목' + '작성가이드'), and full round-trip import
// supporting sharedStrings.xml, inlineStr, numeric Excel serial dates, and worksheet lookup.

const SHEET_ITEMS = '칭찬항목';
const SHEET_GUIDE = '작성가이드';

const CYCLE_KO_TO_EN = {
  일간: 'daily',
  daily: 'daily',
  주간: 'weekly',
  weekly: 'weekly',
  월간: 'monthly',
  monthly: 'monthly',
  수시: 'once',
  once: 'once',
};
const CYCLE_EN_TO_KO = {
  daily: '일간',
  weekly: '주간',
  monthly: '월간',
  once: '수시',
};

function parseCycleAndTarget(cycleRaw, targetRaw, existing = null) {
  const cStr = String(cycleRaw || '').trim();
  const tStr = String(targetRaw || '').trim();
  let cycle = null;
  let embeddedCount = null;
  if (!cStr) {
    cycle = existing?.cycle || 'daily';
  } else if (CYCLE_KO_TO_EN[cStr]) {
    cycle = CYCLE_KO_TO_EN[cStr];
  } else {
    const wkM = cStr.match(/^(주간|주|weekly)\s*[\(\[]?\s*(?:주\s*)?(\d+)\s*회?\s*[\)\]]?$/i);
    const moM = cStr.match(/^(월간|월|monthly)\s*[\(\[]?\s*(?:월\s*)?(\d+)\s*회?\s*[\)\]]?$/i);
    if (wkM) {
      cycle = 'weekly';
      embeddedCount = Number(wkM[2]);
    } else if (moM) {
      cycle = 'monthly';
      embeddedCount = Number(moM[2]);
    }
  }
  if (!cycle) return { cycle: null, target_count: 1, error: `유효하지 않은 주기("${cStr}")` };
  if (cycle !== 'weekly' && cycle !== 'monthly') {
    return { cycle, target_count: 1, error: null };
  }
  const max = cycle === 'weekly' ? 7 : 31;
  let count = 1;
  if (tStr) {
    const cleaned = tStr.replace(/회$/g, '').trim();
    const n = Number(cleaned);
    if (!Number.isInteger(n) || n < 1 || n > max) {
      return { cycle, target_count: 1, error: `유효하지 않은 목표횟수("${tStr}") — ${cycle === 'weekly' ? '주간 1~7' : '월간 1~31'}` };
    }
    count = n;
  } else if (embeddedCount != null) {
    if (!Number.isInteger(embeddedCount) || embeddedCount < 1 || embeddedCount > max) {
      return { cycle, target_count: 1, error: `유효하지 않은 목표횟수("${cStr}") — ${cycle === 'weekly' ? '주간 1~7' : '월간 1~31'}` };
    }
    count = embeddedCount;
  } else if (existing && existing.cycle === cycle) {
    count = Math.max(1, Number(existing.target_count || 1));
  }
  return { cycle, target_count: count, error: null };
}

const COLUMNS = [
  { header: '항목ID', key: 'id', width: 10 },
  { header: '대상자녀', key: 'target', width: 14 },
  { header: '분류', key: 'category', width: 12 },
  { header: '항목명', key: 'title', width: 28 },
  { header: '설명', key: 'description', width: 32 },
  { header: '보너스금액(원)', key: 'bonus_amount', width: 16 },
  { header: '보너스시간(분)', key: 'bonus_minutes', width: 16 },
  { header: '벌금금액(원)', key: 'penalty_amount', width: 15 },
  { header: '차감시간(분)', key: 'penalty_minutes', width: 15 },
  { header: '주기', key: 'cycle', width: 11 },
  { header: '목표횟수', key: 'target_count', width: 11 },
  { header: '적용시작일', key: 'start_date', width: 14 },
  { header: '적용종료일', key: 'end_date', width: 14 },
  { header: '부모개별확인(Y/N)', key: 'requires_parent_confirm', width: 18 },
  { header: '사용여부(Y/N)', key: 'is_active', width: 14 },
];

// ---------- Minimal CRC32 + ZIP Writer / Reader ----------
const CRC_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  let c = i;
  for (let j = 0; j < 8; j++) {
    c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  }
  CRC_TABLE[i] = c >>> 0;
}

function crc32(buf) {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc = CRC_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function buildZip(files) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const { name, data } of files) {
    const nameBuf = Buffer.from(name, 'utf8');
    const rawBuf = Buffer.isBuffer(data) ? data : Buffer.from(String(data), 'utf8');
    const compBuf = zlib.deflateRawSync(rawBuf);
    const crc = crc32(rawBuf);

    // Local file header (30 bytes + name)
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0); // sig
    lh.writeUInt16LE(20, 4); // version needed
    lh.writeUInt16LE(0x0800, 6); // UTF-8 filename flag
    lh.writeUInt16LE(8, 8); // deflate
    lh.writeUInt16LE(0, 10); // mod time
    lh.writeUInt16LE(0, 12); // mod date
    lh.writeUInt32LE(crc, 14);
    lh.writeUInt32LE(compBuf.length, 18);
    lh.writeUInt32LE(rawBuf.length, 22);
    lh.writeUInt16LE(nameBuf.length, 26);
    lh.writeUInt16LE(0, 28); // extra len

    localParts.push(lh, nameBuf, compBuf);

    // Central directory header (46 bytes + name)
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0);
    ch.writeUInt16LE(20, 4); // version made by
    ch.writeUInt16LE(20, 6); // version needed
    ch.writeUInt16LE(0x0800, 8); // UTF-8
    ch.writeUInt16LE(8, 10); // deflate
    ch.writeUInt16LE(0, 12);
    ch.writeUInt16LE(0, 14);
    ch.writeUInt32LE(crc, 16);
    ch.writeUInt32LE(compBuf.length, 20);
    ch.writeUInt32LE(rawBuf.length, 24);
    ch.writeUInt16LE(nameBuf.length, 28);
    ch.writeUInt16LE(0, 30); // extra
    ch.writeUInt16LE(0, 32); // comment
    ch.writeUInt16LE(0, 34); // disk
    ch.writeUInt16LE(0, 36); // internal attrs
    ch.writeUInt32LE(0, 38); // external attrs
    ch.writeUInt32LE(offset, 42); // relative offset

    centralParts.push(ch, nameBuf);
    offset += lh.length + nameBuf.length + compBuf.length;
  }

  const centralBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralBuf, eocd]);
}

function readZip(buffer) {
  if (!Buffer.isBuffer(buffer)) buffer = Buffer.from(buffer);
  // Locate End of Central Directory (signature 0x06054b50)
  let eocdOffset = -1;
  const minOffset = Math.max(0, buffer.length - 65557);
  for (let i = buffer.length - 22; i >= minOffset; i--) {
    if (buffer.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset === -1) throw new Error('Invalid ZIP archive (EOCD not found)');

  const cdCount = buffer.readUInt16LE(eocdOffset + 10);
  let pos = buffer.readUInt32LE(eocdOffset + 16);
  const entries = new Map();

  for (let i = 0; i < cdCount; i++) {
    if (pos + 46 > buffer.length || buffer.readUInt32LE(pos) !== 0x02014b50) {
      throw new Error('Corrupt ZIP central directory');
    }
    const method = buffer.readUInt16LE(pos + 10);
    const compSize = buffer.readUInt32LE(pos + 20);
    const nameLen = buffer.readUInt16LE(pos + 28);
    const extraLen = buffer.readUInt16LE(pos + 30);
    const commentLen = buffer.readUInt16LE(pos + 32);
    const localOffset = buffer.readUInt32LE(pos + 42);
    const entryName = buffer.toString('utf8', pos + 46, pos + 46 + nameLen);
    pos += 46 + nameLen + extraLen + commentLen;

    if (localOffset + 30 > buffer.length || buffer.readUInt32LE(localOffset) !== 0x04034b50) {
      throw new Error('Corrupt ZIP local file header');
    }
    const lhNameLen = buffer.readUInt16LE(localOffset + 26);
    const lhExtraLen = buffer.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + lhNameLen + lhExtraLen;
    const compData = buffer.subarray(dataStart, dataStart + compSize);

    let rawData;
    if (method === 0) {
      rawData = Buffer.from(compData);
    } else if (method === 8) {
      rawData = zlib.inflateRawSync(compData);
    } else {
      throw new Error(`Unsupported ZIP compression method: ${method}`);
    }
    entries.set(entryName.replaceAll('\\', '/'), rawData);
  }
  return entries;
}

// ---------- XML helpers ----------
function xmlEsc(str) {
  return String(str ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}

function xmlUnesc(str) {
  return String(str ?? '')
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(parseInt(dec, 10)))
    .replaceAll('&quot;', '"')
    .replaceAll('&apos;', "'")
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&amp;', '&');
}

function colLetters(index0) {
  let n = index0 + 1;
  let out = '';
  while (n > 0) {
    const rem = (n - 1) % 26;
    out = String.fromCharCode(65 + rem) + out;
    n = Math.floor((n - 1) / 26);
  }
  return out;
}

function colIndexFromRef(ref) {
  const m = String(ref || '').match(/^([A-Z]+)/i);
  if (!m) return 0;
  const letters = m[1].toUpperCase();
  let idx = 0;
  for (let i = 0; i < letters.length; i++) {
    idx = idx * 26 + (letters.charCodeAt(i) - 64);
  }
  return idx - 1;
}

function makeCellXml(ref, value, styleIdx = 0) {
  if (value === null || value === undefined || value === '') {
    return `<c r="${ref}" s="${styleIdx}"/>`;
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    return `<c r="${ref}" s="${styleIdx}"><v>${value}</v></c>`;
  }
  return `<c r="${ref}" s="${styleIdx}" t="inlineStr"><is><t xml:space="preserve">${xmlEsc(value)}</t></is></c>`;
}

function buildStylesXml() {
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <numFmts count="1">
    <numFmt numFmtId="164" formatCode="#,##0"/>
  </numFmts>
  <fonts count="3">
    <font><sz val="11"/><name val="Malgun Gothic"/></font>
    <font><b/><sz val="11"/><color rgb="FFFFFFFF"/><name val="Malgun Gothic"/></font>
    <font><b/><sz val="11"/><color rgb="FF0F172A"/><name val="Malgun Gothic"/></font>
  </fonts>
  <fills count="4">
    <fill><patternFill patternType="none"/></fill>
    <fill><patternFill patternType="gray125"/></fill>
    <fill><patternFill patternType="solid"><fgColor rgb="FF2563EB"/><bgColor indexed="64"/></patternFill></fill>
    <fill><patternFill patternType="solid"><fgColor rgb="FF0F172A"/><bgColor indexed="64"/></patternFill></fill>
  </fills>
  <borders count="2">
    <border><left/><right/><top/><bottom/><diagonal/></border>
    <border>
      <left style="thin"><color rgb="FFCBD5E1"/></left>
      <right style="thin"><color rgb="FFCBD5E1"/></right>
      <top style="thin"><color rgb="FFCBD5E1"/></top>
      <bottom style="thin"><color rgb="FFCBD5E1"/></bottom>
      <diagonal/>
    </border>
  </borders>
  <cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>
  <cellXfs count="5">
    <xf numFmtId="0" fontId="0" fillId="0" borderId="1" applyBorder="1"><alignment vertical="center"/></xf>
    <xf numFmtId="0" fontId="1" fillId="2" borderId="1" applyFont="1" applyFill="1" applyBorder="1"><alignment horizontal="center" vertical="center" wrapText="1"/></xf>
    <xf numFmtId="164" fontId="0" fillId="0" borderId="1" applyNumberFormat="1" applyBorder="1"><alignment horizontal="right" vertical="center"/></xf>
    <xf numFmtId="0" fontId="1" fillId="3" borderId="1" applyFont="1" applyFill="1" applyBorder="1"><alignment horizontal="center" vertical="center"/></xf>
    <xf numFmtId="0" fontId="0" fillId="0" borderId="1" applyBorder="1"><alignment horizontal="center" vertical="center"/></xf>
  </cellXfs>
  <cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>
</styleSheet>`;
}

// ---------- Export (.xlsx Buffer) ----------
export async function exportPraiseItemsXlsx() {
  const items = getAllPraiseItems({ includeInactive: true });
  const children = getAllChildren();
  const childNames = ['전체 공통', ...children.map((c) => c.name)];
  const childListFormula = `"${childNames.map((n) => n.replaceAll('"', '').replaceAll(',', ' ')).join(',')}"`;

  const colsXml = `<cols>${COLUMNS.map((c, i) => `<col min="${i + 1}" max="${i + 1}" width="${c.width}" customWidth="1"/>`).join('')}</cols>`;

  const sheetRows = [];
  // Row 1: header (style 1)
  sheetRows.push(
    `<row r="1" ht="26" customHeight="1">${COLUMNS.map((c, i) => makeCellXml(`${colLetters(i)}1`, c.header, 1)).join('')}</row>`
  );

  // Data rows
  items.forEach((it, idx) => {
    const r = idx + 2;
    const vals = [
      { v: it.id, s: 4 },
      { v: it.child_name || '전체 공통', s: 4 },
      { v: it.category || '생활', s: 4 },
      { v: it.title, s: 0 },
      { v: it.description || '', s: 0 },
      { v: Number(it.bonus_amount || 0), s: 2 },
      { v: Number(it.bonus_minutes || 0), s: 2 },
      { v: Number(it.penalty_amount || 0), s: 2 },
      { v: Number(it.penalty_minutes || 0), s: 2 },
      { v: CYCLE_EN_TO_KO[it.cycle] || '일간', s: 4 },
      { v: it.cycle === 'weekly' || it.cycle === 'monthly' ? Math.max(1, Number(it.target_count || 1)) : 1, s: 2 },
      { v: it.start_date || '', s: 4 },
      { v: it.end_date || '', s: 4 },
      { v: it.requires_parent_confirm ? 'Y' : 'N', s: 4 },
      { v: it.is_active ? 'Y' : 'N', s: 4 },
    ];
    sheetRows.push(
      `<row r="${r}" ht="20" customHeight="1">${vals.map((cell, i) => makeCellXml(`${colLetters(i)}${r}`, cell.v, cell.s)).join('')}</row>`
    );
  });

  const maxValidRow = Math.max(items.length + 50, 100);
  const dataValidationsXml = `<dataValidations count="4">
    <dataValidation type="list" allowBlank="0" showErrorMessage="1" sqref="B2:B${maxValidRow}"><formula1>${xmlEsc(childListFormula)}</formula1></dataValidation>
    <dataValidation type="list" allowBlank="0" showErrorMessage="1" sqref="J2:J${maxValidRow}"><formula1>"일간,주간,월간,수시"</formula1></dataValidation>
    <dataValidation type="list" allowBlank="1" showErrorMessage="1" sqref="N2:N${maxValidRow}"><formula1>"Y,N"</formula1></dataValidation>
    <dataValidation type="list" allowBlank="1" showErrorMessage="1" sqref="O2:O${maxValidRow}"><formula1>"Y,N"</formula1></dataValidation>
  </dataValidations>`;

  const sheet1Xml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetViews><sheetView tabSelected="1" workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>
  <sheetFormatPr defaultRowHeight="20"/>
  ${colsXml}
  <sheetData>${sheetRows.join('')}</sheetData>
  ${dataValidationsXml}
</worksheet>`;

  const guideData = [
    ['항목ID', '기존 항목 수정 시 ID를 그대로 유지하세요. ID가 비어 있어도 같은 대상+항목명은 자동 매칭되어 중복 등록되지 않습니다.'],
    ['대상자녀', `드롭다운 선택: ${childNames.join(' / ')}`],
    ['보너스/벌금 금액(원)', '0 이상 정수 입력 (권장 500원 단위). 달성 시 보너스, 미달성 시 벌금.'],
    ['보너스/차감 시간(분)', '0 이상 정수 입력 (음수 불가! 차감 시간도 양수로 입력하면 자동 차감됩니다).'],
    ['주기', '일간 / 주간 / 월간 / 수시 중 선택 (주 2회, 월 3회처럼 입력해도 자동 인식됩니다).'],
    ['목표횟수', '주간은 1~7회, 월간은 1~31회 입력 (일간/수시는 1 고정, 생략 시 기존값 또는 1회 유지).'],
    ['적용시작일 / 종료일', 'YYYY-MM-DD 권장 (2026.12.28, 2026/12/28, 2026년 12월 28일도 자동 인식). 종료일을 비우면 상시 적용됩니다.'],
    ['부모개별확인(Y/N)', 'Y: 체크 즉시 부모 승인 대기 / N: 체크 후 정산·시간 요청 시 묶음 확인 (기본 N).'],
    ['사용여부(Y/N)', '행을 삭제해 올리면 미리보기에서 보관(비활성화) 여부를 선택할 수 있으며, N으로 변경해도 동일하게 보관됩니다. (과거 기록 보존)'],
    ['변경 이력', '업로드 반영 시 모든 변경 내역이 source=excel_import로 감사 로그에 자동 저장됩니다.'],
  ];
  const guideRows = [
    `<row r="1" ht="24" customHeight="1">${makeCellXml('A1', '컬럼', 3)}${makeCellXml('B1', '설명 및 작성 규칙', 3)}</row>`,
    ...guideData.map((row, idx) => {
      const r = idx + 2;
      return `<row r="${r}" ht="22" customHeight="1">${makeCellXml(`A${r}`, row[0], 4)}${makeCellXml(`B${r}`, row[1], 0)}</row>`;
    }),
  ];
  const sheet2Xml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <cols><col min="1" max="1" width="24" customWidth="1"/><col min="2" max="2" width="76" customWidth="1"/></cols>
  <sheetData>${guideRows.join('')}</sheetData>
</worksheet>`;

  const contentTypesXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
  <Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
  <Override PartName="/xl/worksheets/sheet2.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
  <Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>
</Types>`;

  const rootRelsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>
</Relationships>`;

  const workbookXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <sheets>
    <sheet name="${xmlEsc(SHEET_ITEMS)}" sheetId="1" r:id="rId1"/>
    <sheet name="${xmlEsc(SHEET_GUIDE)}" sheetId="2" r:id="rId2"/>
  </sheets>
</workbook>`;

  const wbRelsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet2.xml"/>
  <Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
</Relationships>`;

  return buildZip([
    { name: '[Content_Types].xml', data: contentTypesXml },
    { name: '_rels/.rels', data: rootRelsXml },
    { name: 'xl/workbook.xml', data: workbookXml },
    { name: 'xl/_rels/workbook.xml.rels', data: wbRelsXml },
    { name: 'xl/styles.xml', data: buildStylesXml() },
    { name: 'xl/worksheets/sheet1.xml', data: sheet1Xml },
    { name: 'xl/worksheets/sheet2.xml', data: sheet2Xml },
  ]);
}

// ---------- Import (.xlsx Parser + Dry-Run Preview) ----------
function parseSharedStrings(xmlStr) {
  const out = [];
  const siRe = /<si\b[^>]*>([\s\S]*?)<\/si>/g;
  let m;
  while ((m = siRe.exec(xmlStr)) !== null) {
    // Strip phonetic ruby hints (<rPh>) inserted by East Asian Excel so readings aren't concatenated
    const inner = m[1].replace(/<rPh\b[^>]*>[\s\S]*?<\/rPh>/g, '');
    const tRe = /<t\b[^>]*>([\s\S]*?)<\/t>/g;
    let t;
    let text = '';
    while ((t = tRe.exec(inner)) !== null) {
      text += xmlUnesc(t[1]);
    }
    out.push(text);
  }
  return out;
}

function parseSheetRows(sheetXml, sharedStrings) {
  const rows = [];
  const rowRe = /<row\b[^>]*r="(\d+)"[^>]*>([\s\S]*?)<\/row>/g;
  let rm;
  while ((rm = rowRe.exec(sheetXml)) !== null) {
    const rowNum = Number(rm[1]);
    const inner = rm[2];
    const cells = [];
    const cellRe = /<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g;
    let cm;
    while ((cm = cellRe.exec(inner)) !== null) {
      const attrs = cm[1];
      const body = cm[2] || '';
      const refM = attrs.match(/\br="([A-Z]+\d+)"/i);
      const typeM = attrs.match(/\bt="([^"]+)"/i);
      const colIdx = refM ? colIndexFromRef(refM[1]) : cells.length;
      const cellType = typeM ? typeM[1] : '';

      let val = '';
      if (cellType === 'inlineStr') {
        const tRe = /<t\b[^>]*>([\s\S]*?)<\/t>/g;
        let tm;
        while ((tm = tRe.exec(body)) !== null) val += xmlUnesc(tm[1]);
      } else if (cellType === 's') {
        const vM = body.match(/<v[^>]*>([\s\S]*?)<\/v>/);
        const idx = vM ? Number(vM[1].trim()) : -1;
        val = idx >= 0 && idx < sharedStrings.length ? sharedStrings[idx] : '';
      } else if (cellType === 'str' || cellType === 'b') {
        const vM = body.match(/<v[^>]*>([\s\S]*?)<\/v>/);
        val = vM ? xmlUnesc(vM[1].trim()) : '';
      } else {
        const vM = body.match(/<v[^>]*>([\s\S]*?)<\/v>/);
        val = vM ? vM[1].trim() : '';
      }
      cells[colIdx] = String(val).trim();
    }
    rows.push({ rowNum, cells });
  }
  return rows;
}

export function excelSerialToDateStr(rawText) {
  const s = String(rawText || '').trim();
  if (!s) return '';
  const pad2 = (n) => String(Number(n)).padStart(2, '0');

  // Accepts YYYY-MM-DD, YYYY.MM.DD, YYYY. M. D., YYYY/MM/DD (with single-digit month/day & optional trailing dot)
  const sepMatch = s.match(/^(\d{4})\s*[-./]\s*(\d{1,2})\s*[-./]\s*(\d{1,2})\s*\.?$/);
  if (sepMatch) {
    return `${sepMatch[1]}-${pad2(sepMatch[2])}-${pad2(sepMatch[3])}`;
  }
  // Accepts Korean format: YYYY년 MM월 DD일
  const koMatch = s.match(/^(\d{4})\s*년\s*(\d{1,2})\s*월\s*(\d{1,2})\s*일?$/);
  if (koMatch) {
    return `${koMatch[1]}-${pad2(koMatch[2])}-${pad2(koMatch[3])}`;
  }
  // Accepts compact 8 digits: YYYYMMDD
  const compactMatch = s.match(/^(\d{4})(\d{2})(\d{2})$/);
  if (compactMatch) {
    return `${compactMatch[1]}-${compactMatch[2]}-${compactMatch[3]}`;
  }
  if (/^\d{5}(?:\.\d+)?$/.test(s)) {
    // Excel epoch serial number (1899-12-30 UTC)
    const serial = Math.floor(Number(s));
    const ms = Date.UTC(1899, 11, 30) + serial * 86400 * 1000;
    const d = new Date(ms);
    return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`;
  }
  return s;
}

function resolveItemsSheetXml(entries) {
  const wbXmlBuf = entries.get('xl/workbook.xml');
  const relsXmlBuf = entries.get('xl/_rels/workbook.xml.rels');
  if (wbXmlBuf && relsXmlBuf) {
    const wbXml = wbXmlBuf.toString('utf8');
    const relsXml = relsXmlBuf.toString('utf8');
    const relMap = new Map();
    const relRe = /<Relationship\b[^>]*Id="([^"]+)"[^>]*Target="([^"]+)"/g;
    let rm;
    while ((rm = relRe.exec(relsXml)) !== null) {
      relMap.set(rm[1], rm[2].replace(/^\//, '').replace(/^xl\//, ''));
    }
    const sheetRe = /<sheet\b[^>]*name="([^"]+)"[^>]*r:id="([^"]+)"/g;
    let sm;
    let firstTarget = null;
    while ((sm = sheetRe.exec(wbXml)) !== null) {
      const sheetName = xmlUnesc(sm[1]);
      const target = relMap.get(sm[2]);
      if (!target) continue;
      const fullPath = `xl/${target}`;
      if (!firstTarget) firstTarget = fullPath;
      if (sheetName === SHEET_ITEMS && entries.has(fullPath)) {
        return entries.get(fullPath).toString('utf8');
      }
    }
    if (firstTarget && entries.has(firstTarget)) {
      return entries.get(firstTarget).toString('utf8');
    }
  }
  const fallback = entries.get('xl/worksheets/sheet1.xml');
  if (!fallback) throw new Error('Worksheet XML not found in .xlsx');
  return fallback.toString('utf8');
}

function parseNonNegNumber(rawText, label, defaultVal = 0) {
  if (rawText === '') return { value: defaultVal };
  const cleaned = rawText.replaceAll(',', '').trim();
  const n = Number(cleaned);
  if (!Number.isFinite(n) || !Number.isInteger(n)) {
    return { error: `${label}은(는) 정수여야 합니다 ("${rawText}")` };
  }
  if (n < 0) {
    return { error: `${label}은(는) 음수(-) 불가 ("${rawText}")` };
  }
  return { value: n };
}

function parseYesNo(rawText, defaultVal = 0) {
  const t = String(rawText || '').trim().toUpperCase();
  if (!t) return defaultVal;
  if (['Y', 'YES', 'TRUE', '1', '예', '사용'].includes(t)) return 1;
  if (['N', 'NO', 'FALSE', '0', '아니오', '미사용', '중지'].includes(t)) return 0;
  return null;
}

function normalizeItemTitle(title) {
  return String(title || '').replace(/\s+/g, ' ').trim().toLowerCase();
}

function makeItemMatchKey(childId, title) {
  const cKey = childId == null || childId === '' || childId === 'all' ? 'all' : String(Number(childId));
  return `${cKey}\0${normalizeItemTitle(title)}`;
}

function buildExistingByKeyMap(items) {
  // Prefer active items first, then lowest ID so auto-matching targets the original item
  const sorted = [...items].sort((a, b) => {
    const actDiff = (b.is_active ? 1 : 0) - (a.is_active ? 1 : 0);
    if (actDiff !== 0) return actDiff;
    return Number(a.id) - Number(b.id);
  });
  const map = new Map();
  for (const it of sorted) {
    const key = makeItemMatchKey(it.child_id, it.title);
    const cur = map.get(key);
    if (!cur) {
      map.set(key, { item: it, count: 1 });
    } else {
      cur.count += 1;
    }
  }
  return map;
}

const DIFF_FIELDS = [
  'child_id',
  'category',
  'title',
  'description',
  'bonus_amount',
  'bonus_minutes',
  'penalty_amount',
  'penalty_minutes',
  'cycle',
  'target_count',
  'start_date',
  'end_date',
  'requires_parent_confirm',
  'is_active',
];

export async function parseAndPreviewPraiseXlsx(fileBuffer) {
  if (!fileBuffer || fileBuffer.length < 100) {
    throw createPraiseError(400, '유효한 Excel(.xlsx) 파일을 업로드해 주세요.');
  }

  let entries;
  let sheetXml;
  let sharedStrings = [];
  try {
    entries = readZip(fileBuffer);
    const sstBuf = entries.get('xl/sharedStrings.xml');
    if (sstBuf) sharedStrings = parseSharedStrings(sstBuf.toString('utf8'));
    sheetXml = resolveItemsSheetXml(entries);
  } catch {
    throw createPraiseError(400, 'Excel(.xlsx) 파일을 읽을 수 없습니다. .xlsx 형식인지 확인해 주세요.');
  }

  const parsedRows = parseSheetRows(sheetXml, sharedStrings);
  if (parsedRows.length === 0) {
    throw createPraiseError(400, '엑셀 시트에 데이터가 없습니다.');
  }

  const headerRow = parsedRows.find((r) => r.rowNum === 1) || parsedRows[0];
  const colIndexByHeader = new Map();
  headerRow.cells.forEach((cellVal, idx) => {
    const label = String(cellVal || '').replaceAll(' ', '');
    if (label) colIndexByHeader.set(label, idx);
  });

  const getVal = (cells, ...candidates) => {
    for (const c of candidates) {
      const idx = colIndexByHeader.get(c.replaceAll(' ', ''));
      if (idx !== undefined) return String(cells[idx] ?? '').trim();
    }
    return '';
  };

  const existingItems = getAllPraiseItems({ includeInactive: true });
  const existingById = new Map(existingItems.map((it) => [it.id, it]));
  const existingByKey = buildExistingByKeyMap(existingItems);
  const children = getAllChildren();
  const childByName = new Map(children.map((c) => [c.name, c]));
  const todayStr = getKstParts().dateStr;

  const previewRows = [];
  const matchedExistingIds = new Set();
  const seenRowById = new Map();
  const seenRowByKey = new Map();
  let createCount = 0;
  let updateCount = 0;
  let unchangedCount = 0;
  let errorCount = 0;

  for (const { rowNum, cells } of parsedRows) {
    if (rowNum <= headerRow.rowNum) continue;
    const idRaw = getVal(cells, '항목ID', 'ID', 'id');
    const targetRaw = getVal(cells, '대상자녀', '대상');
    const categoryCell = getVal(cells, '분류');
    const titleRaw = getVal(cells, '항목명', '항목');
    const descRaw = getVal(cells, '설명');
    const bonusAmtRaw = getVal(cells, '보너스금액(원)', '보너스금액');
    const bonusMinRaw = getVal(cells, '보너스시간(분)', '보너스시간');
    const penAmtRaw = getVal(cells, '벌금금액(원)', '벌금금액');
    const penMinRaw = getVal(cells, '차감시간(분)', '벌금시간(분)', '차감시간');
    const cycleRaw = getVal(cells, '주기');
    const targetCountRaw = getVal(cells, '목표횟수', '횟수', '목표');
    const startRaw = excelSerialToDateStr(getVal(cells, '적용시작일', '시작일'));
    const endRaw = excelSerialToDateStr(getVal(cells, '적용종료일', '종료일'));
    const confirmRaw = getVal(cells, '부모개별확인(Y/N)', '부모개별확인');
    const activeRaw = getVal(cells, '사용여부(Y/N)', '사용여부');

    if (!idRaw && !titleRaw && !targetRaw && !bonusAmtRaw && !penAmtRaw) continue;

    const errors = [];
    if (!titleRaw) errors.push('항목명이 비어 있습니다');

    let childId = null;
    let targetUnknown = false;
    if (!targetRaw || ['전체 공통', '전체공통', '공통', '전체'].includes(targetRaw)) {
      childId = null;
    } else if (childByName.has(targetRaw)) {
      childId = childByName.get(targetRaw).id;
    } else {
      targetUnknown = true;
      errors.push(`알 수 없는 대상자녀("${targetRaw}")`);
    }

    let existing = null;
    let matchedBy = null;
    let duplicateDbCount = 0;
    let matchNote = '';
    const hasExplicitId = Boolean(idRaw);

    if (hasExplicitId) {
      const parsedId = Number(idRaw);
      if (!Number.isInteger(parsedId) || parsedId <= 0) {
        errors.push(`항목ID 형식 오류("${idRaw}")`);
      } else {
        existing = existingById.get(parsedId) || null;
        if (!existing) {
          errors.push(`존재하지 않는 항목ID(#${parsedId})`);
        } else {
          matchedBy = 'id';
          matchedExistingIds.add(existing.id);
          if (seenRowById.has(existing.id)) {
            errors.push(`같은 파일 내 중복된 항목ID(#${existing.id}, 행 ${seenRowById.get(existing.id)}와 중복)`);
          } else {
            seenRowById.set(existing.id, rowNum);
          }
        }
      }
    } else if (titleRaw && !targetUnknown) {
      const match = existingByKey.get(makeItemMatchKey(childId, titleRaw));
      if (match) {
        existing = match.item;
        matchedBy = 'title';
        duplicateDbCount = match.count;
        matchedExistingIds.add(existing.id);
        matchNote = existing.is_active
          ? `ID 공란 → 기존 #${existing.id} 자동 매칭 (중복 방지)`
          : `ID 공란 → 보관된 기존 #${existing.id} 자동 매칭`;
        if (duplicateDbCount > 1) {
          matchNote += ` · 동일 이름 ${duplicateDbCount}건 중 #${existing.id} 기준`;
        }
      }
    }

    if (titleRaw && !targetUnknown) {
      const key = makeItemMatchKey(childId, titleRaw);
      const prev = seenRowByKey.get(key);
      if (prev && (!hasExplicitId || !prev.hasExplicitId)) {
        errors.push(`같은 파일 내 동일한 대상·항목명이 중복됩니다 (행 ${prev.rowNum}와 중복)`);
      } else if (!prev) {
        seenRowByKey.set(key, { rowNum, hasExplicitId });
      }
    }

    const categoryRaw = categoryCell || existing?.category || '생활';
    const bAmt = parseNonNegNumber(bonusAmtRaw, '보너스 금액', existing ? existing.bonus_amount : 500);
    const bMin = parseNonNegNumber(bonusMinRaw, '보너스 시간', existing ? existing.bonus_minutes : 0);
    const pAmt = parseNonNegNumber(penAmtRaw, '벌금 금액', existing ? existing.penalty_amount : 0);
    const pMin = parseNonNegNumber(penMinRaw, '차감 시간', existing ? existing.penalty_minutes : 0);
    if (bAmt.error) errors.push(bAmt.error);
    if (bMin.error) errors.push(bMin.error);
    if (pAmt.error) errors.push(pAmt.error);
    if (pMin.error) errors.push(pMin.error);

    if (!bAmt.error && !bMin.error && !pAmt.error && !pMin.error) {
      if (bAmt.value === 0 && bMin.value === 0 && pAmt.value === 0 && pMin.value === 0) {
        errors.push('칭찬/벌금 금액·시간 중 하나 이상이 0보다 커야 합니다');
      }
    }

    const parsedCycle = parseCycleAndTarget(cycleRaw, targetCountRaw, existing);
    if (parsedCycle.error) errors.push(parsedCycle.error);
    const cycle = parsedCycle.cycle || 'daily';
    const targetCount = parsedCycle.target_count || 1;

    const startDate = startRaw || existing?.start_date || todayStr;
    if (!isValidDateStr(startDate)) errors.push(`적용시작일 형식 오류("${startRaw}")`);
    const endDate = endRaw || null;
    if (endDate && !isValidDateStr(endDate)) errors.push(`적용종료일 형식 오류("${endRaw}")`);
    if (endDate && isValidDateStr(startDate) && isValidDateStr(endDate) && endDate < startDate) {
      errors.push('적용종료일이 시작일보다 빠릅니다');
    }

    const reqConfirm = parseYesNo(confirmRaw, existing ? existing.requires_parent_confirm : 0);
    if (reqConfirm === null) errors.push(`부모개별확인 값은 Y/N("${confirmRaw}")`);
    const isActive = parseYesNo(activeRaw, existing ? existing.is_active : 1);
    if (isActive === null) errors.push(`사용여부 값은 Y/N("${activeRaw}")`);

    const payload = {
      id: existing?.id ?? null,
      child_id: childId,
      target_label: childId == null ? '전체 공통' : targetRaw,
      category: categoryRaw,
      title: matchedBy === 'title' && existing ? existing.title : titleRaw,
      description: descRaw,
      bonus_amount: bAmt.value ?? 0,
      bonus_minutes: bMin.value ?? 0,
      penalty_amount: pAmt.value ?? 0,
      penalty_minutes: pMin.value ?? 0,
      cycle,
      target_count: targetCount,
      start_date: startDate,
      end_date: endDate,
      requires_parent_confirm: reqConfirm ?? 0,
      is_active: isActive ?? 1,
    };

    if (errors.length > 0) {
      errorCount++;
      previewRows.push({
        row_num: rowNum,
        mode: 'error',
        matched_by: matchedBy,
        match_note: matchNote,
        duplicate_db_count: duplicateDbCount,
        payload,
        diffs: [],
        errors,
      });
      continue;
    }

    if (!existing) {
      createCount++;
      previewRows.push({
        row_num: rowNum,
        mode: 'create',
        matched_by: null,
        match_note: '',
        duplicate_db_count: 0,
        payload,
        diffs: [],
        errors: [],
      });
      continue;
    }

    const diffs = computeDiff(existing, payload, DIFF_FIELDS);

    if (diffs.length === 0) {
      unchangedCount++;
      previewRows.push({
        row_num: rowNum,
        mode: 'unchanged',
        matched_by: matchedBy,
        match_note: matchNote,
        duplicate_db_count: duplicateDbCount,
        payload,
        diffs: [],
        errors: [],
      });
    } else {
      updateCount++;
      previewRows.push({
        row_num: rowNum,
        mode: 'update',
        matched_by: matchedBy,
        match_note: matchNote,
        duplicate_db_count: duplicateDbCount,
        payload,
        diffs,
        errors: [],
      });
    }
  }

  // Detect active DB items omitted from the uploaded Excel file (e.g. user deleted duplicate rows)
  const missingActiveItems = existingItems.filter(
    (it) => Boolean(it.is_active) && !matchedExistingIds.has(it.id)
  );
  const defaultArchiveSelected = errorCount === 0 && matchedExistingIds.size > 0;
  let archiveCount = 0;

  for (const it of missingActiveItems) {
    archiveCount++;
    previewRows.push({
      row_num: null,
      mode: 'archive',
      selected: defaultArchiveSelected,
      matched_by: 'missing',
      match_note: '업로드한 엑셀에서 제외됨 (보관/비활성화 예정)',
      payload: {
        id: it.id,
        child_id: it.child_id,
        target_label: it.child_name || '전체 공통',
        category: it.category || '생활',
        title: it.title,
        description: it.description || '',
        bonus_amount: Number(it.bonus_amount || 0),
        bonus_minutes: Number(it.bonus_minutes || 0),
        penalty_amount: Number(it.penalty_amount || 0),
        penalty_minutes: Number(it.penalty_minutes || 0),
        cycle: it.cycle || 'daily',
        target_count: Math.max(1, Number(it.target_count || 1)),
        start_date: it.start_date || '',
        end_date: it.end_date || null,
        requires_parent_confirm: it.requires_parent_confirm ? 1 : 0,
        is_active: 0,
      },
      diffs: [{ field: 'is_active', label: '사용여부', before: 1, after: 0 }],
      errors: [],
    });
  }

  return {
    summary: {
      total_rows: previewRows.length,
      create_count: createCount,
      update_count: updateCount,
      archive_count: archiveCount,
      archive_selected_count: defaultArchiveSelected ? archiveCount : 0,
      unchanged_count: unchangedCount,
      error_count: errorCount,
    },
    rows: previewRows,
  };
}

export function commitPraiseExcelImport(rows, actorName, nowMs = Date.now()) {
  if (!Array.isArray(rows)) throw createPraiseError(400, '적용할 엑셀 데이터가 올바르지 않습니다.');
  let created = 0;
  let updated = 0;
  let archived = 0;
  let skipped = 0;

  db.exec('BEGIN;');
  try {
    const existingByKey = buildExistingByKeyMap(getAllPraiseItems({ includeInactive: true }));

    for (const r of rows) {
      if (!r || !r.payload) continue;
      if (r.mode === 'create') {
        const key = makeItemMatchKey(r.payload.child_id ?? null, r.payload.title);
        const dup = existingByKey.get(key);
        if (dup) {
          const exist = getPraiseItemById(dup.item.id);
          if (exist) {
            const candidate = {
              ...exist,
              ...r.payload,
              id: exist.id,
              title: exist.title,
              is_active: r.payload.is_active != null ? (r.payload.is_active ? 1 : 0) : exist.is_active,
              requires_parent_confirm:
                r.payload.requires_parent_confirm != null
                  ? r.payload.requires_parent_confirm
                    ? 1
                    : 0
                  : exist.requires_parent_confirm,
            };
            const diffs = computeDiff(exist, candidate, DIFF_FIELDS);
            if (diffs.length > 0) {
              const upd = updatePraiseItem(exist.id, candidate, actorName, 'excel_import', nowMs, {
                action: 'bulk_import',
                reason: `엑셀 자동 매칭 수정 (행 ${r.row_num || ''}, 중복 방지 #${exist.id})`,
              });
              existingByKey.set(key, { item: upd, count: dup.count });
              updated++;
            } else {
              skipped++;
            }
            continue;
          }
        }
        const createdItem = createPraiseItem(r.payload, actorName, 'excel_import', nowMs, {
          action: 'bulk_import',
          reason: `엑셀 일괄 등록 (행 ${r.row_num || ''})`,
        });
        existingByKey.set(makeItemMatchKey(createdItem.child_id, createdItem.title), {
          item: createdItem,
          count: 1,
        });
        created++;
      } else if (r.mode === 'update' && r.payload.id) {
        const exist = getPraiseItemById(Number(r.payload.id));
        if (exist) {
          const upd = updatePraiseItem(exist.id, r.payload, actorName, 'excel_import', nowMs, {
            action: 'bulk_import',
            reason: `엑셀 일괄 수정 (행 ${r.row_num || ''})`,
          });
          existingByKey.set(makeItemMatchKey(upd.child_id, upd.title), { item: upd, count: 1 });
          updated++;
        }
      } else if (r.mode === 'archive' && r.payload.id) {
        if (r.selected === false) {
          skipped++;
          continue;
        }
        const exist = getPraiseItemById(Number(r.payload.id));
        if (exist && exist.is_active) {
          const arch = archivePraiseItem(exist.id, actorName, 'excel_import', nowMs);
          existingByKey.set(makeItemMatchKey(arch.child_id, arch.title), { item: arch, count: 1 });
          archived++;
        } else {
          skipped++;
        }
      }
    }
    db.exec('COMMIT;');
  } catch (err) {
    db.exec('ROLLBACK;');
    throw err;
  }

  return { ok: true, created, updated, archived, skipped };
}
