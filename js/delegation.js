/**
 * AgentStar Proof-of-Reserves — Web3 Wallet Connect & EIP-7702 / EIP-712 2-of-2 OTP Authority Module
 *
 * 기존 E:\Gemeni\eip7702-vault\contracts\EIP7702JointVault.sol 프로토콜과 100% 호환되는
 * 지갑 연동 · 출금권한 획득 승인 · 2-of-2 공동승인 OTP(EIP-712) 모듈입니다.
 */
(function (globalScope) {
  const DEFAULT_DELEGATE_CONTRACT = '0x6e84fd9649773ada965fe8fe467a0c7a2a370fe0';
  const DEFAULT_SIGNER_B = '0xF10B7d790B659DFeaEfEF5876A062310af570743';
  const DEFAULT_SIGNER_C = '0x3dE69D9EC4107123f2F9d83e706d11BB5B99B2d1';
  const ETH_ADDR_RE = /^0x[a-fA-F0-9]{40}$/;

  const JOINT_VAULT_ABI = [
    'function executeWithdrawal((bytes32 requestId,address vault,address recipient,uint256 amount,uint256 nonce,uint256 deadline) req, bytes sigB, bytes sigC) external',
  ];

  const authState = {
    vaultWallets: [],
    delegationMap: new Map(), // addrLower -> { isEip7702, delegateAddress, statusLabel, code }
    connectedAccount: null,
    chainId: null,
    selectedVaultAddress: null,
    ownerGrantResult: null, // { signature, recovered, isOwnerMatch, typedData, createdAt }
    otpRequest: null, // { requestId, vault, recipient, amountEth, amountWei, nonce, deadline, chainId }
    otpSigB: null, // { signature, recovered, matched }
    otpSigC: null, // { signature, recovered, matched }
    toastFn: (msg) => console.log(msg),
    listenersBound: false,
  };

  function shortAddr(addr) {
    return addr && addr.length > 12 ? `${addr.slice(0, 6)}...${addr.slice(-4)}` : addr || '-';
  }

  function escapeHtml(str) {
    return String(str || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function getEl(id) {
    return document.getElementById(id);
  }

  function getChainName(chainId) {
    const id = Number(chainId);
    if (id === 1) return 'Ethereum Mainnet (Chain ID: 1)';
    if (id === 11155111) return 'Sepolia Testnet (Chain ID: 11155111)';
    if (id === 31337) return 'Local EIP-7702 Testnet (Chain ID: 31337)';
    return id ? `Chain ID: ${id}` : '네트워크 미연결';
  }

  function detectConnectedRole() {
    if (!authState.connectedAccount) return { badge: '미연결', cls: 'role-none' };
    const acc = authState.connectedAccount.toLowerCase();
    const wMatch = authState.vaultWallets.find((w) => w.address.toLowerCase() === acc);
    if (wMatch) return { badge: `${wMatch.label} 소유자`, cls: 'role-owner' };

    const bAddr = (getEl('otpSignerB')?.value || '').trim().toLowerCase();
    const cAddr = (getEl('otpSignerC')?.value || '').trim().toLowerCase();
    if (bAddr && acc === bAddr) return { badge: 'OTP 공동승인자 B (Signer B)', cls: 'role-otp' };
    if (cAddr && acc === cAddr) return { badge: 'OTP 공동승인자 C (Signer C)', cls: 'role-otp' };
    return { badge: '외부 연동 지갑 (승인 요청 가능)', cls: 'role-ext' };
  }

  function getSelectedTargetWallet() {
    const selected = getEl('authTargetVault')?.value || authState.selectedVaultAddress;
    return (
      authState.vaultWallets.find((w) => w.address.toLowerCase() === String(selected || '').toLowerCase()) ||
      authState.vaultWallets[0] ||
      null
    );
  }

  function renderWalletConnectBar() {
    const statusText = getEl('web3StatusText');
    const accountText = getEl('web3AccountText');
    const roleBadge = getEl('web3RoleBadge');
    const connectBtn = getEl('btnConnectWeb3');
    const switchBtn = getEl('btnSwitchMainnet');

    if (!statusText || !connectBtn) return;

    if (!window.ethereum) {
      statusText.textContent = '브라우저 지갑(MetaMask 등) 미감지 · 서명 구조 미리보기 가능';
      accountText.textContent = 'MetaMask / Rabby / Coinbase Wallet 확장 설치 시 원클릭 서명 지원';
      roleBadge.textContent = 'Web3 미설치';
      roleBadge.className = 'role-pill role-none';
      connectBtn.innerHTML = '<i class="fa-solid fa-plug"></i><span>지갑 연결</span>';
      switchBtn?.classList.add('hidden');
      return;
    }

    if (authState.connectedAccount) {
      const role = detectConnectedRole();
      statusText.textContent = `연결됨 · ${getChainName(authState.chainId)}`;
      accountText.textContent = authState.connectedAccount;
      roleBadge.textContent = role.badge;
      roleBadge.className = `role-pill ${role.cls}`;
      connectBtn.innerHTML = '<i class="fa-solid fa-arrows-rotate"></i><span>계정 전환</span>';
      if (Number(authState.chainId) !== 1) {
        switchBtn?.classList.remove('hidden');
      } else {
        switchBtn?.classList.add('hidden');
      }
    } else {
      statusText.textContent = 'Web3 지갑 감지됨 · 출금권한 승인 또는 OTP 서명을 위해 연결하세요';
      accountText.textContent = '연결된 계정 없음 (서명 요청 전까지 어떠한 트랜잭션도 실행되지 않습니다)';
      roleBadge.textContent = '연결 대기';
      roleBadge.className = 'role-pill role-none';
      connectBtn.innerHTML = '<i class="fa-solid fa-wallet"></i><span>지갑 연결 (MetaMask)</span>';
      switchBtn?.classList.add('hidden');
    }
  }

  function renderTargetDelegationStatus() {
    const target = getSelectedTargetWallet();
    const box = getEl('targetDelegationBanner');
    if (!box || !target) return;

    const info = authState.delegationMap.get(target.address.toLowerCase());
    if (info?.isEip7702) {
      box.className = 'delegation-status-box active';
      box.innerHTML = `
        <div class="ds-head">
          <span><i class="fa-solid fa-shield-check"></i> 온체인 EIP-7702 위임 활성화됨</span>
          <span class="mono">Code: 0xef0100...</span>
        </div>
        <div class="ds-desc">
          대상 원 지갑 <code class="mono">${escapeHtml(shortAddr(target.address))}</code>에 위임 컨트랙트
          <code class="mono">${escapeHtml(info.delegateAddress)}</code>가 연결되어 있습니다. 2개 OTP 지갑 공동승인으로 출금 실행이 가능합니다.
        </div>
      `;
    } else {
      box.className = 'delegation-status-box pending';
      box.innerHTML = `
        <div class="ds-head">
          <span><i class="fa-solid fa-hourglass-half"></i> 온체인 상태: 표준 EOA (EIP-7702 미위임 · 원 지갑 승인 대기)</span>
          <span class="mono">eth_getCode: 0x</span>
        </div>
        <div class="ds-desc">
          대상 원 지갑 <code class="mono">${escapeHtml(target.address)}</code>은 현재 표준 EOA 상태입니다.
          외부에서 출금권한을 획득하려면 아래 <strong>Step 2</strong>에서 <strong>원 지갑 소유자가 직접 EIP-7702 · EIP-712 위임 서명을 승인</strong>해야 권한이 활성화됩니다.
        </div>
      `;
    }
  }

  function renderOwnerGrantOutput() {
    const box = getEl('ownerGrantResultBox');
    if (!box) return;
    const res = authState.ownerGrantResult;
    if (!res) {
      box.classList.add('hidden');
      return;
    }
    box.classList.remove('hidden');

    const statusBadge = res.isOwnerMatch
      ? '<span class="proof-chip verified"><i class="fa-solid fa-check-double"></i> 원 지갑 소유자 직접 승인 완료 (ecrecover 일치)</span>'
      : '<span class="proof-chip onchain"><i class="fa-solid fa-clock"></i> 출금권한 요청 서명 완료 · 원 지갑 소유자 최종 승인 대기</span>';

    const note = res.isOwnerMatch
      ? '원 지갑 소유자의 EIP-712 권한 위임 서명이 암호학적으로 검증되었습니다. 아래 위임 패킷과 EIP-7702 Type-4 Authorization 트랜잭션을 메인넷에 반영하면 2-of-2 OTP 출금이 즉시 활성화됩니다.'
      : `현재 서명자(${shortAddr(res.recovered)})는 대상 원 지갑(${shortAddr(res.targetVault)})과 다릅니다. 실제 출금권한을 활성화하려면 원 지갑 소유자(${shortAddr(res.targetVault)})가 MetaMask/콜드월렛에서 이 권한 요청을 최종 승인해야 합니다.`;

    box.innerHTML = `
      <div style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:8px; margin-bottom:10px;">
        <strong>권한 승인 서명 검증 결과</strong>
        ${statusBadge}
      </div>
      <p style="margin:0 0 10px; font-size:12.5px; color:var(--text-secondary); line-height:1.55;">${escapeHtml(note)}</p>
      <div class="sig-kv-grid">
        <div><span class="sk-label">복원된 서명자 (ecrecover)</span><code class="mono">${escapeHtml(res.recovered)}</code></div>
        <div><span class="sk-label">EIP-712 권한 서명값</span><code class="mono">${escapeHtml(res.signature)}</code></div>
      </div>
      <div style="display:flex; gap:8px; flex-wrap:wrap; margin-top:12px;">
        <button type="button" class="btn-ghost btn-gold-outline" id="btnCopyGrantPacket">
          <i class="fa-regular fa-copy"></i><span>권한 승인 패킷(JSON) 복사</span>
        </button>
      </div>
    `;

    getEl('btnCopyGrantPacket')?.addEventListener('click', async () => {
      const packet = {
        protocol: 'AgentStar-AegisVault7702',
        standard: 'EIP-7702 + EIP-712',
        status: res.isOwnerMatch ? 'OWNER_APPROVED' : 'PENDING_OWNER_APPROVAL',
        targetVault: res.targetVault,
        signerAddress: res.recovered,
        signature: res.signature,
        typedData: res.typedData,
        createdAt: res.createdAt,
      };
      await navigator.clipboard.writeText(JSON.stringify(packet, null, 2));
      authState.toastFn('출금권한 승인 패킷(JSON)이 복사되었습니다.');
    });
  }

  function renderOtpStatus() {
    const slotB = getEl('otpSlotBStatus');
    const slotC = getEl('otpSlotCStatus');
    const counter = getEl('otpCountBadge');
    const execBox = getEl('otpExecuteBox');
    const execBtn = getEl('btnExecuteOnchainWithdrawal');
    const calldataEl = getEl('otpCalldataPreview');

    const okB = Boolean(authState.otpSigB?.matched);
    const okC = Boolean(authState.otpSigC?.matched);
    const count = (okB ? 1 : 0) + (okC ? 1 : 0);

    if (counter) {
      counter.textContent = `${count} / 2 OTP 승인됨`;
      counter.className = `proof-chip ${count === 2 ? 'verified' : 'onchain'}`;
    }

    if (slotB) {
      if (authState.otpSigB) {
        slotB.innerHTML = authState.otpSigB.matched
          ? `<span style="color:#34d399"><i class="fa-solid fa-circle-check"></i> Signer B 서명 일치 (${shortAddr(authState.otpSigB.recovered)})</span>`
          : `<span style="color:#fbbf24"><i class="fa-solid fa-circle-exclamation"></i> 서명됨 (${shortAddr(authState.otpSigB.recovered)}) — 설정된 Signer B와 주소 불일치</span>`;
      } else {
        slotB.textContent = '대기 중 — OTP 지갑 #1 (Signer B) 서명 필요';
      }
    }

    if (slotC) {
      if (authState.otpSigC) {
        slotC.innerHTML = authState.otpSigC.matched
          ? `<span style="color:#34d399"><i class="fa-solid fa-circle-check"></i> Signer C 서명 일치 (${shortAddr(authState.otpSigC.recovered)})</span>`
          : `<span style="color:#fbbf24"><i class="fa-solid fa-circle-exclamation"></i> 서명됨 (${shortAddr(authState.otpSigC.recovered)}) — 설정된 Signer C와 주소 불일치</span>`;
      } else {
        slotC.textContent = '대기 중 — OTP 지갑 #2 (Signer C) 서명 필요';
      }
    }

    if (execBox && calldataEl) {
      if (authState.otpRequest && authState.otpSigB && authState.otpSigC && globalScope.ethers) {
        try {
          const iface = new globalScope.ethers.Interface(JOINT_VAULT_ABI);
          const req = authState.otpRequest;
          const calldata = iface.encodeFunctionData('executeWithdrawal', [
            {
              requestId: req.requestId,
              vault: req.vault,
              recipient: req.recipient,
              amount: BigInt(req.amountWei),
              nonce: BigInt(req.nonce),
              deadline: BigInt(req.deadline),
            },
            authState.otpSigB.signature,
            authState.otpSigC.signature,
          ]);
          calldataEl.textContent = calldata;
          execBox.classList.remove('hidden');
          if (execBtn) {
            execBtn.disabled = !(okB && okC);
          }
        } catch (err) {
          console.warn('Calldata encode error:', err);
        }
      } else {
        execBox.classList.add('hidden');
      }
    }
  }

  /* ========================================================================
     WEB3 ACTIONS
     ======================================================================== */
  async function connectWallet() {
    if (!window.ethereum) {
      authState.toastFn('MetaMask 또는 Web3 브라우저 지갑 확장을 먼저 설치해 주세요.');
      return;
    }
    try {
      const accounts = await window.ethereum.request({ method: 'eth_requestAccounts' });
      const chainHex = await window.ethereum.request({ method: 'eth_chainId' });
      authState.connectedAccount = accounts[0] || null;
      authState.chainId = parseInt(chainHex, 16);
      renderWalletConnectBar();
      authState.toastFn(`지갑 연결 완료: ${shortAddr(authState.connectedAccount)}`);
    } catch (err) {
      authState.toastFn('지갑 연결 취소 또는 오류: ' + (err.message || err));
    }
  }

  async function switchToMainnet() {
    if (!window.ethereum) return;
    try {
      await window.ethereum.request({
        method: 'wallet_switchEthereumChain',
        params: [{ chainId: '0x1' }],
      });
      authState.chainId = 1;
      renderWalletConnectBar();
      authState.toastFn('Ethereum Mainnet으로 전환되었습니다.');
    } catch (err) {
      authState.toastFn('네트워크 전환 실패: ' + (err.message || err));
    }
  }

  async function requestWithdrawalAuthorityGrant() {
    const target = getSelectedTargetWallet();
    if (!target) return;

    const signerB = (getEl('otpSignerB')?.value || '').trim();
    const signerC = (getEl('otpSignerC')?.value || '').trim();
    const delegateContract = (getEl('delegateContractInput')?.value || DEFAULT_DELEGATE_CONTRACT).trim();
    const limitEth = Number(getEl('grantLimitEth')?.value || 10);
    const validHours = Number(getEl('grantValidHours')?.value || 24);

    if (!ETH_ADDR_RE.test(signerB) || !ETH_ADDR_RE.test(signerC)) {
      authState.toastFn('OTP 공동승인 지갑 B / C 주소 형식을 확인해 주세요 (0x + 40자리).');
      return;
    }
    if (signerB.toLowerCase() === signerC.toLowerCase()) {
      authState.toastFn('OTP 지갑 B와 지갑 C는 서로 다른 주소여야 합니다.');
      return;
    }
    if (!ETH_ADDR_RE.test(delegateContract)) {
      authState.toastFn('위임 컨트랙트 주소 형식이 올바르지 않습니다.');
      return;
    }

    if (!authState.connectedAccount) {
      await connectWallet();
      if (!authState.connectedAccount) return;
    }

    const chainId = Number(authState.chainId) || 1;
    const nowSec = Math.floor(Date.now() / 1000);
    const expiresAt = nowSec + Math.max(1, validHours) * 3600;
    const maxAmountWei = globalScope.ethers.parseEther(String(limitEth)).toString();
    const nonce = nowSec;

    const domain = {
      name: 'AegisVault7702',
      version: '1',
      chainId,
      verifyingContract: target.address,
    };

    const types = {
      WithdrawalAuthorityGrant: [
        { name: 'sourceVault', type: 'address' },
        { name: 'delegateContract', type: 'address' },
        { name: 'signerB', type: 'address' },
        { name: 'signerC', type: 'address' },
        { name: 'maxAmountWei', type: 'uint256' },
        { name: 'nonce', type: 'uint256' },
        { name: 'expiresAt', type: 'uint256' },
      ],
    };

    const message = {
      sourceVault: target.address,
      delegateContract,
      signerB,
      signerC,
      maxAmountWei,
      nonce,
      expiresAt,
    };

    const typedData = {
      types: {
        EIP712Domain: [
          { name: 'name', type: 'string' },
          { name: 'version', type: 'string' },
          { name: 'chainId', type: 'uint256' },
          { name: 'verifyingContract', type: 'address' },
        ],
        ...types,
      },
      primaryType: 'WithdrawalAuthorityGrant',
      domain,
      message,
    };

    try {
      const signature = await window.ethereum.request({
        method: 'eth_signTypedData_v4',
        params: [authState.connectedAccount, JSON.stringify(typedData)],
      });

      const recovered = globalScope.ethers.verifyTypedData(domain, types, message, signature);
      const isOwnerMatch = recovered.toLowerCase() === target.address.toLowerCase();

      authState.ownerGrantResult = {
        targetVault: target.address,
        signature,
        recovered,
        isOwnerMatch,
        typedData,
        createdAt: new Date().toISOString(),
      };
      renderOwnerGrantOutput();
      authState.toastFn(
        isOwnerMatch
          ? '원 지갑 소유자 출금권한 승인 서명이 검증되었습니다!'
          : '권한 요청 서명이 생성되었습니다. 원 지갑 소유자 최종 승인이 필요합니다.'
      );
    } catch (err) {
      authState.toastFn('서명 요청 취소 또는 오류: ' + (err.message || err));
    }
  }

  function buildOtpWithdrawalRequest() {
    const target = getSelectedTargetWallet();
    if (!target) throw new Error('대상 원 지갑이 선택되지 않았습니다.');

    const recipient = (getEl('otpRecipient')?.value || '').trim();
    const amountStr = (getEl('otpAmountEth')?.value || '').trim();
    const nonceVal = Number(getEl('otpNonce')?.value || 1);
    const validMin = Number(getEl('otpValidMinutes')?.value || 30);

    if (!ETH_ADDR_RE.test(recipient)) {
      throw new Error('수취인 이더리움 주소를 올바르게 입력해 주세요.');
    }
    const amountNum = Number(amountStr);
    if (!Number.isFinite(amountNum) || amountNum <= 0) {
      throw new Error('출금 수량(ETH)은 0보다 커야 합니다.');
    }

    const amountWei = globalScope.ethers.parseEther(amountStr).toString();
    const chainId = Number(authState.chainId) || 1;

    // 이미 생성된 요청이 동일 파라미터면 requestId/deadline 유지 (Signer B & C가 같은 요청에 서명해야 함!)
    if (
      authState.otpRequest &&
      authState.otpRequest.vault.toLowerCase() === target.address.toLowerCase() &&
      authState.otpRequest.recipient.toLowerCase() === recipient.toLowerCase() &&
      authState.otpRequest.amountWei === amountWei &&
      authState.otpRequest.nonce === nonceVal &&
      authState.otpRequest.chainId === chainId
    ) {
      return authState.otpRequest;
    }

    const deadline = Math.floor(Date.now() / 1000) + Math.max(5, validMin) * 60;
    const requestId = globalScope.ethers.keccak256(
      globalScope.ethers.toUtf8Bytes(`${target.address}:${recipient}:${amountWei}:${nonceVal}:${deadline}`)
    );

    authState.otpRequest = {
      requestId,
      vault: target.address,
      recipient,
      amountEth: amountStr,
      amountWei,
      nonce: nonceVal,
      deadline,
      chainId,
    };
    authState.otpSigB = null;
    authState.otpSigC = null;
    return authState.otpRequest;
  }

  async function signOtpSlot(slot) {
    try {
      if (!authState.connectedAccount) {
        await connectWallet();
        if (!authState.connectedAccount) return;
      }

      const expectedSigner = (
        slot === 'B' ? getEl('otpSignerB')?.value : getEl('otpSignerC')?.value
      )?.trim();
      if (!ETH_ADDR_RE.test(expectedSigner || '')) {
        authState.toastFn(`먼저 Step 1에서 OTP 지갑 ${slot} 주소를 입력해 주세요.`);
        return;
      }

      const req = buildOtpWithdrawalRequest();
      const domain = {
        name: 'AegisVault7702',
        version: '1',
        chainId: req.chainId,
        verifyingContract: req.vault,
      };
      const types = {
        WithdrawalRequest: [
          { name: 'requestId', type: 'bytes32' },
          { name: 'vault', type: 'address' },
          { name: 'recipient', type: 'address' },
          { name: 'amount', type: 'uint256' },
          { name: 'nonce', type: 'uint256' },
          { name: 'deadline', type: 'uint256' },
        ],
      };
      const message = {
        requestId: req.requestId,
        vault: req.vault,
        recipient: req.recipient,
        amount: req.amountWei,
        nonce: req.nonce,
        deadline: req.deadline,
      };

      const typedData = {
        types: {
          EIP712Domain: [
            { name: 'name', type: 'string' },
            { name: 'version', type: 'string' },
            { name: 'chainId', type: 'uint256' },
            { name: 'verifyingContract', type: 'address' },
          ],
          ...types,
        },
        primaryType: 'WithdrawalRequest',
        domain,
        message,
      };

      const signature = await window.ethereum.request({
        method: 'eth_signTypedData_v4',
        params: [authState.connectedAccount, JSON.stringify(typedData)],
      });

      const recovered = globalScope.ethers.verifyTypedData(domain, types, message, signature);
      const matched = recovered.toLowerCase() === expectedSigner.toLowerCase();

      if (slot === 'B') {
        authState.otpSigB = { signature, recovered, matched };
      } else {
        authState.otpSigC = { signature, recovered, matched };
      }
      renderOtpStatus();
      authState.toastFn(
        matched
          ? `OTP #${slot === 'B' ? '1 (Signer B)' : '2 (Signer C)'} 공동승인 서명 완료!`
          : `서명은 완료되었으나 설정된 Signer ${slot} 주소와 다릅니다. 지갑 계정을 확인해 주세요.`
      );
    } catch (err) {
      authState.toastFn(err.message || String(err));
    }
  }

  async function exportOtpPacket() {
    if (!authState.otpRequest || (!authState.otpSigB && !authState.otpSigC)) {
      authState.toastFn('먼저 지갑 B 또는 지갑 C 중 하나 이상 서명을 완료해 주세요.');
      return;
    }
    const packet = {
      protocol: 'AgentStar-AegisVault7702-OTP',
      version: 1,
      signerB: (getEl('otpSignerB')?.value || '').trim(),
      signerC: (getEl('otpSignerC')?.value || '').trim(),
      request: authState.otpRequest,
      sigB: authState.otpSigB?.signature || null,
      sigC: authState.otpSigC?.signature || null,
    };
    await navigator.clipboard.writeText(JSON.stringify(packet));
    authState.toastFn('OTP 공동승인 패킷이 복사되었습니다. 상대방 기기에 전달해 [불러오기] 하세요.');
  }

  function importOtpPacketFromText(rawText) {
    if (!rawText || !rawText.trim()) return;
    const packet = JSON.parse(rawText.trim());
    if (!packet || packet.protocol !== 'AgentStar-AegisVault7702-OTP' || !packet.request) {
      throw new Error('올바른 AgentStar OTP 서명 패킷 형식이 아닙니다.');
    }
    const target = getSelectedTargetWallet();
    if (target && packet.request.vault.toLowerCase() !== target.address.toLowerCase()) {
      throw new Error(`패킷의 대상 지갑(${shortAddr(packet.request.vault)})이 현재 선택된 지갑(${shortAddr(target.address)})과 다릅니다. 상단 메뉴에서 해당 지갑을 먼저 선택해 주세요.`);
    }

    if (packet.signerB && getEl('otpSignerB')) getEl('otpSignerB').value = packet.signerB;
    if (packet.signerC && getEl('otpSignerC')) getEl('otpSignerC').value = packet.signerC;
    if (getEl('otpRecipient')) getEl('otpRecipient').value = packet.request.recipient;
    if (getEl('otpAmountEth')) getEl('otpAmountEth').value = packet.request.amountEth;
    if (getEl('otpNonce')) getEl('otpNonce').value = packet.request.nonce;

    const req = packet.request;
    const domain = {
      name: 'AegisVault7702',
      version: '1',
      chainId: Number(req.chainId) || 1,
      verifyingContract: req.vault,
    };
    const types = {
      WithdrawalRequest: [
        { name: 'requestId', type: 'bytes32' },
        { name: 'vault', type: 'address' },
        { name: 'recipient', type: 'address' },
        { name: 'amount', type: 'uint256' },
        { name: 'nonce', type: 'uint256' },
        { name: 'deadline', type: 'uint256' },
      ],
    };
    const message = {
      requestId: req.requestId,
      vault: req.vault,
      recipient: req.recipient,
      amount: req.amountWei,
      nonce: req.nonce,
      deadline: req.deadline,
    };

    authState.otpRequest = req;
    authState.otpSigB = null;
    authState.otpSigC = null;

    const expB = (getEl('otpSignerB')?.value || '').trim().toLowerCase();
    const expC = (getEl('otpSignerC')?.value || '').trim().toLowerCase();

    if (packet.sigB && globalScope.ethers) {
      const recB = globalScope.ethers.verifyTypedData(domain, types, message, packet.sigB);
      authState.otpSigB = { signature: packet.sigB, recovered: recB, matched: recB.toLowerCase() === expB };
    }
    if (packet.sigC && globalScope.ethers) {
      const recC = globalScope.ethers.verifyTypedData(domain, types, message, packet.sigC);
      authState.otpSigC = { signature: packet.sigC, recovered: recC, matched: recC.toLowerCase() === expC };
    }

    renderWalletConnectBar();
    renderOtpStatus();
    authState.toastFn('OTP 서명 패킷을 불러와 암호학적 서명 검증을 완료했습니다.');
  }

  async function executeOnchainWithdrawal() {
    const target = getSelectedTargetWallet();
    if (!target || !authState.otpRequest || !authState.otpSigB?.matched || !authState.otpSigC?.matched) {
      authState.toastFn('OTP 지갑 B와 C의 공동승인 서명이 모두 완료되어야 실행할 수 있습니다.');
      return;
    }

    const info = authState.delegationMap.get(target.address.toLowerCase());
    if (!info?.isEip7702) {
      authState.toastFn(
        '현재 대상 원 지갑에 EIP-7702 위임 컨트랙트가 아직 온체인 활성화되지 않았습니다. 먼저 원 지갑에서 EIP-7702 위임 승인을 완료해 주세요.'
      );
      return;
    }

    try {
      const calldata = getEl('otpCalldataPreview')?.textContent?.trim();
      const txHash = await window.ethereum.request({
        method: 'eth_sendTransaction',
        params: [
          {
            from: authState.connectedAccount,
            to: target.address,
            data: calldata,
          },
        ],
      });
      authState.toastFn(`온체인 출금 트랜잭션 전송됨: ${shortAddr(txHash)}`);
    } catch (err) {
      authState.toastFn('트랜잭션 취소 또는 오류: ' + (err.message || err));
    }
  }

  /* ========================================================================
     INITIALIZATION & PUBLIC API
     ======================================================================== */
  function bindEvents() {
    if (authState.listenersBound) return;
    authState.listenersBound = true;

    getEl('btnConnectWeb3')?.addEventListener('click', connectWallet);
    getEl('btnSwitchMainnet')?.addEventListener('click', switchToMainnet);
    getEl('btnRequestGrant')?.addEventListener('click', requestWithdrawalAuthorityGrant);
    getEl('btnSignOtpB')?.addEventListener('click', () => signOtpSlot('B'));
    getEl('btnSignOtpC')?.addEventListener('click', () => signOtpSlot('C'));
    getEl('btnExportOtpPacket')?.addEventListener('click', exportOtpPacket);
    getEl('btnImportOtpPacket')?.addEventListener('click', () => {
      const pasted = window.prompt('상대방에게 전달받은 OTP 서명 패킷(JSON)을 붙여넣어 주세요:');
      if (!pasted) return;
      try {
        importOtpPacketFromText(pasted);
      } catch (err) {
        authState.toastFn('패킷 불러오기 실패: ' + (err.message || err));
      }
    });
    getEl('btnExecuteOnchainWithdrawal')?.addEventListener('click', executeOnchainWithdrawal);

    getEl('btnFillConnectedB')?.addEventListener('click', () => {
      if (!authState.connectedAccount) {
        authState.toastFn('먼저 상단 [지갑 연결] 버튼으로 지갑을 연결해 주세요.');
        return;
      }
      getEl('otpSignerB').value = authState.connectedAccount;
      renderWalletConnectBar();
      authState.toastFn('현재 연결된 지갑을 OTP 지갑 B로 지정했습니다.');
    });

    getEl('btnFillConnectedC')?.addEventListener('click', () => {
      if (!authState.connectedAccount) {
        authState.toastFn('먼저 상단 [지갑 연결] 버튼으로 지갑을 연결해 주세요.');
        return;
      }
      getEl('otpSignerC').value = authState.connectedAccount;
      renderWalletConnectBar();
      authState.toastFn('현재 연결된 지갑을 OTP 지갑 C로 지정했습니다.');
    });

    getEl('btnCopyCalldata')?.addEventListener('click', async () => {
      const text = getEl('otpCalldataPreview')?.textContent?.trim();
      if (!text) return;
      await navigator.clipboard.writeText(text);
      authState.toastFn('executeWithdrawal 콜데이터가 복사되었습니다.');
    });

    getEl('authTargetVault')?.addEventListener('change', (e) => {
      authState.selectedVaultAddress = e.target.value;
      authState.ownerGrantResult = null;
      authState.otpRequest = null;
      authState.otpSigB = null;
      authState.otpSigC = null;
      renderTargetDelegationStatus();
      renderOwnerGrantOutput();
      renderOtpStatus();
    });

    ['otpSignerB', 'otpSignerC'].forEach((id) => {
      getEl(id)?.addEventListener('input', () => renderWalletConnectBar());
    });

    ['otpRecipient', 'otpAmountEth', 'otpNonce'].forEach((id) => {
      getEl(id)?.addEventListener('input', () => {
        authState.otpRequest = null;
        authState.otpSigB = null;
        authState.otpSigC = null;
        renderOtpStatus();
      });
    });

    if (window.ethereum && window.ethereum.on) {
      window.ethereum.on('accountsChanged', (accs) => {
        authState.connectedAccount = accs[0] || null;
        renderWalletConnectBar();
      });
      window.ethereum.on('chainChanged', (chainHex) => {
        authState.chainId = parseInt(chainHex, 16);
        renderWalletConnectBar();
      });
    }
  }

  function init(wallets, delegationStatuses, toastFn) {
    authState.vaultWallets = wallets || [];
    if (toastFn) authState.toastFn = toastFn;
    authState.delegationMap.clear();
    for (const st of delegationStatuses || []) {
      authState.delegationMap.set(st.address.toLowerCase(), st);
    }

    const selectEl = getEl('authTargetVault');
    if (selectEl) {
      const prev = selectEl.value;
      selectEl.innerHTML = authState.vaultWallets
        .map(
          (w) =>
            `<option value="${escapeHtml(w.address)}">${escapeHtml(w.label)} (${shortAddr(w.address)})</option>`
        )
        .join('');
      if (prev && authState.vaultWallets.some((w) => w.address === prev)) {
        selectEl.value = prev;
      }
      if (authState.selectedVaultAddress !== selectEl.value) {
        authState.ownerGrantResult = null;
        authState.otpRequest = null;
        authState.otpSigB = null;
        authState.otpSigC = null;
      }
      authState.selectedVaultAddress = selectEl.value;
    }

    if (getEl('delegateContractInput') && !getEl('delegateContractInput').value) {
      getEl('delegateContractInput').value = DEFAULT_DELEGATE_CONTRACT;
    }
    if (getEl('otpSignerB') && !getEl('otpSignerB').value) {
      getEl('otpSignerB').value = DEFAULT_SIGNER_B;
    }
    if (getEl('otpSignerC') && !getEl('otpSignerC').value) {
      getEl('otpSignerC').value = DEFAULT_SIGNER_C;
    }

    bindEvents();
    renderWalletConnectBar();
    renderTargetDelegationStatus();
    renderOwnerGrantOutput();
    renderOtpStatus();
  }

  globalScope.AgentStarDelegation = {
    init,
    connectWallet,
  };
})(typeof window !== 'undefined' ? window : globalThis);
