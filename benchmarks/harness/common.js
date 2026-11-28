// Shared chart helpers. Every number drawn or written comes from DATA (built from audit reports).
const NS = 'http://www.w3.org/2000/svg';
const el = (tag, attrs = {}, parent) => { const n = document.createElementNS(NS, tag); for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, v); if (parent) parent.appendChild(n); return n; };
const pct = (x, d = 1) => (x == null ? 'no result' : `${(x * 100).toFixed(d)}%`);
const fsSaid = (v) => ({ winning: 'winner', losing: 'loser', inconclusive: 'inconclusive', 'collecting data': 'no result (too little data)' })[v] ?? v ?? '–';
const SCEN = [
  { k: 'A', name: 'A · no real difference', sub: 'correct setup, 10% vs 10%' },
  { k: 'B', name: 'B · real winner', sub: 'correct setup, 10% vs 18%' },
  { k: 'C1', name: 'C1 · wrong-event bug', sub: '10% vs 10%' },
  { k: 'C2', name: 'C2 · fallback bug', sub: '10% vs 10%' },
];
const STATE = {
  clean: { label: 'Certifiable', color: 'var(--v-cert)', shape: 'circle' },
  warned: { label: 'Certifiable, needs sign-off on a warning', color: 'var(--v-cert)', shape: 'triangle', hatch: true },
  no_winner: { label: 'No winner', color: 'var(--v-none)', shape: 'ring' },
  blocked: { label: "Don't ship", color: 'var(--v-block)', shape: 'square' },
};
const STATE_ORDER = ['clean', 'warned', 'no_winner', 'blocked'];
const stateOf = (v) => (v.decision === 'certifiable' ? (v.warnings.length ? 'warned' : 'clean') : v.decision);
const fill = (id) => document.getElementById(id);
const setText = (id, text) => { const n = fill(id); if (n) n.textContent = text; };

function hatchDefs(svg) {
  const defs = el('defs', {}, svg);
  const p = el('pattern', { id: 'hatch', width: 6, height: 6, patternUnits: 'userSpaceOnUse', patternTransform: 'rotate(45)' }, defs);
  el('rect', { width: 6, height: 6, fill: 'var(--surface)' }, p);
  el('rect', { width: 3, height: 6, fill: 'var(--v-cert)' }, p);
}
function marker(parent, shape, x, y, color, r = 5) {
  if (shape === 'circle') return el('circle', { cx: x, cy: y, r, fill: color, stroke: 'var(--surface)', 'stroke-width': 2 }, parent);
  if (shape === 'square') return el('rect', { x: x - r, y: y - r, width: 2 * r, height: 2 * r, rx: 1.5, fill: color, stroke: 'var(--surface)', 'stroke-width': 2 }, parent);
  if (shape === 'triangle') return el('path', { d: `M${x},${y - r - 1.5} L${x + r + 1},${y + r} L${x - r - 1},${y + r} Z`, fill: color, stroke: 'var(--surface)', 'stroke-width': 2, 'stroke-linejoin': 'round' }, parent);
  return el('circle', { cx: x, cy: y, r: r - 0.5, fill: 'var(--surface)', stroke: color, 'stroke-width': 2.5 }, parent);
}
function legend(host, items) {
  const box = document.createElement('div'); box.className = 'legend';
  for (const it of items) {
    const s = document.createElement('span');
    const svg = el('svg', { viewBox: '-7 -6 14 12', 'aria-hidden': 'true' });
    if (it.swatch) {
      if (it.hatch) hatchDefs(svg);
      el('rect', { x: -6, y: -5, width: 12, height: 10, rx: 2, fill: it.hatch ? 'url(#hatch)' : it.color, stroke: it.hatch ? it.color : 'none' }, svg);
    } else if (it.shape) marker(svg, it.shape, 0, 0, it.color, 4.5);
    else el('line', { x1: -7, x2: 7, y1: 0, y2: 0, stroke: it.color, 'stroke-width': 2, 'stroke-dasharray': it.dash || '' }, svg);
    s.appendChild(svg); s.append(it.label); box.appendChild(s);
  }
  host.appendChild(box);
}
function tooltip(host) {
  const t = document.createElement('div'); t.className = 'tip'; t.hidden = true; host.appendChild(t);
  return {
    show(html, ev, svg) {
      t.innerHTML = html; t.hidden = false;
      const hb = host.getBoundingClientRect();
      let x, y;
      if (ev && ev.clientX != null) { x = ev.clientX - hb.left; y = ev.clientY - hb.top; }
      else { const p = svg.createSVGPoint(); p.x = ev.x; p.y = ev.y; const s = p.matrixTransform(svg.getScreenCTM()); x = s.x - hb.left; y = s.y - hb.top; }
      x += host.scrollLeft;
      const w = t.offsetWidth, h = t.offsetHeight;
      let left = x + 14; if (left + w > host.scrollLeft + hb.width - 4) left = x - w - 14; if (left < host.scrollLeft + 4) left = host.scrollLeft + 4;
      let top = y - h - 10; if (top < 4) top = y + 14;
      t.style.left = left + 'px'; t.style.top = top + 'px';
    },
    hide() { t.hidden = true; },
  };
}
function bindHover(node, tip, svg, html, pt) {
  node.setAttribute('tabindex', '0');
  node.classList.add('hit');
  node.addEventListener('pointerenter', (e) => tip.show(html, e, svg));
  node.addEventListener('pointermove', (e) => tip.show(html, e, svg));
  node.addEventListener('pointerleave', () => tip.hide());
  node.addEventListener('focus', () => tip.show(html, pt, svg));
  node.addEventListener('blur', () => tip.hide());
}
function svgIn(host, w, h, label) {
  return el('svg', { viewBox: `0 0 ${w} ${h}`, role: 'img', 'aria-label': label }, host);
}

/* Stacked verdict bars for one version of one data set. */
function verdictBars(hostId, rows, version) {
  const host = fill(hostId);
  legend(host, STATE_ORDER.map((k) => ({ label: STATE[k].label, color: STATE[k].color, swatch: true, hatch: STATE[k].hatch })));
  const W = 720, rowH = 46, top = 8, labelW = 190, right = 64, H = top + SCEN.length * rowH + 22;
  const svg = svgIn(host, W, H, 'Stacked bars of verdict counts for each scenario');
  hatchDefs(svg);
  const tip = tooltip(host);
  const maxN = Math.max(...SCEN.map((s) => rows.filter((r) => r.tag === s.k).length));
  const plotW = W - labelW - right, sx = (n) => (n / maxN) * plotW;
  const ticks = [0, 4, 8, 12, 16].filter((t) => t <= maxN);
  for (const t of ticks) {
    el('line', { x1: labelW + sx(t), x2: labelW + sx(t), y1: top, y2: H - 20, stroke: 'var(--grid)' }, svg);
    el('text', { x: labelW + sx(t), y: H - 6, 'text-anchor': 'middle', class: 'axis' }, svg).textContent = t;
  }
  SCEN.forEach((s, i) => {
    const rs = rows.filter((r) => r.tag === s.k), y = top + i * rowH + 8, bh = 22;
    el('text', { x: 0, y: y + 10, class: 'cat' }, svg).textContent = s.name;
    el('text', { x: 0, y: y + 25, class: 'cat-sub' }, svg).textContent = s.sub;
    let x = labelW;
    for (const k of STATE_ORDER) {
      const n = rs.filter((r) => stateOf(r[version]) === k).length; if (!n) continue;
      const w = sx(n);
      const rect = el('rect', { x: x + 1, y, width: Math.max(w - 2, 1), height: bh, rx: 3, fill: STATE[k].hatch ? 'url(#hatch)' : STATE[k].color, stroke: STATE[k].hatch ? STATE[k].color : 'none', 'stroke-width': 1.5 }, svg);
      if (w > 26) {
        const bg = STATE[k].hatch ? el('rect', { x: x + w / 2 - 9, y: y + 4, width: 18, height: 14, rx: 3, fill: 'var(--surface)' }, svg) : null;
        if (bg) bg.style.pointerEvents = 'none';
        const lt = el('text', { x: x + w / 2, y: y + 15.5, 'text-anchor': 'middle', class: 'seglabel', fill: STATE[k].hatch ? 'var(--fg)' : 'var(--surface)' }, svg);
        lt.textContent = n; lt.style.pointerEvents = 'none';
      }
      const ids = rs.filter((r) => stateOf(r[version]) === k).map((r) => r.id).join(', ');
      bindHover(rect, tip, svg, `<b>${s.name}</b><br>${STATE[k].label}: ${n} of ${rs.length} runs<br>exp ${ids}`, { x: x + w / 2, y });
      x += w;
    }
    el('text', { x: x + 8, y: y + 15.5, class: 'axis' }, svg).textContent = `${rs.length} runs`;
  });
}

function runTable(tableId, rows, cols) {
  const t = fill(tableId);
  const thead = document.createElement('thead'); const hr = document.createElement('tr');
  for (const c of cols) { const th = document.createElement('th'); th.textContent = c[0]; if (c[2]) th.className = 'num'; hr.appendChild(th); }
  thead.appendChild(hr); t.appendChild(thead);
  const tb = document.createElement('tbody');
  for (const r of rows) {
    const tr = document.createElement('tr');
    for (const c of cols) { const td = document.createElement('td'); td.textContent = c[1](r); if (c[2]) td.className = 'num'; tr.appendChild(td); }
    tb.appendChild(tr);
  }
  t.appendChild(tb);
}
