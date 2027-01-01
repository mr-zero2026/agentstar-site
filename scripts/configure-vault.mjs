#!/usr/bin/env node
/**
 * AgentStar Proof-of-Reserves — Vault Configuration CLI
 * Node.js 내장 Web Crypto API(PBKDF2-SHA256 + AES-256-GCM)를 사용해
 * 2개의 이더리움 주소와 메타정보를 암호화하여 js/vault-config.js를 생성합니다.
 *
 * 사용법:
 *   1) 대화형 실행:
 *      node scripts/configure-vault.mjs
 *
 *   2) 비대화형(데모 또는 인자 전달):
 *      node scripts/configure-vault.mjs --demo
 *      node scripts/configure-vault.mjs --password "비밀번호" --owner "홍길동" \
 *        --addr1 "0x..." --label1 "Primary Vault" \
 *        --addr2 "0x..." --label2 "Secondary Reserve"
 */

import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline/promises';
import { stdin as input, stdout as output } from 'node:process';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');
const OUT_FILE = path.join(ROOT_DIR, 'js', 'vault-config.js');

const PBKDF2_ITERATIONS = 210000;
const ETH_ADDR_RE = /^0x[a-fA-F0-9]{40}$/;

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token.startsWith('--')) {
      const key = token.slice(2);
      const next = argv[i + 1];
      if (!next || next.startsWith('--')) {
        args[key] = true;
      } else {
        args[key] = next;
        i++;
      }
    }
  }
  return args;
}

function bytesToBase64(bytes) {
  return Buffer.from(bytes).toString('base64');
}

function base64ToBytes(b64) {
  return new Uint8Array(Buffer.from(b64, 'base64'));
}

async function encryptPayload(payloadObj, password) {
  const subtle = globalThis.crypto.subtle;
  const salt = globalThis.crypto.getRandomValues(new Uint8Array(16));
  const iv = globalThis.crypto.getRandomValues(new Uint8Array(12));

  const keyMaterial = await subtle.importKey(
    'raw',
    new TextEncoder().encode(password),
    { name: 'PBKDF2' },
    false,
    ['deriveKey']
  );
  const key = await subtle.deriveKey(
    {
      name: 'PBKDF2',
      salt,
      iterations: PBKDF2_ITERATIONS,
      hash: 'SHA-256',
    },
    keyMaterial,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );

  const plaintext = new TextEncoder().encode(JSON.stringify(payloadObj));
  const cipherBuf = await subtle.encrypt({ name: 'AES-GCM', iv }, key, plaintext);

  // 자체 복호화 무결성 검증
  const verifyBuf = await subtle.decrypt({ name: 'AES-GCM', iv }, key, cipherBuf);
  const verified = JSON.parse(new TextDecoder().decode(verifyBuf));
  if (!verified.wallets || verified.wallets.length !== payloadObj.wallets.length) {
    throw new Error('암호화 무결성 검증에 실패했습니다.');
  }

  return {
    version: 1,
    kdf: 'PBKDF2-SHA256',
    iterations: PBKDF2_ITERATIONS,
    cipher: 'AES-256-GCM',
    salt: bytesToBase64(salt),
    iv: bytesToBase64(iv),
    ciphertext: bytesToBase64(new Uint8Array(cipherBuf)),
    updatedAt: new Date().toISOString(),
  };
}

function validateAddress(addr, name) {
  if (!ETH_ADDR_RE.test(addr)) {
    throw new Error(`${name} 형식이 올바르지 않습니다 (0x + 40자리 16진수 필요): ${addr}`);
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));

  let password;
  let payload;

  if (args.demo) {
    password = args.password || 'agentstar2026';
    payload = {
      isDemo: true,
      portalTitle: 'AgentStar Digital Asset Proof',
      ownerName: 'AgentStar Asset Holder (DEMO)',
      ownerSubtitle: 'Ethereum Mainnet Verified Reserves · Demo Mode',
      statement:
        '본 페이지는 agentstar.me 외부 자산 증명 포털의 실시간 온체인 연동 데모입니다. 실제 소유자 주소 적용 시 scripts/configure-vault.mjs 또는 tools/admin-setup.html로 암호화 설정을 교체해 주세요.',
      certificateIdPrefix: 'AGS-POR',
      wallets: [
        {
          id: 'wallet-1',
          label: 'Primary ETH Vault (Demo #1)',
          role: '장기 보유 메인 콜드월렛',
          address: '0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045',
          proofMessage: '',
          proofSignature: '',
        },
        {
          id: 'wallet-2',
          label: 'Secondary ETH Reserve (Demo #2)',
          role: '유동성 및 예비 자산 월렛',
          address: '0xAb5801a7D398351b8bE11C439e05C5B3259aeC9B',
          proofMessage: '',
          proofSignature: '',
        },
      ],
    };
  } else if (args.password && args.addr1) {
    password = String(args.password);
    validateAddress(args.addr1, '주소 1');
    const wallets = [
      {
        id: 'wallet-1',
        label: args.label1 || 'Primary ETH Vault',
        role: args.role1 || '메인 보유 콜드월렛',
        address: args.addr1.trim(),
        proofMessage: args.msg1 || '',
        proofSignature: args.sig1 || '',
      },
    ];
    if (args.addr2) {
      validateAddress(args.addr2, '주소 2');
      wallets.push({
        id: 'wallet-2',
        label: args.label2 || 'Secondary ETH Reserve',
        role: args.role2 || '예비 보유 지갑',
        address: args.addr2.trim(),
        proofMessage: args.msg2 || '',
        proofSignature: args.sig2 || '',
      });
    }
    const walletCountText = wallets.length === 1 ? '지정된 이더리움 메인넷 주소' : `지정된 ${wallets.length}개의 이더리움 메인넷 주소`;
    payload = {
      isDemo: false,
      portalTitle: args.title || 'AgentStar Digital Asset Proof',
      ownerName: args.owner || 'AgentStar Verified Holder',
      ownerSubtitle: args.subtitle || 'Ethereum Mainnet Proof of Reserves',
      adminEmail: args.adminEmail || '',
      backendUrl: args.backendUrl || '',
      statement:
        args.statement ||
        `본 포털은 ${walletCountText}에 보유된 실시간 온체인 자산 및 기간별 잔액 변동 추이를 투명하게 증명하기 위해 제공됩니다.`,
      certificateIdPrefix: args.prefix || 'AGS-POR',
      wallets,
    };
  } else {
    const rl = readline.createInterface({ input, output });
    try {
      console.log('\n======================================================');
      console.log('  agentstar.me — 자산 증명 볼트 암호화 설정 도구');
      console.log('======================================================\n');

      const ownerName = (await rl.question('1. 증명서 표기 소유자/법인명 [기본: AgentStar Verified Holder]: ')).trim() || 'AgentStar Verified Holder';
      const ownerSubtitle = (await rl.question('2. 부제목 [기본: Ethereum Mainnet Proof of Reserves]: ')).trim() || 'Ethereum Mainnet Proof of Reserves';
      password = (await rl.question('3. 포털 접속 비밀번호 (최소 6자 권장): ')).trim();
      if (password.length < 4) {
        throw new Error('비밀번호는 최소 4자 이상이어야 합니다.');
      }

      const addr1 = (await rl.question('4. 이더리움 주소 #1 (0x...): ')).trim();
      validateAddress(addr1, '주소 #1');
      const label1 = (await rl.question('   └ 주소 #1 별칭 [기본: Primary ETH Vault]: ')).trim() || 'Primary ETH Vault';
      const role1 = (await rl.question('   └ 주소 #1 용도 설명 [기본: 메인 보유 지갑]: ')).trim() || '메인 보유 지갑';

      const addr2 = (await rl.question('5. 이더리움 주소 #2 (0x...): ')).trim();
      validateAddress(addr2, '주소 #2');
      const label2 = (await rl.question('   └ 주소 #2 별칭 [기본: Secondary ETH Reserve]: ')).trim() || 'Secondary ETH Reserve';
      const role2 = (await rl.question('   └ 주소 #2 용도 설명 [기본: 예비 보유 지갑]: ')).trim() || '예비 보유 지갑';

      console.log('\n[선택] EIP-191 암호학적 소유권 서명 (없으면 Enter로 건너뛰기 가능)');
      const msg1 = (await rl.question('   └ 주소 #1 서명 메시지 (선택): ')).trim();
      const sig1 = msg1 ? (await rl.question('   └ 주소 #1 서명값 0x... (선택): ')).trim() : '';
      const msg2 = (await rl.question('   └ 주소 #2 서명 메시지 (선택): ')).trim();
      const sig2 = msg2 ? (await rl.question('   └ 주소 #2 서명값 0x... (선택): ')).trim() : '';

      payload = {
        isDemo: false,
        portalTitle: 'AgentStar Digital Asset Proof',
        ownerName,
        ownerSubtitle,
        statement:
          '본 포털은 지정된 2개의 이더리움 메인넷 주소에 보유된 실시간 온체인 자산 및 기간별 잔액 변동 추이를 투명하게 증명하기 위해 제공됩니다.',
        certificateIdPrefix: 'AGS-POR',
        wallets: [
          {
            id: 'wallet-1',
            label: label1,
            role: role1,
            address: addr1,
            proofMessage: msg1,
            proofSignature: sig1,
          },
          {
            id: 'wallet-2',
            label: label2,
            role: role2,
            address: addr2,
            proofMessage: msg2,
            proofSignature: sig2,
          },
        ],
      };
    } finally {
      rl.close();
    }
  }

  const encrypted = await encryptPayload(payload, password);
  const fileContent = `/**
 * AgentStar Proof-of-Reserves — Encrypted Vault Payload
 * Generated at: ${encrypted.updatedAt}
 *
 * 이 파일에는 AES-256-GCM으로 암호화된 볼트 데이터만 저장됩니다.
 * 실제 이더리움 주소와 소유자 정보는 올바른 비밀번호를 입력해야만
 * 브라우저 메모리 내에서 복호화됩니다.
 *
 * 설정 변경: node scripts/configure-vault.mjs 또는 tools/admin-setup.html
 */
window.AGENTSTAR_ENCRYPTED_VAULT = ${JSON.stringify(encrypted, null, 2)};
`;

  fs.mkdirSync(path.dirname(OUT_FILE), { recursive: true });
  fs.writeFileSync(OUT_FILE, fileContent, 'utf8');

  console.log('\n✅ 암호화된 볼트 설정 생성 완료:', OUT_FILE);
  console.log(`   - 모드: ${payload.isDemo ? 'DEMO (테스트용 공개 주소)' : 'PRODUCTION (실제 소유자 주소)'}`);
  console.log(`   - 지갑 수: ${payload.wallets.length}개`);
  console.log(`   - 암호화: PBKDF2-SHA256 (${PBKDF2_ITERATIONS.toLocaleString()}회) + AES-256-GCM`);
  console.log('   - 원본 주소는 암호화되어 소스 코드에 평문으로 노출되지 않습니다.\n');
}

main().catch((err) => {
  console.error('❌ 오류:', err.message);
  process.exit(1);
});
