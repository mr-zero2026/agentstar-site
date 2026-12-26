/**
 * AgentStar Proof-of-Reserves — Live ETH & BTC Address Lookup Engine
 * Ethereum (PublicNode / dRPC / 1RPC / Blockscout / Ethplorer)
 * Bitcoin (Mempool.space + Blockstream.info + Upbit KRW-BTC + Binance BTCUSDT)
 */
(function (globalScope) {
  const ETH_RE = /^0x[a-fA-F0-9]{40}$/;
  const BTC_LEGACY_RE = /^[13][a-km-zA-HJ-NP-Z1-9]{25,34}$/;
  const BTC_BECH32_RE = /^(bc1q|bc1p)[a-z0-9]{25,62}$/i;

  const MEMPOOL_API = 'https://mempool.space/api';
  const BLOCKSTREAM_API = 'https://blockstream.info/api';

  const lookupState = {
    recentHistory: [], // [{ chain, address }]
    vaultWallets: [],
    toastFn: (msg) => console.log(msg),
    bound: false,
  };

  function getEl(id) {
    return document.getElementById(id);
  }

  function escapeHtml(str) {
    return String(str || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function shortStr(s, head = 8, tail = 6) {
    return s && s.length > head + tail + 3 ? `${s.slice(0, head)}...${s.slice(-tail)}` : s || '-';
  }

  function fmtKrw(n) {
    return `₩${Math.round(Number(n || 0)).toLocaleString('ko-KR')}`;
  }

  function fmtUsd(n) {
    return `$${Number(n || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  }

  function fmtKst(tsOrIso) {
    try {
      const d = typeof tsOrIso === 'number' ? new Date(tsOrIso * 1000) : new Date(tsOrIso);
      return new Intl.DateTimeFormat('ko-KR', {
        timeZone: 'Asia/Seoul',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
        hour12: false,
      }).format(d);
    } catch {
      return String(tsOrIso || '-');
    }
  }

  async function fetchJson(url, timeoutMs = 9000) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(url, { signal: controller.signal });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res.json();
    } finally {
      clearTimeout(timer);
    }
  }

  function detectChain(rawAddress) {
    const addr = String(rawAddress || '').trim();
    if (ETH_RE.test(addr)) return { chain: 'ETH', address: addr };
    if (BTC_LEGACY_RE.test(addr) || BTC_BECH32_RE.test(addr)) {
      return { chain: 'BTC', address: addr.startsWith('BC1') ? addr.toLowerCase() : addr };
    }
    return null;
  }

  async function fetchLiveBtcPrices() {
    const [upbitRes, binanceRes, geckoRes, fxRes] = await Promise.allSettled([
      fetchJson('https://api.upbit.com/v1/ticker?markets=KRW-BTC', 7000),
      fetchJson('https://api.binance.com/api/v3/ticker/24hr?symbol=BTCUSDT', 7000),
      fetchJson('https://api.coingecko.com/api/v3/simple/price?ids=bitcoin&vs_currencies=usd,krw&include_24hr_change=true', 7000),
      fetchJson('https://open.er-api.com/v6/latest/USD', 7000),
    ]);

    const upbit = upbitRes.status === 'fulfilled' && Array.isArray(upbitRes.value) ? upbitRes.value[0] : null;
    const binance = binanceRes.status === 'fulfilled' ? binanceRes.value : null;
    const gecko = geckoRes.status === 'fulfilled' ? geckoRes.value?.bitcoin : null;
    const fxUsdKrw = fxRes.status === 'fulfilled' ? Number(fxRes.value?.rates?.KRW) || null : null;

    let btcUsd = null;
    let usdSource = '';
    let change24hUsd = 0;

    if (binance?.lastPrice) {
      btcUsd = Number(binance.lastPrice);
      change24hUsd = Number(binance.priceChangePercent || 0);
      usdSource = 'Binance (BTCUSDT)';
    } else if (gecko?.usd) {
      btcUsd = Number(gecko.usd);
      change24hUsd = Number(gecko.usd_24h_change || 0);
      usdSource = 'CoinGecko';
    }

    let btcKrw = null;
    let krwSource = '';
    let change24hKrw = 0;

    if (upbit?.trade_price) {
      btcKrw = Number(upbit.trade_price);
      change24hKrw = Number(upbit.signed_change_rate || 0) * 100;
      krwSource = 'Upbit (KRW-BTC)';
    } else if (gecko?.krw) {
      btcKrw = Number(gecko.krw);
      change24hKrw = Number(gecko.krw_24h_change || 0);
      krwSource = 'CoinGecko';
    } else if (btcUsd && fxUsdKrw) {
      btcKrw = btcUsd * fxUsdKrw;
      change24hKrw = change24hUsd;
      krwSource = `${usdSource} × 환율`;
    }

    if (!btcUsd && btcKrw && fxUsdKrw) {
      btcUsd = btcKrw / fxUsdKrw;
      change24hUsd = change24hKrw;
      usdSource = 'Upbit ÷ 환율';
    }

    if (!btcUsd || !btcKrw) {
      throw new Error('실시간 BTC 시세를 불러오지 못했습니다.');
    }

    return {
      btcUsd,
      btcKrw,
      change24hUsd,
      change24hKrw,
      fxUsdKrw: fxUsdKrw || btcKrw / btcUsd,
      usdSource,
      krwSource,
    };
  }

  async function lookupBitcoinAddress(address) {
    let addrData = null;
    let txsData = [];
    let apiSource = 'Mempool.space (Bitcoin Mainnet)';

    try {
      const [info, txs] = await Promise.all([
        fetchJson(`${MEMPOOL_API}/address/${address}`, 8500),
        fetchJson(`${MEMPOOL_API}/address/${address}/txs`, 8500).catch(() => []),
      ]);
      addrData = info;
      txsData = Array.isArray(txs) ? txs : [];
    } catch {
      apiSource = 'Blockstream.info (Bitcoin Mainnet Fallback)';
      const [info, txs] = await Promise.all([
        fetchJson(`${BLOCKSTREAM_API}/address/${address}`, 8500),
        fetchJson(`${BLOCKSTREAM_API}/address/${address}/txs`, 8500).catch(() => []),
      ]);
      addrData = info;
      txsData = Array.isArray(txs) ? txs : [];
    }

    const prices = await fetchLiveBtcPrices();

    const chainStats = addrData.chain_stats || {};
    const mempoolStats = addrData.mempool_stats || {};

    const confirmedSat = (chainStats.funded_txo_sum || 0) - (chainStats.spent_txo_sum || 0);
    const unconfirmedSat = (mempoolStats.funded_txo_sum || 0) - (mempoolStats.spent_txo_sum || 0);
    const totalSat = confirmedSat + unconfirmedSat;

    const confirmedBtc = confirmedSat / 1e8;
    const unconfirmedBtc = unconfirmedSat / 1e8;
    const totalBtc = totalSat / 1e8;
    const totalReceivedBtc = (chainStats.funded_txo_sum || 0) / 1e8;
    const totalSentBtc = (chainStats.spent_txo_sum || 0) / 1e8;
    const txCount = (chainStats.tx_count || 0) + (mempoolStats.tx_count || 0);

    const addrLower = address.toLowerCase();
    const transactions = txsData.slice(0, 12).map((tx) => {
      let receivedSat = 0;
      let sentSat = 0;
      for (const vout of tx.vout || []) {
        if ((vout.scriptpubkey_address || '').toLowerCase() === addrLower) {
          receivedSat += Number(vout.value || 0);
        }
      }
      for (const vin of tx.vin || []) {
        if ((vin.prevout?.scriptpubkey_address || '').toLowerCase() === addrLower) {
          sentSat += Number(vin.prevout?.value || 0);
        }
      }
      const netSat = receivedSat - sentSat;
      return {
        txid: tx.txid,
        confirmed: Boolean(tx.status?.confirmed),
        blockHeight: tx.status?.block_height || null,
        blockTime: tx.status?.block_time || null,
        direction: netSat > 0 ? 'IN' : netSat < 0 ? 'OUT' : 'SELF',
        netBtc: Math.abs(netSat) / 1e8,
        feeSat: Number(tx.fee || 0),
      };
    });

    return {
      chain: 'BTC',
      address,
      apiSource,
      fetchedAt: new Date().toISOString(),
      confirmedBtc,
      unconfirmedBtc,
      totalBtc,
      totalReceivedBtc,
      totalSentBtc,
      txCount,
      prices,
      transactions,
    };
  }

  async function lookupEthereumAddress(address) {
    const [balRes, prices, delRes, details] = await Promise.all([
      globalScope.AgentStarBlockchain.fetchLiveBalances([address]),
      globalScope.AgentStarBlockchain.fetchLivePrices(),
      globalScope.AgentStarBlockchain.fetchDelegationStatuses([address]),
      globalScope.AgentStarBlockchain.fetchWalletDetails(address),
    ]);

    const eth = balRes.balances[0]?.eth || 0;
    const delegation = delRes[0] || { isEip7702: false, statusLabel: '표준 EOA' };

    return {
      chain: 'ETH',
      address,
      apiSource: balRes.rpcSource,
      blockNumber: balRes.blockNumber,
      fetchedAt: balRes.fetchedAt,
      eth,
      delegation,
      prices,
      tokens: details.trustedTokens || [],
      transactions: (details.transactions || []).slice(0, 12),
    };
  }

  function pushRecent(chain, address) {
    lookupState.recentHistory = [
      { chain, address },
      ...lookupState.recentHistory.filter((x) => x.address.toLowerCase() !== address.toLowerCase()),
    ].slice(0, 6);
    renderRecentChips();
  }

  function renderRecentChips() {
    const wrap = getEl('lookupRecentChips');
    if (!wrap) return;
    if (lookupState.recentHistory.length === 0) {
      wrap.innerHTML = '';
      return;
    }
    wrap.innerHTML =
      '<span style="font-size:11.5px; color:var(--text-muted); margin-right:4px;">최근 조회:</span>' +
      lookupState.recentHistory
        .map(
          (item) =>
            `<button type="button" class="lookup-chip mono" data-lookup-addr="${escapeHtml(item.address)}">
               <span class="chain-tag chain-${item.chain}">${item.chain}</span>
               ${escapeHtml(shortStr(item.address, 6, 4))}
             </button>`
        )
        .join('');
  }

  function renderResult(data) {
    const container = getEl('lookupResultArea');
    if (!container) return;

    if (data.chain === 'ETH') {
      const krw = data.eth * data.prices.ethKrw;
      const usd = data.eth * data.prices.ethUsd;
      const tokenHtml = data.tokens.length
        ? `<div class="token-strip" style="margin-top:8px;">
            ${data.tokens
              .map(
                (t) =>
                  `<span class="token-pill mono">${escapeHtml(t.symbol)} ${t.amount.toLocaleString('en-US', {
                    maximumFractionDigits: 2,
                  })}</span>`
              )
              .join('')}
          </div>`
        : '';

      const txRows = data.transactions.length
        ? data.transactions
            .map((tx) => {
              const sign = tx.direction === 'IN' ? '+' : tx.direction === 'OUT' ? '-' : '';
              return `
                <tr>
                  <td class="mono" style="color:var(--text-secondary)">${fmtKst(tx.timestamp)}</td>
                  <td><span class="dir-badge dir-${tx.direction}">${tx.direction}</span></td>
                  <td class="mono" style="font-weight:600">${sign}${tx.eth.toLocaleString('en-US', { minimumFractionDigits: 4, maximumFractionDigits: 4 })} ETH</td>
                  <td class="num" style="color:var(--text-secondary)">${fmtKrw(tx.eth * data.prices.ethKrw)} / ${fmtUsd(tx.eth * data.prices.ethUsd)}</td>
                  <td style="color:var(--text-secondary)">${escapeHtml(tx.method)}</td>
                  <td class="mono"><a class="tx-link" href="https://etherscan.io/tx/${tx.hash}" target="_blank" rel="noopener noreferrer">${shortStr(tx.hash, 8, 6)} <i class="fa-solid fa-arrow-up-right-from-square" style="font-size:10px"></i></a></td>
                </tr>
              `;
            })
            .join('')
        : '<tr><td colspan="6" style="text-align:center; color:var(--text-muted); padding:22px;">최근 온체인 거래 내역이 없습니다.</td></tr>';

      container.innerHTML = `
        <div class="lookup-summary-grid">
          <div class="kpi-card highlight">
            <div class="kpi-label"><span>조회된 ETH 잔액</span><span class="chain-tag chain-ETH">ETHEREUM</span></div>
            <div class="kpi-value gold mono">${data.eth.toLocaleString('en-US', { minimumFractionDigits: 4, maximumFractionDigits: 6 })} ETH</div>
            <div class="kpi-sub mono">Block #${Number(data.blockNumber || 0).toLocaleString('en-US')} · ${escapeHtml(data.delegation.statusLabel)}</div>
          </div>
          <div class="kpi-card">
            <div class="kpi-label"><span>원화 환산 평가액 (KRW)</span><span style="font-size:11px; color:var(--text-muted)">${escapeHtml(data.prices.krwSource)}</span></div>
            <div class="kpi-value num">${fmtKrw(krw)}</div>
            <div class="kpi-sub mono">1 ETH = ${fmtKrw(data.prices.ethKrw)}</div>
          </div>
          <div class="kpi-card">
            <div class="kpi-label"><span>달러 환산 평가액 (USD)</span><span style="font-size:11px; color:var(--text-muted)">${escapeHtml(data.prices.usdSource)}</span></div>
            <div class="kpi-value num">${fmtUsd(usd)}</div>
            <div class="kpi-sub mono">1 ETH = ${fmtUsd(data.prices.ethUsd)}</div>
          </div>
        </div>

        <div class="wallet-card" style="margin-bottom:20px;">
          <div class="address-box">
            <span class="address-text mono">${escapeHtml(data.address)}</span>
            <div class="address-actions">
              <button class="icon-btn" type="button" title="주소 복사" onclick="window.__copyAddr('${data.address}')"><i class="fa-regular fa-copy"></i></button>
              <a class="icon-btn" href="https://etherscan.io/address/${data.address}" target="_blank" rel="noopener noreferrer" title="Etherscan 검증"><i class="fa-solid fa-arrow-up-right-from-square"></i></a>
            </div>
          </div>
          ${tokenHtml}
          <div class="wallet-footer">
            <span style="color:var(--text-muted)">조회 소스: ${escapeHtml(data.apiSource)} · ${fmtKst(data.fetchedAt)} KST</span>
            <div class="ext-links">
              <a href="https://etherscan.io/address/${data.address}" target="_blank" rel="noopener noreferrer">Etherscan <i class="fa-solid fa-arrow-up-right-from-square"></i></a>
              <a href="https://eth.blockscout.com/address/${data.address}" target="_blank" rel="noopener noreferrer">Blockscout <i class="fa-solid fa-arrow-up-right-from-square"></i></a>
            </div>
          </div>
        </div>

        <div class="panel" style="margin-bottom:0;">
          <div class="section-header">
            <h3 class="section-title" style="font-size:15px;"><i class="fa-solid fa-right-left"></i> 최근 이더리움 온체인 거래 (최대 12건)</h3>
          </div>
          <div class="table-wrap">
            <table class="tx-table">
              <thead>
                <tr><th>일시 (KST)</th><th>구분</th><th>수량 (ETH)</th><th>현재 환산가 (KRW / USD)</th><th>유형</th><th>트랜잭션</th></tr>
              </thead>
              <tbody>${txRows}</tbody>
            </table>
          </div>
        </div>
      `;
    } else {
      // BITCOIN RESULT
      const krw = data.totalBtc * data.prices.btcKrw;
      const usd = data.totalBtc * data.prices.btcUsd;
      const unconfText =
        Math.abs(data.unconfirmedBtc) > 0
          ? `미확정(Mempool): ${data.unconfirmedBtc > 0 ? '+' : ''}${data.unconfirmedBtc.toFixed(8)} BTC`
          : `총 트랜잭션 ${Number(data.txCount).toLocaleString('en-US')}건 · 미확정 없음`;

      const txRows = data.transactions.length
        ? data.transactions
            .map((tx) => {
              const sign = tx.direction === 'IN' ? '+' : tx.direction === 'OUT' ? '-' : '';
              const timeStr = tx.confirmed && tx.blockTime ? fmtKst(tx.blockTime) : '미확정 (Mempool)';
              const statusBadge = tx.confirmed
                ? `<span class="mono" style="color:var(--text-secondary)">#${Number(tx.blockHeight).toLocaleString('en-US')}</span>`
                : '<span class="delta-badge delta-flat">Pending</span>';
              return `
                <tr>
                  <td class="mono" style="color:var(--text-secondary)">${timeStr}</td>
                  <td><span class="dir-badge dir-${tx.direction}">${tx.direction}</span></td>
                  <td class="mono" style="font-weight:600">${sign}${tx.netBtc.toLocaleString('en-US', { minimumFractionDigits: 6, maximumFractionDigits: 8 })} BTC</td>
                  <td class="num" style="color:var(--text-secondary)">${fmtKrw(tx.netBtc * data.prices.btcKrw)} / ${fmtUsd(tx.netBtc * data.prices.btcUsd)}</td>
                  <td>${statusBadge}</td>
                  <td class="mono"><a class="tx-link" href="https://mempool.space/tx/${tx.txid}" target="_blank" rel="noopener noreferrer">${shortStr(tx.txid, 8, 6)} <i class="fa-solid fa-arrow-up-right-from-square" style="font-size:10px"></i></a></td>
                </tr>
              `;
            })
            .join('')
        : '<tr><td colspan="6" style="text-align:center; color:var(--text-muted); padding:22px;">최근 비트코인 거래 내역이 없습니다.</td></tr>';

      container.innerHTML = `
        <div class="lookup-summary-grid">
          <div class="kpi-card highlight">
            <div class="kpi-label"><span>조회된 BTC 잔액</span><span class="chain-tag chain-BTC">BITCOIN</span></div>
            <div class="kpi-value gold mono">${data.totalBtc.toLocaleString('en-US', { minimumFractionDigits: 6, maximumFractionDigits: 8 })} BTC</div>
            <div class="kpi-sub">${escapeHtml(unconfText)}</div>
          </div>
          <div class="kpi-card">
            <div class="kpi-label"><span>원화 환산 평가액 (KRW)</span><span style="font-size:11px; color:var(--text-muted)">${escapeHtml(data.prices.krwSource)}</span></div>
            <div class="kpi-value num">${fmtKrw(krw)}</div>
            <div class="kpi-sub mono">1 BTC = ${fmtKrw(data.prices.btcKrw)}</div>
          </div>
          <div class="kpi-card">
            <div class="kpi-label"><span>달러 환산 평가액 (USD)</span><span style="font-size:11px; color:var(--text-muted)">${escapeHtml(data.prices.usdSource)}</span></div>
            <div class="kpi-value num">${fmtUsd(usd)}</div>
            <div class="kpi-sub mono">1 BTC = ${fmtUsd(data.prices.btcUsd)}</div>
          </div>
        </div>

        <div class="wallet-card" style="margin-bottom:20px;">
          <div class="address-box">
            <span class="address-text mono">${escapeHtml(data.address)}</span>
            <div class="address-actions">
              <button class="icon-btn" type="button" title="주소 복사" onclick="window.__copyAddr('${data.address}')"><i class="fa-regular fa-copy"></i></button>
              <a class="icon-btn" href="https://mempool.space/address/${data.address}" target="_blank" rel="noopener noreferrer" title="Mempool.space 검증"><i class="fa-solid fa-arrow-up-right-from-square"></i></a>
            </div>
          </div>
          <div class="wallet-metrics">
            <div class="metric-cell">
              <div class="m-label">확정 잔액 (Confirmed)</div>
              <div class="m-val mono">${data.confirmedBtc.toLocaleString('en-US', { minimumFractionDigits: 6, maximumFractionDigits: 8 })} BTC</div>
            </div>
            <div class="metric-cell">
              <div class="m-label">누적 총 입금 (Received)</div>
              <div class="m-val mono">${data.totalReceivedBtc.toLocaleString('en-US', { minimumFractionDigits: 4, maximumFractionDigits: 6 })} BTC</div>
            </div>
            <div class="metric-cell">
              <div class="m-label">누적 총 출금 (Sent)</div>
              <div class="m-val mono">${data.totalSentBtc.toLocaleString('en-US', { minimumFractionDigits: 4, maximumFractionDigits: 6 })} BTC</div>
            </div>
          </div>
          <div class="wallet-footer">
            <span style="color:var(--text-muted)">조회 소스: ${escapeHtml(data.apiSource)} · ${fmtKst(data.fetchedAt)} KST</span>
            <div class="ext-links">
              <a href="https://mempool.space/address/${data.address}" target="_blank" rel="noopener noreferrer">Mempool.space <i class="fa-solid fa-arrow-up-right-from-square"></i></a>
              <a href="https://blockstream.info/address/${data.address}" target="_blank" rel="noopener noreferrer">Blockstream <i class="fa-solid fa-arrow-up-right-from-square"></i></a>
            </div>
          </div>
        </div>

        <div class="panel" style="margin-bottom:0;">
          <div class="section-header">
            <h3 class="section-title" style="font-size:15px;"><i class="fa-solid fa-right-left"></i> 최근 비트코인 온체인 거래 (최대 12건)</h3>
          </div>
          <div class="table-wrap">
            <table class="tx-table">
              <thead>
                <tr><th>일시 (KST)</th><th>구분</th><th>순변동 (BTC)</th><th>현재 환산가 (KRW / USD)</th><th>블록</th><th>트랜잭션</th></tr>
              </thead>
              <tbody>${txRows}</tbody>
            </table>
          </div>
        </div>
      `;
    }
  }

  async function executeLookup(rawAddress) {
    const input = getEl('lookupAddressInput');
    const btn = getEl('btnRunLookup');
    const resultArea = getEl('lookupResultArea');
    const errBox = getEl('lookupErrorBox');

    const targetStr = String(rawAddress ?? input?.value ?? '').trim();
    if (input && rawAddress !== undefined) input.value = targetStr;
    errBox?.classList.add('hidden');

    const detected = detectChain(targetStr);
    if (!detected) {
      if (errBox) {
        errBox.textContent = '올바른 이더리움(0x...) 또는 비트코인(1..., 3..., bc1...) 주소를 입력해 주세요.';
        errBox.classList.remove('hidden');
      }
      return;
    }

    if (btn) {
      btn.disabled = true;
      btn.innerHTML = `<i class="fa-solid fa-spinner fa-spin"></i><span>${detected.chain} 온체인 조회 중...</span>`;
    }
    if (resultArea) {
      resultArea.innerHTML = `<div class="panel" style="text-align:center; color:var(--text-secondary); padding:36px;"><i class="fa-solid fa-spinner fa-spin" style="margin-right:8px; color:var(--gold-light)"></i>${detected.chain === 'ETH' ? 'Ethereum Mainnet' : 'Bitcoin Mainnet'} 실시간 잔액 및 원화/달러 시세를 조회 중입니다...</div>`;
    }

    try {
      const data =
        detected.chain === 'ETH'
          ? await lookupEthereumAddress(detected.address)
          : await lookupBitcoinAddress(detected.address);
      pushRecent(detected.chain, detected.address);
      renderResult(data);
    } catch (err) {
      console.error(err);
      if (errBox) {
        errBox.textContent = `조회 오류: ${err.message || err}`;
        errBox.classList.remove('hidden');
      }
      if (resultArea) resultArea.innerHTML = '';
    } finally {
      if (btn) {
        btn.disabled = false;
        btn.innerHTML = '<i class="fa-solid fa-magnifying-glass"></i><span>실시간 잔액 조회</span>';
      }
    }
  }

  function init(wallets, toastFn) {
    lookupState.vaultWallets = wallets || [];
    if (toastFn) lookupState.toastFn = toastFn;

    const quickWrap = getEl('lookupQuickPresets');
    if (quickWrap) {
      const presetBtns = lookupState.vaultWallets.map(
        (w) =>
          `<button type="button" class="lookup-chip" data-lookup-addr="${escapeHtml(w.address)}">
             <span class="chain-tag chain-ETH">ETH</span> ${escapeHtml(w.label)}
           </button>`
      );
      presetBtns.push(
        `<button type="button" class="lookup-chip" data-lookup-addr="1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa">
           <span class="chain-tag chain-BTC">BTC</span> BTC 샘플 조회
         </button>`
      );
      quickWrap.innerHTML =
        '<span style="font-size:11.5px; color:var(--text-muted); margin-right:4px;">빠른 조회:</span>' +
        presetBtns.join('');
    }

    if (lookupState.bound) return;
    lookupState.bound = true;

    getEl('lookupForm')?.addEventListener('submit', (e) => {
      e.preventDefault();
      executeLookup();
    });

    document.addEventListener('click', (e) => {
      const chip = e.target.closest('button[data-lookup-addr]');
      if (!chip) return;
      executeLookup(chip.dataset.lookupAddr);
    });
  }

  globalScope.AgentStarLookup = {
    init,
    detectChain,
    lookupBitcoinAddress,
    lookupEthereumAddress,
    executeLookup,
  };
})(typeof window !== 'undefined' ? window : globalThis);
