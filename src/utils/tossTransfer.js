// Toss app transfer deep link & Korean bank helpers for allowance settlement

export const ACCOUNT_TYPE_OPTIONS = [
  {
    value: 'youth_card',
    label: '토스 유스카드',
    shortLabel: '유스카드',
    defaultBank: '',
    hint: '자녀 토스 앱 → 토스머니 → 내역보기에서 확인한 충전용 가상계좌 은행·번호를 입력하세요.',
  },
  {
    value: 'kids_account',
    label: '토스뱅크 아이통장',
    shortLabel: '아이통장',
    defaultBank: '토스뱅크',
    hint: '토스뱅크 아이통장 계좌번호를 입력하세요 (은행: 토스뱅크).',
  },
  {
    value: 'other',
    label: '일반 은행 계좌',
    shortLabel: '일반계좌',
    defaultBank: '',
    hint: '송금받을 은행과 계좌번호를 입력하세요.',
  },
];

export const ACCOUNT_TYPE_LABELS = {
  youth_card: '유스카드',
  kids_account: '아이통장',
  other: '일반계좌',
};

export const BANK_OPTIONS = [
  '토스뱅크',
  '하나은행',
  'KB국민은행',
  '신한은행',
  '우리은행',
  'NH농협은행',
  '카카오뱅크',
  '케이뱅크',
  'IBK기업은행',
  'SC제일은행',
  '우체국',
  '새마을금고',
  '신협',
  '부산은행',
  '대구은행',
  '광주은행',
  '전북은행',
  '경남은행',
  '제주은행',
  '수협은행',
  '산업은행',
];

const TOSS_BANK_NAME_MAP = {
  'KB국민은행': '국민은행',
  '국민': '국민은행',
  'NH농협은행': '농협',
  '농협은행': '농협',
  'IBK기업은행': '기업은행',
  'KEB하나은행': '하나은행',
  '하나': '하나은행',
  '신한': '신한은행',
  '우리': '우리은행',
  '토스': '토스뱅크',
  '카카오': '카카오뱅크',
  '케이': '케이뱅크',
};

export function normalizeTossBankName(bankName) {
  const trimmed = String(bankName || '').trim();
  if (!trimmed) return '';
  return TOSS_BANK_NAME_MAP[trimmed] || trimmed;
}

export function cleanAccountDigits(accountNumber) {
  return String(accountNumber || '').replace(/[^0-9]/g, '');
}

export function maskAccountTail(accountNumber) {
  const digits = cleanAccountDigits(accountNumber);
  if (digits.length <= 4) return digits;
  return `··${digits.slice(-4)}`;
}

export function buildTossSendUrl({ bankName, accountNumber, amount }) {
  const bank = normalizeTossBankName(bankName);
  const accountNo = cleanAccountDigits(accountNumber);
  const amt = Math.max(0, Math.round(Number(amount || 0)));
  if (!bank || !accountNo || amt <= 0) return '';
  const params = new URLSearchParams();
  params.set('bank', bank);
  params.set('accountNo', accountNo);
  params.set('amount', String(amt));
  return `supertoss://send?${params.toString()}`;
}

export function isMobileDevice() {
  if (typeof navigator === 'undefined') return false;
  return /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent || '');
}
