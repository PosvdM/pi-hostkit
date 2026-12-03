#!/usr/bin/env node
// 读写已测名单 pi-tested.json，供 CI 使用。格式：
//   { "tested": { "1.5": "1.5.0", "1.7": "1.7.0" } }
// 键是次版本线，值是该线上在三平台 CI 实际通过的确切版本。
//
// 用法：
//   node scripts/pi-tested.mjs matrix            输出普通 CI 要测的版本（名单中最旧和最新的确切版本）的 JSON 数组
//   node scripts/pi-tested.mjs check <version>   输出 version、line、listed、versions 四行，供写入 $GITHUB_OUTPUT
//   node scripts/pi-tested.mjs add <version>     把 version 加进名单（该次版本线已在名单中时报错）
//   node scripts/pi-tested.mjs compare <version> 输出一个词，表示 version 和名单里同一次版本线的版本相比的结果：
//                                                absent（这条线不在名单中）、newer（更高）、same（相同）、older（更低）
//   node scripts/pi-tested.mjs bump <version>    把名单里同一次版本线的版本换成 version（这条线不在名单中或 version 不更高时报错）
//   node scripts/pi-tested.mjs latest <file>     输出 file（`npm view <包> versions --json` 的输出）中最新的正式版
// 名单文件可用环境变量 PI_TESTED_FILE 指向别处（定时跟踪读写 PR 分支上的名单时用）。
//
// 版本号只认严格的 x.y.z：各段是没有前导零的非负整数，与运行时按 SemVer 解析版本号的规则
// （src/locate.ts 的 isSupportedPiVersion）一致。读到或要写入不符合的版本号时报错退出，不写名单。
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const TESTED_FILE = process.env.PI_TESTED_FILE || path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "pi-tested.json");

const NUMERIC = "0|[1-9]\\d*";
const VERSION = new RegExp(`^(${NUMERIC})\\.(${NUMERIC})\\.(${NUMERIC})$`);
const LINE = new RegExp(`^(${NUMERIC})\\.(${NUMERIC})$`);

/** `x.y.z` 所在的次版本线 `x.y`；不是严格 `x.y.z` 正式版的版本号抛错。 */
export function lineOf(version) {
  const match = VERSION.exec(version ?? "");
  if (!match) throw new Error(`不是 x.y.z 形式的正式版（各段不能有前导零）：${JSON.stringify(version)}`);
  return `${match[1]}.${match[2]}`;
}

/** 按数字逐段比较两个由相同个数的数字段组成的版本号（`x.y` 或 `x.y.z`）。 */
function compareNumeric(a, b) {
  const x = a.split(".").map(BigInt);
  const y = b.split(".").map(BigInt);
  for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) return x[i] < y[i] ? -1 : 1;
  return 0;
}

/** 校验名单内容，返回按次版本线排序的 `[line, version]` 列表。 */
export function parseTested(text) {
  const data = JSON.parse(text);
  if (!data || typeof data !== "object" || Array.isArray(data) || Object.keys(data).join() !== "tested") {
    throw new Error("名单只能有一个 tested 字段");
  }
  const tested = data.tested;
  if (!tested || typeof tested !== "object" || Array.isArray(tested)) throw new Error("tested 必须是对象");
  const entries = Object.entries(tested);
  if (entries.length === 0) throw new Error("名单为空");
  for (const [line, version] of entries) {
    if (!LINE.test(line)) throw new Error(`次版本线写法不对：${JSON.stringify(line)}`);
    if (typeof version !== "string" || !VERSION.test(version)) throw new Error(`${line} 的版本不是 x.y.z 形式的正式版：${JSON.stringify(version)}`);
    if (lineOf(version) !== line) throw new Error(`${line} 的版本不在这条次版本线上：${JSON.stringify(version)}`);
  }
  return entries.sort((a, b) => compareNumeric(a[0], b[0]));
}

/** 普通 CI 要测的版本：名单中最旧和最新的确切版本（只有一条线时只有一个）。 */
export function matrixVersions(entries) {
  return [...new Set([entries[0][1], entries.at(-1)[1]])];
}

/** 名单文件内容，按次版本线排序。 */
function format(entries) {
  const tested = Object.fromEntries([...entries].sort((a, b) => compareNumeric(a[0], b[0])));
  return `${JSON.stringify({ tested }, null, 2)}\n`;
}

/** 把 `version` 加进名单后的文件内容。 */
export function addVersion(entries, version) {
  const line = lineOf(version);
  if (entries.some(([l]) => l === line)) throw new Error(`次版本线 ${line} 已在名单中`);
  return format([...entries, [line, version]]);
}

/** `version` 和名单里同一次版本线的版本相比：`absent`、`newer`、`same` 或 `older`。 */
export function compareVersion(entries, version) {
  const line = lineOf(version);
  const listed = entries.find(([l]) => l === line)?.[1];
  if (listed === undefined) return "absent";
  const order = compareNumeric(version, listed);
  return order > 0 ? "newer" : order === 0 ? "same" : "older";
}

/** 把名单里同一次版本线的版本换成更高的 `version` 后的文件内容。 */
export function bumpVersion(entries, version) {
  const line = lineOf(version);
  const order = compareVersion(entries, version);
  if (order === "absent") throw new Error(`次版本线 ${line} 不在名单中`);
  if (order !== "newer") throw new Error(`名单里次版本线 ${line} 的版本不低于 ${version}，不替换`);
  return format(entries.map(([l, v]) => [l, l === line ? version : v]));
}

/**
 * `npm view <包> versions --json` 输出中最新的正式版（`x.y.z`，不含预发布版）。
 * npm 的 `latest` 标签可能指向预发布版，所以不用它。没有正式版时抛错。
 */
export function latestRelease(text) {
  const data = JSON.parse(text);
  const versions = (Array.isArray(data) ? data : [data]).filter((v) => typeof v === "string" && VERSION.test(v));
  if (versions.length === 0) throw new Error("没有正式版");
  return versions.sort(compareNumeric).at(-1);
}

function main([command, arg]) {
  if (command === "latest") {
    console.log(latestRelease(readFileSync(arg, "utf8")));
    return;
  }
  const entries = parseTested(readFileSync(TESTED_FILE, "utf8"));
  if (command === "matrix") {
    console.log(JSON.stringify(matrixVersions(entries)));
  } else if (command === "check") {
    const line = lineOf(arg);
    console.log(`version=${arg}`);
    console.log(`line=${line}`);
    console.log(`listed=${entries.some(([l]) => l === line)}`);
    console.log(`versions=${JSON.stringify([arg])}`);
  } else if (command === "add") {
    writeFileSync(TESTED_FILE, addVersion(entries, arg));
  } else if (command === "compare") {
    console.log(compareVersion(entries, arg));
  } else if (command === "bump") {
    writeFileSync(TESTED_FILE, bumpVersion(entries, arg));
  } else {
    throw new Error("用法：pi-tested.mjs matrix | check <version> | add <version> | compare <version> | bump <version> | latest <file>");
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  }
}
