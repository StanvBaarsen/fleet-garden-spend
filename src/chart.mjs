// Charts for the AI spend bot, drawn as SVG in Fleet Garden's look (warm paper, DM Sans,
// thin rules, the vendor colours from the Spend page) and turned into a PNG by src/render.mjs.
// The model only supplies the numbers and words (see CHART_TOOL); every visual choice is here,
// so charts look the same however they are asked for.

const W = 800;
const PAPER = '#f5f3ed', INK = '#343b34', MUTED = '#7c8274', RULE = '#d9dcd2', FAINT = '#e6e8df';
const FONT = 'DM Sans 9pt';
// Same as Fleet Garden's src/vendors.ts and the Spend page's model palette.
const VENDOR = { openrouter: '#6366F1', openai: '#10A37F', anthropic: '#D97757', cursor: '#1F1F1F' };
const PALETTE = ['#789736', '#4d7a8c', '#b5893e', '#8a6db0', '#a8574a', '#5e8f7e', '#c5c8be'];

export const CHART_TYPES = ['line', 'bar', 'stacked_bar', 'hbar'];

const esc = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
// Rough DM Sans advance widths, enough to wrap titles and keep labels apart.
const textWidth = (s, size, bold = false) => [...String(s)].reduce((a, ch) => a + (/[il.,:;'|!]/.test(ch) ? 0.28 : /[mwMW@]/.test(ch) ? 0.85 : /[A-Z$0-9]/.test(ch) ? 0.62 : ch === ' ' ? 0.27 : 0.52), 0) * size * (bold ? 1.04 : 1);

function money(v, unit, short = true) {
  if (unit === 'percent') return `${Math.round(v * 10) / 10}%`;
  const sign = v < 0 ? '-' : '', a = Math.abs(v), pre = unit === 'usd' ? '$' : '';
  if (short && a >= 1e6) return `${sign}${pre}${(a / 1e6).toFixed(a >= 1e7 ? 0 : 1).replace(/\.0$/, '')}M`;
  if (short && a >= 1e4) return `${sign}${pre}${Math.round(a / 1e3)}k`;
  if (short && a >= 1e3) return `${sign}${pre}${(a / 1e3).toFixed(1).replace(/\.0$/, '')}k`;
  return `${sign}${pre}${Math.round(a).toLocaleString('en-US')}`;
}

// A "nice" axis: about 4 to 6 steps of 1, 2, 2.5 or 5 times a power of ten.
function niceAxis(max) {
  if (!(max > 0)) return { top: 1, step: 0.25 };
  const raw = max / 4, pow = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map(m => m * pow).find(s => s >= raw);
  return { top: Math.ceil(max / step - 1e-9) * step, step };
}

function wrap(text, size, width, bold) {
  const words = String(text).split(/\s+/), lines = [''];
  for (const w of words) {
    const next = lines.at(-1) ? `${lines.at(-1)} ${w}` : w;
    if (textWidth(next, size, bold) > width && lines.at(-1)) lines.push(w); else lines[lines.length - 1] = next;
  }
  return lines.slice(0, 2);
}

function colorFor(name, i) {
  const key = String(name).toLowerCase().replace(/[^a-z]/g, '');
  return VENDOR[key] ?? (/^other/i.test(name) ? '#c5c8be' : PALETTE[i % (PALETTE.length - 1)]);
}

// Checks what the model sent; throws a message it can act on.
export function validateChart(spec) {
  const fail = m => { throw new Error(`Chart not drawn: ${m}`); };
  if (!CHART_TYPES.includes(spec?.type)) fail(`type must be one of ${CHART_TYPES.join(', ')}`);
  if (typeof spec.title !== 'string' || !spec.title.trim()) fail('a title is required');
  if (!Array.isArray(spec.labels) || !spec.labels.length || spec.labels.length > 120) fail('labels must have 1 to 120 entries');
  if (!Array.isArray(spec.series) || !spec.series.length || spec.series.length > 8) fail('series must have 1 to 8 entries');
  for (const s of spec.series) {
    if (!Array.isArray(s.values) || s.values.length !== spec.labels.length) fail(`series "${s.name}" needs one value per label (${spec.labels.length})`);
    if (s.values.some(v => v != null && !Number.isFinite(v))) fail(`series "${s.name}" has a value that is not a number`);
  }
  if (spec.projected != null) {
    if (!Array.isArray(spec.projected) || spec.projected.length !== spec.labels.length) fail(`projected needs one entry per label (${spec.labels.length}), null where there is no projection`);
    if (spec.projected.some(v => v != null && !(Number.isFinite(v) && v >= 0))) fail('projected values must be numbers of 0 or more');
    if (spec.type === 'hbar' || (spec.type === 'line' && spec.series.length !== 1)) fail('projected works for bar, stacked_bar and single-series line charts');
  }
  if (spec.type === 'hbar' && spec.series.length !== 1) fail('hbar takes exactly one series');
  if (spec.type === 'stacked_bar' && spec.series.some(s => s.values.some(v => v < 0))) fail('stacked bars cannot have negative values');
}

export function chartSvg(spec) {
  validateChart(spec);
  // Rankings get taller with more rows; everything else is 800 by 460.
  const H = spec.type === 'hbar' ? Math.max(300, Math.min(16, spec.labels.length) * 38 + 150) : 460;
  const unit = spec.unit ?? 'usd';
  const series = spec.series.map((s, i) => ({ ...s, color: colorFor(s.name, i) }));
  // Projections: the realised part stays solid, the rest up to the projected total is a dotted,
  // hatched box (bars) or a dashed line to a hollow point (lines).
  const proj = spec.labels.map((_, i) => spec.projected?.[i] ?? null);
  const hasProj = proj.some(v => v != null);
  const defs = hasProj ? `<defs><pattern id="hatch" width="7" height="7" patternUnits="userSpaceOnUse" patternTransform="rotate(45)"><line x1="0" y1="0" x2="0" y2="7" stroke="#c3c7b9" stroke-width="2"/></pattern></defs>` : '';
  const out = [];
  const text = (x, y, s, { size = 13, fill = MUTED, anchor = 'start', bold = false } = {}) =>
    out.push(`<text x="${x.toFixed(1)}" y="${y.toFixed(1)}" font-family="${FONT}" font-size="${size}" font-weight="${bold ? 600 : 400}" fill="${fill}" text-anchor="${anchor}">${esc(s)}</text>`);

  // Title (the finding), wrapped to two lines at most.
  const titleLines = wrap(spec.title, 22, W - 64, true);
  titleLines.forEach((l, i) => text(32, 46 + i * 28, l, { size: 22, fill: INK, bold: true }));
  let top = 46 + (titleLines.length - 1) * 28 + 22;

  // Stacked bars get a one-row legend under the title; lines are labelled at their ends instead.
  const showLegend = (series.length > 1 && spec.type === 'stacked_bar') || hasProj;
  if (showLegend) {
    let x = 32; top += 8;
    for (const s of series.length > 1 && spec.type === 'stacked_bar' ? series : []) {
      out.push(`<rect x="${x}" y="${top - 9}" width="10" height="10" rx="2" fill="${s.color}"/>`);
      text(x + 16, top, s.name, { size: 13, fill: INK });
      x += 16 + textWidth(s.name, 13) + 22;
    }
    if (hasProj) {
      if (spec.type === 'line') out.push(`<line x1="${x}" x2="${x + 18}" y1="${top - 4}" y2="${top - 4}" stroke="${MUTED}" stroke-width="2.2" stroke-dasharray="4 3"/>`);
      else out.push(`<rect x="${x + 0.6}" y="${top - 9.4}" width="10" height="10" fill="url(#hatch)" stroke="${MUTED}" stroke-width="1.2" stroke-dasharray="2.5 2"/>`);
      text(x + (spec.type === 'line' ? 24 : 16), top, 'Projected', { size: 13, fill: INK });
    }
    top += 6;
  }
  const footer = spec.note ? H - 18 : H;
  if (spec.note) text(32, H - 16, spec.note, { size: 11.5 });

  if (spec.type === 'hbar') drawHbar(); else drawColumns();

  function drawHbar() {
    const s = series[0];
    const rows = spec.labels.map((l, i) => ({ l: String(l), v: s.values[i] ?? 0 })).slice(0, 16);
    const labelW = Math.min(260, Math.max(...rows.map(r => textWidth(r.l, 13.5))) + 12);
    const x0 = 32 + labelW, x1 = W - 32 - 70, y0 = top + 22;
    const rowH = 38, barH = 22;
    const max = Math.max(...rows.map(r => r.v), 0) || 1;
    rows.forEach((r, i) => {
      const y = y0 + i * rowH, w = Math.max(0, (r.v / max) * (x1 - x0));
      const name = textWidth(r.l, 13.5) > labelW - 12 ? r.l.slice(0, Math.floor((labelW - 12) / 7.2)) + '…' : r.l;
      text(x0 - 12, y + barH / 2 + 4.5, name, { size: 13.5, fill: INK, anchor: 'end' });
      out.push(`<rect x="${x0}" y="${y.toFixed(1)}" width="${w.toFixed(1)}" height="${barH.toFixed(1)}" rx="2" fill="${VENDOR[r.l.toLowerCase().replace(/[^a-z]/g, '')] ?? s.color}"/>`);
      text(x0 + w + 8, y + barH / 2 + 4.5, money(r.v, unit, false), { size: 13, fill: INK });
    });
  }

  function drawColumns() {
    const n = spec.labels.length;
    const stacked = spec.type === 'stacked_bar';
    const totals = spec.labels.map((_, i) => stacked ? series.reduce((a, s) => a + (s.values[i] ?? 0), 0) : Math.max(...series.map(s => s.values[i] ?? -Infinity)));
    const lows = spec.labels.map((_, i) => Math.min(0, ...series.map(s => s.values[i] ?? 0)));
    const { top: yMax, step } = niceAxis(Math.max(...totals, ...proj.filter(v => v != null)));
    const yMin = Math.min(...lows) < 0 ? -niceAxis(-Math.min(...lows)).top : 0;
    // Direct labels at the right end of lines replace a legend.
    const endLabels = spec.type === 'line' && series.length > 1;
    const labelRoom = endLabels ? Math.min(170, Math.max(...series.map(s => textWidth(`${s.name} ${money(s.values.at(-1) ?? 0, unit)}`, 12.5, true) * 1.06)) + 24) : 0;
    const axisW = Math.max(...[yMax, yMin].map(v => textWidth(money(v, unit), 12))) + 10;
    const x0 = 32 + axisW, x1 = W - 32 - labelRoom, y0 = top + 26, y1 = footer - 38;
    const Y = v => y1 - ((v - yMin) / (yMax - yMin)) * (y1 - y0);
    const band = (x1 - x0) / n;
    const X = i => spec.type === 'line' ? x0 + (n === 1 ? (x1 - x0) / 2 : (i / (n - 1)) * (x1 - x0)) : x0 + band * (i + 0.5);

    for (let v = yMin; v <= yMax + step / 2; v += step) {
      out.push(`<line x1="${x0}" x2="${x1}" y1="${Y(v).toFixed(1)}" y2="${Y(v).toFixed(1)}" stroke="${v === 0 ? '#b9bdb0' : FAINT}" stroke-width="1"/>`);
      text(x0 - 10, Y(v) + 4, money(v, unit), { size: 12, anchor: 'end' });
    }
    // X labels, thinned so they never collide.
    const widest = Math.max(...spec.labels.map(l => textWidth(l, 12)));
    const every = Math.max(1, Math.ceil((widest + 14) / ((x1 - x0) / Math.max(1, n - (spec.type === 'line' ? 1 : 0)))));
    spec.labels.forEach((l, i) => {
      if ((n - 1 - i) % every) return;
      text(X(i), y1 + 20, l, { size: 12, anchor: spec.type === 'line' && n > 1 ? (i === 0 ? 'start' : i === n - 1 ? 'end' : 'middle') : 'middle' });
    });

    if (spec.type === 'line') {
      const ends = [];
      series.forEach(s => {
        const pts = s.values.map((v, i) => v == null ? null : `${X(i).toFixed(1)},${Y(v).toFixed(1)}`);
        const runs = []; let cur = [];
        pts.forEach(p => { if (p) cur.push(p); else if (cur.length) { runs.push(cur); cur = []; } }); if (cur.length) runs.push(cur);
        // A projected point: dashed from the previous realised point to a hollow circle.
        proj.forEach((p, i) => {
          const from = i > 0 ? s.values[i - 1] : null;
          if (p == null || from == null) return;
          out.push(`<line x1="${X(i - 1).toFixed(1)}" y1="${Y(from).toFixed(1)}" x2="${X(i).toFixed(1)}" y2="${Y(p).toFixed(1)}" stroke="${s.color}" stroke-width="2.2" stroke-dasharray="5 4" stroke-linecap="round"/><circle cx="${X(i).toFixed(1)}" cy="${Y(p).toFixed(1)}" r="4" fill="${PAPER}" stroke="${s.color}" stroke-width="2"/>`);
          text(X(i), Y(p) - 10, `~${money(p, unit)}`, { size: 12, fill: MUTED, anchor: i === n - 1 ? 'end' : 'middle' });
        });
        for (const r of runs) out.push(r.length === 1 ? `<circle cx="${r[0].split(',')[0]}" cy="${r[0].split(',')[1]}" r="3" fill="${s.color}"/>` : `<polyline points="${r.join(' ')}" fill="none" stroke="${s.color}" stroke-width="2.4" stroke-linejoin="round" stroke-linecap="round"/>`);
        const li = s.values.findLastIndex(v => v != null);
        if (li >= 0) { out.push(`<circle cx="${X(li).toFixed(1)}" cy="${Y(s.values[li]).toFixed(1)}" r="3.5" fill="${s.color}"/>`); ends.push({ s, y: Y(s.values[li]), v: s.values[li] }); }
      });
      if (endLabels) {
        ends.sort((a, b) => a.y - b.y);
        for (let i = 1; i < ends.length; i++) ends[i].y = Math.max(ends[i].y, ends[i - 1].y + 16);
        const over = ends.at(-1).y - (y1 + 4); if (over > 0) ends.forEach(e => { e.y -= over; });
        for (const e of ends) {
          text(x1 + 10, e.y + 4.5, e.s.name, { size: 12.5, fill: e.s.color === '#1F1F1F' ? INK : e.s.color, bold: true });
          text(x1 + 17 + textWidth(e.s.name, 12.5, true) * 1.06, e.y + 4.5, money(e.v, unit), { size: 12.5 });
        }
      } else if (ends.length) {
        const e = ends[0]; text(X(spec.labels.length - 1), e.y - 10, money(e.v, unit, false), { size: 12.5, fill: INK, anchor: 'end', bold: true });
      }
    } else {
      const groups = stacked ? 1 : series.length;
      const bw = Math.min(46, band * (groups > 1 ? 0.8 : 0.66)) / groups;
      spec.labels.forEach((_, i) => {
        let base = 0;
        series.forEach((s, k) => {
          const v = s.values[i] ?? 0;
          const x = X(i) - (bw * groups) / 2 + (stacked ? 0 : k * bw);
          const [a, b] = stacked ? [base, base + v] : [0, v];
          const yt = Y(Math.max(a, b)), yb = Y(Math.min(a, b));
          if (yb - yt > 0.4) out.push(`<rect x="${x.toFixed(1)}" y="${yt.toFixed(1)}" width="${(bw - (groups > 1 ? 2 : 0)).toFixed(1)}" height="${(yb - yt).toFixed(1)}" fill="${s.color}"${stacked ? '' : ' rx="2"'}/>`);
          if (stacked) base += v;
        });
        // Totals on top when they fit.
        const p = proj[i], w = bw * groups, left = X(i) - w / 2;
        if (p != null && p > totals[i] && groups === 1) {
          const yt = Y(p), yb = Y(totals[i]);
          out.push(`<rect x="${(left + 0.6).toFixed(1)}" y="${yt.toFixed(1)}" width="${(w - 1.2).toFixed(1)}" height="${(yb - yt).toFixed(1)}" fill="url(#hatch)" stroke="${MUTED}" stroke-width="1.2" stroke-dasharray="4 3"/>`);
          if (n <= 14) {
            text(X(i), yt - 7, `~${money(p, unit)}`, { size: 12, fill: MUTED, anchor: 'middle' });
            // The realised total sits just above the solid part when the dotted box has room.
            if (yb - yt > 24) { out.push(`<rect x="${(X(i) - textWidth(money(totals[i], unit), 12) / 2 - 4).toFixed(1)}" y="${(yb - 21).toFixed(1)}" width="${(textWidth(money(totals[i], unit), 12) + 8).toFixed(1)}" height="16" fill="${PAPER}"/>`); text(X(i), yb - 8, money(totals[i], unit), { size: 12, fill: INK, anchor: 'middle' }); }
          }
        } else if (n <= 14 && groups === 1) text(X(i), Y(totals[i]) - 7, money(totals[i], unit), { size: 12, fill: INK, anchor: 'middle' });
      });
      if (!stacked && series.length > 1) {
        let x = 32; const y = top + 14;
        for (const s of series) { out.push(`<rect x="${x}" y="${y - 9}" width="10" height="10" rx="2" fill="${s.color}"/>`); text(x + 16, y, s.name, { size: 13, fill: INK }); x += 16 + textWidth(s.name, 13) + 22; }
      }
    }
  }

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">${defs}<rect width="${W}" height="${H}" fill="${PAPER}"/>${out.join('')}</svg>`;
}

// What the model sees. It supplies data and words; the look is fixed.
export const CHART_TOOL = {
  type: 'function',
  name: 'make_chart',
  description: 'Draw a chart and post it as an image in the reply. Use it when a picture answers the question better than a few numbers: trends over time, comparisons across more than three items, a breakdown. Take every number straight from the data; never estimate.',
  strict: true,
  parameters: {
    type: 'object',
    properties: {
      type: { type: 'string', enum: CHART_TYPES, description: 'line: change over days or weeks (one or more series). bar: one value per period or category, in order. stacked_bar: a total per period split into parts (vendors, models). hbar: ranking of named items, largest first (models, API keys, vendors).' },
      title: { type: 'string', description: 'States the finding in plain words, under 70 characters, e.g. "OpenRouter usage doubled in November". No date ranges or units here unless they are the point.' },
      labels: { type: 'array', items: { type: 'string' }, description: 'X axis labels (or item names for hbar), short: "3 Nov", "Mon 1", "Nov", "gpt-6.1-sol".' },
      series: { type: 'array', items: { type: 'object', properties: { name: { type: 'string' }, values: { type: 'array', items: { type: ['number', 'null'] } } }, required: ['name', 'values'], additionalProperties: false }, description: 'One entry per line or bar segment, one value per label (null where there is no data). Use the vendor names OpenRouter, OpenAI, Anthropic, Cursor so they get their usual colours.' },
      unit: { type: 'string', enum: ['usd', 'number', 'percent'] },
      projected: { type: ['array', 'null'], items: { type: ['number', 'null'] }, description: 'For a partial period, the projected full-period total; one entry per label, null where there is no projection. series keeps only what was actually realised; the chart draws the realised part solid and the gap up to the projection dotted. Bar, stacked_bar (the projected total of all series) and single-series line only. Null when nothing is projected.' },
      note: { type: ['string', 'null'], description: 'Small print at the bottom: the source and period, e.g. "Revolut card charges in USD, 3 Nov to 2 Dec". Null if not needed.' },
    },
    required: ['type', 'title', 'labels', 'series', 'unit', 'projected', 'note'],
    additionalProperties: false,
  },
};
