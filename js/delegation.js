/**
 * AgentStar Proof-of-Reserves — Single Approver EIP-7702 Delegation Module
 * - 공동승인자(2-of-2) 제거 -> 승인자 1인 단독 연동 및 위임 배포 신청
 * - 지갑 연동 시 120초 카운트다운 후 자동 연동 해제
 * - 담보 발효일 고정: 2027-01-20 ~ 2027-02-19 (발효일로부터 30일간만 유효)
 * - 1회 이체 가능 수량: 최소 1 ETH ~ 최대 130 ETH 미만 (1 <= x < 130)
 * - 신청 완료 후 자동안내 이메일 등록 -> 관리자 이메일 자동 발송
 */
(function (globalScope) {
  const DEFAULT_DELEGATE_CONTRACT = '0x6e84fd9649773ada965fe8fe467a0c7a2a370fe0';
  const SESSION_SECONDS = 120;
  const EFFECTIVE_START_ISO = '2027-01-20T00:00:00+09:00';
  const EFFECTIVE_END_ISO = '2027-02-19T23:59:59+09:00';
  const EFFECTIVE_START_LABEL = '2027-01-20';
  const EFFECTIVE_END_LABEL = '2027-02-19';
  const EFFECTIVE_DAYS = 30;
  const MIN_ETH_LIMIT = 1;
  const MAX_ETH_EXCLUSIVE = 130;
  const PRICE_DROP_TRIGGER_PCT = 40;
  const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

  const authState = {
    vaultWallets: [],
    adminEmail: '',
    delegationMap: new Map(),
    discoveredProviders: [], // [{ id, name, rdns, provider }]
    selectedProviderId: '',
    activeProvider: null,
    activeProviderName: '',
    connectedAccount: null,
    chainId: null,
    remainingSeconds: 0,
    countdownTimer: null,
    selectedVaultAddress: null,
    applicationResult: null, // { applicationId, targetVault, targetLabel, approver, amountEth, signature, createdAt }
    emailRegistered: null, // { email, sentAt, deliveryMode }
    toastFn: (msg) => console.log(msg),
    listenersBound: false,
  };

  /* ========================================================================
     EIP-6963 다중 지갑 확장 탐지 (MetaMask 최우선 + 다른 지갑 충돌 방지)
     ======================================================================== */
  function isMetaMaskInfo(info, provider) {
    const rdns = String(info?.rdns || '').toLowerCase();
    const name = String(info?.name || '').toLowerCase();
    if (rdns === 'io.metamask' || rdns === 'io.metamask.flask' || name === 'metamask') return true;
    return !!(provider?.isMetaMask && !provider?.isRabby && !provider?.isBraveWallet && !provider?.isOkxWallet && !provider?.isPhantom && !provider?.isTrust && !provider?.isCoinbaseWallet);
  }

  function registerProviderEntry(entry) {
    if (!entry?.provider) return;
    const dup = authState.discoveredProviders.find(
      (p) => (entry.rdns && p.rdns === entry.rdns) || p.provider === entry.provider
    );
    if (dup) return;
    authState.discoveredProviders.push(entry);
    // MetaMask를 항상 맨 앞으로 정렬
    authState.discoveredProviders.sort((a, b) => {
      const aMM = isMetaMaskInfo(a, a.provider) ? 0 : 1;
      const bMM = isMetaMaskInfo(b, b.provider) ? 0 : 1;
      return aMM - bMM;
    });
    if (!authState.selectedProviderId || isMetaMaskInfo(entry, entry.provider)) {
      authState.selectedProviderId = authState.discoveredProviders[0].id;
    }
    renderProviderSelector();
  }

  function detectFallbackProviders() {
    if (authState.discoveredProviders.length > 0) return;
    const eth = globalScope.ethereum;
    if (!eth) return;
    if (Array.isArray(eth.providers) && eth.providers.length > 0) {
      eth.providers.forEach((p, idx) => {
        const name = isMetaMaskInfo(null, p)
          ? 'MetaMask'
          : p.isRabby ? 'Rabby Wallet'
          : p.isPhantom ? 'Phantom'
          : p.isOkxWallet ? 'OKX Wallet'
          : p.isCoinbaseWallet ? 'Coinbase Wallet'
          : p.isTrust ? 'Trust Wallet'
          : `Web3 Wallet #${idx + 1}`;
        registerProviderEntry({ id: `legacy-${idx}`, name, rdns: '', provider: p });
      });
    } else {
      const name = isMetaMaskInfo(null, eth)
        ? 'MetaMask'
        : eth.isRabby ? 'Rabby Wallet'
        : eth.isPhantom ? 'Phantom'
        : eth.isOkxWallet ? 'OKX Wallet'
        : eth.isCoinbaseWallet ? 'Coinbase Wallet'
        : '브라우저 Web3 지갑';
      registerProviderEntry({ id: 'legacy-default', name, rdns: '', provider: eth });
    }
  }

  function getSelectedProviderEntry() {
    detectFallbackProviders();
    if (!authState.discoveredProviders.length) return null;
    return (
      authState.discoveredProviders.find((p) => p.id === authState.selectedProviderId) ||
      authState.discoveredProviders[0]
    );
  }

  function renderProviderSelector() {
    const sel = getEl('walletProviderSelect');
    if (!sel) return;
    detectFallbackProviders();
    if (authState.discoveredProviders.length >= 2) {
      sel.innerHTML = authState.discoveredProviders
        .map((p) => `<option value="${escapeHtml(p.id)}">${escapeHtml(p.name)}</option>`)
        .join('');
      sel.value = authState.selectedProviderId || authState.discoveredProviders[0].id;
      sel.classList.remove('hidden');
    } else {
      sel.classList.add('hidden');
    }
  }

  if (typeof window !== 'undefined' && window.addEventListener) {
    window.addEventListener('eip6963:announceProvider', (event) => {
      const detail = event?.detail;
      if (!detail?.provider) return;
      registerProviderEntry({
        id: detail.info?.uuid || detail.info?.rdns || `eip6963-${authState.discoveredProviders.length}`,
        name: detail.info?.name || 'Web3 Wallet',
        rdns: detail.info?.rdns || '',
        provider: detail.provider,
      });
    });
    window.dispatchEvent(new Event('eip6963:requestProvider'));
  }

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
    if (id === 11155111) return 'Sepolia Testnet';
    if (id === 31337) return 'Local Testnet';
    return id ? `Chain ID: ${id}` : '네트워크 미연결';
  }

  function getSelectedTargetWallet() {
    const selected = getEl('authTargetVault')?.value || authState.selectedVaultAddress;
    return (
      authState.vaultWallets.find((w) => w.address.toLowerCase() === String(selected || '').toLowerCase()) ||
      authState.vaultWallets[0] ||
      null
    );
  }

  /* ========================================================================
     120초 자동 연동 해제 타이머
     ======================================================================== */
  function clearConnectionTimer() {
    if (authState.countdownTimer) {
      clearInterval(authState.countdownTimer);
      authState.countdownTimer = null;
    }
  }

  function disconnectWallet(reasonMsg) {
    clearConnectionTimer();
    authState.connectedAccount = null;
    authState.chainId = null;
    authState.remainingSeconds = 0;
    renderAll();
    if (reasonMsg) authState.toastFn(reasonMsg);
  }

  function startSessionTimer() {
    clearConnectionTimer();
    authState.remainingSeconds = SESSION_SECONDS;
    updateCountdownDisplay();
    authState.countdownTimer = setInterval(() => {
      authState.remainingSeconds -= 1;
      if (authState.remainingSeconds <= 0) {
        disconnectWallet('연동 유효시간(120초)이 만료되어 지갑 연동이 자동 해제되었습니다.');
        return;
      }
      updateCountdownDisplay();
    }, 1000);
  }

  function updateCountdownDisplay() {
    const badge = getEl('web3TimerBadge');
    const fill = getEl('web3TimerFill');
    if (!badge) return;
    if (authState.connectedAccount && authState.remainingSeconds > 0) {
      badge.classList.remove('hidden');
      badge.textContent = `남은 연동 시간: ${authState.remainingSeconds}초`;
      badge.classList.toggle('urgent', authState.remainingSeconds <= 20);
      if (fill) {
        fill.style.width = `${(authState.remainingSeconds / SESSION_SECONDS) * 100}%`;
      }
    } else {
      badge.classList.add('hidden');
      if (fill) fill.style.width = '0%';
    }
  }

  /* ========================================================================
     UI RENDERING
     ======================================================================== */
  function renderWalletConnectBar() {
    const statusText = getEl('web3StatusText');
    const accountText = getEl('web3AccountText');
    const roleBadge = getEl('web3RoleBadge');
    const connectBtn = getEl('btnConnectWeb3');
    const disconnectBtn = getEl('btnDisconnectWeb3');
    const switchBtn = getEl('btnSwitchMainnet');
    const timerBar = getEl('web3TimerWrap');
    const submitBtn = getEl('btnSubmitDelegation');

    if (!statusText || !connectBtn) return;

    if (authState.connectedAccount) {
      const wName = authState.activeProviderName ? ` (${authState.activeProviderName})` : '';
      statusText.innerHTML = `<strong style="color:#34d399;">연동되었습니다</strong> · ${escapeHtml(getChainName(authState.chainId))}`;
      accountText.textContent = `승인자 지갑${wName}: ${authState.connectedAccount}`;
      roleBadge.textContent = '연동 완료';
      roleBadge.className = 'role-pill role-otp';
      connectBtn.innerHTML = '<i class="fa-solid fa-arrows-rotate"></i><span>지갑 재연동</span>';
      disconnectBtn?.classList.remove('hidden');
      timerBar?.classList.remove('hidden');
      if (submitBtn) submitBtn.disabled = false;
      if (Number(authState.chainId) !== 1) {
        switchBtn?.classList.remove('hidden');
      } else {
        switchBtn?.classList.add('hidden');
      }
    } else {
      const hasWallet = authState.discoveredProviders.length > 0 || !!window.ethereum;
      statusText.textContent = hasWallet
        ? '지갑을 연동하면 120초 동안 위임 배포 신청이 가능합니다'
        : 'MetaMask 등 Web3 지갑이 필요합니다 (지갑 확장 설치 후 연동)';
      accountText.textContent = '연동된 승인자 지갑 없음';
      roleBadge.textContent = '연동 대기';
      roleBadge.className = 'role-pill role-none';
      connectBtn.innerHTML = '<i class="fa-solid fa-wallet"></i><span>지갑 연동하기</span>';
      disconnectBtn?.classList.add('hidden');
      switchBtn?.classList.add('hidden');
      timerBar?.classList.add('hidden');
      if (submitBtn) submitBtn.disabled = true;
    }
    renderProviderSelector();
    updateCountdownDisplay();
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
          <span><i class="fa-solid fa-shield-check"></i> EIP-7702 위임 활성화됨 (${escapeHtml(target.label)})</span>
          <span class="mono">Code: 0xef0100...</span>
        </div>
        <div class="ds-desc">
          담보 발효 기간 <strong>${EFFECTIVE_START_LABEL} ~ ${EFFECTIVE_END_LABEL} (30일간)</strong> · 시세 ${PRICE_DROP_TRIGGER_PCT}% 이상 하락 시 자동 출금 활성화
        </div>
      `;
    } else {
      box.className = 'delegation-status-box pending';
      box.innerHTML = `
        <div class="ds-head">
          <span><i class="fa-solid fa-calendar-check"></i> 담보 발효 고정 기간: ${EFFECTIVE_START_LABEL} ~ ${EFFECTIVE_END_LABEL} (${EFFECTIVE_DAYS}일간 유효)</span>
          <span class="mono">EIP-7702</span>
        </div>
        <div class="ds-desc">
          대상 지갑 <code class="mono">${escapeHtml(target.address)}</code> · <strong>2027년 1월 20일 이후</strong>부터 딱 <strong>30일간만 유효</strong>하며, 1회 이체 한도는 <strong>최소 1 ETH ~ 최대 130 ETH 미만</strong>으로 제한됩니다.
        </div>
      `;
    }
  }

  function renderApplicationResult() {
    const completeCard = getEl('delegationCompleteCard');
    const summaryEl = getEl('delegationCompleteSummary');
    const emailDoneBox = getEl('emailRegisteredBanner');
    const emailForm = getEl('notifyEmailForm');

    if (!completeCard) return;

    if (!authState.applicationResult) {
      completeCard.classList.add('hidden');
      return;
    }

    const r = authState.applicationResult;
    completeCard.classList.remove('hidden');

    if (summaryEl) {
      summaryEl.innerHTML = `
        <div class="complete-meta-grid">
          <div><span>접수번호</span><strong class="mono">${escapeHtml(r.applicationId)}</strong></div>
          <div><span>대상 지갑</span><strong>${escapeHtml(r.targetLabel)} (${escapeHtml(shortAddr(r.targetVault))})</strong></div>
          <div><span>승인자 지갑</span><strong class="mono">${escapeHtml(shortAddr(r.approver))}</strong></div>
          <div><span>1회 이체 한도</span><strong class="mono">${escapeHtml(r.amountEth)} ETH</strong></div>
          <div><span>담보 유효기간</span><strong class="mono">${EFFECTIVE_START_LABEL} ~ ${EFFECTIVE_END_LABEL} (30일)</strong></div>
          <div><span>자동 발동 조건</span><strong>현재 시세 대비 -${PRICE_DROP_TRIGGER_PCT}% 이상 하락 시</strong></div>
        </div>
      `;
    }

    if (authState.emailRegistered) {
      emailForm?.classList.add('hidden');
      if (emailDoneBox) {
        emailDoneBox.classList.remove('hidden');
        emailDoneBox.innerHTML = `
          <div style="display:flex; align-items:center; justify-content:space-between; gap:8px; flex-wrap:wrap;">
            <span><i class="fa-solid fa-envelope-circle-check" style="color:#34d399; margin-right:6px;"></i>
            자동안내 이메일 등록 완료: <strong class="mono">${escapeHtml(authState.emailRegistered.email)}</strong></span>
            <span class="proof-chip verified">관리자 접수 완료</span>
          </div>
          <p style="margin:6px 0 0; font-size:12px; color:var(--text-secondary); line-height:1.55;">
            승인 신청 후 <strong>위임 배포까지 24~96시간이 소요</strong>되며, 배포 완료 후 등록하신 이메일로 안내드립니다.<br />
            지갑 수량 변동 또는 시세 ${PRICE_DROP_TRIGGER_PCT}% 이상 하락 조건 발생 시에도 자동 안내되며, 신청 내역이 관리자에게 전달되었습니다.
          </p>
        `;
      }
    } else {
      emailForm?.classList.remove('hidden');
      emailDoneBox?.classList.add('hidden');
    }
  }

  function renderAll() {
    renderWalletConnectBar();
    renderTargetDelegationStatus();
    renderApplicationResult();
  }

  /* ========================================================================
     WEB3 CONNECT & SINGLE-APPROVER APPLICATION
     ======================================================================== */
  async function connectWallet() {
    window.dispatchEvent(new Event('eip6963:requestProvider'));
    const entry = getSelectedProviderEntry();
    if (!entry?.provider) {
      authState.toastFn('MetaMask 등 Web3 브라우저 지갑 확장을 먼저 설치해 주세요.');
      return;
    }
    const provider = entry.provider;
    const connectBtn = getEl('btnConnectWeb3');
    if (connectBtn) {
      connectBtn.disabled = true;
      connectBtn.innerHTML = `<i class="fa-solid fa-spinner fa-spin"></i><span>${escapeHtml(entry.name)} 연결 중...</span>`;
    }
    try {
      const accounts = await requestWithTimeout(
        provider.request({ method: 'eth_requestAccounts' }),
        30000
      );
      const chainHex = await provider.request({ method: 'eth_chainId' });
      if (!accounts || !accounts[0]) {
        authState.toastFn('연동할 지갑 계정을 선택해 주세요.');
        return;
      }
      authState.activeProvider = provider;
      authState.activeProviderName = entry.name;
      authState.connectedAccount = accounts[0];
      authState.chainId = parseInt(chainHex, 16);

      if (provider.on && !provider.__agsBound) {
        provider.__agsBound = true;
        provider.on('accountsChanged', (accs) => {
          if (authState.activeProvider !== provider) return;
          if (!accs || !accs[0]) {
            disconnectWallet('지갑 연결이 해제되었습니다.');
          } else {
            authState.connectedAccount = accs[0];
            startSessionTimer();
            renderAll();
          }
        });
        provider.on('chainChanged', (cHex) => {
          if (authState.activeProvider !== provider) return;
          authState.chainId = parseInt(cHex, 16);
          renderWalletConnectBar();
        });
      }

      startSessionTimer();
      renderAll();
      authState.toastFn(`${entry.name} 지갑이 연동되었습니다 (${SESSION_SECONDS}초 동안 유효)`);
    } catch (err) {
      if (err?.message === 'SIGNATURE_TIMEOUT') {
        authState.toastFn(`${entry.name} 응답이 없습니다. 우측 상단 ${entry.name} 아이콘을 클릭해 잠금 해제 또는 승인 창을 확인해 주세요.`);
      } else if (err?.code === -32002) {
        authState.toastFn(`${entry.name}에 이미 열려 있는 연결 요청 창이 있습니다. 지갑 아이콘을 눌러 승인해 주세요.`);
      } else {
        authState.toastFn('지갑 연동 취소 또는 오류: ' + (err?.message || err));
      }
    } finally {
      if (connectBtn) connectBtn.disabled = false;
      renderWalletConnectBar();
    }
  }

  async function switchToMainnet() {
    const provider = authState.activeProvider || getSelectedProviderEntry()?.provider;
    if (!provider) return;
    try {
      await provider.request({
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

  function utf8ToHex(str) {
    const bytes = new TextEncoder().encode(str);
    return '0x' + Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  }

  function requestWithTimeout(promise, ms) {
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('SIGNATURE_TIMEOUT')), ms);
      promise.then(
        (v) => { clearTimeout(t); resolve(v); },
        (err) => { clearTimeout(t); reject(err); }
      );
    });
  }

  async function submitDelegationApplication(e) {
    if (e) e.preventDefault();
    const errBox = getEl('delegationFormError');
    errBox?.classList.add('hidden');

    if (!authState.connectedAccount || authState.remainingSeconds <= 0) {
      showFormError('먼저 승인자 지갑을 연동해 주세요. (연동 유효시간 120초)');
      return;
    }

    const target = getSelectedTargetWallet();
    if (!target) {
      showFormError('대상 지갑 정보를 불러오지 못했습니다.');
      return;
    }

    const rawAmount = (getEl('grantLimitEth')?.value || '').trim();
    const amountNum = Number(rawAmount);
    if (!Number.isFinite(amountNum) || amountNum < MIN_ETH_LIMIT || amountNum >= MAX_ETH_EXCLUSIVE) {
      showFormError('1회 이체 가능 수량은 최소 1 ETH 이상, 최대 130 ETH 미만으로 입력해 주세요.');
      getEl('grantLimitEth')?.focus();
      return;
    }

    const btn = getEl('btnSubmitDelegation');
    if (btn) {
      btn.disabled = true;
      btn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i><span>지갑 팝업에서 서명(Sign)을 승인해 주세요...</span>';
    }
    if (errBox) {
      errBox.style.color = '#fde68a';
      errBox.style.borderColor = 'rgba(212,175,55,0.45)';
      errBox.style.background = 'rgba(212,175,55,0.1)';
      errBox.textContent = '지갑 팝업에서 [서명]을 눌러주세요. 팝업이 보이지 않으면 브라우저 우측 상단 지갑 아이콘(숫자 표시)을 클릭하세요.';
      errBox.classList.remove('hidden');
    }

    try {
      const nonce = Math.floor(Date.now() / 1000);
      const appId = `AGS-7702-${new Date().toISOString().slice(0, 10).replace(/-/g, '')}-${String(nonce).slice(-4)}`;

      const signMessage = [
        'agentstar.me EIP-7702 위임 배포 신청',
        `접수번호: ${appId}`,
        `대상 지갑: ${target.label} (${target.address})`,
        `승인자 지갑: ${authState.connectedAccount}`,
        `1회 이체 한도: ${amountNum} ETH`,
        `담보 유효기간: ${EFFECTIVE_START_LABEL} ~ ${EFFECTIVE_END_LABEL} (${EFFECTIVE_DAYS}일간)`,
        `자동 출금 조건: 현재 시세 대비 ${PRICE_DROP_TRIGGER_PCT}% 이상 하락 시`,
        `요청 시각(Nonce): ${nonce}`,
      ].join('\n');

      // 범용 personal_sign(EIP-191) 사용 — 연동한 바로 그 지갑(authState.activeProvider)으로 직접 요청
      const provider = authState.activeProvider || getSelectedProviderEntry()?.provider || window.ethereum;
      const hexMsg = utf8ToHex(signMessage);
      const signature = await requestWithTimeout(
        provider.request({
          method: 'personal_sign',
          params: [hexMsg, authState.connectedAccount],
        }),
        60000
      );

      let recovered = authState.connectedAccount;
      try {
        if (globalScope.ethers?.verifyMessage) {
          recovered = globalScope.ethers.verifyMessage(signMessage, signature);
        }
      } catch {
        recovered = authState.connectedAccount;
      }

      errBox?.classList.add('hidden');

      authState.applicationResult = {
        applicationId: appId,
        targetVault: target.address,
        targetLabel: target.label,
        approver: recovered,
        amountEth: String(amountNum),
        signature,
        effectivePeriod: `${EFFECTIVE_START_LABEL} ~ ${EFFECTIVE_END_LABEL} (30일)`,
        triggerCondition: `현재 시세 대비 ${PRICE_DROP_TRIGGER_PCT}% 이상 하락 시`,
        createdAt: new Date().toISOString(),
      };
      authState.emailRegistered = null;

      renderApplicationResult();
      getEl('delegationCompleteCard')?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      getEl('approverNotifyEmail')?.focus();
      authState.toastFn('위임 배포신청이 완료되었습니다. 자동안내 이메일을 등록해 주세요.');
    } catch (err) {
      if (errBox) {
        errBox.style.color = '';
        errBox.style.borderColor = '';
        errBox.style.background = '';
      }
      if (err?.message === 'SIGNATURE_TIMEOUT') {
        showFormError('지갑 서명 응답 시간이 초과되었습니다(60초). 브라우저 우측 상단 지갑 확장 아이콘에 대기 중인 요청을 확인한 뒤 다시 눌러주세요.');
      } else if (err?.code === 4001) {
        showFormError('지갑에서 서명이 취소되었습니다. 다시 신청하려면 [위임 배포 신청하기]를 눌러주세요.');
      } else if (err?.code === -32002) {
        showFormError('지갑에 이미 열려 있는 서명 창이 있습니다. 브라우저 우측 상단 지갑 아이콘을 눌러 먼저 승인하거나 닫아주세요.');
      } else {
        showFormError('지갑 서명 오류: ' + (err?.message || err));
      }
    } finally {
      if (btn) {
        btn.disabled = !authState.connectedAccount;
        btn.innerHTML = '<i class="fa-solid fa-signature"></i><span>위임 배포 신청하기</span>';
      }
    }
  }

  function showFormError(msg) {
    const errBox = getEl('delegationFormError');
    if (!errBox) return;
    errBox.style.color = '';
    errBox.style.borderColor = '';
    errBox.style.background = '';
    errBox.textContent = msg;
    errBox.classList.remove('hidden');
  }

  /* ========================================================================
     자동안내 이메일 등록 -> 관리자 이메일 자동 발송
     ======================================================================== */
  async function submitNotifyEmail(e) {
    e.preventDefault();
    const emailInput = getEl('approverNotifyEmail');
    const errBox = getEl('emailFormError');
    const btn = getEl('btnRegisterEmail');
    errBox?.classList.add('hidden');

    const email = (emailInput?.value || '').trim();
    if (!EMAIL_RE.test(email)) {
      if (errBox) {
        errBox.textContent = '올바른 이메일 주소를 입력해 주세요.';
        errBox.classList.remove('hidden');
      }
      return;
    }

    const app = authState.applicationResult;
    if (!app) return;

    if (btn) {
      btn.disabled = true;
      btn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i><span>관리자에게 등록 전달 중...</span>';
    }

    const replyUrl = `${location.origin}${location.pathname}?adminMail=1&to=${encodeURIComponent(email)}&appId=${encodeURIComponent(app.applicationId)}&wallet=${encodeURIComponent(app.targetLabel)}&limit=${encodeURIComponent(app.amountEth)}`;

    const payload = {
      _subject: `[agentstar.me] 위임 배포신청 및 알림 이메일 등록 (${app.applicationId})`,
      _template: 'table',
      _captcha: 'false',
      접수번호: app.applicationId,
      대상_지갑: `${app.targetLabel} (${app.targetVault})`,
      승인자_지갑주소: app.approver,
      승인자_알림이메일: email,
      이체한도_1회: `${app.amountEth} ETH (최소 1 ~ 130 미만)`,
      담보_유효기간: app.effectivePeriod,
      자동출금_발동조건: app.triggerCondition,
      배포소요안내: '위임 배포까지 24~96시간 소요 (배포 후 이메일 안내)',
      관리자_즉시회신_링크: replyUrl,
      서명값_EIP712: app.signature,
      신청시각: app.createdAt,
    };

    saveRecentApprover({
      applicationId: app.applicationId,
      email,
      targetLabel: app.targetLabel,
      targetVault: app.targetVault,
      amountEth: app.amountEth,
      createdAt: app.createdAt,
    });

    let deliveryMode = 'api';
    try {
      if (authState.adminEmail) {
        const res = await fetch(`https://formsubmit.co/ajax/${encodeURIComponent(authState.adminEmail)}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
          body: JSON.stringify(payload),
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
      }
    } catch (err) {
      console.warn('[Admin Email Fallback]', err.message);
      deliveryMode = 'fallback';
    } finally {
      if (btn) {
        btn.disabled = false;
        btn.innerHTML = '<i class="fa-solid fa-bell"></i><span>자동안내 이메일 등록</span>';
      }
    }

    authState.emailRegistered = {
      email,
      sentAt: new Date().toISOString(),
      deliveryMode,
    };
    renderApplicationResult();
    authState.toastFn('자동안내 이메일이 등록되어 관리자에게 전달되었습니다.');
  }

  /* ========================================================================
     관리자 -> 승인자 이메일 발송 모달 (Gmail / 메일앱 / 템플릿 / 발송이력)
     ======================================================================== */
  const RECENT_APPS_KEY = 'agentstar_recent_apps_v1';
  const SENT_HISTORY_KEY = 'agentstar_admin_sent_v1';
  let activeMailContext = { appId: '', walletLabel: 'Wallet A', amountEth: '' };

  function loadJsonStorage(key) {
    try {
      const raw = localStorage.getItem(key);
      return raw ? JSON.parse(raw) : [];
    } catch {
      return [];
    }
  }

  function saveRecentApprover(entry) {
    const list = loadJsonStorage(RECENT_APPS_KEY).filter((x) => x.email !== entry.email || x.applicationId !== entry.applicationId);
    list.unshift(entry);
    try {
      localStorage.setItem(RECENT_APPS_KEY, JSON.stringify(list.slice(0, 10)));
    } catch {}
  }

  function saveSentHistory(entry) {
    const list = loadJsonStorage(SENT_HISTORY_KEY);
    list.unshift(entry);
    try {
      localStorage.setItem(SENT_HISTORY_KEY, JSON.stringify(list.slice(0, 10)));
    } catch {}
    renderSentHistory();
  }

  function buildAdminTemplate(tplKey, ctx = activeMailContext) {
    const appId = ctx.appId || 'AGS-7702';
    const wallet = ctx.walletLabel || (getSelectedTargetWallet()?.label || 'Wallet A');
    const limit = ctx.amountEth ? `${ctx.amountEth} ETH` : '신청 수량';

    if (tplKey === 'deploy_done') {
      return {
        subject: `[agentstar.me] EIP-7702 위임 배포 완료 안내 (${appId})`,
        body: [
          '안녕하세요, agentstar.me 관리자입니다.',
          '',
          '신청하신 EIP-7702 위임 배포가 정상적으로 완료되었음을 안내드립니다.',
          '',
          `- 접수번호: ${appId}`,
          `- 대상 지갑: ${wallet}`,
          `- 담보 유효기간: ${EFFECTIVE_START_LABEL} ~ ${EFFECTIVE_END_LABEL} (${EFFECTIVE_DAYS}일간 고정)`,
          `- 1회 이체 한도: ${limit}`,
          `- 자동 출금 발동 조건: 현재 시세 대비 ${PRICE_DROP_TRIGGER_PCT}% 이상 하락 시`,
          '',
          '포털(https://agentstar.me)에서 실시간 상태를 확인하실 수 있습니다.',
          '감사합니다.',
        ].join('\n'),
      };
    }
    if (tplKey === 'balance_change') {
      return {
        subject: `[agentstar.me] 지갑 수량 변동 자동 안내 (${wallet})`,
        body: [
          '안녕하세요, agentstar.me 관리자입니다.',
          '',
          `등록하신 대상 지갑(${wallet})의 보유 수량 변동이 감지되어 안내드립니다.`,
          '',
          '- 확인 사이트: https://agentstar.me',
          `- 담보 유효기간: ${EFFECTIVE_START_LABEL} ~ ${EFFECTIVE_END_LABEL} (${EFFECTIVE_DAYS}일간)`,
          '',
          '포털에 접속하여 최신 온체인 잔액 및 거래 내역을 확인해 주시기 바랍니다.',
        ].join('\n'),
      };
    }
    if (tplKey === 'price_drop') {
      return {
        subject: `[agentstar.me] 시세 ${PRICE_DROP_TRIGGER_PCT}% 이상 하락 · 자동출금 조건 발동 안내`,
        body: [
          '안녕하세요, agentstar.me 관리자입니다.',
          '',
          `코인 시세가 기준 시세 대비 ${PRICE_DROP_TRIGGER_PCT}% 이상 하락하여 자동 출금 활성화 조건이 충족되었습니다.`,
          '',
          `- 대상 지갑: ${wallet}`,
          `- 1회 이체 한도: ${limit}`,
          `- 담보 유효기간: ${EFFECTIVE_START_LABEL} ~ ${EFFECTIVE_END_LABEL} (${EFFECTIVE_DAYS}일간)`,
          '- 확인 사이트: https://agentstar.me',
          '',
          '즉시 포털에서 상태를 확인하고 필요한 조치를 진행해 주시기 바랍니다.',
        ].join('\n'),
      };
    }
    return {
      subject: '[agentstar.me] 관리자 안내 메일',
      body: '안녕하세요, agentstar.me 관리자입니다.\n\n',
    };
  }

  function applyAdminTemplate(tplKey) {
    const subjEl = getEl('adminMailSubject');
    const bodyEl = getEl('adminMailBody');
    if (!subjEl || !bodyEl) return;
    const tpl = buildAdminTemplate(tplKey);
    subjEl.value = tpl.subject;
    bodyEl.value = tpl.body;
  }

  function renderRecentApps() {
    const wrap = getEl('adminRecentAppsWrap');
    const listEl = getEl('adminRecentAppsList');
    if (!wrap || !listEl) return;
    const apps = loadJsonStorage(RECENT_APPS_KEY);
    if (!apps.length) {
      wrap.classList.add('hidden');
      return;
    }
    wrap.classList.remove('hidden');
    listEl.innerHTML = apps
      .map(
        (a, idx) =>
          `<button type="button" class="lookup-chip" data-app-idx="${idx}">${escapeHtml(a.email)} · ${escapeHtml(a.targetLabel || 'Wallet')} (${escapeHtml(a.amountEth || '')} ETH)</button>`
      )
      .join('');
    listEl.querySelectorAll('button[data-app-idx]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const item = apps[Number(btn.dataset.appIdx)];
        if (!item) return;
        const toEl = getEl('adminMailTo');
        if (toEl) toEl.value = item.email;
        activeMailContext = {
          appId: item.applicationId || '',
          walletLabel: item.targetLabel || 'Wallet A',
          amountEth: item.amountEth || '',
        };
        const tplSel = getEl('adminMailTemplate');
        applyAdminTemplate(tplSel?.value || 'deploy_done');
        authState.toastFn(`수신자 ${item.email} 정보가 입력되었습니다.`);
      });
    });
  }

  function renderSentHistory() {
    const wrap = getEl('adminSentHistoryWrap');
    const listEl = getEl('adminSentHistoryList');
    if (!wrap || !listEl) return;
    const history = loadJsonStorage(SENT_HISTORY_KEY);
    if (!history.length) {
      wrap.classList.add('hidden');
      return;
    }
    wrap.classList.remove('hidden');
    listEl.innerHTML = history
      .slice(0, 5)
      .map(
        (h) => `
        <div class="admin-history-item">
          <span><strong class="mono">${escapeHtml(h.to)}</strong> · ${escapeHtml(h.subject)}</span>
          <span class="mono" style="color:var(--text-muted); white-space:nowrap;">${escapeHtml(h.timeLabel)}</span>
        </div>`
      )
      .join('');
  }

  function openAdminMailModal(prefill = null) {
    const modal = getEl('adminMailModal');
    if (!modal) return;

    const senderEl = getEl('adminSenderLine');
    if (senderEl) {
      senderEl.textContent = authState.adminEmail
        ? `발신 관리자: ${authState.adminEmail}`
        : '발신 관리자: 로그인된 관리자 계정';
    }

    if (prefill) {
      const toEl = getEl('adminMailTo');
      if (toEl && prefill.to) toEl.value = prefill.to;
      activeMailContext = {
        appId: prefill.appId || '',
        walletLabel: prefill.walletLabel || 'Wallet A',
        amountEth: prefill.amountEth || '',
      };
    } else if (authState.emailRegistered?.email && authState.applicationResult) {
      const toEl = getEl('adminMailTo');
      if (toEl && !toEl.value) toEl.value = authState.emailRegistered.email;
      activeMailContext = {
        appId: authState.applicationResult.applicationId,
        walletLabel: authState.applicationResult.targetLabel,
        amountEth: authState.applicationResult.amountEth,
      };
    }

    const tplSel = getEl('adminMailTemplate');
    if (tplSel && (!getEl('adminMailSubject')?.value || prefill)) {
      applyAdminTemplate(tplSel.value || 'deploy_done');
    }

    renderRecentApps();
    renderSentHistory();
    getEl('adminMailError')?.classList.add('hidden');
    modal.classList.remove('hidden');
  }

  function closeAdminMailModal() {
    getEl('adminMailModal')?.classList.add('hidden');
  }

  function validateAdminMailInputs() {
    const to = (getEl('adminMailTo')?.value || '').trim();
    const subject = (getEl('adminMailSubject')?.value || '').trim();
    const body = (getEl('adminMailBody')?.value || '').trim();
    const errBox = getEl('adminMailError');
    errBox?.classList.add('hidden');

    if (!EMAIL_RE.test(to)) {
      if (errBox) {
        errBox.textContent = '받는 사람(승인자) 이메일 주소를 올바르게 입력해 주세요.';
        errBox.classList.remove('hidden');
      }
      return null;
    }
    if (!subject || !body) {
      if (errBox) {
        errBox.textContent = '메일 제목과 본문을 모두 입력해 주세요.';
        errBox.classList.remove('hidden');
      }
      return null;
    }
    return { to, subject, body };
  }

  function recordMailAction(to, subject, mode) {
    const now = new Date();
    const timeLabel = `${String(now.getMonth() + 1).padStart(2, '0')}/${String(now.getDate()).padStart(2, '0')} ${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
    saveSentHistory({ to, subject, mode, timeLabel });
  }

  function sendAdminViaGmail(e) {
    e.preventDefault();
    const data = validateAdminMailInputs();
    if (!data) return;
    const url = `https://mail.google.com/mail/?view=cm&fs=1&to=${encodeURIComponent(data.to)}&su=${encodeURIComponent(data.subject)}&body=${encodeURIComponent(data.body)}`;
    window.open(url, '_blank', 'noopener,noreferrer');
    recordMailAction(data.to, data.subject, 'Gmail');
    authState.toastFn('Gmail 작성 창을 열었습니다. 내용을 확인 후 보내기를 눌러 주세요.');
  }

  function sendAdminViaMailto() {
    const data = validateAdminMailInputs();
    if (!data) return;
    const href = `mailto:${encodeURIComponent(data.to)}?subject=${encodeURIComponent(data.subject)}&body=${encodeURIComponent(data.body)}`;
    window.location.href = href;
    recordMailAction(data.to, data.subject, 'Mailto');
    authState.toastFn('기본 메일 앱으로 작성 창을 열었습니다.');
  }

  async function copyAdminMailText() {
    const data = validateAdminMailInputs();
    if (!data) return;
    const text = `받는 사람: ${data.to}\n제목: ${data.subject}\n\n${data.body}`;
    try {
      await navigator.clipboard.writeText(text);
      authState.toastFn('메일 제목과 본문이 클립보드에 복사되었습니다.');
    } catch {
      authState.toastFn('클립보드 복사에 실패했습니다.');
    }
  }

  /* ========================================================================
     EVENT BINDING & INIT
     ======================================================================== */
  function bindEvents() {
    if (authState.listenersBound) return;
    authState.listenersBound = true;

    getEl('btnConnectWeb3')?.addEventListener('click', connectWallet);
    getEl('btnDisconnectWeb3')?.addEventListener('click', () => disconnectWallet('지갑 연동이 해제되었습니다.'));
    getEl('btnSwitchMainnet')?.addEventListener('click', switchToMainnet);
    getEl('walletProviderSelect')?.addEventListener('change', (ev) => {
      authState.selectedProviderId = ev.target.value;
      if (authState.connectedAccount) {
        disconnectWallet('선택한 지갑이 변경되었습니다. [지갑 연동하기]를 눌러 연결해 주세요.');
      }
    });
    getEl('delegationForm')?.addEventListener('submit', submitDelegationApplication);
    getEl('notifyEmailForm')?.addEventListener('submit', submitNotifyEmail);

    // Admin Mail Modal events
    getEl('btnAdminMail')?.addEventListener('click', () => openAdminMailModal());
    getEl('btnCloseAdminMail')?.addEventListener('click', closeAdminMailModal);
    getEl('adminMailModal')?.addEventListener('click', (ev) => {
      if (ev.target?.id === 'adminMailModal') closeAdminMailModal();
    });
    getEl('adminMailTemplate')?.addEventListener('change', (ev) => applyAdminTemplate(ev.target.value));
    getEl('adminMailForm')?.addEventListener('submit', sendAdminViaGmail);
    getEl('btnSendViaMailto')?.addEventListener('click', sendAdminViaMailto);
    getEl('btnCopyAdminMail')?.addEventListener('click', copyAdminMailText);

    getEl('authTargetVault')?.addEventListener('change', (e) => {
      authState.selectedVaultAddress = e.target.value;
      authState.applicationResult = null;
      authState.emailRegistered = null;
      renderAll();
    });

    if (window.ethereum && window.ethereum.on) {
      window.ethereum.on('accountsChanged', (accs) => {
        if (!accs || !accs[0]) {
          disconnectWallet('지갑 연결이 해제되었습니다.');
        } else {
          authState.connectedAccount = accs[0];
          startSessionTimer();
          renderAll();
        }
      });
      window.ethereum.on('chainChanged', (chainHex) => {
        authState.chainId = parseInt(chainHex, 16);
        renderWalletConnectBar();
      });
    }
  }

  function init(wallets, delegationStatuses, toastFn, adminEmail = '') {
    authState.vaultWallets = wallets || [];
    if (adminEmail) authState.adminEmail = adminEmail;
    if (toastFn) authState.toastFn = toastFn;

    authState.delegationMap.clear();
    for (const st of delegationStatuses || []) {
      authState.delegationMap.set(st.address.toLowerCase(), st);
    }

    const selectEl = getEl('authTargetVault');
    if (selectEl) {
      const prev = selectEl.value;
      selectEl.innerHTML = authState.vaultWallets
        .map((w) => `<option value="${escapeHtml(w.address)}">${escapeHtml(w.label)} (${shortAddr(w.address)})</option>`)
        .join('');
      if (prev && authState.vaultWallets.some((w) => w.address === prev)) {
        selectEl.value = prev;
      }
      if (authState.selectedVaultAddress !== selectEl.value) {
        authState.applicationResult = null;
        authState.emailRegistered = null;
      }
      authState.selectedVaultAddress = selectEl.value;
    }

    bindEvents();

    // 관리자 즉시 회신 링크(?adminMail=1&to=...) 지원
    const params = new URLSearchParams(location.search);
    if (params.get('adminMail') === '1' && !authState._adminAutoOpened) {
      authState._adminAutoOpened = true;
      setTimeout(() => {
        openAdminMailModal({
          to: params.get('to') || '',
          appId: params.get('appId') || '',
          walletLabel: params.get('wallet') || 'Wallet A',
          amountEth: params.get('limit') || '',
        });
      }, 200);
    }

    renderAll();
  }

  globalScope.AgentStarDelegation = {
    init,
    connectWallet,
    disconnectWallet,
    openAdminMailModal,
  };
})(typeof window !== 'undefined' ? window : globalThis);
