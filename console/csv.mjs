export function encodeCsv(rows) {
  const cell = (value) => {
    const text = String(value ?? "").replace(/\u0000/g, "");
    const safe = /^[\s]*[=+@-]/.test(text) ? "[已屏蔽公式内容]" : text;
    return `"${safe.replace(/"/g, '""')}"`;
  };
  return "\uFEFF" + rows.map((row) => row.map(cell).join(",")).join("\r\n");
}
