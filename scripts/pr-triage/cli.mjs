import { parseArgs } from 'node:util';
import { analyze } from './analyze.mjs';
import { render } from './card.mjs';

const help = `用法：node scripts/pr-triage/cli.mjs (--commit <rev> | --base <rev> [--head <rev>]) [--author <login>] [--rules <path>] [--json | --markdown]
  --commit <rev>    与该提交的第一父提交比较
  --base <rev>      指定比较起点
  --head <rev>      指定比较终点（默认 HEAD）
  --author <login>  覆盖 Git 作者判定
  --rules <path>    使用指定 JSON 规则配置
  --json            输出分档、加分明细与证据（默认）
  --markdown        预览评论卡片，不向 GitHub 发送内容
  --help            显示用法`;

function options() {
  const { values, tokens } = parseArgs({
    tokens: true,
    options: {
      base: { type: 'string' },
      head: { type: 'string' },
      commit: { type: 'string' },
      author: { type: 'string' },
      rules: { type: 'string' },
      json: { type: 'boolean' },
      markdown: { type: 'boolean' },
      help: { type: 'boolean' },
    },
  });
  if (values.help) return values;
  const seen = new Set();
  for (const token of tokens) {
    if (token.kind !== 'option') continue;
    if (seen.has(token.name)) throw new Error(`重复的参数 --${token.name}`);
    seen.add(token.name);
    if (typeof token.value === 'string' && !token.value.trim())
      throw new Error(`--${token.name} 需要非空的值`);
  }
  if (values.commit && (values.base || values.head))
    throw new Error('--commit 与 --base 或 --head 不能同时使用');
  if (values.head && !values.base) throw new Error('--head 需要搭配 --base');
  if (!values.commit && !values.base)
    throw new Error('请指定 --commit 或 --base');
  if (values.markdown && values.json)
    throw new Error('--json 与 --markdown 只能选一个');
  return values;
}

try {
  const values = options();
  if (values.help) console.log(help);
  else {
    const result = analyze(values);
    console.log(
      values.markdown
        ? render(result, { rulesPath: values.rules })
        : JSON.stringify(result, null, 2),
    );
  }
} catch (error) {
  console.error(`pr-triage：${error.message.trimEnd()}\n用法见 --help。`);
  process.exitCode = 1;
}
