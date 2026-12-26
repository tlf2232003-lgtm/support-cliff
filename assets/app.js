(function () {
  'use strict';

  var CFG = (typeof window !== 'undefined' && window.SCLIF_CONFIG) || {
    productName: 'SupportCliff',
    priceUsd: 24,
    proUnlockPattern: '^SCLIF-PRO-[A-Z0-9]{4,}$',
    proPreunlocked: false
  };

  var state = {
    accounts: [],
    proUnlocked: Boolean(CFG.proPreunlocked)
  };

  var SAMPLE_ORG_CSV = [
    'account_name,account_id,current_plan,monthly_spend_usd,partition,billing_type',
    'prod-core,111122223333,developer,5000,commercial,direct',
    'staging-app,111122223334,developer,500,commercial,direct',
    'sandbox-01,111122223335,developer,180,commercial,direct',
    'sandbox-02,111122223336,developer,250,commercial,direct',
    'data-warehouse,111122223337,business,10000,commercial,direct',
    'enterprise-main,111122223338,enterprise_on_ramp,35000,commercial,direct',
    'gov-workload,111122223339,developer,2000,govcloud_us,direct',
    'partner-sub,111122223340,developer,2000,commercial,reseller'
  ].join('\n');

  function calcLegacyDeveloper(spend) {
    var s = Math.max(0, Number(spend) || 0);
    return Math.max(29, round2(s * 0.03));
  }

  function calcBusinessSupportPlus(spend) {
    var s = Math.max(0, Number(spend) || 0);
    var fee = 0;
    if (s <= 10000) {
      fee = s * 0.09;
    } else if (s <= 80000) {
      fee = 10000 * 0.09 + (s - 10000) * 0.07;
    } else if (s <= 250000) {
      fee = 10000 * 0.09 + 70000 * 0.07 + (s - 80000) * 0.05;
    } else {
      fee = 10000 * 0.09 + 70000 * 0.07 + 170000 * 0.05 + (s - 250000) * 0.03;
    }
    return Math.max(29, round2(fee));
  }

  function round2(n) {
    return Math.round((n + Number.EPSILON) * 100) / 100;
  }

  function checkPromoEligibility(plan, billingType, partition) {
    var p = String(plan || '').toLowerCase();
    var b = String(billingType || 'direct').toLowerCase();
    var part = String(partition || 'commercial').toLowerCase();
    if (part === 'govcloud_us' || part === 'govcloud') {
      return { eligible: false, reason: 'GovCloud (US) keeps legacy Developer/Business/On-Ramp plans.' };
    }
    if (b !== 'direct') {
      return { eligible: false, reason: 'Ineligible: account must pay AWS directly (Partner/Reseller/Solution Provider accounts are excluded).' };
    }
    if (p === 'developer') {
      return {
        eligible: true,
        reason: 'Eligible (apply by 2026-12-31 12:00 UTC, 1 account per customer): billed at Business Support+ for 60 days, refunded the difference vs original Developer cost (up to 90 days after invoice payment).'
      };
    }
    if (p === 'basic') {
      return {
        eligible: true,
        reason: 'Eligible (apply by 2026-12-31 12:00 UTC, 1 account per customer): Business Support+ charges refunded for 60 consecutive days (up to 90 days after invoice payment).'
      };
    }
    return {
      eligible: false,
      reason: 'Ineligible: accounts currently on Business, Business Support+, Enterprise On-Ramp, or Enterprise do not qualify for the 60-day promo.'
    };
  }

  function evaluateAccount(acct) {
    var spend = Math.max(0, Number(acct.monthlySpend) || 0);
    var plan = String(acct.currentPlan || 'developer').toLowerCase();
    var partition = String(acct.partition || 'commercial').toLowerCase();
    var billingType = String(acct.billingType || 'direct').toLowerCase();
    var devCost = calcLegacyDeveloper(spend);
    var bsPlusCost = calcBusinessSupportPlus(spend);
    var isGov = partition === 'govcloud_us' || partition === 'govcloud';
    var promo = checkPromoEligibility(plan, billingType, partition);

    var transitionNote = '';
    var severity = 'info';
    var projectedCost = bsPlusCost;

    if (isGov) {
      transitionNote = 'GovCloud (US) exception: legacy Developer, Business, and Enterprise On-Ramp plans remain available.';
      severity = 'ok';
      projectedCost = plan === 'developer' ? devCost : bsPlusCost;
    } else if (plan === 'developer') {
      transitionNote = 'AWS FAQ: Developer customers must actively opt in to Business Support+, otherwise the account drops to Basic Support on 2027-01-01.';
      severity = spend >= 967 ? 'danger' : 'warn';
      projectedCost = bsPlusCost;
    } else if (plan === 'business') {
      transitionNote = 'Legacy Business ends 2027-01-01. Official Business docs do not state a default fallback plan if no action is taken — confirm with AWS before Jan 1. Not eligible for 60-day promo.';
      severity = 'warn';
      projectedCost = bsPlusCost;
    } else if (plan === 'enterprise_on_ramp' || plan === 'on_ramp') {
      transitionNote = 'Enterprise On-Ramp is automatically upgraded to Enterprise Support ($5,000/mo min) at renewal or in 2026 batches with 1-month email notice — no manual opt-in required.';
      severity = 'info';
      projectedCost = Math.max(5000, bsPlusCost);
    } else {
      transitionNote = 'Basic Support ($0/mo). Eligible to apply for 60-day Business Support+ promo if direct-billed (by 2026-12-31 12:00 UTC).';
      severity = 'ok';
      projectedCost = 0;
    }

    var multiplier = (plan === 'developer' && devCost > 0) ? round2(bsPlusCost / devCost) : null;
    return {
      name: acct.name || 'unnamed',
      accountId: acct.accountId || '',
      currentPlan: plan,
      monthlySpend: spend,
      partition: isGov ? 'govcloud_us' : 'commercial',
      billingType: billingType,
      legacyDevListPrice: devCost,
      bsPlusListPrice: bsPlusCost,
      projectedMonthly: projectedCost,
      devToBsPlusRatio: multiplier,
      promoEligible: promo.eligible,
      promoReason: promo.reason,
      transitionNote: transitionNote,
      severity: severity
    };
  }

  function parseOrgCsv(text) {
    var lines = String(text || '').split(/\r?\n/).filter(function (l) { return l.trim() !== ''; });
    if (lines.length < 2) return [];
    var headers = lines[0].split(',').map(function (h) { return h.trim().toLowerCase(); });
    function idx(names) {
      for (var i = 0; i < names.length; i++) {
        var k = headers.indexOf(names[i]);
        if (k !== -1) return k;
      }
      return -1;
    }
    var nIdx = idx(['account_name', 'name', 'account']);
    var idIdx = idx(['account_id', 'id']);
    var pIdx = idx(['current_plan', 'plan', 'support_plan']);
    var sIdx = idx(['monthly_spend_usd', 'spend', 'monthly_spend']);
    var partIdx = idx(['partition', 'region']);
    var bIdx = idx(['billing_type', 'billing']);

    var out = [];
    for (var i = 1; i < lines.length; i++) {
      var c = lines[i].split(',').map(function (x) { return x.trim(); });
      out.push(evaluateAccount({
        name: nIdx >= 0 ? c[nIdx] : ('acct-' + i),
        accountId: idIdx >= 0 ? c[idIdx] : '',
        currentPlan: pIdx >= 0 ? c[pIdx] : 'developer',
        monthlySpend: sIdx >= 0 ? parseFloat(c[sIdx]) : 0,
        partition: partIdx >= 0 ? c[partIdx] : 'commercial',
        billingType: bIdx >= 0 ? c[bIdx] : 'direct'
      }));
    }
    return out;
  }

  function summarizeOrg(accounts) {
    var s = {
      count: accounts.length,
      totalLegacyDev: 0,
      totalBsPlusCommercial: 0,
      lowSpendFloorCount: 0,
      promoEligibleCount: 0,
      govCloudExemptCount: 0
    };
    for (var i = 0; i < accounts.length; i++) {
      var a = accounts[i];
      if (a.partition === 'govcloud_us') {
        s.govCloudExemptCount++;
        continue;
      }
      if (a.currentPlan === 'developer') s.totalLegacyDev = round2(s.totalLegacyDev + a.legacyDevListPrice);
      if (a.currentPlan === 'developer' || a.currentPlan === 'business') {
        s.totalBsPlusCommercial = round2(s.totalBsPlusCommercial + a.bsPlusListPrice);
        if (a.monthlySpend < 322.23) s.lowSpendFloorCount++;
      }
      if (a.promoEligible) s.promoEligibleCount++;
    }
    return s;
  }

  function csvEscape(v) {
    var str = String(v == null ? '' : v);
    if (/[",\n\r]/.test(str)) return '"' + str.replace(/"/g, '""') + '"';
    return str;
  }

  function buildOrgCsv(accounts) {
    var lines = ['account_name,account_id,current_plan,monthly_spend_usd,partition,billing_type,legacy_dev_list_usd,bs_plus_list_usd,dev_to_bsplus_ratio,promo_eligible,transition_note'];
    for (var i = 0; i < accounts.length; i++) {
      var a = accounts[i];
      lines.push([
        a.name, a.accountId, a.currentPlan, a.monthlySpend, a.partition, a.billingType,
        a.legacyDevListPrice, a.bsPlusListPrice, a.devToBsPlusRatio || '', a.promoEligible ? 'YES' : 'NO', a.transitionNote
      ].map(csvEscape).join(','));
    }
    return lines.join('\n') + '\n';
  }

  function buildMarkdownBrief(accounts, summary) {
    var out = [
      '# SupportCliff — AWS Jan 1, 2027 Support Sunset FinOps Brief',
      '',
      '> All dollar estimates are calculated from published AWS list prices.',
      '',
      '- **Accounts Audited**: ' + summary.count,
      '- **GovCloud (US) Exempt Accounts**: ' + summary.govCloudExemptCount,
      '- **Commercial Developer + Business -> Business Support+ Monthly Total (List Price)**: $' + summary.totalBsPlusCommercial.toFixed(2) + '/mo',
      '- **Low-Spend Accounts (<$322/mo) Hitting $29/mo Minimum Floor**: ' + summary.lowSpendFloorCount + ' ($' + (summary.lowSpendFloorCount * 29) + '/mo floor)',
      '- **60-Day Promo Eligible Accounts (Limit: 1 Account Per Customer, Apply by 2026-12-31 12:00 UTC)**: ' + summary.promoEligibleCount,
      '',
      '## Key Verified Rules',
      '- Legacy Developer, Business, and Enterprise On-Ramp end **2027-01-01** (GovCloud US excluded).',
      '- **Developer**: Must opt in to Business Support+ or accept downgrade to Basic Support.',
      '- **Business**: Official docs do not specify a default fallback plan if untouched; verify with AWS before Jan 1.',
      '- **Enterprise On-Ramp**: Auto-upgrades to Enterprise Support ($5,000/mo min) at renewal/batches in 2026 with 1-month email notice (no opt-in needed).',
      '- **Inventory CLI Helper**: `aws support describe-severity-levels` (from a 2021 AWS article predating the new plans — helpful for inventory, not an officially guaranteed current plan detector).',
      '',
      '## Per-Account Breakdown',
      ''
    ];
    for (var i = 0; i < accounts.length; i++) {
      var a = accounts[i];
      out.push('- **' + a.name + '** (`' + a.currentPlan + '`, $' + a.monthlySpend + '/mo, ' + a.partition + '): Business Support+ list price **$' + a.bsPlusListPrice.toFixed(2) + '/mo** — ' + a.transitionNote);
    }
    return out.join('\n') + '\n';
  }

  function buildIcsReminders() {
    var lines = [
      'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//SupportCliff//Offline AWS FinOps//EN',
      'BEGIN:VEVENT', 'UID:sclif-promo-20261231@offline.local', 'DTSTAMP:20261227T000000Z',
      'DTSTART:20261231T120000Z', 'DTEND:20261231T123000Z',
      'SUMMARY:SupportCliff: AWS 60-Day Business Support+ Promo Deadline (12:00 UTC)',
      'DESCRIPTION:Application window closes 2026-12-31 12:00 UTC (20:00 Taipei). Direct-billed Basic/Developer accounts only; 1 account per customer.',
      'END:VEVENT',
      'BEGIN:VEVENT', 'UID:sclif-sunset-20270101@offline.local', 'DTSTAMP:20261227T000000Z',
      'DTSTART;VALUE=DATE:20270101',
      'SUMMARY:SupportCliff: Legacy AWS Developer / Business / On-Ramp Support Sunset',
      'DESCRIPTION:Legacy plans end 2027-01-01 (GovCloud US exempt). Developer accounts that did not opt in fall back to Basic Support.',
      'END:VEVENT',
      'END:VCALENDAR'
    ];
    return lines.join('\r\n') + '\r\n';
  }

  function downloadFile(filename, content, mime) {
    var blob = new Blob([content], { type: mime || 'text/plain;charset=utf-8' });
    var url = URL.createObjectURL(blob);
    var a = document.createElement('a');
    a.href = url; a.download = filename;
    document.body.appendChild(a); a.click(); document.body.removeChild(a);
    setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
  }

  function escapeHtml(s) {
    return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  function updateSingleCalc() {
    var spend = parseFloat(document.getElementById('single-spend').value) || 0;
    var plan = document.getElementById('single-plan').value;
    var billing = document.getElementById('single-billing').value;
    var part = document.getElementById('single-partition').value;
    var ev = evaluateAccount({ name: 'single', currentPlan: plan, monthlySpend: spend, billingType: billing, partition: part });

    document.getElementById('out-dev').textContent = '$' + ev.legacyDevListPrice.toFixed(2) + '/mo';
    document.getElementById('out-bsplus').textContent = '$' + ev.bsPlusListPrice.toFixed(2) + '/mo';
    document.getElementById('out-ratio').textContent = ev.devToBsPlusRatio ? (ev.devToBsPlusRatio.toFixed(2) + 'x') : 'N/A';
    document.getElementById('out-promo').textContent = (ev.promoEligible ? 'ELIGIBLE — ' : 'NOT ELIGIBLE — ') + ev.promoReason;
    document.getElementById('out-note').textContent = ev.transitionNote;
  }

  function renderOrg() {
    var s = summarizeOrg(state.accounts);
    document.getElementById('org-count').textContent = String(s.count);
    document.getElementById('org-bsplus').textContent = '$' + s.totalBsPlusCommercial.toFixed(2);
    document.getElementById('org-floor').textContent = s.lowSpendFloorCount + ' ($' + (s.lowSpendFloorCount * 29) + ')';
    document.getElementById('org-promo').textContent = String(s.promoEligibleCount);

    var tbody = document.getElementById('org-body');
    if (!state.accounts.length) {
      tbody.innerHTML = '<tr><td colspan="6" class="small">Load sample AWS Org CSV or paste your account list above to calculate list-price impact offline.</td></tr>';
    } else {
      tbody.innerHTML = state.accounts.map(function (a) {
        var cls = a.severity === 'danger' ? 'danger' : (a.severity === 'warn' ? 'warn' : (a.severity === 'ok' ? 'ok' : 'info'));
        return '<tr>' +
          '<td><strong>' + escapeHtml(a.name) + '</strong><div class="small"><code>' + escapeHtml(a.accountId || '—') + '</code> · ' + escapeHtml(a.partition) + '</div></td>' +
          '<td><code>' + escapeHtml(a.currentPlan) + '</code></td>' +
          '<td>$' + a.monthlySpend.toFixed(2) + '</td>' +
          '<td><strong>$' + a.bsPlusListPrice.toFixed(2) + '</strong>' + (a.devToBsPlusRatio ? '<div class="small">' + a.devToBsPlusRatio.toFixed(2) + 'x vs Dev</div>' : '') + '</td>' +
          '<td><span class="pill ' + (a.promoEligible ? 'ok' : 'warn') + '">' + (a.promoEligible ? 'ELIGIBLE' : 'NO') + '</span></td>' +
          '<td><span class="pill ' + cls + '">' + escapeHtml(a.severity.toUpperCase()) + '</span> <span class="small">' + escapeHtml(a.transitionNote) + '</span></td>' +
        '</tr>';
      }).join('');
    }

    var proBtns = document.querySelectorAll('[data-pro-only]');
    proBtns.forEach(function (b) { b.disabled = !state.proUnlocked || !state.accounts.length; });
    document.getElementById('pro-status').textContent = state.proUnlocked
      ? 'Pro Offline Edition unlocked (multi-account FinOps CSV, Cutover Markdown Brief, 12:00 UTC Promo & Jan 1 .ics).'
      : 'Free edition active. Unlock Pro ($' + CFG.priceUsd + ' one-time offline pack) for FinOps CSV, Cutover Brief & .ics reminders.';
  }

  function initBrowser() {
    ['single-spend', 'single-plan', 'single-billing', 'single-partition'].forEach(function (id) {
      var el = document.getElementById(id);
      if (el) el.addEventListener('input', updateSingleCalc);
      if (el) el.addEventListener('change', updateSingleCalc);
    });
    updateSingleCalc();

    document.getElementById('btn-sample').addEventListener('click', function () {
      document.getElementById('org-csv').value = SAMPLE_ORG_CSV;
      state.accounts = parseOrgCsv(SAMPLE_ORG_CSV);
      renderOrg();
    });
    document.getElementById('btn-calc-org').addEventListener('click', function () {
      state.accounts = parseOrgCsv(document.getElementById('org-csv').value);
      renderOrg();
    });
    document.getElementById('btn-dl-json').addEventListener('click', function () {
      if (!state.accounts.length) return;
      downloadFile('supportcliff-org-audit.json', JSON.stringify({
        calculatedAt: new Date().toISOString(),
        basis: 'Published AWS list prices',
        summary: summarizeOrg(state.accounts),
        accounts: state.accounts
      }, null, 2), 'application/json');
    });
    document.getElementById('btn-dl-csv').addEventListener('click', function () {
      if (!state.proUnlocked || !state.accounts.length) return;
      downloadFile('supportcliff-finops-matrix.csv', buildOrgCsv(state.accounts), 'text/csv');
    });
    document.getElementById('btn-dl-md').addEventListener('click', function () {
      if (!state.proUnlocked || !state.accounts.length) return;
      downloadFile('supportcliff-cutover-brief.md', buildMarkdownBrief(state.accounts, summarizeOrg(state.accounts)), 'text/markdown');
    });
    document.getElementById('btn-dl-ics').addEventListener('click', function () {
      if (!state.proUnlocked) return;
      downloadFile('supportcliff-aws-deadlines.ics', buildIcsReminders(), 'text/calendar');
    });
    document.getElementById('btn-unlock').addEventListener('click', function () {
      var code = (document.getElementById('pro-code').value || '').trim().toUpperCase();
      var re = new RegExp(CFG.proUnlockPattern || '^SCLIF-PRO-[A-Z0-9]{4,}$');
      if (re.test(code)) { state.proUnlocked = true; renderOrg(); }
      else { document.getElementById('pro-status').textContent = 'Invalid unlock code format (expected SCLIF-PRO-XXXX).'; }
    });
    renderOrg();
  }

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = {
      calcLegacyDeveloper: calcLegacyDeveloper,
      calcBusinessSupportPlus: calcBusinessSupportPlus,
      checkPromoEligibility: checkPromoEligibility,
      evaluateAccount: evaluateAccount,
      parseOrgCsv: parseOrgCsv,
      summarizeOrg: summarizeOrg,
      buildOrgCsv: buildOrgCsv,
      buildMarkdownBrief: buildMarkdownBrief,
      buildIcsReminders: buildIcsReminders,
      SAMPLE_ORG_CSV: SAMPLE_ORG_CSV
    };
  } else if (typeof document !== 'undefined') {
    document.addEventListener('DOMContentLoaded', initBrowser);
  }
})();
