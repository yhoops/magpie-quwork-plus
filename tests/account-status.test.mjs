import test from "node:test";
import assert from "node:assert/strict";
import { platformTokenState } from "../console/account-status.mjs";

const now = 1_800_000_000_000;

test("缺少平台 token 时不推断到期状态", () => {
  assert.deepEqual(platformTokenState({ hasPlatformToken: false, expire: now + 1000 }, now), {
    label: "未配置平台 token", tone: "off",
  });
});

test("已配置但没有到期信息时明确标为未知", () => {
  assert.deepEqual(platformTokenState({ hasPlatformToken: true, expire: 0 }, now), {
    label: "到期时间未知", tone: "off",
  });
});

test("按过期边界和七天提醒窗口显示状态", () => {
  assert.equal(platformTokenState({ hasPlatformToken: true, expire: now }, now).label, "已过期");
  assert.equal(platformTokenState({ hasPlatformToken: true, expire: now + 7 * 24 * 60 * 60 * 1000 }, now).label, "7 天内到期");
  assert.equal(platformTokenState({ hasPlatformToken: true, expire: now + 7 * 24 * 60 * 60 * 1000 + 1 }, now).label, "未过期，状态未验证");
});

test("秒与毫秒到期时间都能识别", () => {
  assert.equal(platformTokenState({ hasPlatformToken: true, expire: (now + 1000) / 1000 }, now).label, "7 天内到期");
  assert.equal(platformTokenState({ hasPlatformToken: true, expire: now + 1000 }, now).label, "7 天内到期");
});
