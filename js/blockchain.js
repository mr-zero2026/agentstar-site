/**
 * AgentStar Proof-of-Reserves — Live Ethereum Mainnet & Market Data Engine
 * 다중 폴백 RPC + Blockscout v2 + Upbit + CoinGecko + Binance + ExchangeRate
 */
(function (globalScope) {
  const RPC_ENDPOINTS = [
    { name: 'PublicNode', url: 'https://ethereum-rpc.publicnode.com' },
    { name: 'dRPC', url: 'https://eth.drpc.org' },
    { name: '1RPC', url: 'https://1rpc.io/eth' },
  ];

  const ARCHIVE_RPC_URL = 'https://eth.drpc.org';
  const BLOCKS_PER_DAY = 7200; // Ethereum PoS 12s/block = 7,200 blocks/day
  const BLOCKSCOUT_API = 'https://eth.blockscout.com/api/v2';
  const ETHPLORER_API = 'https://api.ethplorer.io';
  const archiveSeriesCache = new Map();

  // 스팸 토큰을 배제하기 위한 주요 신뢰 ERC-20 컨트랙트 화이트리스트 (Ethereum Mainnet)
  const TRUSTED_TOKENS = {
    '0xdac17f958d2ee523a2206206994597c13d831ec7': { symbol: 'USDT', name: 'Tether USD', decimals: 6, pegUsd: 1 },
    '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48': { symbol: 'USDC', name: 'USD Coin', decimals: 6, pegUsd: 1 },
    '0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2': { symbol: 'WETH', name: 'Wrapped Ether', decimals: 18, pegEth: 1 },
    '0xae7ab96520de3a18e5e111b5eaab095312d7fe84': { symbol: 'stETH', name: 'Lido Staked ETH', decimals: 18, pegEth: 1 },
    '0x6b175474e89094c44da98b954eedeac495271d0f': { symbol: 'DAI', name: 'Dai Stablecoin', decimals: 18, pegUsd: 1 },
    '0x2260fac5e5542a773aa44fbcfedf7c193bc2c599': { symbol: 'WBTC', name: 'Wrapped BTC', decimals: 8 },
  };

  const priceHistoryCache = new Map();

  function weiToEthNumber(weiInput) {
    try {
      const str = String(weiInput || '0').trim();
      const big = str.startsWith('0x') || str.startsWith('0X') ? BigInt(str) : BigInt(str);
      const negative = big < 0n;
      const abs = negative ? -big : big;
      const whole = abs / 1000000000000000000n;
      const frac = abs % 1000000000000000000n;
      const fracStr = frac.toString().padStart(18, '0').slice(0, 8);
      const num = Number(`${whole.toString()}.${fracStr}`);
      return negative ? -num : num;
    } catch {
      return 0;
    }
  }

  function tokenRawToNumber(rawValue, decimals) {
    try {
      const d = Number(decimals) || 18;
      const big = BigInt(String(rawValue || '0'));
      const base = 10n ** BigInt(d);
      const whole = big / base;
      const frac = big % base;
      const fracStr = frac.toString().padStart(d, '0').slice(0, 6);
      return Number(`${whole.toString()}.${fracStr}`);
    } catch {
      return 0;
    }
  }

  async function fetchJsonWithTimeout(url, options = {}, timeoutMs = 9000) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(url, { ...options, signal: controller.signal });
      if (!res.ok) {
        throw new Error(`HTTP ${res.status}`);
      }
      return await res.json();
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * 1. 이더리움 메인넷 최신 블록 번호 + 2개 지갑 실시간 ETH 잔액 조회
   */
  async function fetchLiveBalances(addresses) {
    const batchBody = [
      { jsonrpc: '2.0', id: 1, method: 'eth_blockNumber', params: [] },
      ...addresses.map((addr, i) => ({
        jsonrpc: '2.0',
        id: i + 2,
        method: 'eth_getBalance',
        params: [addr, 'latest'],
      })),
    ];

    for (const rpc of RPC_ENDPOINTS) {
      try {
        const data = await fetchJsonWithTimeout(
          rpc.url,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(batchBody),
          },
          8000
        );

        if (Array.isArray(data)) {
          const byId = new Map(data.map((item) => [item.id, item]));
          const blockHex = byId.get(1)?.result;
          if (!blockHex) continue;
          const blockNumber = parseInt(blockHex, 16);
          const balances = addresses.map((addr, i) => {
            const hexVal = byId.get(i + 2)?.result || '0x0';
            return {
              address: addr,
              wei: BigInt(hexVal).toString(),
              eth: weiToEthNumber(hexVal),
            };
          });
          return {
            blockNumber,
            rpcSource: `${rpc.name} (Ethereum Mainnet RPC)`,
            fetchedAt: new Date().toISOString(),
            balances,
          };
        }
      } catch (err) {
        console.warn(`[RPC Fallback] ${rpc.name} failed:`, err.message);
      }
    }

    // 최후 폴백: Blockscout v2 주소 조회
    const results = await Promise.all(
      addresses.map(async (addr) => {
        const info = await fetchJsonWithTimeout(`${BLOCKSCOUT_API}/addresses/${addr}`, {}, 9000);
        return {
          address: addr,
          wei: info.coin_balance || '0',
          eth: weiToEthNumber(info.coin_balance || '0'),
          blockNumber: Number(info.block_number_balance_updated_at) || 0,
        };
      })
    );

    return {
      blockNumber: Math.max(...results.map((r) => r.blockNumber || 0)),
      rpcSource: 'Blockscout Ethereum API (Fallback)',
      fetchedAt: new Date().toISOString(),
      balances: results.map(({ address, wei, eth }) => ({ address, wei, eth })),
    };
  }

  /**
   * 1-B. EIP-7702 위임 코드 상태 온체인 직접 조회 (eth_getCode)
   *      0xef0100 + 20바이트 컨트랙트 주소이면 EIP-7702 위임 활성화 상태
   */
  async function fetchDelegationStatuses(addresses) {
    const batchBody = addresses.map((addr, i) => ({
      jsonrpc: '2.0',
      id: i + 1,
      method: 'eth_getCode',
      params: [addr, 'latest'],
    }));

    for (const rpc of RPC_ENDPOINTS) {
      try {
        const data = await fetchJsonWithTimeout(
          rpc.url,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(batchBody),
          },
          7500
        );
        if (Array.isArray(data)) {
          const byId = new Map(data.map((item) => [item.id, item]));
          return addresses.map((addr, i) => {
            const code = String(byId.get(i + 1)?.result || '0x').toLowerCase();
            const isEip7702 = code.startsWith('0xef0100') && code.length === 48;
            const delegateAddress = isEip7702 ? `0x${code.slice(8)}` : null;
            return {
              address: addr,
              code,
              isEip7702,
              delegateAddress,
              statusLabel: isEip7702
                ? 'EIP-7702 위임 활성화됨'
                : code === '0x'
                ? '표준 EOA (위임 대기)'
                : '스마트 컨트랙트 계정',
            };
          });
        }
      } catch (err) {
        console.warn(`[eth_getCode Fallback] ${rpc.name} failed:`, err.message);
      }
    }

    return addresses.map((addr) => ({
      address: addr,
      code: '0x',
      isEip7702: false,
      delegateAddress: null,
      statusLabel: '상태 확인 대기',
    }));
  }

  /**
   * 2. 실시간 ETH 시세 (원화 KRW / 달러 USD + 환율) 다중 소스 교차 조회
   */
  async function fetchLivePrices() {
    const [upbitRes, geckoRes, binanceRes, fxRes] = await Promise.allSettled([
      fetchJsonWithTimeout('https://api.upbit.com/v1/ticker?markets=KRW-ETH', {}, 7000),
      fetchJsonWithTimeout(
        'https://api.coingecko.com/api/v3/simple/price?ids=ethereum&vs_currencies=usd,krw&include_24hr_change=true',
        {},
        7000
      ),
      fetchJsonWithTimeout('https://api.binance.com/api/v3/ticker/24hr?symbol=ETHUSDT', {}, 7000),
      fetchJsonWithTimeout('https://open.er-api.com/v6/latest/USD', {}, 7000),
    ]);

    const upbit = upbitRes.status === 'fulfilled' && Array.isArray(upbitRes.value) ? upbitRes.value[0] : null;
    const gecko = geckoRes.status === 'fulfilled' ? geckoRes.value?.ethereum : null;
    const binance = binanceRes.status === 'fulfilled' ? binanceRes.value : null;
    const fxUsdKrw = fxRes.status === 'fulfilled' ? Number(fxRes.value?.rates?.KRW) || null : null;

    let ethUsd = null;
    let usdSource = '';
    let change24hUsd = null;

    if (gecko?.usd) {
      ethUsd = Number(gecko.usd);
      change24hUsd = Number(gecko.usd_24h_change);
      usdSource = 'CoinGecko';
    } else if (binance?.lastPrice) {
      ethUsd = Number(binance.lastPrice);
      change24hUsd = Number(binance.priceChangePercent);
      usdSource = 'Binance (ETHUSDT)';
    }

    let ethKrw = null;
    let krwSource = '';
    let change24hKrw = null;

    if (upbit?.trade_price) {
      ethKrw = Number(upbit.trade_price);
      change24hKrw = Number(upbit.signed_change_rate) * 100;
      krwSource = 'Upbit (KRW-ETH)';
    } else if (gecko?.krw) {
      ethKrw = Number(gecko.krw);
      change24hKrw = Number(gecko.krw_24h_change);
      krwSource = 'CoinGecko';
    } else if (ethUsd && fxUsdKrw) {
      ethKrw = ethUsd * fxUsdKrw;
      change24hKrw = change24hUsd;
      krwSource = `${usdSource} × 환율`;
    }

    if (!ethUsd && ethKrw && fxUsdKrw) {
      ethUsd = ethKrw / fxUsdKrw;
      change24hUsd = change24hKrw;
      usdSource = 'Upbit ÷ 환율';
    }

    if (!ethUsd || !ethKrw) {
      throw new Error('실시간 시세 API를 불러오지 못했습니다. 잠시 후 다시 시도해 주세요.');
    }

    const effectiveFx = fxUsdKrw || ethKrw / ethUsd;
    const impliedFx = ethKrw / ethUsd;
    const krwPremiumPct = fxUsdKrw ? ((impliedFx - fxUsdKrw) / fxUsdKrw) * 100 : 0;

    return {
      ethUsd,
      ethKrw,
      change24hUsd: Number.isFinite(change24hUsd) ? change24hUsd : 0,
      change24hKrw: Number.isFinite(change24hKrw) ? change24hKrw : 0,
      fxUsdKrw: effectiveFx,
      impliedFx,
      krwPremiumPct,
      usdSource,
      krwSource,
      fetchedAt: new Date().toISOString(),
    };
  }

  /**
   * 3. 과거 일별 ETH 시세(USD & KRW) 조회 — 7D / 30D / 90D / 1Y
   *    CoinGecko 우선, 실패/레이트리밋 시 Binance + Upbit 일봉 캔들 자동 폴백
   */
  async function fetchHistoricalPrices(days, fallbackFx = 1350) {
    if (priceHistoryCache.has(days)) {
      return priceHistoryCache.get(days);
    }

    const dateMap = new Map();

    // 시도 1: Binance(ETHUSDT 일봉, 최대 366일) + Upbit(KRW-ETH 일봉) 우선 조회 — 빠르고 레이트리밋/CORS 오류 없음
    const [binanceCandles, upbitCandles] = await Promise.allSettled([
      fetchJsonWithTimeout(
        `https://api.binance.com/api/v3/klines?symbol=ETHUSDT&interval=1d&limit=${Math.min(days + 1, 366)}`,
        {},
        9000
      ),
      fetchJsonWithTimeout(
        `https://api.upbit.com/v1/candles/days?market=KRW-ETH&count=${Math.min(days + 1, 200)}`,
        {},
        9000
      ),
    ]);

    if (binanceCandles.status === 'fulfilled' && Array.isArray(binanceCandles.value)) {
      for (const row of binanceCandles.value) {
        const day = new Date(row[0]).toISOString().slice(0, 10);
        const cur = dateMap.get(day) || { date: day };
        cur.usd = Number(row[4]);
        dateMap.set(day, cur);
      }
    }
    if (upbitCandles.status === 'fulfilled' && Array.isArray(upbitCandles.value)) {
      for (const c of upbitCandles.value) {
        const day = String(c.candle_date_time_utc || '').slice(0, 10);
        if (!day) continue;
        const cur = dateMap.get(day) || { date: day };
        cur.krw = Number(c.trade_price);
        dateMap.set(day, cur);
      }
    }

    // 시도 2: Binance/Upbit 응답 부족 시 CoinGecko 폴백
    if (dateMap.size < Math.min(days, 5)) {
      try {
        const [usdChart, krwChart] = await Promise.all([
          fetchJsonWithTimeout(
            `https://api.coingecko.com/api/v3/coins/ethereum/market_chart?vs_currency=usd&days=${days}&interval=daily`,
            {},
            9000
          ),
          fetchJsonWithTimeout(
            `https://api.coingecko.com/api/v3/coins/ethereum/market_chart?vs_currency=krw&days=${days}&interval=daily`,
            {},
            9000
          ),
        ]);

        for (const [ts, price] of usdChart.prices || []) {
          const day = new Date(ts).toISOString().slice(0, 10);
          const cur = dateMap.get(day) || { date: day };
          cur.usd = Number(price);
          dateMap.set(day, cur);
        }
        for (const [ts, price] of krwChart.prices || []) {
          const day = new Date(ts).toISOString().slice(0, 10);
          const cur = dateMap.get(day) || { date: day };
          cur.krw = Number(price);
          dateMap.set(day, cur);
        }
      } catch (err) {
        console.warn('[MarketChart Fallback] CoinGecko failed:', err.message);
      }
    }

    const sorted = Array.from(dateMap.values())
      .filter((d) => d.usd || d.krw)
      .sort((a, b) => a.date.localeCompare(b.date))
      .map((d) => ({
        date: d.date,
        usd: d.usd || d.krw / fallbackFx,
        krw: d.krw || d.usd * fallbackFx,
      }));

    if (sorted.length > 0) {
      priceHistoryCache.set(days, sorted);
    }
    return sorted;
  }

  /**
   * 4. 개별 지갑의 온체인 과거 잔액 변동 + 최근 트랜잭션 + 주요 신뢰 ERC-20 조회
   */
  async function fetchWalletDetails(address) {
    const [byDayRes, historyRes, txRes, tokensRes] = await Promise.allSettled([
      fetchJsonWithTimeout(`${BLOCKSCOUT_API}/addresses/${address}/coin-balance-history-by-day`, {}, 8000),
      fetchJsonWithTimeout(`${BLOCKSCOUT_API}/addresses/${address}/coin-balance-history`, {}, 8000),
      fetchJsonWithTimeout(`${BLOCKSCOUT_API}/addresses/${address}/transactions`, {}, 8000),
      fetchJsonWithTimeout(`${BLOCKSCOUT_API}/addresses/${address}/token-balances`, {}, 3500),
    ]);

    const dailySnapshots = (
      byDayRes.status === 'fulfilled' ? byDayRes.value?.items || [] : []
    ).map((it) => ({
      date: it.date,
      eth: weiToEthNumber(it.value),
    }));

    const events = (
      historyRes.status === 'fulfilled' ? historyRes.value?.items || [] : []
    )
      .map((it) => ({
        timestamp: it.block_timestamp,
        date: String(it.block_timestamp || '').slice(0, 10),
        blockNumber: Number(it.block_number) || 0,
        eth: weiToEthNumber(it.value),
        deltaEth: weiToEthNumber(it.delta),
        txHash: it.transaction_hash || '',
      }))
      .filter((e) => e.date)
      .sort((a, b) => a.timestamp.localeCompare(b.timestamp));

    const addrLower = address.toLowerCase();
    let transactions = (txRes.status === 'fulfilled' ? txRes.value?.items || [] : [])
      .slice(0, 15)
      .map((tx) => {
        const from = tx.from?.hash || '';
        const to = tx.to?.hash || '';
        const isIncoming = to.toLowerCase() === addrLower;
        const isSelf = from.toLowerCase() === addrLower && to.toLowerCase() === addrLower;
        return {
          hash: tx.hash,
          timestamp: tx.timestamp,
          blockNumber: Number(tx.block_number) || 0,
          from,
          to,
          direction: isSelf ? 'SELF' : isIncoming ? 'IN' : 'OUT',
          eth: weiToEthNumber(tx.value),
          feeEth: weiToEthNumber(tx.fee?.value || '0'),
          status: tx.status || 'ok',
          method: tx.method || (weiToEthNumber(tx.value) > 0 ? 'ETH Transfer' : 'Contract Call'),
          walletAddress: address,
        };
      });

    // Blockscout가 봇 차단(403) 또는 비어있을 경우 Ethplorer 공개 API로 트랜잭션 자동 폴백
    if (transactions.length === 0) {
      try {
        const epTxs = await fetchJsonWithTimeout(
          `${ETHPLORER_API}/getAddressTransactions/${address}?apiKey=freekey&limit=20`,
          {},
          8000
        );
        if (Array.isArray(epTxs)) {
          transactions = epTxs.map((tx) => {
            const from = tx.from || '';
            const to = tx.to || '';
            const isIncoming = to.toLowerCase() === addrLower;
            const isSelf = from.toLowerCase() === addrLower && to.toLowerCase() === addrLower;
            const ethVal = Number(tx.value || 0);
            return {
              hash: tx.hash,
              timestamp: new Date(Number(tx.timestamp) * 1000).toISOString(),
              blockNumber: 0,
              from,
              to,
              direction: isSelf ? 'SELF' : isIncoming ? 'IN' : 'OUT',
              eth: ethVal,
              feeEth: 0,
              status: tx.success === false ? 'error' : 'ok',
              method: ethVal > 0 ? 'ETH Transfer' : 'Contract Call',
              walletAddress: address,
            };
          });
        }
      } catch (err) {
        console.warn('[Ethplorer Fallback] failed:', err.message);
      }
    }

    const trustedTokens = [];
    if (tokensRes.status === 'fulfilled' && Array.isArray(tokensRes.value)) {
      for (const item of tokensRes.value) {
        const contract = (item.token?.address_hash || item.token?.address || '').toLowerCase();
        const meta = TRUSTED_TOKENS[contract];
        if (!meta) continue;
        const amount = tokenRawToNumber(item.value, meta.decimals);
        if (amount >= 0.01) {
          trustedTokens.push({
            symbol: meta.symbol,
            name: meta.name,
            amount,
            pegUsd: meta.pegUsd || null,
            pegEth: meta.pegEth || null,
            exchangeRateUsd: Number(item.token?.exchange_rate) || meta.pegUsd || null,
          });
        }
      }
    }

    return {
      dailySnapshots,
      events,
      transactions,
      trustedTokens,
    };
  }

  /**
   * 4-B. Archive RPC (dRPC) 기반 과거 블록별 실제 ETH 잔액 샘플링 (무인증 · 100% 온체인)
   */
  async function fetchArchiveBalanceSeries(address, dates, latestBlock, liveEth) {
    if (!latestBlock || !dates || dates.length === 0) return null;
    const cacheKey = `${address.toLowerCase()}_${dates.length}_${dates[0]}_${dates[dates.length - 1]}`;
    if (archiveSeriesCache.has(cacheKey)) {
      return archiveSeriesCache.get(cacheKey);
    }

    try {
      // 최대 14개 샘플 지점을 균등 선택해 단일 배치 요청 또는 병렬 요청으로 초고속 조회
      const totalPoints = dates.length;
      const sampleCount = Math.min(totalPoints, 14);
      const sampleIndices = [];
      for (let i = 0; i < sampleCount; i++) {
        const idx = Math.round((i * (totalPoints - 1)) / Math.max(1, sampleCount - 1));
        if (!sampleIndices.includes(idx)) sampleIndices.push(idx);
      }

      const todayMs = new Date(`${dates[totalPoints - 1]}T00:00:00Z`).getTime();
      const sampledValues = new Map();

      const queries = sampleIndices.map((idx) => {
        if (idx === totalPoints - 1) {
          sampledValues.set(idx, liveEth);
          return Promise.resolve();
        }
        const dayMs = new Date(`${dates[idx]}T00:00:00Z`).getTime();
        const daysAgo = Math.max(0, Math.round((todayMs - dayMs) / 86400000));
        const targetBlock = Math.max(1, latestBlock - daysAgo * BLOCKS_PER_DAY);
        return fetchJsonWithTimeout(
          ARCHIVE_RPC_URL,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              jsonrpc: '2.0',
              id: idx + 1,
              method: 'eth_getBalance',
              params: [address, '0x' + targetBlock.toString(16)],
            }),
          },
          7500
        )
          .then((res) => {
            if (res && res.result) {
              sampledValues.set(idx, weiToEthNumber(res.result));
            }
          })
          .catch(() => {});
      });

      await Promise.all(queries);

      if (sampledValues.size < 2) return null;

      // 샘플 지점 사이를 선형 보간(계단/연속)하여 전체 날짜 시계열 생성
      const sortedIdx = Array.from(sampledValues.keys()).sort((a, b) => a - b);
      const fullSeries = new Array(totalPoints).fill(liveEth);

      for (let i = 0; i < totalPoints; i++) {
        if (sampledValues.has(i)) {
          fullSeries[i] = sampledValues.get(i);
          continue;
        }
        let left = sortedIdx[0];
        let right = sortedIdx[sortedIdx.length - 1];
        for (const s of sortedIdx) {
          if (s < i) left = s;
          if (s > i) {
            right = s;
            break;
          }
        }
        if (left === right || i < sortedIdx[0]) {
          fullSeries[i] = sampledValues.get(left);
        } else if (i > sortedIdx[sortedIdx.length - 1]) {
          fullSeries[i] = sampledValues.get(right);
        } else {
          const ratio = (i - left) / (right - left);
          const vL = sampledValues.get(left);
          const vR = sampledValues.get(right);
          fullSeries[i] = vL + (vR - vL) * ratio;
        }
      }

      archiveSeriesCache.set(cacheKey, fullSeries);
      return fullSeries;
    } catch (err) {
      console.warn('[Archive RPC Fallback] failed:', err.message);
      return null;
    }
  }

  /**
   * 5. 특정 날짜 배열에 대해 지갑의 일별 ETH 잔액 시계열 정확히 복원
   */
  function reconstructDailyBalanceSeries(dates, details, liveEth) {
    if (!dates || dates.length === 0) return [];

    const snapshotMap = new Map();
    for (const s of details?.dailySnapshots || []) {
      snapshotMap.set(s.date, s.eth);
    }

    const events = details?.events || [];
    const todayStr = new Date().toISOString().slice(0, 10);

    // 날짜별 마지막 이벤트 잔액 맵
    const eventByDate = new Map();
    for (const ev of events) {
      eventByDate.set(ev.date, ev.eth);
    }

    // 가장 오래된 이벤트 이전의 추정 잔액 (value - delta)
    let baselineBeforeOldest = liveEth;
    if (events.length > 0) {
      baselineBeforeOldest = Math.max(0, events[0].eth - events[0].deltaEth);
    }

    const result = [];
    for (const day of dates) {
      if (day >= todayStr) {
        result.push(liveEth);
        continue;
      }
      if (snapshotMap.has(day)) {
        result.push(snapshotMap.get(day));
        continue;
      }
      if (eventByDate.has(day)) {
        result.push(eventByDate.get(day));
        continue;
      }

      // 해당 날짜 이하에서 가장 최근 이벤트 찾기
      let lastVal = null;
      for (let i = events.length - 1; i >= 0; i--) {
        if (events[i].date <= day) {
          lastVal = events[i].eth;
          break;
        }
      }

      if (lastVal !== null) {
        result.push(lastVal);
      } else if (details?.dailySnapshots?.length > 0 && day >= details.dailySnapshots[0].date) {
        // 스냅샷 구간 내부라면 직전 스냅샷 사용
        let snapVal = details.dailySnapshots[0].eth;
        for (const s of details.dailySnapshots) {
          if (s.date <= day) snapVal = s.eth;
          else break;
        }
        result.push(snapVal);
      } else {
        // 기록된 최근 이벤트 이전 기간: 가장 오래된 이벤트 직전 잔액 유지
        result.push(baselineBeforeOldest);
      }
    }

    return result;
  }

  /**
   * 6. EIP-191 암호학적 소유권 서명 검증 (ethers v6)
   */
  function verifyOwnershipSignature(address, message, signature) {
    if (!message || !signature) {
      return {
        status: 'unregistered',
        label: '온체인 잔액 실시간 검증',
        recoveredAddress: null,
      };
    }
    try {
      if (!globalScope.ethers || !globalScope.ethers.verifyMessage) {
        return {
          status: 'unavailable',
          label: '서명 검증 모듈 로딩 대기',
          recoveredAddress: null,
        };
      }
      const recovered = globalScope.ethers.verifyMessage(message, signature);
      const matched = recovered.toLowerCase() === address.toLowerCase();
      return {
        status: matched ? 'verified' : 'mismatch',
        label: matched ? 'EIP-191 소유권 서명 일치' : '서명 주소 불일치',
        recoveredAddress: recovered,
      };
    } catch (err) {
      return {
        status: 'mismatch',
        label: '유효하지 않은 서명 형식',
        recoveredAddress: null,
        error: err.message,
      };
    }
  }

  globalScope.AgentStarBlockchain = {
    weiToEthNumber,
    fetchLiveBalances,
    fetchDelegationStatuses,
    fetchLivePrices,
    fetchHistoricalPrices,
    fetchWalletDetails,
    fetchArchiveBalanceSeries,
    reconstructDailyBalanceSeries,
    verifyOwnershipSignature,
  };
})(typeof window !== 'undefined' ? window : globalThis);
