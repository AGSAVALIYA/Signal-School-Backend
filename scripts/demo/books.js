// Drawn pages of made-up books: never pages of a real textbook. Every page has the number that a book prints on it large in the middle, so that anybody
// (and every test) sees which page is open.
const fs = require('fs');
const sharp = require('sharp');

const PAPER = ['#FFF8E7', '#EAF4FF', '#F1FAEE', '#FFF0F0', '#F6F0FF', '#EFFBF9'];
const INK = ['#B23A48', '#1D4ED8', '#2D6A4F', '#C2410C', '#7B2CBF', '#0F766E'];

// Which strokes of a digital clock make a digit. Drawn, because the Docker image has no fonts; there the pages have no words.
const DIGITS = ['abcdef', 'bc', 'abged', 'abgcd', 'fgbc', 'afgcd', 'afgedc', 'abc', 'abcdefg', 'abcdfg'];
const STROKES = { a: 'M0 0H100', b: 'M100 0V100', c: 'M100 100V200', d: 'M0 200H100', e: 'M0 100V200', f: 'M0 0V100', g: 'M0 100H100' };
const digit = (n, x, y, scale, colour) =>
  `<path transform="translate(${x} ${y}) scale(${scale})" d="${[...DIGITS[n]].map((s) => STROKES[s]).join('')}" fill="none" stroke="${colour}"
     stroke-width="26" stroke-linecap="round"/>`;
function number(n, { x, y, height, colour }) {
  const scale = height / 200;
  // A 1 is only a line at the right of its place.
  const all = [...String(n)].map((d) => ({ d: Number(d), from: d === '1' ? 100 : 0, wide: d === '1' ? 0 : 100 }));
  let at = x - (all.reduce((sum, { wide }) => sum + wide + 60, -60) * scale) / 2;
  return all
    .map(({ d, from, wide }) => {
      const drawn = digit(d, at - from * scale, y, scale, colour);
      at += (wide + 60) * scale;
      return drawn;
    })
    .join('');
}

const FONTS = process.platform !== 'linux' || fs.existsSync('/usr/share/fonts');
const words = (text, y, size, colour) =>
  FONTS
    ? `<text x="400" y="${y}" font-size="${size}" text-anchor="middle" fill="${colour}" font-family="Noto Sans, Noto Sans Devanagari, sans-serif">${text}</text>`
    : '';

const SCENES = [
  (c) => `<circle cx="400" cy="200" r="70" fill="${c}"/><path d="M120 330L300 160L430 330ZM360 330L540 190L680 330Z" fill="${c}" opacity=".5"/>`,
  (c) =>
    `<path d="M250 210H550V330H250Z" fill="${c}" opacity=".5"/><path d="M220 210L400 100L580 210Z" fill="${c}"/><path d="M370 250H430V330H370Z" fill="#fff"/>`,
  (c) => `<rect x="385" y="230" width="30" height="100" fill="${c}"/><circle cx="400" cy="180" r="80" fill="${c}" opacity=".6"/>`,
  (c) => `<path d="M250 270H550L500 330H300Z" fill="${c}"/><path d="M400 100V255H520Z" fill="${c}" opacity=".5"/>`,
];

function page(book, n) {
  const printed = n - book.frontPages;
  const colour = INK[(n + book.look) % INK.length];
  const cover = n === 1;
  const line = book.lines[(n - 2 + book.lines.length) % book.lines.length];
  return `<svg xmlns="http://www.w3.org/2000/svg" width="1600" height="2200" viewBox="0 0 800 1100">
    <rect width="800" height="1100" fill="${cover ? colour : PAPER[(n + book.look) % PAPER.length]}"/>
    ${cover ? '<rect x="50" y="50" width="700" height="1000" rx="40" fill="#fff"/>' : ''}
    ${SCENES[(n + book.look) % SCENES.length](colour)}
    ${printed > 0 ? number(printed, { x: 400, y: 460, height: 260, colour }) : ''}
    ${cover ? words(book.title, 850, 56, colour) : line.map((text, i) => words(text, 830 + i * 70, 40, '#333')).join('')}
    ${cover ? '' : number(printed, { x: 400, y: 1015, height: 30, colour: '#666' })}
  </svg>`;
}

// `contents`: the topics are those of the plan in content.js, word for word, so that a topic leads to its page. The second book has
// a cover without a number, like most real ones, so its page 2 is called 1.
const BOOKS = [
  {
    title: 'गोष्टी आणि गाणी',
    levels: [], // every class
    pages: 12,
    frontPages: 0,
    look: 0,
    lines: [
      ['सकाळ झाली, सूर्य उगवला.', 'पक्षी गाऊ लागले.'],
      ['आमचे घर नदीच्या काठी आहे.', 'नदीत छोटी होडी आहे.'],
      ['झाडावर एक पोपट बसला.', 'तो गोड बोलतो.'],
    ],
    contents: [
      { page: 2, title: 'सकाळ', month: 6, topics: ['बडबडगीते'] },
      { page: 4, title: 'पाऊस', month: 7, topics: ['कविता: पाऊस', 'बाराखडी'] },
      { page: 7, title: 'पोपटाची गोष्ट', month: 9, topics: ['गोष्ट वाचणे', 'चित्रवर्णन'] },
      { page: 9, title: 'माझी शाळा', month: 12, topics: ['माझी शाळा निबंध', 'शब्दांचा खेळ'] },
      { page: 11, title: 'आणखी गाणी' },
    ],
  },
  {
    title: 'Fun with Numbers',
    levels: ['Std 1', 'Std 2'],
    pages: 12,
    frontPages: 1,
    look: 3,
    lines: [
      ['How many trees do you see?', 'Count them aloud.'],
      ['One boat, two boats, three boats.', 'Draw one more.'],
      ['Which number comes next?', 'Say it to a friend.'],
    ],
    contents: [
      { page: 2, title: 'Counting to 100', month: 6, subjects: ['Maths'], topics: ['Numbers up to 100', 'Before, after, between'] },
      { page: 4, title: 'Adding', month: 7, subjects: ['Maths'], topics: ['Adding with objects', 'Adding two-digit numbers'] },
      { page: 6, title: 'Shapes', month: 7, subjects: ['Maths'], topics: ['Shapes around us'] },
      { page: 8, title: 'The clock', month: 9, subjects: ['Maths'], topics: ['Reading the clock'] },
      { page: 10, title: 'At the market', month: 11, subjects: ['Maths'], topics: ['Coins and notes', 'Shopping game', 'Problems from the market'] },
      { page: 12, title: 'More games' },
    ],
  },
];

const picture = (book, n) =>
  sharp(Buffer.from(page(book, n)))
    .png({ compressionLevel: 1 })
    .toBuffer();

module.exports = { BOOKS, picture };
