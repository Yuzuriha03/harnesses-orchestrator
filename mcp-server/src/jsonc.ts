export function parseJsoncObject(content: string, { allowTrailingCommas = false } = {}) {
  const chars = content.split("");
  let quoted = false;
  let lastToken = -1;
  let beforeLast = -1;
  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i];
    if (quoted) {
      if (ch === "\\") i++;
      else if (ch === '"') quoted = false;
      continue;
    }
    if (ch === "/" && (chars[i + 1] === "/" || chars[i + 1] === "*")) {
      const block = chars[i + 1] === "*";
      chars[i++] = " ";
      chars[i] = " ";
      while (++i < chars.length) {
        if (block && chars[i] === "*" && chars[i + 1] === "/") {
          chars[i++] = " ";
          chars[i] = " ";
          break;
        }
        if (/[\r\n]/.test(chars[i])) {
          if (!block) break;
        } else {
          chars[i] = " ";
        }
      }
      if (block && i === chars.length) throw new SyntaxError("Unterminated JSON comment");
      continue;
    }
    if (/\s/.test(ch)) continue;
    if (allowTrailingCommas && (ch === "}" || ch === "]") && chars[lastToken] === "," &&
        chars[beforeLast] !== "[" && chars[beforeLast] !== "{") {
      chars[lastToken] = " ";
    }
    quoted = ch === '"';
    beforeLast = lastToken;
    lastToken = i;
  }
  const result = JSON.parse(chars.join(""));
  if (!result || typeof result !== "object" || Array.isArray(result)) throw new TypeError("Expected a JSON object");
  return result;
}
