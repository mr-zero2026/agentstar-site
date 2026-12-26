# agentstar.me — Private Digital Asset Verification Portal (Proof of Reserves)

이더리움 메인넷 2개 지갑의 실시간 보유 잔액, 원화(KRW)/달러(USD) 시세 환산, 기간별 잔액·평가액 변동 추이, EIP-191 암호학적 소유권 증명 및 공식 PDF 증명서 출력을 제공하는 프라이빗 자산 증명 사이트입니다.

- 기존 구 버전 사이트는 `backup/legacy-site` 브랜치에 원형 보존되어 있습니다.
- 상세 기획 및 보안 아키텍처는 [PLAN.md](./PLAN.md)를 참고하세요.

## 주요 기능
1. **비밀번호 기반 AES-256-GCM 복호화 게이트**: 비밀번호 없이 소스를 확인해도 지갑 주소가 노출되지 않습니다.
2. **실시간 온체인 잔액 검증**: Ethereum Mainnet Public RPC 다중 폴백으로 최신 블록 번호와 잔액을 직접 조회합니다.
3. **실시간 KRW / USD 듀얼 시세 계산**: Upbit(원화), CoinGecko/Binance(달러), 실시간 USD/KRW 환율을 교차 조회합니다.
4. **잔액 및 평가액 변동 추이 차트**: 7일 / 30일 / 90일 / 1년 기간별 ETH 수량·원화·달러 평가액 추이를 시각화합니다.
5. **EIP-191 암호학적 소유권 서명 검증 & 공식 A4 증명서 PDF 출력**: 외부 제출용 공식 증명서를 즉시 인쇄/PDF 저장할 수 있습니다.

## 실제 이더리움 주소 2개 및 비밀번호 적용 방법

### 방법 1: 터미널 CLI (10초 설정)
```powershell
node scripts/configure-vault.mjs
```

### 방법 2: 로컬 브라우저 GUI 설정 도구
로컬 서버를 띄운 뒤 `http://localhost:8787/tools/admin-setup.html`에 접속하여 2개 주소·비밀번호·(선택) MetaMask 소유권 서명을 입력하고 생성된 `vault-config.js`를 `js/vault-config.js`에 덮어씁니다.

## 로컬 미리보기
```powershell
npx serve -l 8787 .
```
또는 Node.js 내장 서버 실행 후 `http://localhost:8787` 접속 (초기 데모 비밀번호: `agentstar2026`).
