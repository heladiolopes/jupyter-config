const alphabet = [..."asdfghjkl"];

// Expand the last shortest leaf. Keeping only leaves makes every code unambiguous.
export function labels(count) {
  if (count <= alphabet.length) return alphabet.slice(0, count);
  let level = alphabet.slice();
  while (level.length * alphabet.length < count) {
    level = level.flatMap(prefix => alphabet.map(key => prefix + key));
  }
  const branches = Math.ceil((count - level.length) / (alphabet.length - 1));
  const leaves = level.splice(-branches).flatMap(prefix => alphabet.map(key => prefix + key));
  return level.concat(leaves).slice(0, count);
}
