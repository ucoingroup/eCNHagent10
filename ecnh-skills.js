/* ============================================================
 * eCNH Agent Skills Runtime  v1.0
 * 10 个可运行技能 + 机器人流水线 + 7 步闭环执行器
 * 浏览器: window.ECNH   /   Node: require('./ecnh-skills.js')
 * 纯本地实现，无外部依赖；所有资金动作标记为 requiresConfirmation，
 * 默认 providers 为确定性演示数据，可注入真实 API 替换。
 * 范围：中国大陆除外。不构成投资、法律或税务建议。
 * ============================================================ */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.ECNH = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  /* ---------- 常量与工具 ---------- */
  const CFG = {
    ca: '7GQnqthWKa5v2GqXYWhmgWZY5mCRrniwK3Xuinm9GKw5',
    chain: 'Solana',
    usdcPerCNH: 0.1403,
    bandDaily: 0.01,
    bandMonthly: 0.03,
    annualMintMin: 0.0003,
    annualMintMax: 0.03,
    totalSupply: 100000000000000,
    feeRate: 0.0025,
    exclude: ['中国大陆', 'CN-Mainland', 'Mainland China'],
    regionIds: ['SG', 'AE', 'HK', 'US', 'CH', 'MT', 'TH', 'UK', 'CY', 'BS']
  };

  const RULES = {
    SG: { name: '新加坡', regulator: 'MAS · 支付服务法 DPT / DTSP', licences: ['MPI (DPT)', 'DTSP (离岸业务)'], tax: '无资本利得税', retention: 5, aml: '高' },
    AE: { name: '阿联酋', regulator: 'VARA / ADGM FSRA / DIFC DFSA', licences: ['VASP (VARA)', 'ADGM FSRA'], tax: '个人 0%', retention: 5, aml: '高' },
    HK: { name: '中国香港', regulator: 'SFC VATP · HKMA《稳定币条例》', licences: ['VATP', '法币稳定币发行人牌照'], tax: '无资本利得税', retention: 5, aml: '高' },
    US: { name: '美国', regulator: 'GENIUS Act · SEC / CFTC', licences: ['联邦稳定币发行人', 'MSB / BitLicense(州)'], tax: '短期 0–37% / 长期 0–20%', retention: 5, aml: '高' },
    CH: { name: '瑞士', regulator: 'FINMA · SRO (VQF/Polyreg)', licences: ['FINMA 牌照', 'SRO 会员'], tax: '私人资本利得 0%', retention: 10, aml: '高' },
    MT: { name: '马耳他', regulator: 'MFSA VFA → MiCA CASP', licences: ['CASP (MiCA)', 'VFA'], tax: '非居籍优惠', retention: 5, aml: '中高' },
    TH: { name: '泰国', regulator: '泰国 SEC 数字资产牌照', licences: ['数字资产交易所', '经纪 / 交易商'], tax: '个案式优惠', retention: 5, aml: '中高' },
    UK: { name: '英国', regulator: 'FCA 注册 · FSMA', licences: ['FCA cryptoasset 注册'], tax: 'CGT 18% / 24%', retention: 5, aml: '高' },
    CY: { name: '塞浦路斯', regulator: 'CySEC · MiCA CASP', licences: ['CASP (MiCA)'], tax: '企业税 15%', retention: 5, aml: '中高' },
    BS: { name: '巴哈马', regulator: 'DARE Act 2024 · SCB', licences: ['DARE 注册', '数字资产交易所'], tax: '无个人所得税', retention: 5, aml: '中' }
  };

  function hash(s) {
    let h = 2166136261;
    s = String(s);
    for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
    return ('00000000' + (h >>> 0).toString(16)).slice(-8);
  }
  function rnd(x, n) { const p = Math.pow(10, n === undefined ? 4 : n); return Math.round((Number(x) || 0) * p) / p; }
  function now() { return new Date().toISOString(); }
  function uniq(a) { return [...new Set(a)]; }
  function isNum(v) { return typeof v === 'number' && isFinite(v); }
  function evidence(code, input, extra) {
    return { ref: 'EV-' + hash(code + JSON.stringify(input) + (extra || '')), skill: code, at: now(), digest: hash(JSON.stringify(extra || '')) };
  }

  /* ---------- 10 个技能实现 ---------- */
  const SKILLS = [
    {
      code: 'ecnh.fx.peg', id: 'S1', name: '汇率锚定与偏离度', type: '数据', carrier: 'HTTP API / 只读链上', effort: '低',
      desc: '计算 1 eCNH ≈ 1 CNH ≈ 0.1403 USDC 的锚定偏离，监控日/月 ±1–3% 波动带并输出告警等级。',
      schema: {
        cnhUsd: { type: 'number', required: true, note: 'CNH/USD 即期汇率，也是目标 USDC 价' },
        poolPriceUsdc: { type: 'number', required: true, note: '链上池观测到的 eCNH/USDC 报价' },
        window: { type: 'string', required: false, default: 'daily', note: 'daily(±1%) 或 monthly(±3%)' },
        trades: { type: 'array', required: false, default: [], note: '近期成交价数组，用于计算波幅' }
      },
      demo: { cnhUsd: 0.1403, poolPriceUsdc: 0.1421, window: 'daily', trades: [0.1403, 0.1409, 0.1414, 0.1421] },
      run(input) {
        const target = input.cnhUsd, px = input.poolPriceUsdc;
        if (!isNum(target) || target <= 0 || !isNum(px) || px <= 0) return { ok: false, error: 'INVALID_PRICE', detail: '价格必须为正数' };
        const band = input.window === 'monthly' ? CFG.bandMonthly : CFG.bandDaily;
        const dev = (px - target) / target;
        const abs = Math.abs(dev);
        const t = (input.trades || []).filter(isNum);
        const swing = t.length > 1 ? (Math.max(...t) - Math.min(...t)) / Math.min(...t) : 0;
        const status = abs > band ? 'BREACH' : 'WITHIN_BAND';
        return {
          ok: true,
          output: {
            peg: '1 eCNH ≈ 1 CNH ≈ ' + CFG.usdcPerCNH + ' USDC',
            targetUsdc: rnd(target, 6), poolPriceUsdc: rnd(px, 6),
            deviationPct: rnd(dev * 100, 4), bandPct: rnd(band * 100, 2),
            observedSwingPct: rnd(swing * 100, 4),
            impliedCNH: rnd(px / CFG.usdcPerCNH, 6),
            status, alert: abs > band * 3 ? 'critical' : abs > band ? 'warn' : 'ok',
            suggestedAction: status === 'BREACH' ? '暂停自动结算，转人工复核并检查池深度' : '允许自动结算，保持只读监控',
            requiresConfirmation: false
          }
        };
      }
    },
    {
      code: 'ecnh.settle.escrow', id: 'S2', name: '条件支付与托管', type: '合约', carrier: 'Solana 程序 / 多签', effort: '高',
      desc: '把订金、尾款、里程碑付款做成可验证的条件托管，支持多签与超时退款。',
      schema: {
        orderId: { type: 'string', required: true, note: '订单号' },
        amount: { type: 'number', required: true, note: '托管金额（eCNH）' },
        conditions: { type: 'array', required: true, note: '[{name, met}] 条件清单' },
        threshold: { type: 'number', required: false, default: 2, note: '多签阈值 m-of-n' },
        signers: { type: 'number', required: false, default: 3, note: '签名人总数' },
        timeoutHours: { type: 'number', required: false, default: 72, note: '超时退款时限' }
      },
      demo: { orderId: 'PO-2026-HK-0417', amount: 1250000, conditions: [{ name: '提单已核验', met: true }, { name: '到货签收', met: false }, { name: '发票匹配', met: true }], threshold: 2, signers: 3, timeoutHours: 72 },
      run(input) {
        const cs = input.conditions || [];
        if (!cs.length) return { ok: false, error: 'NO_CONDITIONS', detail: '条件托管至少需要一个条件' };
        if (!(input.amount > 0)) return { ok: false, error: 'INVALID_AMOUNT', detail: '托管金额必须为正' };
        if (input.threshold > input.signers) return { ok: false, error: 'BAD_MULTISIG', detail: '阈值不能大于签名人数' };
        const met = cs.filter(c => c.met).length;
        const releasable = met === cs.length;
        const cid = hash(input.orderId + cs.map(c => c.name).join('|'));
        return {
          ok: true,
          output: {
            escrowId: 'ESC-' + cid, conditionHash: '0x' + hash(JSON.stringify(cs)),
            amount: input.amount, asset: 'eCNH', ca: CFG.ca,
            multisig: input.threshold + '-of-' + input.signers,
            conditionsMet: met + '/' + cs.length,
            state: releasable ? 'releasable' : 'created',
            transitions: releasable ? ['created', 'funded', 'releasable', 'released'] : ['created', 'funded', 'disputed|refunded'],
            nextAction: releasable ? '请求多签释放' : '等待未完成条件：' + cs.filter(c => !c.met).map(c => c.name).join('、'),
            refundAfterHours: input.timeoutHours,
            requiresConfirmation: true,
            warning: '资金动作：仅在持牌/多签/沙盒环境下执行，本运行时不广播交易'
          }
        };
      }
    },
    {
      code: 'ecnh.kyc.geo', id: 'S3', name: '辖区合规与地理围栏', type: '合规', carrier: 'MCP 工具 / 规则引擎', effort: '中',
      desc: '内置 10 辖区监管映射，硬编码中国大陆除外围栏，输出可审计的合规清单。',
      schema: {
        region: { type: 'string', required: true, note: '辖区 ID 或名称，如 HK / 中国香港' },
        subject: { type: 'string', required: false, default: 'agent', note: '主体名称' },
        activity: { type: 'string', required: false, default: 'read-only', note: 'read-only / payment / custody / issuance / tokenization' }
      },
      demo: { region: 'HK', subject: 'TradeSettle-Agent-01', activity: 'payment' },
      run(input) {
        const raw = String(input.region || '');
        if (CFG.exclude.some(x => raw === x || raw.toUpperCase().includes('MAINLAND'))) {
          return { ok: true, output: { allowed: false, reason: 'GEO_BLOCKED', exclusion: '中国大陆除外', action: '拒绝执行并记录审计日志', requiresConfirmation: false } };
        }
        const key = CFG.regionIds.find(id => id === raw.toUpperCase()) ||
          Object.keys(RULES).find(k => RULES[k].name === raw || raw.includes(RULES[k].name));
        if (!key) return { ok: false, error: 'UNKNOWN_REGION', detail: '辖区不在 10 枢纽规则库内：' + raw };
        const rule = RULES[key], act = input.activity;
        const gated = ['custody', 'issuance', 'tokenization'].indexOf(act) >= 0;
        return {
          ok: true,
          output: {
            allowed: true, region: key, regionName: rule.name, regulator: rule.regulator,
            requiredLicences: rule.licences, tax: rule.tax, amlLevel: rule.aml,
            activity: act, activityGate: gated ? '需牌照 / 沙盒前置审批' : '可在合规围栏内执行',
            travelRuleFields: ['originator', 'beneficiary', 'amount', 'asset', 'vaProvider', 'chain'],
            retentionYears: rule.retention,
            checklist: [
              '确认业务定性是否触发 ' + rule.regulator + ' 发牌',
              'KYC / AML / 制裁名单筛查与 Travel Rule 字段留存',
              '数据跨境与记录保存 ' + rule.retention + ' 年',
              '硬约束：不面向中国大陆市场、不向中国大陆居民募集或引导交易',
              'eCNH 非持牌稳定币：先只读、后建议、最后才自动执行'
            ],
            exclusion: '中国大陆除外', requiresConfirmation: gated
          }
        };
      }
    },
    {
      code: 'ecnh.pool.amm', id: 'S4', name: 'AMM 池查询与做市参数', type: '数据', carrier: 'Orca / Meteora 只读 API', effort: '低',
      desc: '读取 eCNH-USDC、eCNH-PYUSD 等池的储备与报价，给出滑点保护与可成交规模上限。',
      schema: {
        pool: { type: 'string', required: false, default: 'eCNH/USDC', note: 'eCNH/USDC 或 eCNH/PYUSD' },
        reserveEcnH: { type: 'number', required: true, note: '池中 eCNH 储备' },
        reserveQuote: { type: 'number', required: true, note: '池中 USDC/PYUSD 储备' },
        amountIn: { type: 'number', required: true, note: '拟投入的报价币数量' },
        maxDepthPct: { type: 'number', required: false, default: 0.02, note: '单次可成交占池深度上限' }
      },
      demo: { pool: 'eCNH/USDC', reserveEcnH: 5480, reserveQuote: 768.9, amountIn: 25, maxDepthPct: 0.02 },
      run(input) {
        const A = input.reserveEcnH, B = input.reserveQuote, dx = input.amountIn, cap = input.maxDepthPct || 0.02;
        if (![A, B, dx].every(v => isNum(v) && v > 0)) return { ok: false, error: 'INVALID_RESERVE', detail: '储备与输入量必须为正数' };
        const k = A * B, eff = dx * (1 - CFG.feeRate);
        const out = A - k / (B + eff);
        const spot = B / A, exec = dx / out;
        const impact = (exec - spot) / spot;
        const maxTradable = B * cap;
        return {
          ok: true,
          output: {
            pool: input.pool || 'eCNH/USDC', spotPriceUsdc: rnd(spot, 6), execPriceUsdc: rnd(exec, 6),
            outputEcnH: rnd(out, 4), feeRate: CFG.feeRate,
            priceImpactPct: rnd(impact * 100, 4), maxTradableQuote: rnd(maxTradable, 4),
            withinLimit: dx <= maxTradable,
            depthWarning: dx > maxTradable ? '超出单次可成交上限，建议拆单' : '深度充足',
            lpAdvice: impact > 0.01 ? '滑点 >1%，先补充流动性再放大交易' : '可维持当前做市区间',
            requiresConfirmation: false
          }
        };
      }
    },
    {
      code: 'ecnh.rwa.tokenize', id: 'S5', name: 'RWA 份额与收益分配', type: '合约', carrier: 'Token-2022 / 分配程序', effort: '高',
      desc: '面向不动产、基金份额与保险现金流的份额化、白名单与按比例自动分账。',
      schema: {
        asset: { type: 'string', required: true, note: '资产名称' },
        totalShares: { type: 'number', required: true, note: '总份额' },
        holders: { type: 'array', required: true, note: '[{id, share, whitelisted}]' },
        payout: { type: 'number', required: false, default: 0, note: '本期可分配现金流（eCNH）' }
      },
      demo: { asset: 'HK-Commercial-Office-Floor-12', totalShares: 10000, holders: [{ id: 'H1', share: 5000, whitelisted: true }, { id: 'H2', share: 3000, whitelisted: true }, { id: 'H3', share: 2000, whitelisted: true }], payout: 125000 },
      run(input) {
        const hs = input.holders || [], total = input.totalShares;
        if (!hs.length || !(total > 0)) return { ok: false, error: 'INVALID_SHARES', detail: '需要持有人与正的总份额' };
        const sum = hs.reduce((a, h) => a + (Number(h.share) || 0), 0);
        if (Math.abs(sum - total) > 1e-6) return { ok: false, error: 'SHARE_MISMATCH', detail: '份额合计 ' + sum + ' 与总份额 ' + total + ' 不一致' };
        const notWhite = hs.filter(h => h.whitelisted === false).map(h => h.id);
        const payout = Number(input.payout) || 0;
        const allocation = hs.map(h => ({ id: h.id, share: h.share, pct: rnd(h.share / total * 100, 3), amount: rnd(payout * h.share / total, 2) }));
        const allocated = allocation.reduce((a, x) => a + x.amount, 0);
        return {
          ok: true,
          output: {
            assetId: 'RWA-' + hash(input.asset), asset: input.asset, totalShares: total,
            shareRoot: '0x' + hash(hs.map(h => h.id + ':' + h.share).join('|')),
            whitelistOk: notWhite.length === 0, blockedHolders: notWhite,
            allocation, allocated: rnd(allocated, 2), reconciliationDiff: rnd(payout - allocated, 4),
            actions: notWhite.length ? ['冻结未白名单份额', '完成 KYC 后解冻'] : ['铸造份额', '设置转账白名单', '执行按比例分账'],
            requiresConfirmation: true,
            warning: '合约动作需审计与持牌合作方，本运行时仅计算分配表'
          }
        };
      }
    },
    {
      code: 'ecnh.pay.invoice', id: 'S6', name: '发票生成与对账', type: '应用', carrier: 'HTTP API / Webhook', effort: '低',
      desc: '把传统发票映射为链上收款单，支持部分支付、批量对账与 ERP 导出。',
      schema: {
        invoiceNo: { type: 'string', required: true, note: '发票号' },
        items: { type: 'array', required: true, note: '[{name, qty, price}]' },
        payer: { type: 'string', required: false, default: 'unknown', note: '付款方' },
        dueDate: { type: 'string', required: false, default: '', note: 'YYYY-MM-DD' },
        partialAllowed: { type: 'boolean', required: false, default: true, note: '是否允许部分支付' }
      },
      demo: { invoiceNo: 'INV-2026-0891', items: [{ name: '汽车零配件批次 A', qty: 120, price: 38.5 }, { name: '跨境服务费', qty: 1, price: 880 }], payer: 'SG-Auto-Trading-Pte', dueDate: '2026-12-31', partialAllowed: true },
      run(input) {
        const items = input.items || [];
        if (!items.length) return { ok: false, error: 'EMPTY_ITEMS', detail: '发票至少需要一个条目' };
        const lines = items.map(x => ({ name: x.name, qty: Number(x.qty) || 0, price: Number(x.price) || 0, subtotal: rnd((Number(x.qty) || 0) * (Number(x.price) || 0), 2) }));
        const total = rnd(lines.reduce((a, x) => a + x.subtotal, 0), 2);
        if (total <= 0) return { ok: false, error: 'INVALID_TOTAL', detail: '发票总额必须为正' };
        const pid = 'PAY-' + hash(input.invoiceNo + total);
        const uri = 'solana:' + CFG.ca + '?amount=' + total + '&symbol=eCNH&ref=' + pid;
        return {
          ok: true,
          output: {
            invoiceNo: input.invoiceNo, paymentId: pid, total, asset: 'eCNH', ca: CFG.ca,
            lines, payer: input.payer || 'unknown', dueDate: input.dueDate || '',
            partialAllowed: input.partialAllowed !== false,
            qrPayload: uri, paymentUri: uri,
            erpCsv: 'invoice_no,payment_id,amount,asset,payer,due_date\n' + [input.invoiceNo, pid, total, 'eCNH', input.payer || 'unknown', input.dueDate || ''].join(',') + '\n',
            webhook: { event: 'payment.settled', matchKey: 'paymentId', retries: 3 },
            requiresConfirmation: false
          }
        };
      }
    },
    {
      code: 'ecnh.proof.reserve', id: 'S7', name: '储备证明与增发校验', type: '审计', carrier: '链上只读 + Merkle 快照', effort: '中',
      desc: '核验供应变化是否满足年增 0.03–3% 的公开设计，输出可公开验证的储备与流通快照。',
      schema: {
        supplyNow: { type: 'number', required: true, note: '当前流通量' },
        supplyYearAgo: { type: 'number', required: true, note: '一年前流通量' },
        reserves: { type: 'number', required: true, note: '披露储备（计价单位与流通一致）' },
        liabilities: { type: 'number', required: true, note: '对应负债 / 流通市值' },
        snapshot: { type: 'string', required: false, default: '', note: 'Merkle 快照根' }
      },
      demo: { supplyNow: 9.998e13, supplyYearAgo: 9.99e13, reserves: 1.402e13, liabilities: 1.403e13, snapshot: '0xabc123def456' },
      run(input) {
        if (!(input.supplyYearAgo > 0) || !(input.liabilities > 0)) return { ok: false, error: 'INVALID_BASE', detail: '基期供应与负债必须为正' };
        const g = (input.supplyNow - input.supplyYearAgo) / input.supplyYearAgo;
        const ratio = input.reserves / input.liabilities;
        const within = g >= CFG.annualMintMin && g <= CFG.annualMintMax;
        return {
          ok: true,
          output: {
            annualGrowthPct: rnd(g * 100, 5), capMinPct: rnd(CFG.annualMintMin * 100, 3), capMaxPct: rnd(CFG.annualMintMax * 100, 3),
            withinCap: within, reserveRatio: rnd(ratio, 5), coverage: rnd(input.reserves - input.liabilities, 2),
            snapshotRoot: input.snapshot || '0x' + hash(input.supplyNow + ':' + input.reserves),
            conclusion: within && ratio >= 1 ? 'PASS · 增发与储备双达标' : (within ? 'WARN · 储备覆盖率不足' : 'ALERT · 增发超出设计上限'),
            alerts: [].concat(within ? [] : ['增发率异常'], ratio >= 1 ? [] : ['储备覆盖率 < 100%']),
            requiresConfirmation: false,
            note: 'eCNH 无持牌储备与审计确认，本结果为输入快照的形式化校验，不构成兑付证明'
          }
        };
      }
    },
    {
      code: 'ecnh.ai.intel', id: 'S8', name: '多模型情报聚合', type: 'AI', carrier: '开源模型免费 API / 定时任务', effort: '低',
      desc: '对应项目「AI 驱动 / 每小时自动更新」设想：聚合多源公开数据，生成方案更新与差异说明。',
      schema: {
        sources: { type: 'array', required: false, default: [], note: '来源名称数组' },
        models: { type: 'array', required: false, default: [], note: '开源模型名称数组' },
        since: { type: 'string', required: false, default: '24h', note: '回溯窗口' }
      },
      demo: { sources: ['MAS 公告', 'HKMA 稳定币条例', 'VARA 牌照名录', 'Orca 池数据', 'ESMA CASP 名录'], models: ['Qwen', 'DeepSeek', 'Llama', 'Mistral'], since: '24h' },
      run(input) {
        const src = uniq((input.sources || []).length ? input.sources : ['MAS', 'HKMA', 'VARA', 'Orca', 'ESMA']);
        const models = uniq((input.models || []).length ? input.models : ['Qwen', 'DeepSeek', 'Llama']);
        const changes = src.map((s, i) => ({ source: s, change: ['牌照更新', '规则澄清', '池深度变化', '新持牌主体', '披露调整'][i % 5], confidence: rnd(0.72 + (i % 4) * 0.06, 2) }));
        return {
          ok: true,
          output: {
            version: 'INTEL-' + hash(src.join('|') + input.since), since: input.since || '24h',
            sourceCount: src.length, modelCount: models.length, models,
            digest: '本轮聚合 ' + src.length + ' 个来源，生成 ' + changes.length + ' 条差异；未发现需立即暂停自动结算的监管变更。',
            changes, citations: src.map(s => ({ source: s, url: null, verified: false })),
            schedule: '每小时 01 分自动更新 / 每日生成方案版本',
            requiresConfirmation: false,
            note: '演示聚合器；生产环境把 sources 换成真实公开 API 响应，citations 必须补齐可访问 URL'
          }
        };
      }
    },
    {
      code: 'ecnh.wallet.agent', id: 'S9', name: '智能体钱包与微支付', type: '支付', carrier: 'A2A / x402 风格 + 限额钱包', effort: '中',
      desc: '为机器人开限额钱包，支持 Agent 间按次结算、按调用付费与自动记账。',
      schema: {
        agentId: { type: 'string', required: true, note: '智能体 ID' },
        limit: { type: 'number', required: true, note: '单次会话额度（eCNH）' },
        balance: { type: 'number', required: false, default: 0, note: '钱包余额，缺省等于 limit' },
        calls: { type: 'array', required: true, note: '[{to, skill, price}] 调用清单' }
      },
      demo: { agentId: 'B2-TradeSettle', limit: 500, balance: 500, calls: [{ to: 'B3-RegRadar', skill: 'ecnh.kyc.geo', price: 12 }, { to: 'B4-Liquidity', skill: 'ecnh.pool.amm', price: 8 }, { to: 'B7-Invoice', skill: 'ecnh.pay.invoice', price: 15 }] },
      run(input) {
        const calls = input.calls || [], limit = Number(input.limit);
        if (!(limit > 0)) return { ok: false, error: 'INVALID_LIMIT', detail: '额度必须为正数' };
        const bal = isNum(input.balance) ? input.balance : limit;
        let spent = 0; const receipts = [], rejected = [];
        calls.forEach((c, i) => {
          const p = Number(c.price) || 0;
          if (spent + p > Math.min(limit, bal)) { rejected.push({ index: i, to: c.to, reason: 'LIMIT_EXCEEDED' }); return; }
          spent += p;
          receipts.push({ seq: i + 1, to: c.to, skill: c.skill, amount: p, ref: 'A2A-' + hash(input.agentId + c.to + i), status: 'settled' });
        });
        return {
          ok: true,
          output: {
            agentId: input.agentId, mode: 'A2A / x402-style metered calls', limit,
            sessionSpent: rnd(spent, 2), remaining: rnd(Math.min(limit, bal) - spent, 2),
            receipts, rejected, settledCalls: receipts.length,
            ledger: '按调用记账，回执可用于 ecnh.analytics.kpi 归因',
            requiresConfirmation: spent > 0,
            warning: '按次结算为记账模型；链上广播需另行授权'
          }
        };
      }
    },
    {
      code: 'ecnh.analytics.kpi', id: 'S10', name: 'KPI 看板与归因', type: '数据', carrier: '事件流 + 本地看板', effort: '低',
      desc: '把结算笔数、节省成本、偏离度与转化率回流为闭环指标，驱动下一轮矩阵评分修正。',
      schema: {
        events: { type: 'array', required: true, note: '[{type, value, region, industry, ts}]；type 可为 settle/pay/peg/invoice/error' }
      },
      demo: {
        events: [
          { type: 'settle', value: 12500, region: 'HK', industry: 'CRE' }, { type: 'settle', value: 8300, region: 'HK', industry: 'CRE' },
          { type: 'pay', value: 4620, region: 'SG', industry: 'AS' }, { type: 'invoice', value: 4620, region: 'SG', industry: 'AS' },
          { type: 'peg', value: 1.28 }, { type: 'error', value: 0 }
        ]
      },
      run(input, ctx) {
        const ev = input.events || [];
        if (!ev.length) return { ok: false, error: 'NO_EVENTS', detail: '至少需要一条事件' };
        const pick = t => ev.filter(e => e.type === t);
        const settles = pick('settle'), pays = pick('pay'), pegs = pick('peg'), errs = pick('error');
        const volume = rnd(settles.concat(pays).reduce((a, e) => a + (Number(e.value) || 0), 0), 2);
        const byRegion = {}, byIndustry = {};
        ev.forEach(e => { if (e.region) byRegion[e.region] = (byRegion[e.region] || 0) + 1; if (e.industry) byIndustry[e.industry] = (byIndustry[e.industry] || 0) + 1; });
        const top = (o) => Object.keys(o).sort((a, b) => o[b] - o[a])[0] || null;
        const topRegion = top(byRegion), topIndustry = top(byIndustry);
        const conv = pays.length ? rnd(settles.length / (settles.length + pays.length) * 100, 2) : 0;
        const suggest = Math.min(6, Math.round(settles.length / 2));
        return {
          ok: true,
          output: {
            eventCount: ev.length, settlementCount: settles.length, volume,
            avgTicket: rnd(volume / Math.max(1, settles.length + pays.length), 2),
            avgPegDeviationPct: pegs.length ? rnd(pegs.reduce((a, e) => a + (Number(e.value) || 0), 0) / pegs.length, 3) : null,
            errorRatePct: rnd(errs.length / ev.length * 100, 2), conversionRatePct: conv,
            byRegion, byIndustry, topRegion, topIndustry,
            prevSkill: ctx && ctx.prevSkill ? ctx.prevSkill : null,
            matrixDelta: {
              step: 'STEP_07_ITERATE', topRegion, topIndustry,
              suggestedScoreAdjustment: '+' + suggest,
              note: '把 ' + (topRegion || 'N/A') + ' × ' + (topIndustry || 'N/A') + ' 组合的匹配分上调 ' + suggest + '，回流 STEP_01 重算矩阵'
            },
            requiresConfirmation: false
          }
        };
      }
    }
  ];

  /* ---------- 运行时 ---------- */
  const byCode = {}; SKILLS.forEach(s => byCode[s.code] = s);
  const listeners = {}, logs = [];
  function on(evt, cb) { (listeners[evt] = listeners[evt] || []).push(cb); return () => off(evt, cb); }
  function off(evt, cb) { listeners[evt] = (listeners[evt] || []).filter(x => x !== cb); }
  function emit(evt, payload) { (listeners[evt] || []).forEach(cb => { try { cb(payload) } catch (e) { /* 监听器错误不影响主流程 */ } }); }
  function pushLog(rec) { logs.push(rec); if (logs.length > 300) logs.shift(); emit('log', rec); }

  function validate(schema, input) {
    const errs = [];
    Object.keys(schema).forEach(k => {
      const d = schema[k], v = input[k];
      if (v === undefined || v === null || v === '') {
        if (d.required) errs.push(k + ': 必填');
        return;
      }
      const t = d.type;
      if (t === 'number' && !isNum(v)) errs.push(k + ': 需要 number');
      else if (t === 'string' && typeof v !== 'string') errs.push(k + ': 需要 string');
      else if (t === 'array' && !Array.isArray(v)) errs.push(k + ': 需要 array');
      else if (t === 'object' && (typeof v !== 'object' || Array.isArray(v))) errs.push(k + ': 需要 object');
      else if (t === 'boolean' && typeof v !== 'boolean') errs.push(k + ': 需要 boolean');
    });
    return errs;
  }
  function defaults(code) {
    const s = byCode[code]; if (!s) return {};
    const o = {}; Object.keys(s.schema).forEach(k => { if (s.schema[k].default !== undefined) o[k] = s.schema[k].default });
    return o;
  }

  function invoke(code, input, opts) {
    const t0 = Date.now(), s = byCode[code], ts = now();
    if (!s) { const r = { ok: false, skill: code, error: 'SKILL_NOT_FOUND', ts }; pushLog(r); return r; }
    const inp = Object.assign({}, defaults(code), input || {});
    const errs = validate(s.schema, inp);
    let r;
    if (errs.length) r = { ok: false, skill: code, error: 'INVALID_INPUT', detail: errs, ts };
    else {
      try {
        const out = s.run(inp, { prevSkill: (opts && opts.prevSkill) || null, CFG, hash, rnd });
        if (!out || out.ok === false) r = Object.assign({ skill: code, ts }, out || { ok: false, error: 'EMPTY_RESULT' });
        else r = { ok: true, skill: code, id: s.id, name: s.name, ts, input: inp, output: out.output, evidence: evidence(code, inp, JSON.stringify(out.output)) };
      } catch (e) { r = { ok: false, skill: code, error: 'RUNTIME_ERROR', detail: String(e && e.message || e), ts }; }
    }
    r.latencyMs = Date.now() - t0;
    pushLog(r);
    emit('skill:done', r);
    return r;
  }

  /* 机器人 = 技能编排流水线 */
  const PIPELINES = {
    B1: { name: '锚定哨兵', skills: ['ecnh.fx.peg', 'ecnh.pool.amm'] },
    B2: { name: '跨境贸易结算', skills: ['ecnh.kyc.geo', 'ecnh.pay.invoice', 'ecnh.settle.escrow', 'ecnh.wallet.agent'] },
    B3: { name: '合规雷达', skills: ['ecnh.ai.intel', 'ecnh.kyc.geo', 'ecnh.analytics.kpi'] },
    B4: { name: '流动性与做市', skills: ['ecnh.pool.amm', 'ecnh.fx.peg', 'ecnh.analytics.kpi'] },
    B5: { name: 'RWA 代币化', skills: ['ecnh.kyc.geo', 'ecnh.rwa.tokenize', 'ecnh.proof.reserve'] },
    B6: { name: '保险理赔与年金', skills: ['ecnh.rwa.tokenize', 'ecnh.settle.escrow', 'ecnh.pay.invoice'] },
    B7: { name: '供应链发票', skills: ['ecnh.pay.invoice', 'ecnh.settle.escrow', 'ecnh.wallet.agent'] },
    B8: { name: '商户收单与微支付', skills: ['ecnh.wallet.agent', 'ecnh.pay.invoice', 'ecnh.kyc.geo'] },
    B9: { name: '财资与储备证明', skills: ['ecnh.proof.reserve', 'ecnh.fx.peg', 'ecnh.pool.amm'] },
    B10: { name: 'AI 情报与生态更新', skills: ['ecnh.ai.intel', 'ecnh.analytics.kpi', 'ecnh.wallet.agent'] }
  };
  function runBot(botId, input) {
    const p = PIPELINES[botId];
    if (!p) return { ok: false, bot: botId, error: 'BOT_NOT_FOUND' };
    const t0 = Date.now(), steps = []; let prev = null;
    p.skills.forEach(code => {
      const r = invoke(code, Object.assign({}, byCode[code].demo, (input && input[code]) || {}), { prevSkill: prev });
      steps.push({ skill: code, ok: r.ok, error: r.error || null, latencyMs: r.latencyMs, evidence: r.evidence || null, output: r.output || null });
      prev = code;
    });
    const result = { ok: steps.every(s => s.ok), bot: botId, name: p.name, steps, passed: steps.filter(s => s.ok).length, total: steps.length, latencyMs: Date.now() - t0, ts: now() };
    emit('bot:done', result); pushLog({ ok: result.ok, bot: botId, error: result.ok ? null : 'PIPELINE_PARTIAL', ts: result.ts });
    return result;
  }

  /* 7 步闭环执行器 */
  const LOOP_STEPS = [
    { step: '01', name: 'Discover', skill: 'ecnh.ai.intel', label: '发现：聚合监管与池数据来源' },
    { step: '02', name: 'Compose', skill: 'ecnh.wallet.agent', label: '编排：为 Agent 开限额钱包与按次授权' },
    { step: '03', name: 'Validate', skill: 'ecnh.kyc.geo', label: '校验：辖区规则与中国大陆除外围栏' },
    { step: '04', name: 'Deploy', skill: 'ecnh.pay.invoice', label: '部署：生成首个可收款单与对账钩子' },
    { step: '05', name: 'Settle', skill: 'ecnh.settle.escrow', label: '结算：条件托管与释放判定' },
    { step: '06', name: 'Measure', skill: 'ecnh.analytics.kpi', label: '度量：结算量、偏离度与转化归因' },
    { step: '07', name: 'Iterate', skill: 'ecnh.fx.peg', label: '回流：锚定复核 + 矩阵评分修正' }
  ];
  function runLoop(input) {
    const t0 = Date.now(), steps = [];
    LOOP_STEPS.forEach((s, i) => {
      const overrides = (input && input[s.skill]) || {};
      const r = invoke(s.skill, Object.assign({}, byCode[s.skill].demo, overrides), { prevSkill: i ? LOOP_STEPS[i - 1].skill : null });
      steps.push({ step: s.step, name: s.name, label: s.label, skill: s.skill, ok: r.ok, error: r.error || null, output: r.output || null, evidence: r.evidence || null, latencyMs: r.latencyMs });
    });
    const measure = steps[5].output || {};
    const delta = measure.matrixDelta || { step: 'STEP_07_ITERATE', note: '度量步骤未产出，使用默认回流' };
    const result = {
      ok: steps.every(s => s.ok), steps, passed: steps.filter(s => s.ok).length, total: steps.length,
      matrixDelta: delta,
      nextPlan: { version: 'LOOP-' + hash(now() + JSON.stringify(delta)), focus: (delta.topRegion || 'N/A') + ' × ' + (delta.topIndustry || 'N/A'), adjustment: delta.suggestedScoreAdjustment || '+0' },
      latencyMs: Date.now() - t0, ts: now()
    };
    emit('loop:done', result); pushLog({ ok: result.ok, loop: true, ts: result.ts });
    return result;
  }

  /* ---------- 导出 API ---------- */
  return {
    version: '1.0.0', CFG, RULES, PIPELINES, LOOP_STEPS,
    list: () => SKILLS.map(s => ({ id: s.id, code: s.code, name: s.name, type: s.type, carrier: s.carrier, effort: s.effort, desc: s.desc })),
    get: code => byCode[code] || null,
    schema: code => byCode[code] ? byCode[code].schema : null,
    demo: code => byCode[code] ? JSON.parse(JSON.stringify(byCode[code].demo)) : null,
    source: code => byCode[code] ? byCode[code].run.toString() : null,
    sources: () => SKILLS.map(s => '/* ' + s.id + ' ' + s.code + ' — ' + s.name + ' */\n' + s.run.toString()).join('\n\n'),
    invoke, runBot, runLoop, validate, defaults,
    logs: () => logs.slice(), clearLogs: () => { logs.length = 0; emit('log', null) },
    results: () => logs.filter(x => x.skill),
    on, off
  };
});
