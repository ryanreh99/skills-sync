function distance(left, right) {
  let previous = Array.from({ length: right.length + 1 }, (_, index) => index);
  for (let row = 1; row <= left.length; row += 1) {
    const current = [row];
    for (let column = 1; column <= right.length; column += 1) {
      current[column] = Math.min(
        previous[column] + 1,
        current[column - 1] + 1,
        previous[column - 1] + (left[row - 1] === right[column - 1] ? 0 : 1)
      );
    }
    previous = current;
  }
  return previous[right.length];
}

/** The candidate closest to what was typed, or null when nothing is close. */
export function closestMatch(input, candidates) {
  const typed = String(input ?? "").toLowerCase();
  const [best] = [...candidates]
    .map((candidate) => ({ candidate, score: distance(typed, String(candidate).toLowerCase()) }))
    .sort((left, right) => left.score - right.score);
  return best && best.score <= Math.max(1, Math.floor(typed.length / 3)) ? best.candidate : null;
}
