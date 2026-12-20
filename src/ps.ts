import { readFileSync } from 'node:fs';
import type { Config } from './config.ts';

const templates = new Map<string, string>();

// RunCommand 内容 base64 后上限 24 KB，STS 类凭证签出的 URL 长度不定。去掉整行注释和缩进，统一用 LF，
// 所以脚本里不用 here-string，字符串也不跨行。只缓存模板：签名 URL 和密钥每次都不同。
function read(name: string): string {
  let text = templates.get(name);
  if (text === undefined) {
    text = readFileSync(new URL(`../ps/${name}.ps1`, import.meta.url), 'utf8').replace(/^[ \t]*#.*\r?\n/gm, '').replace(/\r\n/g, '\n').replace(/^[ \t]+/gm, '');
    templates.set(name, text);
  }
  return text;
}

/** 按目标带上用得到的函数，不占别的目标的 24 KB */
export const targetLibs = (cfg: Config, ...names: string[]) => [
  'target',
  ...(names.some((n) => n.includes('/')) ? ['app'] : []),
  ...(names.some((n) => Object.hasOwn(cfg.services, n)) ? ['service'] : []),
];

export const stateLibs = (cfg: Config, ...names: string[]) => [...targetLibs(cfg, ...names), 'inspect', 'newest', 'tls', 'state'];

export function renderScript(name: string, vars: Record<string, string>, libs: string[] = []): string {
  return renderBare(name, vars, ['common', ...libs]);
}

/** 不带 common.ps1：aca run 的脚本要在 PowerShell 的默认设置下跑，比如 $ErrorActionPreference */
export function renderBare(name: string, vars: Record<string, string>, libs: string[] = []): string {
  // 只把单引号翻倍不够：PowerShell 把 ‘ ’ ‚ ‛ 也当单引号定界符。连同两侧引号换成 base64 解码表达式，值里的字符就进不了语法。
  // 引号写成可选是为了把漏写引号的占位符也匹配到并报错。
  return (libs.map(read).join('') + read(name)).replace(/'?__([A-Z0-9_]+)__'?/g, (m, key: string) => {
    if (!m.startsWith("'") || !m.endsWith("'")) throw new Error(`Placeholder ${key} in script ${name} must be written as '__${key}__'`);
    if (!Object.hasOwn(vars, key)) throw new Error(`No value for placeholder ${key} in script ${name}`);
    return `([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${Buffer.from(vars[key]).toString('base64')}')))`;
  });
}
