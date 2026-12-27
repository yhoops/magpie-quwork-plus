import test from "node:test";
import assert from "node:assert/strict";
import { encodeCsv } from "../console/csv.mjs";

test("CSV 保留中文并转义分隔符、引号和换行", () => {
  const csv = encodeCsv([
    ["账号", "其他字段"],
    ["测试账号", "含,逗号"],
    ["测试账号", '含"引号"'],
    ["测试账号", "第一行\n第二行"],
  ]);
  assert.equal(csv, "\uFEFF\"账号\",\"其他字段\"\r\n\"测试账号\",\"含,逗号\"\r\n\"测试账号\",\"含\"\"引号\"\"\"\r\n\"测试账号\",\"第一行\n第二行\"");
});

test("CSV 屏蔽可能被表格软件当成公式的单元格", () => {
  const csv = encodeCsv([["=1+1", "+cmd", "-1", "@SUM(A1)", "  \t=2", "正常文本"]]);
  assert.equal(csv, "\uFEFF\"[已屏蔽公式内容]\",\"[已屏蔽公式内容]\",\"[已屏蔽公式内容]\",\"[已屏蔽公式内容]\",\"[已屏蔽公式内容]\",\"正常文本\"");
  assert.equal(csv.includes("=1+1"), false);
  assert.equal(csv.includes("@SUM"), false);
});

test("CSV 清除 NUL 字符且空结果仍包含 UTF-8 BOM", () => {
  assert.equal(encodeCsv([["a\u0000b"]]), "\uFEFF\"ab\"");
  assert.equal(encodeCsv([]), "\uFEFF");
});
