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
        // it.for: people the adder already assigned the line to (voice assistant); ticks add to them.
        const takers = [...new Set([...(it.for || []), ...Object.keys(claims || {}).filter(n => (claims[n] || []).includes(it.id))])];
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

  // ---- voice assistant: a spoken or typed sentence in Hindi, Hinglish or English -> one entry ----
  // No AI service: Devanagari is romanised, words are compared loosely ("baaki", "बाकी", "baki" all
  // become "baki"), and amounts, names and a few key words decide what kind of entry it is.
  const DV = { 'अ': 'a', 'आ': 'aa', 'इ': 'i', 'ई': 'ee', 'उ': 'u', 'ऊ': 'oo', 'ऋ': 'ri', 'ए': 'e', 'ऐ': 'ai', 'ओ': 'o', 'औ': 'au', 'ऑ': 'o', 'ऍ': 'e' };
  const DM = { 'ा': 'aa', 'ि': 'i', 'ी': 'ee', 'ु': 'u', 'ू': 'oo', 'ृ': 'ri', 'े': 'e', 'ै': 'ai', 'ो': 'o', 'ौ': 'au', 'ॉ': 'o', 'ॅ': 'e' };
  const DC = { 'क': 'k', 'ख': 'kh', 'ग': 'g', 'घ': 'gh', 'ङ': 'n', 'च': 'ch', 'छ': 'chh', 'ज': 'j', 'झ': 'jh', 'ञ': 'n', 'ट': 't', 'ठ': 'th', 'ड': 'd', 'ढ': 'dh', 'ण': 'n',
    'त': 't', 'थ': 'th', 'द': 'd', 'ध': 'dh', 'न': 'n', 'प': 'p', 'फ': 'ph', 'ब': 'b', 'भ': 'bh', 'म': 'm', 'य': 'y', 'र': 'r', 'ल': 'l', 'व': 'v', 'श': 'sh', 'ष': 'sh', 'स': 's', 'ह': 'h', 'ळ': 'l' };
  function roman(s) {
    const a = [...String(s).normalize('NFD')];
    let out = '';
    for (let i = 0; i < a.length; i++) {
      const c = a[i];
      if (DC[c]) {
        let j = i + 1;
        while (a[j] === '़') j++; // nukta
        out += DC[c];
        if (a[j] === '्') i = j; // virama: no vowel
        else if (DM[a[j]]) { out += DM[a[j]]; i = j; } else { out += 'a'; i = j - 1; }
      } else if (DV[c]) out += DV[c];
      else if (c === 'ं' || c === 'ँ') out += 'n';
      else if (c === 'ः') out += 'h';
      else if (c >= '०' && c <= '९') out += c.charCodeAt(0) - 0x966;
      else if (c === '।' || c === '॥') out += '.';
      else if (c !== '़') out += c;
    }
    return out;
  }
  const loose = w => {
    w = String(w).toLowerCase().replace(/aa/g, 'a').replace(/ee/g, 'i').replace(/oo/g, 'u').replace(/z/g, 'j').replace(/w/g, 'v').replace(/ph/g, 'f').replace(/q/g, 'k').replace(/(.)\1+/g, '$1');
    return w.length > 3 ? w.replace(/a$/, '') : w;
  };
  const skel = w => loose(w).replace(/(?!^)h/g, '').replace(/(?!^)[aeiouy]/g, '').replace(/(.)\1+/g, '$1');
  const set = (...w) => new Set(w.map(loose));
  const SMALL = { ek: 1, one: 1, do: 2, two: 2, tin: 3, three: 3, char: 4, four: 4, panch: 5, five: 5, che: 6, chah: 6, six: 6, sat: 7, seven: 7, ath: 8, eight: 8, nau: 9, nine: 9, das: 10, ten: 10, dedh: 1.5, derh: 1.5, dhai: 2.5, adhai: 2.5 };
  const MULT = { sau: 100, hundred: 100, hajar: 1000, thousand: 1000, lakh: 100000, lac: 100000, k: 1000 };
  const ME_FROM = set('maine', 'mainne', 'i'), ME_OWN = set('mera', 'mere', 'meri', 'mujhe', 'mujhko', 'mujh', 'my', 'mine', 'myself');
  const SEP = set('aur', 'and', 'tatha', 'phir', 'then', 'plus'), REST = set('baki', 'bakki', 'bach', 'bache', 'bacha', 'rest', 'remaining', 'remainder', 'left');
  const EQUAL = set('barabar', 'equal', 'equally', 'split', 'bant', 'banto', 'divide', 'share'), ALL = set('sab', 'sabhi', 'sabme', 'sabmein', 'sabko', 'sabke', 'sare', 'sari', 'everyone', 'everybody', 'all');
  const WITH = set('sath', 'with', 'milke', 'milkar', 'hum', 'we', 'us', 'together', 'between', 'among');
  const PAY = set('diye', 'diya', 'dia', 'die', 'de', 'bheje', 'bheja', 'bhej', 'paid', 'gave', 'give', 'sent', 'send', 'transfer', 'transferred', 'lautaye', 'lautae', 'vapas', 'returned', 'return', 'chukaye', 'chukaya', 'upi', 'cash');
  const BILL = set('bill', 'total', 'kul', 'hua', 'hue', 'kharcha', 'kharch', 'expense', 'spent', 'cost');
  const OWN = set('ke', 'ka', 'ki', 'for', 'ko'), BEFORE_ME = set('paid', 'to', 'for', 'gave', 'owe', 'owes', 'sent', 'pay', 'with', 'between', 'among', 'including', 'and');
  const KINDS = [
    ['Food & outing', { khana: 'Food', dinner: 'Dinner', lunch: 'Lunch', breakfast: 'Breakfast', nashta: 'Breakfast', food: 'Food', pizza: 'Pizza', biryani: 'Biryani', zomato: 'Zomato', swiggy: 'Swiggy', chai: 'Chai', coffee: 'Coffee', party: 'Party', restaurant: 'Restaurant', dhaba: 'Dhaba', cafe: 'Cafe', momos: 'Momos', movie: 'Movie' }],
    ['Groceries', { grocery: 'Groceries', groceries: 'Groceries', sabji: 'Sabzi', doodh: 'Milk', milk: 'Milk', ration: 'Ration', blinkit: 'Blinkit', zepto: 'Zepto', instamart: 'Instamart', bigbasket: 'BigBasket', kirana: 'Kirana', anda: 'Eggs', eggs: 'Eggs', fruits: 'Fruits', vegetables: 'Vegetables' }],
    ['Rent & bills', { rent: 'Rent', kiraya: 'Rent', bijli: 'Electricity', electricity: 'Electricity', wifi: 'Wi-Fi', internet: 'Internet', gas: 'Gas', cylinder: 'Gas cylinder', maid: 'Maid', bai: 'Maid', cook: 'Cook', water: 'Water', pani: 'Water', recharge: 'Recharge', maintenance: 'Maintenance' }],
    ['Travel', { cab: 'Cab', uber: 'Uber', ola: 'Ola', rapido: 'Rapido', auto: 'Auto', petrol: 'Petrol', diesel: 'Diesel', train: 'Train', flight: 'Flight', bus: 'Bus', metro: 'Metro', trip: 'Trip', travel: 'Travel' }],
    ['Shopping', { shopping: 'Shopping', amazon: 'Amazon', flipkart: 'Flipkart', myntra: 'Myntra', kapde: 'Clothes', clothes: 'Clothes', shoes: 'Shoes' }],
  ].map(([cat, m]) => [cat, Object.fromEntries(Object.entries(m).map(([k, v]) => [loose(k), v]))]);
  const isNum = w => /^\d+(\.\d+)?$/.test(w || '');
  const r2 = v => Math.round(v * 100) / 100;

  // "Hello Hisaab" (or Hi / Hey / हेलो हिसाब) anywhere in a heard sentence; returns what came after it, or null.
  function wake(text) {
    const toks = roman(text).toLowerCase().split(/[^a-z0-9.]+/).filter(Boolean);
    for (let i = 1; i < toks.length; i++)
      if (/^his+a+[bv]/.test(toks[i].replace(/aa/g, 'a')) && /^(hel+o|hal+o|hail+o|hi|hai|hey|ok|okay)$/.test(toks[i - 1])) return toks.slice(i + 1).join(' ');
    return null;
  }

  // people: everyone's name in the group; me: your name. Amounts come back in rupees.
  function readVoice(text, people, me) {
    let t = roman(text).toLowerCase()
      .replace(/(\d),(?=\d)/g, '$1').replace(/₹|\brs\b\.?|\binr\b|\brupees?\b|\brupaye?\b|\brupay\b|\brupe\b/g, ' ')
      .replace(/'s\b/g, '').replace(/(\d)([a-z])/g, '$1 $2').replace(/([a-z])(\d)/g, '$1 $2')
      .replace(/[,;!?]+|\.(?!\d)/g, ' , ');
    const raw = t.split(/[\s\-–—:/()"“”‘’']+/).filter(Boolean);
    // 1. numbers: digits, or words like "do sau", "dhai hazaar", "2 k", "ek hazaar paanch sau"
    const toks = [];
    for (let i = 0; i < raw.length; i++) {
      const w = raw[i], lw = loose(w), next = j => loose(raw[j] || '');
      let total = 0, cur = null;
      if (isNum(w)) cur = parseFloat(w);
      else if (SMALL[lw] != null && MULT[next(i + 1)] && next(i + 1) !== 'k') cur = SMALL[lw];
      else if (MULT[lw] && lw !== 'k') { if (MULT[lw] >= 1000) { total = MULT[lw]; cur = 0; } else cur = MULT[lw]; }
      if (cur == null) { toks.push({ w, l: lw }); continue; }
      for (;;) {
        const m = MULT[next(i + 1)];
        if (m) { i++; if (m >= 1000) { total += (cur || 1) * m; cur = 0; } else cur = (cur || 1) * m; continue; }
        if (cur === 0 && total) {
          if (isNum(raw[i + 1])) { cur = parseFloat(raw[++i]); continue; }
          if (SMALL[next(i + 1)] != null && MULT[next(i + 2)]) { cur = SMALL[next(++i)]; continue; }
        }
        break;
      }
      toks.push({ n: r2(total + cur) });
    }
    // 2. people
    const who = (people || []).map(n => ({ n, words: roman(n).toLowerCase().split(/[^a-z0-9]+/).filter(Boolean) }));
    const match = l => {
      if (l.length < 2) return null;
      for (const p of who) for (const pw of p.words) {
        const lp = loose(pw);
        if (lp === l || (lp.length > 3 && skel(pw) === skel(l) && skel(l).length >= 3)) return p.n;
      }
      return null;
    };
    toks.forEach((k, i) => {
      if (k.n != null) return;
      if (me && ME_FROM.has(k.l)) { k.p = me; k.from = true; }
      else if (me && ME_OWN.has(k.l)) { k.p = me; k.to = /^mujh/.test(k.l); }
      else if (me && k.l === 'me' && BEFORE_ME.has(toks[i - 1]?.l)) { k.p = me; k.to = toks[i - 1]?.l !== 'with'; }
      else k.p = match(k.l);
    });
    // collapse "Akshat Awasthi" into one mention
    for (let i = toks.length - 1; i > 0; i--) if (toks[i].p && toks[i].p === toks[i - 1].p) toks.splice(i, 1);
    toks.forEach((k, i) => {
      if (!k.p) return;
      const nx = toks[i + 1]?.l, pv = toks[i - 1]?.l;
      if (nx === 'ne' || pv === 'by') k.from = true;
      if (nx === 'ko' || pv === 'to') k.to = true;
    });
    const has = s => toks.some(k => k.l && s.has(k.l));
    const nums = toks.filter(k => k.n != null);
    if (!nums.length) return { error: "I didn't catch an amount. Try: 1000 ka bill, 200 Akshat ke, baaki barabar." };
    let title = '', cat = '';
    for (const k of toks) for (const [c, m] of KINDS) if (!title && k.l && m[k.l]) { title = m[k.l]; cat = c; }
    const mentions = toks.filter(k => k.p);
    const payerTok = mentions.find(k => k.from);
    const payer = payerTok?.p || me;
    if (!payer) return { error: 'Choose your name first.' };
    const hasRest = has(REST), hasEqual = has(EQUAL), hasAll = has(ALL), hasWith = has(WITH);

    // Payment: one amount, a "gave / paid / bheje" word, nothing about a bill or splitting.
    if (nums.length === 1 && has(PAY) && !hasRest && !hasEqual && !hasWith && !has(BILL) && !title && mentions.length) {
      let from = mentions.find(k => k.from)?.p, to = mentions.find(k => k.to && k.p !== from)?.p;
      const rest = mentions.map(k => k.p).filter(p => p !== from && p !== to);
      if (!from && !to) { from = rest.shift(); to = rest.shift(); }
      else if (!from) from = rest.shift() || me;
      else if (!to) to = rest.shift() || me;
      if (from && to && from !== to) return { kind: 'payment', from, to, total: nums[0].n };
    }

    const everyone = (people || []).slice();
    const owners = mentions.filter(k => k !== payerTok);
    const ownerTagged = toks.some((k, i) => k.p && k !== payerTok && (OWN.has(toks[i + 1]?.l) || toks[i - 1]?.l === 'for' || ME_OWN.has(k.l)));
    // Equal split: one amount and either a split word, "with", nobody named, or names without "ke/ka/for".
    if (nums.length === 1 && !hasRest && (hasEqual || hasWith || hasAll || !owners.length || !ownerTagged)) {
      let among = [...new Set(owners.map(k => k.p))];
      if (hasAll || !among.length) among = everyone;
      else if (hasWith && !among.includes(payer)) among.push(payer);
      return { kind: 'equal', title, cat, paidBy: payer, total: nums[0].n, among };
    }

    // Bill with parts: walk clauses split at commas and "aur / and"; "baaki / rest" starts the rest.
    const clauses = [];
    let c = { toks: [], rest: false }, inRest = false;
    for (const k of toks) {
      if (k.w === ',' || (k.l && SEP.has(k.l)) || (k.l && /^jis/.test(k.l))) { clauses.push(c); c = { toks: [], rest: inRest }; continue; }
      if (k.l && REST.has(k.l)) { clauses.push(c); inRest = true; c = { toks: [], rest: true }; continue; }
      c.toks.push(k);
    }
    clauses.push(c);
    let total = null, restAmt = null, restAmong = null, pendP = [], pendN = null;
    const parts = [];
    const addPart = (ps, amt) => parts.push({ who: [...new Set(ps)], amt });
    for (const cl of clauses) {
      const ns = cl.toks.filter(k => k.n != null).map(k => k.n);
      const ps = cl.toks.filter(k => k.p && k !== payerTok).map(k => k.p);
      const say = s => cl.toks.some(k => k.l && s.has(k.l));
      if (cl.rest && !ps.length && !pendP.length) {
        if (ns.length) restAmt = ns[0];
        if (say(ALL) || (!restAmong && (ns.length || say(EQUAL)))) restAmong = everyone;
        continue;
      }
      if (cl.rest && !ns.length && ps.length) { restAmong = [...new Set([...(restAmong && restAmong !== everyone ? restAmong : []), ...ps])]; continue; }
      if (!ns.length) { pendP.push(...ps); continue; }
      if (!ps.length) {
        if (pendP.length) { addPart(pendP, ns[0]); pendP = []; ns.shift(); }
        if (ns.length && total == null) total = ns.shift();
        if (ns.length) pendN = ns[0];
        continue;
      }
      const group = [...pendP, ...ps]; pendP = [];
      if (ns.length === 1) addPart(group, ns[0]);
      else if (ns.length === group.length) group.forEach((p, i) => addPart([p], ns[i]));
      else { if (total == null) total = ns.shift(); addPart(group, ns[0]); }
    }
    if (pendP.length && pendN != null) addPart(pendP, pendN);
    if (!parts.length && restAmt == null) return { error: "I couldn't tell whose share is whose. Try: 1000 ka bill, 200 Akshat ke, 200 Aadi ke, baaki barabar." };
    const sum = r2(parts.reduce((s, p) => s + p.amt, 0));
    if (total == null) total = r2(sum + (restAmt || 0));
    if (restAmt != null && !restAmong) restAmong = everyone;
    const left = r2(total - sum);
    if (left < 0) return { error: `The shares add up to ₹${sum}, more than the ₹${total} total.` };
    const lines = parts.map(p => ({ name: p.who.join(' & '), price: p.amt, for: p.who }));
    if (left > 0) lines.push(restAmong ? { name: 'Shared', price: left, for: restAmong } : { name: 'Rest', price: left, for: [] });
    return { kind: 'items', title, cat, paidBy: payer, total, lines };
  }

  const api = { shares, balances, settle, pair, involved, sig, readBill, readVoice, wake, roman };
  if (typeof module !== 'undefined') module.exports = api; else root.Settle = api;
})(this);
