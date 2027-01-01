/**
 * AgentStar Proof-of-Reserves — Main Application Controller
 * 로그인(비밀번호 게이트) -> 바로 대시보드 진입 -> 상단 메뉴(A / B)로 개별 지갑 선택
 */
(function () {
  const SESSION_KEY = 'agentstar_por_vault_session_v3';
  const AUTO_REFRESH_MS = 60000;

  const state = {
    vault: null,
    activeTab: 'wallet', // 'wallet' | 'lookup'
    selectedWalletIndex: 0, // 기본 Wallet A (0), 메뉴에서 Wallet B (1) 선택 가능
    liveBalances: null,
    livePrices: null,
    delegationStatuses: [],
    walletDetails: new Map(), // addressLower -> details
    ownershipProofs: new Map(), // addressLower -> proof
    chartMode: 'krw', // 'krw' | 'usd' | 'eth'
    chartDays: 30, // 7 | 30 | 90 | 365
    chartInstance: null,
    failCount: 0,
    refreshTimer: null,
  };

  // DOM References
  const el = {
    gateScreen: document.getElementById('gateScreen'),
    dashboard: document.getElementById('dashboard'),
    walletDashboardContent: document.getElementById('walletDashboardContent'),
    lookupView: document.getElementById('lookupView'),
    walletSwitcher: document.getElementById('walletSwitcher'),
    unlockForm: document.getElementById('unlockForm'),
    gatePassword: document.getElementById('gatePassword'),
    pwToggleBtn: document.getElementById('pwToggleBtn'),
    unlockBtn: document.getElementById('unlockBtn'),
    gateError: document.getElementById('gateError'),
    demoBanner: document.getElementById('demoBanner'),
    ownerName: document.getElementById('ownerName'),
    ownerSubtitle: document.getElementById('ownerSubtitle'),
    statementText: document.getElementById('statementText'),
    liveBlockBadge: document.getElementById('liveBlockBadge'),
    syncMeta: document.getElementById('syncMeta'),
    rpcSourceLabel: document.getElementById('rpcSourceLabel'),
    kpiTotalEth: document.getElementById('kpiTotalEth'),
    kpiEthSplit: document.getElementById('kpiEthSplit'),
    allocSeg1: document.getElementById('allocSeg1'),
    allocSeg2: document.getElementById('allocSeg2'),
    kpiTotalKrw: document.getElementById('kpiTotalKrw'),
    kpiKrwSource: document.getElementById('kpiKrwSource'),
    kpiKrw24h: document.getElementById('kpiKrw24h'),
    kpiKrwUnit: document.getElementById('kpiKrwUnit'),
    kpiTotalUsd: document.getElementById('kpiTotalUsd'),
    kpiUsdSource: document.getElementById('kpiUsdSource'),
    kpiUsd24h: document.getElementById('kpiUsd24h'),
    kpiUsdUnit: document.getElementById('kpiUsdUnit'),
    kpiFxRate: document.getElementById('kpiFxRate'),
    kpiVerifySummary: document.getElementById('kpiVerifySummary'),
    walletsGrid: document.getElementById('walletsGrid'),
    psEthDelta: document.getElementById('psEthDelta'),
    psKrwDelta: document.getElementById('psKrwDelta'),
    psUsdDelta: document.getElementById('psUsdDelta'),
    psHighLow: document.getElementById('psHighLow'),
    txTableBody: document.getElementById('txTableBody'),
    signatureProofList: document.getElementById('signatureProofList'),
    refreshBtn: document.getElementById('refreshBtn'),
    printBtn: document.getElementById('printBtn'),
    lockBtn: document.getElementById('lockBtn'),
    toast: document.getElementById('toast'),
  };

  // Formatters
  const fmtEth = (n, digits = 4) =>
    `${Number(n || 0).toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits })} ETH`;

  const fmtKrw = (n) =>
    `₩${Math.round(Number(n || 0)).toLocaleString('ko-KR')}`;

  const fmtUsd = (n) =>
    `$${Number(n || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

  const fmtShortAddr = (addr) =>
    addr && addr.length > 12 ? `${addr.slice(0, 6)}...${addr.slice(-4)}` : addr || '';

  const fmtKst = (iso) => {
    try {
      return new Intl.DateTimeFormat('ko-KR', {
        timeZone: 'Asia/Seoul',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
        hour12: false,
      }).format(new Date(iso));
    } catch {
      return iso;
    }
  };

  const escapeHtml = (str) =>
    String(str || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');

  let toastTimer = null;
  function showToast(msg) {
    el.toast.textContent = msg;
    el.toast.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.toast.classList.remove('show'), 2600);
  }

  function setDeltaBadge(elem, pct) {
    const val = Number(pct || 0);
    const sign = val > 0 ? '+' : '';
    elem.textContent = `24h ${sign}${val.toFixed(2)}%`;
    elem.className = 'delta-badge ' + (val > 0.01 ? 'delta-up' : val < -0.01 ? 'delta-down' : 'delta-flat');
  }

  function getActiveWallet() {
    if (!state.vault) return null;
    return state.vault.wallets[state.selectedWalletIndex] || state.vault.wallets[0] || null;
  }

  function persistSession() {
    if (!state.vault) return;
    try {
      sessionStorage.setItem(
        SESSION_KEY,
        JSON.stringify({
          updatedAt: window.AGENTSTAR_ENCRYPTED_VAULT?.updatedAt || '',
          vault: state.vault,
          selectedWalletIndex: state.selectedWalletIndex,
        })
      );
    } catch {}
  }

  /* ========================================================================
     1. GATE / AUTHENTICATION FLOW
     ======================================================================== */
  function showGateError(msg) {
    el.gateError.textContent = msg;
    el.gateError.classList.remove('hidden');
  }

  function clearGateError() {
    el.gateError.classList.add('hidden');
    el.gateError.textContent = '';
  }

  async function handleUnlock(e) {
    e.preventDefault();
    clearGateError();
    const password = el.gatePassword.value;
    if (!password) return;

    el.unlockBtn.disabled = true;
    el.unlockBtn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i><span>AES-256-GCM 복호화 중...</span>';

    try {
      const vault = await window.AgentStarCryptoGate.decryptVaultPayload(
        window.AGENTSTAR_ENCRYPTED_VAULT,
        password
      );
      state.failCount = 0;
      el.gatePassword.value = '';
      await enterDashboard(vault, 0);
    } catch (err) {
      state.failCount += 1;
      const delayMs = Math.min(state.failCount * 600, 3000);
      await new Promise((r) => setTimeout(r, delayMs));
      showGateError(err.message || '비밀번호가 올바르지 않습니다.');
      el.gatePassword.select();
    } finally {
      el.unlockBtn.disabled = false;
      el.unlockBtn.innerHTML = '<i class="fa-solid fa-lock-open"></i><span>볼트 잠금 해제 및 실시간 검증</span>';
    }
  }

  function lockPortal() {
    clearInterval(state.refreshTimer);
    state.vault = null;
    state.selectedWalletIndex = 0;
    try {
      sessionStorage.removeItem(SESSION_KEY);
    } catch {}
    el.dashboard.classList.add('hidden');
    el.gateScreen.classList.remove('hidden');
    el.gatePassword.value = '';
    el.gatePassword.focus();
    showToast('보안 잠금이 활성화되었습니다.');
  }

  async function enterDashboard(vault, initialWalletIdx = 0) {
    state.vault = vault;
    state.selectedWalletIndex = vault.wallets[initialWalletIdx] ? initialWalletIdx : 0;

    state.ownershipProofs.clear();
    for (const w of vault.wallets) {
      const proof = window.AgentStarBlockchain.verifyOwnershipSignature(
        w.address,
        w.proofMessage,
        w.proofSignature
      );
      state.ownershipProofs.set(w.address.toLowerCase(), proof);
    }

    persistSession();
    el.gateScreen.classList.add('hidden');
    el.dashboard.classList.remove('hidden');

    renderHeaderAndMenu();
    if (window.AgentStarLookup) {
      window.AgentStarLookup.init(vault.wallets, showToast);
    }
    await loadLiveCoreData();
    await loadSelectedWalletHistoryAndRender();

    clearInterval(state.refreshTimer);
    state.refreshTimer = setInterval(async () => {
      await loadLiveCoreData();
      await renderTrendChart();
      renderPrintCertificate();
    }, AUTO_REFRESH_MS);
  }

  /* ========================================================================
     2. TOP MENU (A / B SWITCHER)
     ======================================================================== */
  function renderHeaderAndMenu() {
    const wallet = getActiveWallet();
    if (!state.vault || !wallet) return;

    el.ownerName.textContent = `${state.vault.ownerName} · ${wallet.label}`;
    el.ownerSubtitle.textContent = `${wallet.role || 'Ethereum Mainnet'} (${fmtShortAddr(wallet.address)})`;
    el.statementText.textContent =
      `현재 선택된 ${wallet.label} (${fmtShortAddr(wallet.address)})의 실시간 온체인 잔액, 기간별 변동 추이, 원화·달러 평가액 및 출금권한 상태를 조회합니다.`;

    if (state.vault.isDemo) {
      el.demoBanner.classList.remove('hidden');
    } else {
      el.demoBanner.classList.add('hidden');
    }

    if (el.walletSwitcher) {
      el.walletSwitcher.classList.remove('hidden');
      const walletTabs = state.vault.wallets
        .map((w, idx) => {
          const code = String.fromCharCode(65 + idx);
          const isActive = state.activeTab === 'wallet' && idx === state.selectedWalletIndex;
          return `<button class="seg-btn ${isActive ? 'active' : ''}" type="button" role="tab" aria-selected="${isActive}" data-switch-idx="${idx}">${escapeHtml(w.label || `Wallet ${code}`)}</button>`;
        })
        .join('');
      const lookupActive = state.activeTab === 'lookup';
      const lookupTab = `<button class="seg-btn ${lookupActive ? 'active' : ''}" type="button" role="tab" aria-selected="${lookupActive}" data-tab-lookup="1"><i class="fa-solid fa-magnifying-glass" style="font-size:11px; margin-right:4px;"></i>ETH / BTC 조회</button>`;
      el.walletSwitcher.innerHTML = walletTabs + lookupTab;
    }

    el.walletDashboardContent?.classList.toggle('hidden', state.activeTab !== 'wallet');
    el.lookupView?.classList.toggle('hidden', state.activeTab !== 'lookup');
    document.getElementById('jumpAuthBtn')?.classList.toggle('hidden', state.activeTab !== 'wallet');
    el.printBtn?.classList.toggle('hidden', state.activeTab !== 'wallet');
  }

  async function selectWallet(idx) {
    if (!state.vault || !state.vault.wallets[idx]) return;
    const changedWallet = idx !== state.selectedWalletIndex;
    state.activeTab = 'wallet';
    state.selectedWalletIndex = idx;
    persistSession();
    renderHeaderAndMenu();
    if (changedWallet) {
      renderSelectedWalletSummary();
      renderSignatureInspector();
      renderPrintCertificate();
      syncDelegationModuleForActiveWallet();
      await loadSelectedWalletHistoryAndRender();
    }
  }

  function openLookupTab() {
    state.activeTab = 'lookup';
    renderHeaderAndMenu();
    document.getElementById('lookupAddressInput')?.focus();
  }

  function syncDelegationModuleForActiveWallet() {
    const wallet = getActiveWallet();
    if (!wallet || !window.AgentStarDelegation) return;
    const activeDel = state.delegationStatuses.find(
      (d) => d.address.toLowerCase() === wallet.address.toLowerCase()
    );
    window.AgentStarDelegation.init(
      [wallet],
      activeDel ? [activeDel] : [],
      showToast,
      state.vault?.adminEmail || '',
      state.vault?.backendUrl || ''
    );
  }

  /* ========================================================================
     3. LIVE DATA FETCHING (CORE + SELECTED WALLET HISTORY)
     ======================================================================== */
  async function loadLiveCoreData() {
    if (!state.vault) return;
    const addresses = state.vault.wallets.map((w) => w.address);

    el.refreshBtn.disabled = true;
    el.refreshBtn.innerHTML = '<i class="fa-solid fa-rotate fa-spin"></i><span>동기화 중</span>';

    try {
      const [balances, prices, delegationStatuses] = await Promise.all([
        window.AgentStarBlockchain.fetchLiveBalances(addresses),
        window.AgentStarBlockchain.fetchLivePrices(),
        window.AgentStarBlockchain.fetchDelegationStatuses(addresses),
      ]);

      state.liveBalances = balances;
      state.livePrices = prices;
      state.delegationStatuses = delegationStatuses;

      renderHeaderAndMenu();
      renderSelectedWalletSummary();
      renderSignatureInspector();
      renderPrintCertificate();
      syncDelegationModuleForActiveWallet();
    } catch (err) {
      console.error(err);
      showToast('실시간 온체인 데이터 조회 오류: ' + (err.message || err));
    } finally {
      el.refreshBtn.disabled = false;
      el.refreshBtn.innerHTML = '<i class="fa-solid fa-rotate"></i><span>새로고침</span>';
    }
  }

  async function loadSelectedWalletHistoryAndRender(forceReload = false) {
    const wallet = getActiveWallet();
    if (!wallet) return;

    const addrKey = wallet.address.toLowerCase();
    if (forceReload || !state.walletDetails.has(addrKey)) {
      el.txTableBody.innerHTML =
        '<tr><td colspan="7" style="text-align:center; color:var(--text-muted); padding:28px;">온체인 거래 이력을 조회 중입니다...</td></tr>';
      try {
        const details = await window.AgentStarBlockchain.fetchWalletDetails(wallet.address);
        state.walletDetails.set(addrKey, details);
      } catch (err) {
        console.warn('Wallet details fetch failed:', err);
      }
    }

    renderSelectedWalletSummary();
    renderTransactionsTable();
    await renderTrendChart();
    renderPrintCertificate();
  }

  /* ========================================================================
     4. RENDER SELECTED WALLET KPIs & SINGLE WALLET CARD
     ======================================================================== */
  function renderSelectedWalletSummary() {
    const wallet = getActiveWallet();
    const { liveBalances, livePrices } = state;
    if (!wallet || !liveBalances || !livePrices) return;

    const balEntry = liveBalances.balances.find(
      (b) => b.address.toLowerCase() === wallet.address.toLowerCase()
    );
    const eth = balEntry ? balEntry.eth : 0;
    const krw = eth * livePrices.ethKrw;
    const usd = eth * livePrices.ethUsd;

    el.liveBlockBadge.textContent = `Block #${Number(liveBalances.blockNumber || 0).toLocaleString('en-US')}`;
    el.rpcSourceLabel.textContent = `Source: ${liveBalances.rpcSource}`;
    el.syncMeta.textContent = `검증 기준: ${fmtKst(liveBalances.fetchedAt)} KST`;

    const walletsSectionTitle = document.getElementById('walletsSectionTitle');
    if (walletsSectionTitle) {
      walletsSectionTitle.innerHTML = `<i class="fa-solid fa-wallet"></i> ${escapeHtml(wallet.label)} 상세 현황`;
    }

    const txFilterGroup = document.getElementById('txFilterGroup');
    if (txFilterGroup) {
      txFilterGroup.classList.add('hidden');
    }

    el.walletsGrid.classList.add('single-wallet');

    el.kpiTotalEth.textContent = fmtEth(eth, 4);
    el.kpiEthSplit.textContent = `${wallet.label} · Ethereum Mainnet`;
    el.allocSeg1.style.width = '100%';
    el.allocSeg2.style.width = '0%';

    el.kpiTotalKrw.textContent = fmtKrw(krw);
    el.kpiKrwSource.textContent = livePrices.krwSource;
    setDeltaBadge(el.kpiKrw24h, livePrices.change24hKrw);
    el.kpiKrwUnit.textContent = `1 ETH = ${fmtKrw(livePrices.ethKrw)}`;

    el.kpiTotalUsd.textContent = fmtUsd(usd);
    el.kpiUsdSource.textContent = livePrices.usdSource;
    setDeltaBadge(el.kpiUsd24h, livePrices.change24hUsd);
    el.kpiUsdUnit.textContent = `1 ETH = ${fmtUsd(livePrices.ethUsd)}`;

    el.kpiFxRate.textContent = `₩${Math.round(livePrices.fxUsdKrw).toLocaleString('ko-KR')} / $1`;
    const delInfo = state.delegationStatuses.find(
      (d) => d.address.toLowerCase() === wallet.address.toLowerCase()
    );
    const premSign = livePrices.krwPremiumPct >= 0 ? '+' : '';
    el.kpiVerifySummary.textContent = `${delInfo ? delInfo.statusLabel : '온체인 검증 완료'} · 국내프리미엄 ${premSign}${livePrices.krwPremiumPct.toFixed(2)}%`;

    const proof = state.ownershipProofs.get(wallet.address.toLowerCase()) || {
      status: 'unregistered',
      label: '온체인 잔액 실시간 검증',
    };
    const details = state.walletDetails.get(wallet.address.toLowerCase());
    const tokens = details?.trustedTokens || [];

    const chipClass =
      proof.status === 'verified' ? 'verified' : proof.status === 'mismatch' ? 'mismatch' : 'onchain';
    const chipIcon =
      proof.status === 'verified'
        ? 'fa-solid fa-shield-check'
        : proof.status === 'mismatch'
        ? 'fa-solid fa-triangle-exclamation'
        : 'fa-solid fa-circle-check';

    const tokenHtml = tokens.length
      ? `<div class="token-strip">
          ${tokens
            .map(
              (t) =>
                `<span class="token-pill mono">${t.symbol} ${t.amount.toLocaleString('en-US', {
                  maximumFractionDigits: 2,
                })}</span>`
            )
            .join('')}
        </div>`
      : '';

    const dotColor = state.selectedWalletIndex === 0 ? '#d4af37' : '#10b981';

    el.walletsGrid.innerHTML = `
      <article class="wallet-card">
        <div class="wallet-head">
          <div>
            <h3 class="wallet-name">
              <span class="wallet-badge-dot" style="background:${dotColor}"></span>
              ${escapeHtml(wallet.label)}
            </h3>
            <p class="wallet-role">${escapeHtml(wallet.role || 'Ethereum Mainnet')} · Chain ID 1</p>
          </div>
          <span class="proof-chip ${chipClass}">
            <i class="${chipIcon}"></i>
            ${escapeHtml(proof.label)}
          </span>
        </div>

        <div class="address-box">
          <span class="address-text mono">${escapeHtml(wallet.address)}</span>
          <div class="address-actions">
            <button class="icon-btn" type="button" title="주소 복사" onclick="window.__copyAddr('${wallet.address}')">
              <i class="fa-regular fa-copy"></i>
            </button>
            <a class="icon-btn" href="https://etherscan.io/address/${wallet.address}" target="_blank" rel="noopener noreferrer" title="Etherscan에서 검증">
              <i class="fa-solid fa-arrow-up-right-from-square"></i>
            </a>
          </div>
        </div>

        <div class="wallet-metrics">
          <div class="metric-cell">
            <div class="m-label">보유 수량 (ETH)</div>
            <div class="m-val mono">${fmtEth(eth, 4)}</div>
            <div class="m-sub">실시간 RPC 잔액</div>
          </div>
          <div class="metric-cell">
            <div class="m-label">원화 평가액 (KRW)</div>
            <div class="m-val num">${fmtKrw(krw)}</div>
            <div class="m-sub">${escapeHtml(livePrices.krwSource)}</div>
          </div>
          <div class="metric-cell">
            <div class="m-label">달러 평가액 (USD)</div>
            <div class="m-val num">${fmtUsd(usd)}</div>
            <div class="m-sub">${escapeHtml(livePrices.usdSource)}</div>
          </div>
        </div>

        ${tokenHtml}

        <div class="wallet-footer">
          <span style="color:var(--text-muted)">EIP-7702 상태: ${escapeHtml(delInfo ? delInfo.statusLabel : '확인 중')}</span>
          <div class="ext-links">
            <a href="https://etherscan.io/address/${wallet.address}" target="_blank" rel="noopener noreferrer">
              Etherscan 검증 <i class="fa-solid fa-arrow-up-right-from-square"></i>
            </a>
            <a href="https://eth.blockscout.com/address/${wallet.address}" target="_blank" rel="noopener noreferrer">
              Blockscout 검증 <i class="fa-solid fa-arrow-up-right-from-square"></i>
            </a>
          </div>
        </div>
      </article>
    `;
  }

  /* ========================================================================
     5. HISTORICAL TREND CHART (SELECTED WALLET ONLY)
     ======================================================================== */
  async function renderTrendChart() {
    const wallet = getActiveWallet();
    const { liveBalances, livePrices, chartDays, chartMode } = state;
    if (!wallet || !liveBalances || !livePrices) return;

    const priceSeries = await window.AgentStarBlockchain.fetchHistoricalPrices(
      chartDays,
      livePrices.fxUsdKrw
    );
    if (!priceSeries || priceSeries.length === 0) {
      el.psEthDelta.textContent = '시세 기록 없음';
      return;
    }

    const todayStr = new Date().toISOString().slice(0, 10);
    const normalizedPrices = [...priceSeries];
    if (normalizedPrices[normalizedPrices.length - 1].date === todayStr) {
      normalizedPrices[normalizedPrices.length - 1] = {
        date: todayStr,
        usd: livePrices.ethUsd,
        krw: livePrices.ethKrw,
      };
    } else {
      normalizedPrices.push({
        date: todayStr,
        usd: livePrices.ethUsd,
        krw: livePrices.ethKrw,
      });
    }

    const dates = normalizedPrices.map((p) => p.date);
    const balEntry = liveBalances.balances.find(
      (b) => b.address.toLowerCase() === wallet.address.toLowerCase()
    );
    const liveEth = balEntry ? balEntry.eth : 0;
    const details = state.walletDetails.get(wallet.address.toLowerCase());

    let ethSeries = await window.AgentStarBlockchain.fetchArchiveBalanceSeries(
      wallet.address,
      dates,
      liveBalances.blockNumber,
      liveEth
    );
    if (!ethSeries || ethSeries.length !== dates.length) {
      ethSeries = window.AgentStarBlockchain.reconstructDailyBalanceSeries(dates, details, liveEth);
    }

    const krwSeries = dates.map((_, i) => ethSeries[i] * normalizedPrices[i].krw);
    const usdSeries = dates.map((_, i) => ethSeries[i] * normalizedPrices[i].usd);

    const firstEth = ethSeries[0] || 0;
    const lastEth = ethSeries[ethSeries.length - 1] || 0;
    const dEth = lastEth - firstEth;
    const dEthPct = firstEth > 0 ? (dEth / firstEth) * 100 : 0;

    const firstKrw = krwSeries[0] || 0;
    const lastKrw = krwSeries[krwSeries.length - 1] || 0;
    const dKrw = lastKrw - firstKrw;
    const dKrwPct = firstKrw > 0 ? (dKrw / firstKrw) * 100 : 0;

    const firstUsd = usdSeries[0] || 0;
    const lastUsd = usdSeries[usdSeries.length - 1] || 0;
    const dUsd = lastUsd - firstUsd;
    const dUsdPct = firstUsd > 0 ? (dUsd / firstUsd) * 100 : 0;

    const signFmt = (v) => (v > 0 ? '+' : '');
    const colorOf = (v) => (v > 0.00001 ? '#34d399' : v < -0.00001 ? '#fb7185' : '#cbd5e1');

    el.psEthDelta.style.color = colorOf(dEth);
    el.psEthDelta.textContent = `${signFmt(dEth)}${dEth.toFixed(4)} ETH (${signFmt(dEthPct)}${dEthPct.toFixed(2)}%)`;

    el.psKrwDelta.style.color = colorOf(dKrw);
    el.psKrwDelta.textContent = `${signFmt(dKrw)}${fmtKrw(dKrw)} (${signFmt(dKrwPct)}${dKrwPct.toFixed(1)}%)`;

    el.psUsdDelta.style.color = colorOf(dUsd);
    el.psUsdDelta.textContent = `${signFmt(dUsd)}${fmtUsd(dUsd)} (${signFmt(dUsdPct)}${dUsdPct.toFixed(1)}%)`;

    const activeSeries =
      chartMode === 'krw' ? krwSeries : chartMode === 'usd' ? usdSeries : ethSeries;
    const maxVal = Math.max(...activeSeries);
    const minVal = Math.min(...activeSeries);
    const fmtActive = (v) =>
      chartMode === 'krw' ? fmtKrw(v) : chartMode === 'usd' ? fmtUsd(v) : fmtEth(v, 4);
    el.psHighLow.textContent = `${fmtActive(maxVal)} / ${fmtActive(minVal)}`;

    const canvas = document.getElementById('trendChart');
    const ctx = canvas.getContext('2d');
    const isWalletA = state.selectedWalletIndex === 0;
    const lineColor = isWalletA ? '#f0d57a' : '#34d399';
    const grad = ctx.createLinearGradient(0, 0, 0, 320);
    grad.addColorStop(0, isWalletA ? 'rgba(212, 175, 55, 0.34)' : 'rgba(16, 185, 129, 0.32)');
    grad.addColorStop(1, 'rgba(0, 0, 0, 0.0)');

    if (state.chartInstance) {
      state.chartInstance.destroy();
    }

    const yScaleOpts = {
      grid: { color: 'rgba(148, 163, 184, 0.08)' },
      ticks: {
        color: '#94a3b8',
        font: { family: 'JetBrains Mono', size: 11 },
        callback: (value) => {
          if (chartMode === 'krw') {
            if (value >= 1e8) return `₩${(value / 1e8).toFixed(1)}억`;
            if (value >= 1e4) return `₩${Math.round(value / 1e4).toLocaleString()}만`;
            return `₩${Math.round(value).toLocaleString()}`;
          }
          if (chartMode === 'usd') {
            if (value >= 1e6) return `$${(value / 1e6).toFixed(2)}M`;
            if (value >= 1e3) return `$${(value / 1e3).toFixed(1)}K`;
            return `$${Number(value).toFixed(0)}`;
          }
          return `${Number(value).toLocaleString('en-US', { maximumFractionDigits: 2 })} ETH`;
        },
      },
    };
    if (chartMode === 'eth' && maxVal - minVal < Math.max(0.0001, maxVal * 0.002)) {
      const pad = Math.max(1, maxVal * 0.05);
      yScaleOpts.suggestedMin = Math.max(0, minVal - pad);
      yScaleOpts.suggestedMax = maxVal + pad;
    }

    state.chartInstance = new window.Chart(ctx, {
      type: 'line',
      data: {
        labels: dates.map((d) => d.slice(5)),
        datasets: [
          {
            label: wallet.label,
            data: activeSeries,
            borderColor: lineColor,
            backgroundColor: grad,
            borderWidth: 2.6,
            fill: true,
            tension: 0.28,
            pointRadius: dates.length <= 15 ? 3.5 : 0,
            pointHoverRadius: 5,
          },
        ],
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        interaction: { mode: 'index', intersect: false },
        plugins: {
          legend: {
            position: 'top',
            align: 'end',
            labels: {
              color: '#cbd5e1',
              usePointStyle: true,
              boxWidth: 8,
              font: { family: 'Noto Sans KR', size: 12 },
            },
          },
          tooltip: {
            backgroundColor: 'rgba(10, 16, 29, 0.96)',
            borderColor: 'rgba(212, 175, 55, 0.45)',
            borderWidth: 1,
            titleColor: '#f0d57a',
            bodyColor: '#f8fafc',
            padding: 12,
            callbacks: {
              title: (items) => {
                const idx = items[0]?.dataIndex ?? 0;
                return `기준일: ${dates[idx]}`;
              },
              label: (ctxItem) => ` ${ctxItem.dataset.label}: ${fmtActive(ctxItem.parsed.y)}`,
            },
          },
        },
        scales: {
          x: {
            grid: { color: 'rgba(148, 163, 184, 0.07)' },
            ticks: { color: '#94a3b8', maxTicksLimit: 10, font: { family: 'JetBrains Mono', size: 11 } },
          },
          y: yScaleOpts,
        },
      },
    });
  }

  /* ========================================================================
     6. RECENT TRANSACTIONS TABLE (SELECTED WALLET ONLY)
     ======================================================================== */
  function renderTransactionsTable() {
    const wallet = getActiveWallet();
    const { livePrices } = state;
    if (!wallet || !livePrices) return;

    const details = state.walletDetails.get(wallet.address.toLowerCase());
    const txs = [...(details?.transactions || [])]
      .sort((a, b) => String(b.timestamp || '').localeCompare(String(a.timestamp || '')))
      .slice(0, 18);

    if (txs.length === 0) {
      el.txTableBody.innerHTML =
        '<tr><td colspan="7" style="text-align:center; color:var(--text-muted); padding:28px;">최근 온체인 거래 이력이 없습니다.</td></tr>';
      return;
    }

    el.txTableBody.innerHTML = txs
      .map((tx) => {
        const krwVal = tx.eth * livePrices.ethKrw;
        const usdVal = tx.eth * livePrices.ethUsd;
        const sign = tx.direction === 'IN' ? '+' : tx.direction === 'OUT' ? '-' : '';
        return `
          <tr>
            <td class="mono" style="color:var(--text-secondary)">${fmtKst(tx.timestamp)}</td>
            <td>${escapeHtml(wallet.label)}</td>
            <td><span class="dir-badge dir-${tx.direction}">${tx.direction}</span></td>
            <td class="mono" style="font-weight:600">${sign}${fmtEth(tx.eth, 4)}</td>
            <td class="num" style="color:var(--text-secondary)">${fmtKrw(krwVal)} <span style="color:var(--text-muted)">/ ${fmtUsd(usdVal)}</span></td>
            <td style="color:var(--text-secondary)">${escapeHtml(tx.method)}</td>
            <td class="mono">
              <a class="tx-link" href="https://etherscan.io/tx/${tx.hash}" target="_blank" rel="noopener noreferrer">
                ${fmtShortAddr(tx.hash)} <i class="fa-solid fa-arrow-up-right-from-square" style="font-size:10px"></i>
              </a>
            </td>
          </tr>
        `;
      })
      .join('');
  }

  /* ========================================================================
     7. SIGNATURE OWNERSHIP INSPECTOR (SELECTED WALLET ONLY)
     ======================================================================== */
  function renderSignatureInspector() {
    const wallet = getActiveWallet();
    if (!wallet) return;

    el.signatureProofList.classList.add('single-wallet');
    const proof = state.ownershipProofs.get(wallet.address.toLowerCase()) || {
      status: 'unregistered',
      label: '미등록',
    };

    if (proof.status === 'verified') {
      el.signatureProofList.innerHTML = `
        <div class="sig-box">
          <div style="display:flex; justify-content:space-between; align-items:center; gap:8px;">
            <strong>${escapeHtml(wallet.label)}</strong>
            <span class="proof-chip verified"><i class="fa-solid fa-check-double"></i> 서명 검증 완료</span>
          </div>
          <div style="color:var(--text-muted); margin-top:8px;">서명 메시지:</div>
          <code>${escapeHtml(wallet.proofMessage)}</code>
          <div style="color:var(--text-muted); margin-top:8px;">복원된 서명자 주소 (ecrecover 일치):</div>
          <code>${escapeHtml(proof.recoveredAddress)}</code>
        </div>
      `;
    } else {
      el.signatureProofList.innerHTML = `
        <div class="sig-box">
          <div style="display:flex; justify-content:space-between; align-items:center; gap:8px;">
            <strong>${escapeHtml(wallet.label)}</strong>
            <span class="proof-chip onchain"><i class="fa-solid fa-circle-info"></i> EIP-191 서명 선택 항목</span>
          </div>
          <p style="color:var(--text-secondary); margin:8px 0 0; line-height:1.55;">
            현재 이 지갑의 온체인 실시간 잔액 검증이 활성화되어 있습니다. 추가적인 암호학적 소유권 증명 배지를 활성화하려면
            로컬 설정 도구(<code>tools/admin-setup.html</code>)에서 MetaMask로 1회 서명하여 등록할 수 있습니다.
          </p>
        </div>
      `;
    }
  }

  /* ========================================================================
     8. OFFICIAL PRINTABLE CERTIFICATE (SELECTED WALLET ONLY)
     ======================================================================== */
  function renderPrintCertificate() {
    const wallet = getActiveWallet();
    const { vault, liveBalances, livePrices } = state;
    if (!vault || !wallet || !liveBalances || !livePrices) return;

    const now = new Date(liveBalances.fetchedAt);
    const serialDate = now.toISOString().slice(0, 10).replace(/-/g, '');
    const code = String.fromCharCode(65 + state.selectedWalletIndex);
    const serial = `${vault.certificateIdPrefix || 'AGS-POR'}-${code}-${serialDate}-${String(liveBalances.blockNumber).slice(-5)}`;

    const balEntry = liveBalances.balances.find(
      (b) => b.address.toLowerCase() === wallet.address.toLowerCase()
    );
    const eth = balEntry ? balEntry.eth : 0;
    const proof = state.ownershipProofs.get(wallet.address.toLowerCase());
    const statusText = proof?.status === 'verified' ? 'EIP-191 서명 검증 완료' : '온체인 실시간 잔액 확인';

    document.getElementById('certOwnerLine').textContent =
      `${vault.ownerName} · ${wallet.label} · https://agentstar.me`;

    document.getElementById('certMetaBlock').innerHTML = `
      발급번호: ${escapeHtml(serial)}<br />
      기준시각(KST): ${fmtKst(liveBalances.fetchedAt)}<br />
      기준시각(UTC): ${now.toISOString().replace('T', ' ').slice(0, 19)} UTC<br />
      기준 블록: Ethereum #${Number(liveBalances.blockNumber).toLocaleString('en-US')}
    `;

    document.getElementById('certTotalEth').textContent = fmtEth(eth, 6);
    document.getElementById('certTotalKrw').textContent = fmtKrw(eth * livePrices.ethKrw);
    document.getElementById('certTotalUsd').textContent = fmtUsd(eth * livePrices.ethUsd);

    document.getElementById('certWalletRows').innerHTML = `
      <tr>
        <td><strong>${escapeHtml(wallet.label)}</strong><br /><span style="color:#64748b">${escapeHtml(wallet.role || '')}</span></td>
        <td class="mono" style="font-size:9.5px; word-break:break-all;">${escapeHtml(wallet.address)}</td>
        <td class="mono">${fmtEth(eth, 6)}</td>
        <td class="num">${fmtKrw(eth * livePrices.ethKrw)}</td>
        <td class="num">${fmtUsd(eth * livePrices.ethUsd)}</td>
        <td>${statusText}</td>
      </tr>
    `;

    document.getElementById('certReferenceRows').innerHTML = `
      <tr>
        <th style="width:28%">적용 원화 시세 (1 ETH)</th>
        <td>${fmtKrw(livePrices.ethKrw)} (${escapeHtml(livePrices.krwSource)})</td>
      </tr>
      <tr>
        <th>적용 달러 시세 (1 ETH)</th>
        <td>${fmtUsd(livePrices.ethUsd)} (${escapeHtml(livePrices.usdSource)})</td>
      </tr>
      <tr>
        <th>기준 환율 (USD/KRW)</th>
        <td>₩${livePrices.fxUsdKrw.toLocaleString('ko-KR', { maximumFractionDigits: 2 })} / $1</td>
      </tr>
      <tr>
        <th>온체인 조회 노드</th>
        <td>${escapeHtml(liveBalances.rpcSource)} · Block #${Number(liveBalances.blockNumber).toLocaleString('en-US')}</td>
      </tr>
    `;
  }

  /* ========================================================================
     9. EVENT BINDINGS & INIT
     ======================================================================== */
  window.__copyAddr = async function (addr) {
    try {
      await navigator.clipboard.writeText(addr);
      showToast(`지갑 주소가 복사되었습니다 (${fmtShortAddr(addr)})`);
    } catch {
      showToast('복사에 실패했습니다.');
    }
  };

  el.unlockForm.addEventListener('submit', handleUnlock);

  el.pwToggleBtn.addEventListener('click', () => {
    const isPw = el.gatePassword.type === 'password';
    el.gatePassword.type = isPw ? 'text' : 'password';
    el.pwToggleBtn.innerHTML = isPw
      ? '<i class="fa-regular fa-eye-slash"></i>'
      : '<i class="fa-regular fa-eye"></i>';
  });

  // 상단 메뉴 Wallet A / Wallet B / ETH·BTC 조회 전환
  el.walletSwitcher?.addEventListener('click', (e) => {
    const lookupBtn = e.target.closest('button[data-tab-lookup]');
    if (lookupBtn) {
      openLookupTab();
      return;
    }
    const btn = e.target.closest('button[data-switch-idx]');
    if (!btn) return;
    selectWallet(Number(btn.dataset.switchIdx));
  });

  el.lockBtn.addEventListener('click', lockPortal);

  el.refreshBtn.addEventListener('click', async () => {
    await loadLiveCoreData();
    await loadSelectedWalletHistoryAndRender(true);
  });

  document.getElementById('jumpAuthBtn')?.addEventListener('click', () => {
    document.getElementById('authoritySection')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  });

  el.printBtn.addEventListener('click', () => {
    renderPrintCertificate();
    window.print();
  });

  // Chart Mode Switcher
  document.getElementById('metricModeGroup').addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-mode]');
    if (!btn) return;
    document.querySelectorAll('#metricModeGroup .seg-btn').forEach((b) => b.classList.remove('active'));
    btn.classList.add('active');
    state.chartMode = btn.dataset.mode;
    renderTrendChart();
  });

  // Timeframe Switcher
  document.getElementById('timeframeGroup').addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-days]');
    if (!btn) return;
    document.querySelectorAll('#timeframeGroup .seg-btn').forEach((b) => b.classList.remove('active'));
    btn.classList.add('active');
    state.chartDays = Number(btn.dataset.days);
    renderTrendChart();
  });

  // 세션 복구
  (function restoreSession() {
    try {
      const saved = sessionStorage.getItem(SESSION_KEY);
      if (saved) {
        const parsed = JSON.parse(saved);
        const currentVer = window.AGENTSTAR_ENCRYPTED_VAULT?.updatedAt || '';
        if (
          parsed &&
          parsed.updatedAt === currentVer &&
          parsed.vault &&
          Array.isArray(parsed.vault.wallets) &&
          parsed.vault.wallets.length > 0
        ) {
          enterDashboard(parsed.vault, parsed.selectedWalletIndex ?? 0);
        } else {
          sessionStorage.removeItem(SESSION_KEY);
        }
      }
    } catch {}
  })();
})();
