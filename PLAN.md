# agentstar.me — 프라이빗 디지털 자산 보유 증명 포털 (Proof of Reserves) 기획서

## 1. 프로젝트 개요 및 목적
- **도메인**: `https://agentstar.me` (기존 GitHub Pages 저장소 `mr-zero2026/agentstar-site` 리뉴얼, 기존 사이트는 `backup/legacy-site` 브랜치에 원형 보존)
- **핵심 목적**: 외부 기관, 파트너, 거래 상대방, 투자자 등에게 **지정된 2개의 이더리움(ETH) 메인넷 주소에 실제 자산이 보유되어 있음**과 **기간별 잔액 변동 추이·실시간 원화(KRW)/달러(USD) 평가액**을 객관적·투명하게 증명하는 전용 프라이빗 포털
- **접근 통제**: 불특정 다수에게 자산 규모와 지갑 주소가 무분별하게 노출되지 않도록 **최초 접속 시 비밀번호 인증(Password Gate)** 을 필수 적용

---

## 2. 핵심 보안 설계 (Zero-Knowledge Client-Side Vault)
정적 호스팅(GitHub Pages / Cloudflare Pages) 환경에서는 단순 `if (pw === "1234")` 방식의 로그인을 쓰면 소스 보기(F12)로 비밀번호와 이더리움 주소가 즉시 노출됩니다. 이를 근본적으로 방지하기 위해 **클라이언트 측 AES-256-GCM 복호화 게이트**를 적용합니다.

1. **암호화된 설정 저장 (`js/vault-config.js`)**
   - 2개의 이더리움 주소, 소유자 표기명, 지갑 라벨, 소유권 서명 데이터(EIP-191)를 JSON으로 구성한 뒤,
   - 관리자 비밀번호로부터 **PBKDF2-HMAC-SHA256 (210,000회 반복 + 랜덤 16바이트 Salt)** 으로 256비트 대칭키를 유도하고,
   - **AES-256-GCM (랜덤 12바이트 IV)** 으로 암호화한 결과물(Ciphertext)만 배포 파일에 포함합니다.
   - 따라서 **비밀번호를 모르면 HTML/JS 소스를 모두 분석해도 이더리움 주소 자체를 알아낼 수 없습니다.**
2. **메모리 전용 복호화 & 세션 보호**
   - 올바른 비밀번호를 입력하면 브라우저 Web Crypto API로 메모리 내에서만 주소가 복호화되며, 즉시 온체인 실시간 조회가 시작됩니다.
   - `sessionStorage` 유지(브라우저 탭을 닫으면 자동 잠금) 및 상단 **즉시 잠금(Lock)** 버튼 제공.
   - 연속 오입력 시 지연 시간(Backoff) 적용으로 무차별 대입 공격 완화.
3. **향후 서버사이드 보안 확장 옵션 (선택)**
   - 도메인이 이미 Cloudflare DNS를 경유하므로, 원할 경우 Cloudflare Zero Trust Access(이메일 OTP / 일회성 액세스 코드) 또는 Cloudflare Pages Functions로 2중 잠금을 무비용으로 추가 가능.

---

## 3. 외부 신뢰도 확보를 위한 4중 검증 체계 (Proof of Reserves)

| 검증 레이어 | 구현 방식 | 외부 열람자 확인 포인트 |
| :--- | :--- | :--- |
| **① 실시간 온체인 잔액 검증** | 이더리움 메인넷 퍼블릭 RPC(`PublicNode`, `LlamaRPC`, `1RPC` 다중 폴백)에 `eth_getBalance` + `eth_blockNumber` 직접 호출 | 조작 불가능한 최신 메인넷 블록 번호와 실시간 ETH 잔액 즉시 확인 |
| **② 외부 탐색기 원클릭 교차검증** | 각 지갑 카드에 **Etherscan** / **Blockscout** 직결 링크 및 전체 주소 복사 버튼 배치 | 제3자가 클릭 한 번으로 독립된 블록체인 탐색기에서 동일 잔액 교차 확인 |
| **③ 암호학적 소유권 증명 (EIP-191)** | 소유자가 MetaMask/하드웨어 월렛으로 `"agentstar.me Proof of Ownership..."` 메시지에 서명한 ECDSA 서명값을 내장하고, 열람자의 브라우저에서 `ethers.verifyMessage`로 실시간 `ecrecover` 검증 | "남의 주소를 올려둔 것"이 아니라 **실제 개인키 보유자 본인임**을 수학적으로 증명 |
| **④ 공식 자산 증명서 PDF 출력** | 인쇄 전용(`@media print`) A4 공식 리포트 레이아웃 + 검증 기준 시각(KST/UTC), 블록 번호, 주소별 ETH/KRW/USD, 적용 환율·시세 출처, 서명 해시, Etherscan 링크 포함 | 기관 제출·미팅 공유용 공식 PDF/인쇄본 즉시 생성 |

---

## 4. 실시간 시세 및 잔액 변동 추이 설계

### 4.1 실시간 시세 (KRW / USD 듀얼 산출)
- **원화(KRW) 기준 시세**: Upbit Public API (`KRW-ETH`) 우선 조회 + CoinGecko (`ethereum` KRW) 폴백
- **달러(USD) 기준 시세**: CoinGecko (`ethereum` USD) + Binance (`ETHUSDT`) 교차 조회 및 폴백
- **적용 환율(USD/KRW)**: `open.er-api.com` 실시간 환율 및 Upbit/USD 암시 환율 병기 (김치 프리미엄 포함 한국 거래소 기준 원화 평가액과 글로벌 달러 평가액을 명확히 구분 표기)

### 4.2 잔액 변동 추이 (ETH 수량 & 원화/달러 평가액)
- **온체인 과거 잔액 복원**:
  - Blockscout v2 API (`coin-balance-history`, `coin-balance-history-by-day`)에서 두 지갑의 실제 과거 잔액 변동 기록(블록 타임스탬프·변동량·잔액)을 무인증·실시간 수집
  - 현재 RPC 잔액과 결합해 **7일 / 30일 / 90일 / 1년** 일별 ETH 보유량 타임라인을 정확히 재구성 (거래가 없는 장기 홀딩 지갑도 일자별 보유량 직선 안정성 그래프로 정확히 표현)
- **시세 결합 평가액 차트**:
  - CoinGecko `market_chart` 과거 일별 ETH 시세(USD/KRW)와 일별 ETH 잔액을 곱해:
    1. **원화(KRW) 평가액 추이**
    2. **달러(USD) 평가액 추이**
    3. **순수 ETH 보유 수량 추이**
  - 차트 상단에서 **합계(Total) / 지갑 1(Primary) / 지갑 2(Reserve)** 시리즈 개별 토글 및 기간(7D / 30D / 90D / 1Y) 전환 지원
- **최근 온체인 입출금 내역**:
  - 두 지갑의 최신 트랜잭션(입금/출금 구분, 수량 ETH, 현재 환산가, 블록/시각, Etherscan Tx 링크) 통합 타임라인 표시

---

## 5. 화면 구성 (IA & UX)

1. **Screen 1: Access Gate (비밀번호 잠금 화면)**
   - 미니멀한 프라이빗 뱅킹 스타일 다크 인터페이스 (`agentstar.me · Private Asset Verification Portal`)
   - 비밀번호 입력창 + 보기/숨기기 토글 + 복호화 상태 표시
   - 보안 안내: 읽기 전용(Read-Only), 개인키 미요구, 클라이언트 AES-256-GCM 복호화 명시
2. **Screen 2: Executive Proof-of-Reserves Dashboard (자산 증명 대시보드)**
   - **상단 헤더**: 브랜드, LIVE 온체인 동기화 상태(기준 블록 `#...`, 조회 시각 KST/UTC), 수동 새로고침, **PDF 증명서 출력**, **화면 잠금** 버튼
   - **핵심 KPI 요약 카드 (Hero Summary)**:
     - 합산 총 보유량 (`Total ETH`)
     - 합산 원화 평가액 (`Total KRW` — Upbit / CoinGecko 출처 및 24h 변동률)
     - 합산 달러 평가액 (`Total USD` — 글로벌 시세 기준)
     - 기준 시세 티커 (1 ETH = ₩... / \$..., 적용 환율, 검증 지갑 수 2/2)
   - **2개 이더리움 지갑 상세 카드 (Wallet #1 & Wallet #2)**:
     - 지갑 라벨(예: Primary Vault / Secondary Reserve), 전체 0x 주소, 복사 버튼, Etherscan·Blockscout 검증 버튼
     - 개별 ETH 수량, 비중(%), 원화 평가액(KRW), 달러 평가액(USD), 주요 ERC-20 스테이블코인(USDT/USDC) 보유 시 자동 표시
     - **소유권 증명 상태 배지** (EIP-191 서명 검증 완료 / 검증 상세 모달 열기)
   - **잔액 & 평가액 변동 추이 차트 (Interactive Chart)**:
     - 보기 모드 탭: `원화 평가액 (KRW)` / `달러 평가액 (USD)` / `ETH 보유 수량`
     - 기간 선택: `7D` / `30D` / `90D` / `1Y`
     - 기간 시작 대비 변동 요약(ETH 변화량, KRW/USD 변동액 및 변동률)
   - **온체인 최근 거래 이력 (Recent Verified Transactions)**:
     - 지갑 필터(전체 / 지갑 1 / 지갑 2), 입금/출금 뱃지, 수량, 일시, Etherscan 해시 링크
   - **암호학적 소유권 검증 패널 (Ownership Proof Inspector)**:
     - 서명 메시지, ECDSA 서명값, `ecrecover` 복원 주소 vs 등록 주소 실시간 대조 결과 표시
3. **Screen 3: 공식 자산 보유 증명서 (Print / PDF Mode)**
   - `증명서 출력 / PDF 저장` 클릭 시 A4 화이트 공식 문서 형식으로 자동 변환되어 인쇄·PDF 저장 가능

---

## 6. 관리자 설정 및 실전 배포 절차

현재 초기 버전에는 기능 테스트를 위한 **데모 암호화 설정**이 탑재되어 있습니다. 실제 본인의 2개 이더리움 주소와 비밀번호를 적용하는 방법은 2가지입니다.

### 방법 A: 로컬 설정 스크립트 (권장, 10초 완료)
```powershell
node E:\Gemeni\agentstar-site\scripts\configure-vault.mjs
```
대화형 프롬프트에 소유자명, 비밀번호, 이더리움 주소 1/2, (선택) EIP-191 서명값을 입력하면 암호화된 `js/vault-config.js`가 자동 생성됩니다.

### 방법 B: 브라우저 전용 로컬 설정 도구
로컬 서버 실행 후 `tools/admin-setup.html`에 접속하여 주소·비밀번호 입력 및 MetaMask 원클릭 소유권 서명 → 암호화된 `js/vault-config.js` 다운로드 후 `js/` 폴더에 덮어쓰기.
*(※ `tools/` 폴더는 배포 전 `.gitignore` 또는 미포함 유지 권장)*

### GitHub Pages (`agentstar.me`) 배포
```powershell
cd E:\Gemeni\agentstar-site
git add index.html css/ js/ CNAME README.md PLAN.md .gitignore
git commit -m "Launch AgentStar Proof-of-Reserves portal"
git push origin main
```
푸시 후 약 1~2분 내 `https://agentstar.me`에 자동 반영됩니다.
