// X and O marks and win lines, drawn as SVG. Used by the game board (app.js) and the
// little demo board on the home screen (hero.js).

const SVG_NS = 'http://www.w3.org/2000/svg';

export function svgEl(tag, attrs) {
  const el = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
  return el;
}

// An X (two rounded strokes) or an O (a ring). pathLength="1" lets the CSS "draw" each stroke in.
export function markSvg(role, label = true) {
  const svg = svgEl('svg', { viewBox: '0 0 100 100', class: `mark-svg mark-svg-${role}` });
  if (label) { svg.setAttribute('role', 'img'); svg.setAttribute('aria-label', role); }
  else svg.setAttribute('aria-hidden', 'true');
  if (role === 'X') {
    svg.append(
      svgEl('line', { x1: 26, y1: 26, x2: 74, y2: 74, pathLength: 1, class: 'stroke s1' }),
      svgEl('line', { x1: 74, y1: 26, x2: 26, y2: 74, pathLength: 1, class: 'stroke s2' }),
    );
  } else {
    // Starts at the top and goes clockwise.
    svg.append(svgEl('circle', { cx: 50, cy: 50, r: 25, pathLength: 1, class: 'stroke s1', transform: 'rotate(-90 50 50)' }));
  }
  return svg;
}

// A line through three cells of a 3 × 3 grid (cells 0-8), in a 0-100 box, run a little past the
// end cells. Used for a won small board and for the winning line on the big board.
export function strikeSvg(line, role, className) {
  const centre = (i) => [100 / 6 + (i % 3) * 100 / 3, 100 / 6 + Math.floor(i / 3) * 100 / 3];
  const [x1, y1] = centre(line[0]);
  const [x2, y2] = centre(line[2]);
  const dx = (x2 - x1) * 0.12, dy = (y2 - y1) * 0.12;
  const svg = svgEl('svg', { viewBox: '0 0 100 100', class: `strike ${className} strike-${role}`, 'aria-hidden': 'true' });
  const ends = { x1: x1 - dx, y1: y1 - dy, x2: x2 + dx, y2: y2 + dy, pathLength: 1 };
  // An outline in the board's colour under the line keeps the marks it crosses readable.
  svg.append(svgEl('line', { ...ends, class: 'stroke halo' }), svgEl('line', { ...ends, class: 'stroke' }));
  return svg;
}
