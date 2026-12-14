// A small set of strokes on a 20-unit grid; no external icon font.
const strokes = Object.freeze({
  home:'M2 9L10 3L18 9M5 9V17H15V9M9 17V12H11V17',
  all:'M3 4H17V16H3ZM3 10H17M10 4V16',
  inbox:'M3 13H7L8 15H12L13 13H17V17H3ZM10 3V10M7 7L10 10L13 7',
  resource:'M4 3H13L16 6V17H4ZM12 3V7H16M7 10H13M7 13H10',
  note:'M4 4H16V16H4ZM7 7H13M7 10H13M7 13H9',
  knowledge:'M2 5Q6 3 10 6Q14 3 18 5V16Q14 14 10 17Q6 14 2 16ZM10 6V17',
  project:'M2 5H8L10 7H18V16H2ZM2 10H18',
  output:'M3 10V17H17V10M10 13V3L6 7M10 3L14 7',
  review:'M16 9V17H3V4H11M7 10L10 13L17 4',
  trash:'M3 5H17M7 3H13M5 5L6 17H14L15 5M9 9V14M11 9V14',
  add:'M10 3V17M3 10H17',import:'M10 2V12M6 8L10 12L14 8M3 14V17H17V14',
  export:'M10 14V3M6 7L10 3L14 7M3 14V17H17V14',
  ask:'M3 4H17V14H9L5 17V14H3ZM7 9H7.2M10 9H10.2M13 9H13.2',
  settings:'M3 5H17M3 10H17M3 15H17M7 3V7M13 8V12M8 13V17',
  idea:'M7 14C7 11 4 11 4 8A6 6 0 1 1 16 8C16 11 13 11 13 14ZM8 17H12',
  ai:'M10 2Q11 9 18 10Q11 11 10 18Q9 11 2 10Q9 9 10 2Z',
  topic:'M3 7H17M3 13H17M8 3L6 17M14 3L12 17',
  outbox:'M3 12V17H17V12M10 12V3M6 7L10 3L14 7',
  vault:'M4 8H16V17H4ZM7 8V6A3 3 0 0 1 13 6V8M10 12V14',
  layers:'M2 7L10 3L18 7L10 11ZM3 11L10 15L17 11M3 14L10 18L17 14',
  sun:'M6 10A4 4 0 1 0 14 10A4 4 0 1 0 6 10M10 2V4M10 16V18M2 10H4M16 10H18M4 4L5 5M15 15L16 16M4 16L5 15M15 5L16 4',
  moon:'M14 4A7 7 0 1 0 17 13Q7 15 14 4Z',
  filter:'M2 4H18L12 11V16L8 18V11Z',
  search:'M3 8A5 5 0 1 0 13 8A5 5 0 1 0 3 8M12 12L17 17',
  check:'M3 10L8 15L17 5',
  clock:'M3 10A7 7 0 1 0 17 10A7 7 0 1 0 3 10M10 6V10L13 12',
  shield:'M10 2L17 5Q17 14 10 18Q3 14 3 5ZM7 10L9 12L13 7',
  branch:'M6 3V17M6 12L14 7V3M6 12L14 16',
  external:'M12 3H17V8M17 3L9 11M7 5H3V17H15V13',
  chevron:'M7 4L13 10L7 16',menu:'M3 5H17M3 10H17M3 15H17'
});
export function icon(name) {
  const node=type=>document.createElementNS('http://www.w3.org/2000/svg',type);
  const frame=node('svg'), ink=node('path');
  frame.classList.add('ui-icon');
  frame.setAttribute('viewBox','0 0 20 20');
  frame.setAttribute('aria-hidden','true');
  ink.setAttribute('fill','none');
  ink.setAttribute('stroke','currentColor');
  ink.setAttribute('stroke-width','1.35');
  ink.setAttribute('stroke-linejoin','round');
  ink.setAttribute('stroke-linecap','round');
  ink.setAttribute('d',Object.hasOwn(strokes,name)?strokes[name]:strokes.resource);
  frame.appendChild(ink);
  return frame;
}

