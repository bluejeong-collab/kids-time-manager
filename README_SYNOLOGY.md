# 주말 미디어·게임 사용시간 관리 (Kids Time Manager)

시놀로지 **DS216+ (DSM 7.2.2 · RAM 8GB · Container Manager)** 환경과 **가족 모바일 기기(갤럭시 폴드8 · 아이폰 16 프로 · 아이폰 12 미니 2대)**에 맞춰 설계한 자체 호스팅 PWA입니다.

- **초기 등록 자녀**: 첫째 `정지우` (주말 기본 240분), 둘째 `정준우` (주말 기본 240분)
- **초기 부모 PIN**: `1234` (첫 로그인 후 `설정` 탭에서 꼭 변경해 주세요)
- **초기 포트**: 컨테이너 내부 `3000` → 시놀로지 호스트 `3100` (기존 Home Assistant `8123` 포트와 충돌 없음)
- **데이터 저장**: `./data` 폴더에 SQLite DB(`app.db`), VAPID 알림 키(`vapid.json`), 세션/WebAuthn 비밀키(`secrets.json`) 영구 보관

---

## 1. 시놀로지 NAS 준비 및 Docker 실행 (Container Manager)

### 1-1. 자동 업데이트 방식 (추천 · NAS 직접 빌드 불필요)
GitHub `main` 브랜치에 변경이 반영되면 GitHub Actions가 자동으로 테스트 후 `linux/amd64` Docker 이미지를 빌드해 `ghcr.io/bluejeong-collab/kids-time-manager:latest`에 배포합니다.  
동봉된 `docker-compose.yml`에는 **`com.centurylinklabs.watchtower.enable=true`** 라벨이 지정되어 있어, 함께 실행되는 `watchtower` 컨테이너가 **오직 `kids-time-manager`만 2분마다 체크해 자동 업데이트**합니다 *(기존 Home Assistant 등 다른 컨테이너는 건드리지 않습니다)*.

1. DSM **File Station**에서 `/docker/kids-time-manager` 폴더와 그 안의 빈 `data` 폴더(`/docker/kids-time-manager/data`)를 확인합니다.
2. `docker-compose.yml` 파일만 해당 폴더에 넣으면 별도 소스 업로드·NAS 빌드 없이 바로 실행할 수 있습니다.

> **참고 (로컬 직접 빌드 필요 시)**: 오프라인 환경 등에서 직접 빌드하려면 `docker-compose.yml`의 `image:` 줄을 주석 처리하고 `# build: .` 주석을 해제한 뒤 전체 소스를 업로드해 `docker compose up -d --build`로 실행할 수 있습니다.

### 1-2. Container Manager UI로 실행하기
1. DSM에서 **Container Manager** 실행 → 왼쪽 **프로젝트(Project)** 메뉴 → **생성(Create)** 클릭 *(기존 프로젝트가 있다면 삭제 후 같은 이름으로 다시 생성해도 `data/` 폴더는 그대로 유지됩니다)*.
2. 아래와 같이 입력합니다:
   - **프로젝트 이름**: `kids-time-manager` *(또는 기존 프로젝트명 `kidstimemanager`)*
   - **경로**: `/docker/kids-time-manager`
   - **소스**: `기존 docker-compose.yml을 사용하여 생성` 선택 (또는 `docker-compose.yml 생성`에 내용 붙여넣기)
3. **다음**을 눌러 웹 포털 설정은 건너뛰고 완료하면 GHCR에서 이미지를 내려받아 `kids-time-manager`와 `kids-time-manager-watchtower`가 자동 시작됩니다.
4. 브라우저에서 `http://NAS_내부_IP:3100/api/health` 접속 시 `{"ok":true,...}`가 나오면 정상 작동 중입니다.

---

## 2. 외부 HTTPS 도메인 연결 (`*.synology.me` + 역방향 프록시)

iPhone PWA 홈 화면 설치, 웹 푸시 알림, 지문/Face ID(WebAuthn)는 **반드시 HTTPS 환경**에서만 동작합니다.  
기존 Home Assistant 도메인(`ha.이름.synology.me` 또는 `이름.synology.me`)과 분리하여 **자녀 휴대폰에서 Home Assistant나 다른 서비스에 접근하지 못하도록 전용 서브도메인**을 연결하는 것을 권장합니다.

### 2-1. 와일드카드 Let's Encrypt 인증서 확인/발급
1. **DSM 제어판 > 보안 > 인증서 > 추가 > 새 인증서 추가 > Let's Encrypt에서 인증서 얻기**
2. 도메인 이름: `yourname.synology.me` (본인의 시놀로지 DDNS 주소)
3. **주제 대체 이름(SAN)** 에 **`*.yourname.synology.me`** 입력 후 발급/갱신  
   *(이미 와일드카드 인증서가 있다면 새로 발급하지 않고 그대로 2-3단계에서 할당만 하면 됩니다.)*

### 2-2. 역방향 프록시 설정
1. **DSM 제어판 > 로그인 포털 > 고급 > 역방향 프록시 > 생성**
2. **일반** 탭:
   - **역방향 프록시 이름**: `Kids Time Manager`
   - **원본**: 프로토콜 `HTTPS` / 호스트 이름 `time.yourname.synology.me` / 포트 `443` / **HSTS 활성화 체크**
   - **대상**: 프로토콜 `HTTP` / 호스트 이름 `localhost` / 포트 `3100`
3. **사용자 지정 머리글(Custom Header)** 탭 *(매우 중요)*:
   - **생성** 클릭 → 드롭다운에서 **`WebSocket`** 선택 (`Upgrade`, `Connection` 헤더 자동 추가 — 실시간 SSE 연결 유지에 필요)
4. 저장 후 **DSM 제어판 > 보안 > 인증서 > 설정**에서 `time.yourname.synology.me` 항목의 인증서를 `*.yourname.synology.me` 인증서로 지정합니다.

> **참고**: `docker-compose.yml`의 `APP_ORIGIN`은 비워두어도 역방향 프록시 헤더(`X-Forwarded-Proto`, `Host`)를 자동으로 인식합니다. WebAuthn 생체인증 도메인을 고정하고 싶다면 `APP_ORIGIN=https://time.yourname.synology.me` 주석을 해제해 주세요.

---

## 3. 자녀용 폰 · 태블릿 설정

### 3-1. 자녀용 아이폰 12 미니 설정 (사파리 차단은 유지하면서 앱만 사용)

아이폰에서 `Safari` 자체를 아예 꺼버리면 iOS 정책상 홈 화면에 추가한 웹앱(PWA)도 실행할 수 없습니다.  
대신 **스크린 타임 > 허용된 웹사이트만** 기능을 사용하면 **사파리를 켜두더라도 우리 시간 관리 앱 주소 외 모든 사이트/검색을 100% 차단**할 수 있습니다.

1. 부모 기기에서 `https://time.yourname.synology.me/parent` 접속 후 로그인합니다.
2. **설정 · 연동 > 자녀 폰 전용 접속 링크**에서 첫째 `정지우` · 둘째 `정준우` 링크(`/c/...`)를 확인합니다.
3. 각 자녀의 **아이폰 12 미니**에서 **설정 > 스크린 타임 > 콘텐츠 및 개인정보 보호 제한**:
   - **허용된 앱**: `Safari`를 **켬(ON)** 으로 변경
   - **콘텐츠 제한 > 웹 콘텐츠**: **`허용된 웹사이트만`** 선택 → **웹사이트 추가**에 아래 주소만 등록 *(기존 기본 북마크들은 삭제)*:
     - 제목: `주말 시간 관리`
     - URL: `https://time.yourname.synology.me`
4. 자녀 아이폰의 Safari를 열고 해당 자녀의 전용 링크(`https://time.yourname.synology.me/c/토큰`)에 접속합니다.
5. 하단 공유 버튼(⬆️) → **`홈 화면에 추가`** → 이름(`지우 시간` 또는 `준우 시간`) 확인 후 추가합니다.
   *(Safari를 다른 앱 폴더에 넣어두고 자녀는 홈 화면 아이콘만 누르도록 안내하면 더 깔끔합니다.)*
6. **홈 화면 아이콘으로 실행**한 뒤 상단 **`🔔 알림 켜기`** 버튼을 눌러 iOS 알림 권한을 허용합니다.  
   *(주의: iOS는 반드시 Safari 탭이 아닌 **홈 화면에 추가된 앱** 내부에서 눌러야 푸시 알림이 활성화됩니다.)*

### 3-2. 아이패드(기본: 정준우) · 안드로이드 패드(기본: 정지우) 설정 및 공용 전환

태블릿 전용 링크(`/t/...`)를 사용하면 **평소에는 지정된 자녀 전용**으로 동작하고, 필요할 때만 부모 화면에서 **`공용 켜기`**를 눌러 두 아이가 함께 쓸 수 있습니다. (패드에서 시작하고 아이폰에서 끄는 것도 실시간 동기화됩니다.)

1. 부모 앱 **`⚙️ 설정 · 연동 > 태블릿 접속 링크`**에서 **아이패드(기본: 정준우)** / **안드로이드 패드(기본: 정지우)** 주소를 복사합니다.
2. **아이패드 (기본: 정준우)**:
   - 위 아이폰과 동일하게 스크린 타임 `허용된 웹사이트만` 설정을 적용하고, Safari에서 아이패드 링크(`/t/...`) 접속 → 공유(⬆️) → **`홈 화면에 추가`** → 홈 화면 앱 실행 후 **`알림 켜기`**를 허용합니다.
3. **안드로이드 패드 (기본: 정지우)**:
   - Chrome에서 안드로이드 패드 링크(`/t/...`) 접속 → 우측 상단 `⋮` → **`앱 설치` / `홈 화면에 추가`** → 실행 후 **`알림 켜기`**를 허용합니다.
   - *(Family Link 사용 시 Chrome 허용 사이트 목록에 `https://time.yourname.synology.me`를 추가하세요.)*
4. **가끔 공용으로 쓸 때**:
   - 부모 앱 **`현황 관리`** 하단 **태블릿 공용 사용** 카드에서 해당 패드의 **`공용 꺼짐` → `공용 켜짐`** 버튼을 누르면 즉시 태블릿 상단에 자녀 전환 버튼이 나타납니다. 다 쓴 뒤 다시 **`공용 켜짐` → `공용 꺼짐`** 으로 잠글 수 있습니다.

---

## 4. 부모용 기기 설정 (갤럭시 폴드8 · 아이폰 16 프로)

두 부모 기기 모두 같은 `/parent` 주소를 사용하며, 로그인 시 **"아빠" / "엄마" 선택 + 지문/Face ID 등록 + 실시간 웹 푸시 알림**을 각각 등록할 수 있습니다.

### 4-1. 아빠 (갤럭시 폴드8)
1. Chrome 브라우저에서 `https://time.yourname.synology.me/parent` 접속
2. 우측 상단 `⋮` 메뉴 → **`홈 화면에 추가` / `앱 설치`**
3. 설치된 앱에서 `아빠` 선택 후 초기 PIN(`1234`)으로 로그인
4. 상단 **`🔔 알림 켜기`** 터치 (자녀 시작·10분/5분 전·만료·초과 5분 반복·종료 실시간 수신)
5. **`⚙️ 설정`** 탭 → **`PIN 변경`** 으로 안전한 번호로 변경 후, **`👆 지문 / 생체인증 등록`** 버튼으로 갤럭시 지문(Passkey) 등록

### 4-2. 엄마 (아이폰 16 프로)
1. Safari에서 `https://time.yourname.synology.me/parent` 접속 → 공유(⬆️) → **`홈 화면에 추가`**
2. 홈 화면 앱 실행 → `엄마` 선택 → 변경된 부모 PIN으로 로그인
3. 상단 **`🔔 알림 켜기`** 허용 → **`⚙️ 설정`** 탭에서 **`👆 지문 / Face ID 등록`**

> 이후에는 두 분 모두 PIN 입력 화면에서 **지문 또는 Face ID 버튼**만으로 1초 만에 잠금 해제할 수 있습니다.

---

## 5. 운영 규칙 요약

- **주간 계산**: 매주 **월요일 00:00 ~ 일요일 23:59 (KST)** 기준
- **사용 가능 요일**: 기본 **토·일요일**, 부모가 추가한 **공휴일/쉬는 날**, 또는 자녀별 **`평일 예외 허용`** 이 켜진 경우에만 자녀가 시작 버튼을 누를 수 있음
- **시작 전 사전 입력 필수**: 카테고리(`미디어` / `게임`), 예상 사용 시간(남은 시간 이내), 세부 내용 입력 후 시작
- **실시간 경고 알림 및 1분 정상 종료 유예**: 종료 **10분 전 → 5분 전 → 예정 시간 도달(0분 종료 알림)** 순으로 알리며, **종료 예정 시각 후 최대 1분(60초) 이내**에 미디어를 끄고 종료 버튼을 누르면 초과로 보지 않고 **정상 종료** 처리됩니다(주간 사용 시간은 실제 경과 시간 기준 차감). 1분을 넘기면 붉은 초과 경고 화면으로 전환되며 설정 간격(기본 5분)마다 반복 경고가 전송됩니다.
- **종료 시 수정**: 시작할 때 적어둔 항목/내용이 미리 채워져 있으며 실제 한 내용으로 수정 후 종료 가능
- **일요일 20:00 이월 선택 & 월요일 00:00 리셋**: 일요일 20:00 이후 잔여/초과 시간이 0이 아니면 부모 대시보드에 **[다음 주에 이월]** / **[이월 안 함(0분 리셋)]** 선택 카드가 표시되며(미선택 시 이월 안 함), 월요일 00:00에 20:00~23:59 사이 변동분까지 최종 반영해 새 주 타임라인에 이월 내역을 자동 기록

---

## 6. Home Assistant (HA) 연동 가이드 (선택)

이미 NAS에서 Docker로 Home Assistant를 운영 중이므로, 자녀가 사용을 시작·종료하거나 시간이 초과될 때 집 안 스피커(TTS)나 가족 6개 기기(HA Companion)로 알림을 보낼 수 있습니다.  
부모 화면 **`⚙️ 설정 · 연동 > 알림·소리 > 가족 · 기기별 알림 · HA 소리 제어`**에서 대상(**`아빠`**, **`엄마`**, **`정지우 핸드폰`**, **`정준우 핸드폰`**, **`아이패드`**, **`안드로이드 패드`**)별로 아래 **3가지**를 완전히 독립적으로 켜고 끌 수 있습니다.
- **앱 알림**: 이 웹/PWA 앱이 직접 보내는 웹 푸시 알림
- **HA 알림**: Home Assistant 모바일 앱 알림 배너 수신 여부
- **HA 소리**: Home Assistant 알림음·음성(TTS) 재생 여부 (`HA 알림`을 끄고 `HA 소리`만 켜는 것도 가능)

> **💡 iPhone · Android에서 "HA 알림 빼고 소리만(방법 B)" 쓰는 법**
> - **iPhone / iPad (`지우` · `준우` · `엄마` · `아이패드`)**: iPhone/iPad **설정 > 알림 > Home Assistant**에서 `잠금 화면`·`알림 센터`·`배너` 체크를 끄고 **사운드**만 켜 두세요. YAML에서 **`HA 알림 OFF + HA 소리 ON`** 및 **`test_webhook`(소리 테스트)** 은 항상 **`critical: 0`** 으로 전송되므로 화면 배너 없이 복사한 `.wav` 소리만 재생됩니다. *(단, Apple 정책상 `critical: 0`은 무음 스위치/집중모드를 뚫지 못하므로 벨소리 켜짐 상태여야 하며, `HA 알림 ON + HA 소리 ON`의 종료/초과 시에만 `critical: 1`이 적용됩니다.)*
> - **Android (`아빠` · `안드로이드 패드`)**: 두 기기 모두 효과음 대신 **TTS 한국어 음성**으로 안내하며, `HA 알림 ON + HA 소리 ON`은 무음 알림(`silent` 채널) + `TTS`, `HA 알림 OFF + HA 소리 ON`은 배너 없이 `TTS`만(`media_stream: alarm_stream`) 재생합니다.

1. Home Assistant **설정 > 자동화 및 장면 > 자동화 만들기** 우측 상단 `⋮` → **YAML로 편집**을 누르고 아래 전체 자동화를 붙여넣습니다.
2. 부모 앱 **`⚙️ 설정 · 연동 > HA 연동`** 탭의 **Home Assistant Webhook** 항목에 URL을 입력하고 활성화합니다:
   ```
   http://NAS_내부_IP:8123/api/webhook/kids_time_alert
   ```
   *(같은 NAS 내부 포트 `8123`을 그대로 호출하거나, 외부 도메인 `https://ha.yourname.synology.me/api/webhook/kids_time_alert` 사용 가능. 원하면 `대상별 개별 Webhook URL`에서 부모 공용/아빠/엄마/지우폰/준우폰/태블릿용 Webhook을 따로 분리할 수도 있습니다.)*
3. 아래 YAML에는 확인된 기기 ID(`notify.mobile_app_fold8`, `notify.mobile_app_jiu_iphone`, `notify.mobile_app_junu_iphone`, `notify.mobile_app_jeonghongsigyi_ipad`, `notify.mobile_app_t65_row`), 폴드8·안드로이드 패드 **TTS 음성**, 이벤트별 iOS 커스텀 사운드(`01_start.wav` ~ `05_overtime.wav`), 그리고 **테스트 및 `HA 알림 OFF` 시 `critical: 0`** 규칙이 반영되어 있습니다. 엄마 기기(`notify.mobile_app_iphone_16_pro`)만 HA 앱 설치·엔티티명과 일치하는지 확인해 주세요:
   ```yaml
   alias: 주말 시간 관리 알림 (6개 기기 · 앱/HA 알림/HA 소리 독립 제어)
   description: kids-time-manager 웹훅을 받아 아빠·엄마·지우폰·준우폰·아이패드·안드로이드패드 알림 및 소리/TTS 독립 제어
   mode: queued
   max: 10
   triggers:
     - trigger: webhook
       webhook_id: kids_time_alert
       allowed_methods:
         - POST
       local_only: false
   actions:
     - variables:
         payload: "{{ trigger.json }}"
         evt: "{{ payload.event | default('') }}"
         title: "{{ payload.title | default('주말 시간 관리 알림') }}"
         message: "{{ payload.message | default('') }}"
         tts_msg: >-
           {% set cname = payload.child_name | default('') %}
           {{ (cname ~ '. ' ~ message) if cname else message }}
         # test_webhook 및 일반 이벤트·HA 알림 OFF 시 일반 알림(sound 문자열) 사용, HA 알림 ON + 종료/초과만 critical: 1
         is_urgent: "{{ evt in ['overtime_reached', 'overtime_repeat'] }}"
         ios_sound: >-
           {{ {
             'test_webhook': '01_start.wav',
             'session_started': '01_start.wav',
             'warning_10m': '02_warn_10m.wav',
             'warning_5m': '03_warn_5m.wav',
             'overtime_reached': '04_time_end.wav',
             'overtime_repeat': '05_overtime.wav'
           }.get(evt, 'default') }}
         ios_volume: >-
           {{ {
             'test_webhook': 1.0,
             'session_started': 0.6,
             'warning_10m': 0.7,
             'warning_5m': 0.8,
             'overtime_reached': 1.0,
             'overtime_repeat': 1.0
           }.get(evt, 0.6) }}
         notify_dad: "{{ payload.notify_dad | default(false) }}"
         sound_dad: "{{ payload.sound_dad | default(false) }}"
         notify_mom: "{{ payload.notify_mom | default(false) }}"
         sound_mom: "{{ payload.sound_mom | default(false) }}"
         notify_jiwoo_phone: "{{ payload.notify_jiwoo_phone | default(false) }}"
         sound_jiwoo_phone: "{{ payload.sound_jiwoo_phone | default(false) }}"
         notify_junwoo_phone: "{{ payload.notify_junwoo_phone | default(false) }}"
         sound_junwoo_phone: "{{ payload.sound_junwoo_phone | default(false) }}"
         notify_ipad: "{{ payload.notify_ipad | default(false) }}"
         sound_ipad: "{{ payload.sound_ipad | default(false) }}"
         notify_android_pad: "{{ payload.notify_android_pad | default(false) }}"
         sound_android_pad: "{{ payload.sound_android_pad | default(false) }}"

     # 1) 아빠 (Android - notify.mobile_app_fold8 · 효과음 대신 TTS 음성)
     - choose:
         - conditions:
             - condition: template
               value_template: "{{ notify_dad and sound_dad }}"
           sequence:
             - action: notify.mobile_app_fold8
               data:
                 title: "{{ title }}"
                 message: "{{ message }}"
                 data:
                   channel: silent
                   importance: low
             - action: notify.mobile_app_fold8
               data:
                 message: TTS
                 data:
                   ttl: 0
                   priority: high
                   media_stream: alarm_stream
                   tts_text: "{{ tts_msg }}"
         - conditions:
             - condition: template
               value_template: "{{ notify_dad and not sound_dad }}"
           sequence:
             - action: notify.mobile_app_fold8
               data:
                 title: "{{ title }}"
                 message: "{{ message }}"
                 data:
                   channel: silent
                   importance: low
         - conditions:
             - condition: template
               value_template: "{{ not notify_dad and sound_dad }}"
           sequence:
             # 방법 B: 배너 없이 TTS 음성만 재생
             - action: notify.mobile_app_fold8
               data:
                 message: TTS
                 data:
                   ttl: 0
                   priority: high
                   media_stream: alarm_stream
                   tts_text: "{{ tts_msg }}"

     # 2) 엄마 (iOS - HA 앱 등록 후 실제 mobile_app_* 이름 확인 필요)
     - if:
         - condition: template
           value_template: "{{ sound_mom }}"
       then:
         # HA 알림 ON + 종료/초과만 critical: 1, 그 외(test_webhook·일반 이벤트·HA 알림 OFF)는 APNs 일반 sound 문자열 사용
         - if:
             - condition: template
               value_template: "{{ is_urgent and notify_mom }}"
           then:
             - action: notify.mobile_app_iphone_16_pro
               data:
                 title: "{{ title }}"
                 message: "{{ message }}"
                 data:
                   push:
                     sound:
                       name: "{{ ios_sound }}"
                       critical: 1
                       volume: "{{ ios_volume | float }}"
           else:
             - action: notify.mobile_app_iphone_16_pro
               data:
                 title: "{{ title }}"
                 message: "{{ message }}"
                 data:
                   push:
                     sound: "{{ ios_sound }}"
       else:
         - if:
             - condition: template
               value_template: "{{ notify_mom }}"
           then:
             - action: notify.mobile_app_iphone_16_pro
               data:
                 title: "{{ title }}"
                 message: "{{ message }}"
                 data:
                   push:
                     sound: none

     # 3) 지우 핸드폰 (iOS - notify.mobile_app_jiu_iphone)
     - if:
         - condition: template
           value_template: "{{ sound_jiwoo_phone }}"
       then:
         - if:
             - condition: template
               value_template: "{{ is_urgent and notify_jiwoo_phone }}"
           then:
             - action: notify.mobile_app_jiu_iphone
               data:
                 title: "{{ title }}"
                 message: "{{ message }}"
                 data:
                   push:
                     sound:
                       name: "{{ ios_sound }}"
                       critical: 1
                       volume: "{{ ios_volume | float }}"
           else:
             - action: notify.mobile_app_jiu_iphone
               data:
                 title: "{{ title }}"
                 message: "{{ message }}"
                 data:
                   push:
                     sound: "{{ ios_sound }}"
         # 지우 방 스피커 TTS (사용 시 주석 해제)
         # - action: tts.speak
         #   target:
         #     entity_id: tts.google_translate_ko_kr
         #   data:
         #     media_player_entity_id: media_player.jiwoo_room_speaker
         #     message: "{{ tts_msg }}"
       else:
         - if:
             - condition: template
               value_template: "{{ notify_jiwoo_phone }}"
           then:
             - action: notify.mobile_app_jiu_iphone
               data:
                 title: "{{ title }}"
                 message: "{{ message }}"
                 data:
                   push:
                     sound: none

     # 4) 준우 핸드폰 (iOS - notify.mobile_app_junu_iphone)
     - if:
         - condition: template
           value_template: "{{ sound_junwoo_phone }}"
       then:
         - if:
             - condition: template
               value_template: "{{ is_urgent and notify_junwoo_phone }}"
           then:
             - action: notify.mobile_app_junu_iphone
               data:
                 title: "{{ title }}"
                 message: "{{ message }}"
                 data:
                   push:
                     sound:
                       name: "{{ ios_sound }}"
                       critical: 1
                       volume: "{{ ios_volume | float }}"
           else:
             - action: notify.mobile_app_junu_iphone
               data:
                 title: "{{ title }}"
                 message: "{{ message }}"
                 data:
                   push:
                     sound: "{{ ios_sound }}"
         # 준우 방 스피커 TTS (사용 시 주석 해제)
         # - action: tts.speak
         #   target:
         #     entity_id: tts.google_translate_ko_kr
         #   data:
         #     media_player_entity_id: media_player.junwoo_room_speaker
         #     message: "{{ tts_msg }}"
       else:
         - if:
             - condition: template
               value_template: "{{ notify_junwoo_phone }}"
           then:
             - action: notify.mobile_app_junu_iphone
               data:
                 title: "{{ title }}"
                 message: "{{ message }}"
                 data:
                   push:
                     sound: none

     # 5) 아이패드 (iOS - notify.mobile_app_jeonghongsigyi_ipad)
     - if:
         - condition: template
           value_template: "{{ sound_ipad }}"
       then:
         - if:
             - condition: template
               value_template: "{{ is_urgent and notify_ipad }}"
           then:
             - action: notify.mobile_app_jeonghongsigyi_ipad
               data:
                 title: "{{ title }}"
                 message: "{{ message }}"
                 data:
                   push:
                     sound:
                       name: "{{ ios_sound }}"
                       critical: 1
                       volume: "{{ ios_volume | float }}"
           else:
             - action: notify.mobile_app_jeonghongsigyi_ipad
               data:
                 title: "{{ title }}"
                 message: "{{ message }}"
                 data:
                   push:
                     sound: "{{ ios_sound }}"
       else:
         - if:
             - condition: template
               value_template: "{{ notify_ipad }}"
           then:
             - action: notify.mobile_app_jeonghongsigyi_ipad
               data:
                 title: "{{ title }}"
                 message: "{{ message }}"
                 data:
                   push:
                     sound: none

     # 6) 안드로이드 패드 (Android - notify.mobile_app_t65_row · 효과음 대신 TTS 음성)
     - choose:
         - conditions:
             - condition: template
               value_template: "{{ notify_android_pad and sound_android_pad }}"
           sequence:
             - action: notify.mobile_app_t65_row
               data:
                 title: "{{ title }}"
                 message: "{{ message }}"
                 data:
                   channel: silent
                   importance: low
             - action: notify.mobile_app_t65_row
               data:
                 message: TTS
                 data:
                   ttl: 0
                   priority: high
                   media_stream: alarm_stream
                   tts_text: "{{ tts_msg }}"
         - conditions:
             - condition: template
               value_template: "{{ notify_android_pad and not sound_android_pad }}"
           sequence:
             - action: notify.mobile_app_t65_row
               data:
                 title: "{{ title }}"
                 message: "{{ message }}"
                 data:
                   channel: silent
                   importance: low
         - conditions:
             - condition: template
               value_template: "{{ not notify_android_pad and sound_android_pad }}"
           sequence:
             # 방법 B: 배너 없이 알람 스트림 TTS 음성만 재생
             - action: notify.mobile_app_t65_row
               data:
                 message: TTS
                 data:
                   ttl: 0
                   priority: high
                   media_stream: alarm_stream
                   tts_text: "{{ tts_msg }}"
   ```

---

## 7. 백업 및 무인 자동 업데이트

- **중요 데이터 백업**: `/docker/kids-time-manager/data/` 폴더만 주기적으로 Synology Hyper Backup 등에 포함하면 모든 사용 기록, 주간 이월 이력, VAPID 푸시 키, 부모/자녀 설정이 그대로 보존됩니다.
- **무인 자동 업데이트**: GitHub `main` 브랜치에 새 커밋이 반영되면 GitHub Actions가 테스트·빌드(`linux/amd64`) 후 GHCR에 푸시하고, NAS의 `kids-time-manager-watchtower` 컨테이너가 **2분 간격으로 확인해 `kids-time-manager`만 기존 `./data`를 유지한 채 최신 버전으로 자동 교체**합니다.
- **수동 즉시 업데이트 (원할 때)**: DSM Container Manager > 프로젝트 > `kids-time-manager` > **작업 > 이미지 업데이트** 또는 **다시 만들기**를 누르면 기다리지 않고 즉시 반영할 수 있습니다.
