// Reads a JSON object out of a model's reply, however it was dressed: fenced, with words around it,
// or wrapped in an engine's own {"text": ...} envelope.

function parseObject(text: string): Record<string, unknown> | null {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    const value = JSON.parse(text.slice(start, end + 1));
    return value && typeof value === "object" && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

/** The object in the reply, or null. `wanted` names a key the real answer must have, to tell it from a wrapper. */
export function looseJson(text: string, wanted: string): Record<string, unknown> | null {
  let value = parseObject(text);
  for (let depth = 0; value && depth < 3; depth++) {
    if (wanted in value) return value;
    const inner = value.text;
    if (typeof inner === "string") value = parseObject(inner);
    else if (inner && typeof inner === "object" && !Array.isArray(inner)) value = inner as Record<string, unknown>;
    else return null;
  }
  return null;
}
