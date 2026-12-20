// Money logic for the flat app. All amounts are whole paise (integers) so nothing drifts.
// Works as a browser script (window.Settle) and as a Node module (for settle.test.js).
(function (root) {
  // Who owes what for one expense: { name: paise }.
  // kind "equal": total split among e.among. kind "items": each item split among the
  // people who ticked it; unticked items stay with the payer; tax, delivery and discounts
  // scale everyone's share by total / sum(items). kind "payment": e.to owes the whole amount.
  function shares(e, claims) {
    const out = {}, add = (n, v) => (out[n] = (out[n] || 0) + v);
    const total = e.total;
    if (e.kind === 'payment') { add(e.to, total); return out; }
    if (e.kind === 'equal') {
      const among = e.among.length ? e.among : [e.paidBy];
      const each = Math.floor(total / among.length);
      among.forEach(n => add(n, each));
    } else {
      const items = e.items || [];
      const sum = items.reduce((s, it) => s + it.price, 0);
      if (!sum) { add(e.paidBy, total); return out; }
      items.forEach(it => {
        // Ticks point at item ids, so editing the item list never moves a tick to another item.
        const takers = Object.keys(claims || {}).filter(n => (claims[n] || []).includes(it.id));
        const who = takers.length ? takers : [e.paidBy];
        who.forEach(n => add(n, Math.round(it.price / who.length * total / sum)));
      });
    }
    // Rounding leftovers (a paisa or two) go to the payer.
    const given = Object.values(out).reduce((s, v) => s + v, 0);
    if (given !== total) add(e.paidBy, total - given);
    return out;
  }

  // Net balance per person: positive = should get money back, negative = owes.
  function balances(expenses, claimsByExpense) {
    const net = {};
    for (const e of expenses) {
      const payer = e.kind === 'payment' ? e.from : e.paidBy;
      net[payer] = (net[payer] || 0) + e.total;
      const s = shares(e, claimsByExpense[e.id]);
      for (const n in s) net[n] = (net[n] || 0) - s[n];
    }
    return net;
  }

  // Greedy: biggest debtor pays biggest creditor until everyone is at zero.
  // At most (people - 1) payments.
  function settle(net) {
    const cred = [], debt = [];
    for (const n in net) {
      if (net[n] > 0) cred.push([n, net[n]]);
      else if (net[n] < 0) debt.push([n, -net[n]]);
    }
    const pays = [];
    while (cred.length && debt.length) {
      cred.sort((a, b) => b[1] - a[1]); debt.sort((a, b) => b[1] - a[1]);
      const c = cred[0], d = debt[0], amt = Math.min(c[1], d[1]);
      pays.push({ from: d[0], to: c[0], amount: amt });
      c[1] -= amt; d[1] -= amt;
      if (!c[1]) cred.shift();
      if (!d[1]) debt.shift();
    }
    return pays;
  }

  // Khata between two people: only entries where one paid and the other had a share,
  // or a payment between them. d > 0 means `other` owes `me` that much more.
  function pair(expenses, claimsByExpense, me, other) {
    const out = [];
    for (const e of expenses) {
      let d = 0;
      if (e.kind === 'payment') d = e.from === me && e.to === other ? e.total : e.from === other && e.to === me ? -e.total : 0;
      else {
        const s = shares(e, claimsByExpense[e.id]);
        if (e.paidBy === me) d = s[other] || 0;
        else if (e.paidBy === other) d = -(s[me] || 0);
      }
      if (d) out.push({ e, d });
    }
    return out;
  }

  // People who must agree to an entry: whoever paid plus everyone with a share.
  function involved(e, claims) {
    const s = shares(e, claims);
    return [...new Set([e.kind === 'payment' ? e.from : e.paidBy, ...Object.keys(s).filter(n => s[n] > 0)])];
  }

  // Fingerprint of who pays and owes what. A confirmation counts only while this is unchanged,
  // so any edit or new tick asks everyone to check again.
  function sig(e, claims) {
    const s = shares(e, claims);
    return JSON.stringify([e.kind === 'payment' ? e.from : e.paidBy, e.total, Object.keys(s).sort().map(n => [n, s[n]])]);
  }


  // Items and total from the text read off a bill photo in the browser (OCR). OCR text is messy,
  // so this keeps only lines that end in a price and drops tax, charges and totals. Prices in rupees.
  function readBill(text) {
    const skip = /total|tax|gst|vat|service|deliver|packing|packag|handling|discount|round|amount|cash|change|balance|paid|tip|saving|saved|bill no|invoice|date|time|table|phone|tel\b|fssai|cover/i;
    const isTotal = /grand\s*total|net\s*(amount|payable|total)|total\s*(amount|payable|due)|amount\s*(payable|paid|due)|to\s*pay|bill\s*total|^total\b/i;
    const items = [];
    let total = 0;
    for (const raw of String(text || '').split(/\r?\n/)) {
      const line = raw.replace(/[|_~]+/g, ' ').replace(/\s+/g, ' ').trim();
      const m = line.match(/(\d[\d,]*(?:\.\d{1,2})?)\s*\/?-?$/);
      if (!m) continue;
      const price = parseFloat(m[1].replace(/,/g, ''));
      if (!(price > 0 && price < 1e6)) continue;
      if (isTotal.test(line)) { total = Math.max(total, price); continue; }
      if (skip.test(line)) continue;
      const name = line.slice(0, m.index)
        .replace(/(\s*(rs\.?|inr|₹|x|×|@|nos?|pcs?|qty)?\s*[\d.,]+)+\s*(rs\.?|inr|₹)?\s*$/i, '') // qty and rate columns
        .replace(/\s*(rs\.?|inr|₹)\s*$/i, '')
        .replace(/^\d{1,2}\s*[.)x×-]?\s+(?=\D)/i, '') // serial number or "2 x"
        .replace(/[^\p{L}\p{N})]+$/u, '').trim();
      if ((name.match(/\p{L}/gu) || []).length >= 2) items.push({ name: name.slice(0, 60), price });
    }
    return { title: '', category: '', items, total };
  }

  const api = { shares, balances, settle, pair, involved, sig, readBill };
  if (typeof module !== 'undefined') module.exports = api; else root.Settle = api;
})(this);
