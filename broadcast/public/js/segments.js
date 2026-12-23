const DIGIT_SEGMENTS = {
  "0": "abcdef",
  "1": "bc",
  "2": "abdeg",
  "3": "abcdg",
  "4": "bcfg",
  "5": "acdfg",
  "6": "acdefg",
  "7": "abc",
  "8": "abcdefg",
  "9": "abcdfg",
};

const PUNCTUATION = {
  ":": "colon",
  ".": "dot",
  "/": "slash",
  "-": "dash",
};

export function segmentChars(value) {
  return Array.from(String(value), char => {
    if (Object.hasOwn(DIGIT_SEGMENTS, char)) {
      return { char, kind: "digit", segments: DIGIT_SEGMENTS[char] };
    }
    if (PUNCTUATION[char]) return { char, kind: PUNCTUATION[char] };
    return { char, kind: "text" };
  });
}
