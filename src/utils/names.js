// "Is this child already here?": names are written as they are heard, so Deepak and Dipak, Pooja and Puja are the same child.
const SOUNDS = [
  ['ee', 'i'],
  ['oo', 'u'],
  ['ksh', 'x'],
  ['ph', 'f'],
  ['w', 'v'],
  ['z', 'j'],
];
const wordsOf = (name) =>
  SOUNDS.reduce((s, [from, to]) => s.replaceAll(from, to), String(name).toLowerCase())
    .replace(/(.)\1+/gu, '$1')
    .split(/[^\p{L}\p{M}\p{N}]+/u)
    .filter(Boolean);

// How many letters must be changed, added or left out to turn a into b.
function distance(a, b) {
  let row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i += 1) {
    const next = [i];
    for (let j = 1; j <= b.length; j += 1) next[j] = Math.min(row[j] + 1, next[j - 1] + 1, row[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    row = next;
  }
  return row[b.length];
}
const slips = (length) => (length <= 3 ? 0 : length <= 7 ? 1 : 2);
function sameWord(a, b) {
  const limit = slips(Math.min(a.length, b.length));
  return a === b || (Math.abs(a.length - b.length) <= limit && distance(a, b) <= limit);
}

// Every word of the shorter name is found in the longer one: "Sonu" is "Sonu Pawar", "Aarav Pawar" is "Arav Sunil Pawar", but
// two children who only share a surname are two children. Returns a test for many names against one.
function sounds(name) {
  const mine = wordsOf(name);
  return (other) => {
    const theirs = wordsOf(other);
    const [few, many] = mine.length <= theirs.length ? [mine, theirs] : [theirs, mine];
    const left = [...many];
    return (
      few.length > 0 &&
      few.every((w) => {
        const at = left.findIndex((x) => sameWord(w, x));
        if (at >= 0) left.splice(at, 1);
        return at >= 0;
      })
    );
  };
}

module.exports = { sounds };
