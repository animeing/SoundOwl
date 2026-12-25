#!/usr/bin/env node
// layout-ci-jobs.mjs をワークフローから呼ぶための入口。判定は layout-ci-jobs.mjs 側にあり、単体テストで確かめる。
import fs from 'node:fs';
import { main } from './layout-ci-jobs.mjs';

const appendLine = (file, text) => {
  if (file && text) fs.appendFileSync(file, `${text}\n`);
};

process.exitCode = await main(process.argv.slice(2), {
  env: process.env,
  stdin: process.argv[2] === 'changes' ? fs.readFileSync(0, 'utf8') : '',
  log: (text) => console.log(text),
  output: (text) => appendLine(process.env.GITHUB_OUTPUT, text),
  summary: (text) => appendLine(process.env.GITHUB_STEP_SUMMARY, text),
});
