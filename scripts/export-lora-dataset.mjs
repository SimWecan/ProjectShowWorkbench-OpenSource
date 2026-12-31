#!/usr/bin/env node
/** 一键导出 ProjectShow 2.0 脱敏 LoRA 数据集。 */

import path from "node:path";
import { fileURLToPath } from "node:url";
import { exportLoraDataset } from "../server/secretary/lora-dataset.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function usage() {
  return `用法：
  node scripts/export-lora-dataset.mjs [选项]

选项：
  --input <file>             Trace NDJSON（默认 data/secretary-traces.ndjson）
  --out-dir <dir>            输出目录（默认 data/lora-dataset）
  --min-score <0..1>         正样本最低质量分（默认 0.8）
  --validation-ratio <0..1>  验证集比例（默认 0.2）
  --dry-run                  仅输出统计，不创建目录或文件
  --help                     显示帮助
`;
}

function numberOption(name, value) {
  if (value === undefined || value === "") throw new Error(`${name} 需要数值`);
  const number = Number(value);
  if (!Number.isFinite(number) || number < 0 || number > 1) {
    throw new Error(`${name} 必须位于 0 到 1 之间`);
  }
  return number;
}

export function parseCliArgs(argv) {
  const options = {
    inputPath: path.join(ROOT, "data/secretary-traces.ndjson"),
    outDir: path.join(ROOT, "data/lora-dataset"),
    minScore: 0.8,
    validationRatio: 0.2,
    dryRun: false,
    help: false,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === "--dry-run") options.dryRun = true;
    else if (argument === "--help" || argument === "-h") options.help = true;
    else if (argument === "--input") options.inputPath = path.resolve(argv[++index] || "");
    else if (argument === "--out-dir") options.outDir = path.resolve(argv[++index] || "");
    else if (argument === "--min-score") options.minScore = numberOption(argument, argv[++index]);
    else if (argument === "--validation-ratio") options.validationRatio = numberOption(argument, argv[++index]);
    else throw new Error(`未知参数：${argument}`);
  }
  return options;
}

function main() {
  const options = parseCliArgs(process.argv.slice(2));
  if (options.help) {
    process.stdout.write(usage());
    return;
  }
  const result = exportLoraDataset(options);
  // 统计报告不包含输入或输出的本机绝对路径。
  process.stdout.write(`${JSON.stringify(result.report, null, 2)}\n`);
}

try {
  main();
} catch (error) {
  process.stderr.write(`导出失败：${error?.message || String(error)}\n\n${usage()}`);
  process.exitCode = 1;
}
