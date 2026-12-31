import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const yaml = require('js-yaml');

const CONFIG_PATH = '.github/release-ci.json';
const WORKFLOWS_DIR = '.github/workflows';
const ALLOWED_CONFIG_KEYS = new Set([
  'schemaVersion',
  'mainRequired',
  'pullRequestRequired',
]);
const RELEASE_WORKFLOWS = [
  'release.yml',
  'release-build.yml',
  'release-prepare.yml',
];

function matchBranchPattern(pattern, branch) {
  if (pattern === branch) return true;
  if (pattern === '*' || pattern === '**') return true;
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*/g, '.*')
    .replace(/\*/g, '[^/]*');
  return new RegExp(`^${escaped}$`).test(branch);
}

function branchFilterAllows(filter, branch) {
  if (!filter || typeof filter !== 'object') return true;
  const branches = Array.isArray(filter.branches) ? filter.branches : null;
  const ignore = Array.isArray(filter['branches-ignore'])
    ? filter['branches-ignore']
    : null;
  if (branches) {
    let matched = false;
    for (const raw of branches) {
      const pattern = String(raw);
      if (pattern.startsWith('!')) {
        if (matchBranchPattern(pattern.slice(1), branch)) matched = false;
      } else if (matchBranchPattern(pattern, branch)) {
        matched = true;
      }
    }
    return matched;
  }
  if (ignore) {
    let ignored = false;
    for (const raw of ignore) {
      const pattern = String(raw);
      if (pattern.startsWith('!')) {
        if (matchBranchPattern(pattern.slice(1), branch)) ignored = false;
      } else if (matchBranchPattern(pattern, branch)) {
        ignored = true;
      }
    }
    return !ignored;
  }
  return true;
}

export function workflowTriggersOn(onConfig, eventName, branch = 'main') {
  if (!onConfig) return false;
  if (typeof onConfig === 'string') return onConfig === eventName;
  if (Array.isArray(onConfig)) return onConfig.includes(eventName);
  if (typeof onConfig === 'object') {
    if (!Object.hasOwn(onConfig, eventName)) return false;
    return branchFilterAllows(onConfig[eventName], branch);
  }
  return false;
}

/**
 * Evaluate simple GitHub Actions expressions that switch a job name based on
 * `github.event_name`, e.g.:
 *   ${{ (github.event_name == 'pull_request' || github.event_name == 'merge_group') && 'ut-linux' || 'ut-mac' }}
 */
export function resolveJobCheckName(jobId, jobConfig, eventName) {
  const rawName = jobConfig?.name;
  if (typeof rawName !== 'string' || !rawName.trim()) return [jobId];
  const trimmed = rawName.trim();
  if (!trimmed.includes('${{')) return [trimmed];

  const exprMatch = /^\$\{\{\s*(.+?)\s*\}\}$/.exec(trimmed);
  if (!exprMatch) return [];
  const expr = exprMatch[1];

  // Pattern: <cond> && '<truthy>' || '<falsy>'
  const ternary =
    /^(.+?)\s*&&\s*['"]([^'"]+)['"]\s*\|\|\s*['"]([^'"]+)['"]$/.exec(expr);
  if (ternary) {
    const [, condExpr, whenTrue, whenFalse] = ternary;
    const result = evalEventNameCondition(condExpr, eventName);
    if (result !== null) return [result ? whenTrue : whenFalse];
  }
  return [];
}

function evalEventNameCondition(condExpr, eventName) {
  let s = condExpr.trim();
  while (s.startsWith('(') && s.endsWith(')')) {
    let depth = 0;
    let wrapsWhole = true;
    for (let i = 0; i < s.length - 1; i++) {
      if (s[i] === '(') depth++;
      else if (s[i] === ')') depth--;
      if (depth === 0) {
        wrapsWhole = false;
        break;
      }
    }
    if (!wrapsWhole) break;
    s = s.slice(1, -1).trim();
  }

  // Split by top-level ||
  const orParts = splitTopLevel(s, '||');
  if (orParts.length > 1) {
    let anyNull = false;
    for (const part of orParts) {
      const value = evalEventNameCondition(part, eventName);
      if (value === true) return true;
      if (value === null) anyNull = true;
    }
    return anyNull ? null : false;
  }

  // Split by top-level &&
  const andParts = splitTopLevel(s, '&&');
  if (andParts.length > 1) {
    let anyNull = false;
    for (const part of andParts) {
      const value = evalEventNameCondition(part, eventName);
      if (value === false) return false;
      if (value === null) anyNull = true;
    }
    return anyNull ? null : true;
  }

  const eq = /^github\.event_name\s*(==|!=)\s*['"]([^'"]+)['"]$/.exec(s);
  if (eq) {
    const [, op, target] = eq;
    return op === '==' ? eventName === target : eventName !== target;
  }
  return null;
}

function splitTopLevel(text, op) {
  const parts = [];
  let depth = 0;
  let quote = null;
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === '(') depth++;
    else if (ch === ')') depth--;
    else if (depth === 0 && text.startsWith(op, i)) {
      parts.push(text.slice(start, i).trim());
      i += op.length - 1;
      start = i + 1;
    }
  }
  parts.push(text.slice(start).trim());
  return parts;
}

export function validateReleaseCiConfig(config) {
  const errors = [];
  if (!config || typeof config !== 'object' || Array.isArray(config)) {
    return ['release-ci.json must be a JSON object'];
  }
  for (const key of Object.keys(config)) {
    if (!ALLOWED_CONFIG_KEYS.has(key)) {
      errors.push(`unexpected key "${key}" in ${CONFIG_PATH}`);
    }
  }
  if (config.schemaVersion !== 1) {
    errors.push(
      `schemaVersion must be 1, got ${JSON.stringify(config.schemaVersion)}`,
    );
  }
  validateCheckList(config.mainRequired, 'mainRequired', {
    allowEmpty: false,
    errors,
  });
  if (config.pullRequestRequired !== undefined) {
    validateCheckList(config.pullRequestRequired, 'pullRequestRequired', {
      allowEmpty: true,
      errors,
    });
  }
  return errors;
}

function validateCheckList(list, field, { allowEmpty, errors }) {
  if (!Array.isArray(list)) {
    errors.push(`${field} must be an array of non-empty check names`);
    return;
  }
  if (!allowEmpty && list.length === 0) {
    errors.push(`${field} must name at least one required check`);
    return;
  }
  const seen = new Set();
  for (const entry of list) {
    if (typeof entry !== 'string' || !entry.trim() || entry !== entry.trim()) {
      errors.push(
        `${field} contains invalid check name ${JSON.stringify(entry)}`,
      );
      continue;
    }
    if (seen.has(entry)) {
      errors.push(`${field} contains duplicate check name "${entry}"`);
    }
    seen.add(entry);
  }
}

export function checkReleaseCi(root) {
  const errors = [];
  const configFile = path.join(root, CONFIG_PATH);
  if (!fs.existsSync(configFile)) {
    return {
      ok: false,
      errors: [`Missing ${CONFIG_PATH}`],
      workflowsScanned: 0,
      mainChecks: [],
      prChecks: [],
    };
  }

  let config;
  try {
    config = JSON.parse(fs.readFileSync(configFile, 'utf8'));
  } catch (error) {
    return {
      ok: false,
      errors: [`Invalid JSON in ${CONFIG_PATH}: ${error.message}`],
      workflowsScanned: 0,
      mainChecks: [],
      prChecks: [],
    };
  }

  errors.push(...validateReleaseCiConfig(config));

  const workflowsDir = path.join(root, WORKFLOWS_DIR);
  if (!fs.existsSync(workflowsDir)) {
    errors.push(`Missing ${WORKFLOWS_DIR} directory`);
    return {
      ok: false,
      errors,
      workflowsScanned: 0,
      mainChecks: [],
      prChecks: [],
    };
  }

  const files = fs
    .readdirSync(workflowsDir)
    .filter(name => /\.ya?ml$/i.test(name))
    .sort();

  for (const requiredFile of RELEASE_WORKFLOWS) {
    if (!files.includes(requiredFile)) {
      errors.push(
        `Missing required release workflow ${WORKFLOWS_DIR}/${requiredFile}`,
      );
    }
  }

  const mainChecks = new Map();
  const prChecks = new Map();

  for (const file of files) {
    const filePath = path.join(workflowsDir, file);
    let doc;
    try {
      doc = yaml.load(fs.readFileSync(filePath, 'utf8'), {
        schema: yaml.JSON_SCHEMA,
      });
    } catch (error) {
      errors.push(`Failed to parse ${WORKFLOWS_DIR}/${file}: ${error.message}`);
      continue;
    }
    if (!doc || typeof doc !== 'object') continue;
    const onConfig = doc.on;
    const jobs = doc.jobs && typeof doc.jobs === 'object' ? doc.jobs : {};

    const runsOnMainPush = workflowTriggersOn(onConfig, 'push', 'main');
    const runsOnMainPr = workflowTriggersOn(onConfig, 'pull_request', 'main');

    for (const [jobId, jobConfig] of Object.entries(jobs)) {
      if (runsOnMainPush) {
        for (const name of resolveJobCheckName(jobId, jobConfig, 'push')) {
          const list = mainChecks.get(name) ?? [];
          list.push(file);
          mainChecks.set(name, list);
        }
      }
      if (runsOnMainPr) {
        for (const name of resolveJobCheckName(
          jobId,
          jobConfig,
          'pull_request',
        )) {
          const list = prChecks.get(name) ?? [];
          list.push(file);
          prChecks.set(name, list);
        }
      }
    }
  }

  if (Array.isArray(config.mainRequired)) {
    const available = [...mainChecks.keys()].sort();
    for (const requiredName of config.mainRequired) {
      if (typeof requiredName === 'string' && !mainChecks.has(requiredName)) {
        errors.push(
          `${CONFIG_PATH}: mainRequired check "${requiredName}" is not emitted by any workflow triggered on push to main (available: ${available.join(', ') || '(none)'})`,
        );
      }
    }
  }

  if (Array.isArray(config.pullRequestRequired)) {
    const available = [
      ...new Set([...prChecks.keys(), ...mainChecks.keys()]),
    ].sort();
    for (const requiredName of config.pullRequestRequired) {
      if (
        typeof requiredName === 'string' &&
        !prChecks.has(requiredName) &&
        !mainChecks.has(requiredName)
      ) {
        errors.push(
          `${CONFIG_PATH}: pullRequestRequired check "${requiredName}" is not emitted by any workflow triggered on pull_request or push to main (available: ${available.join(', ') || '(none)'})`,
        );
      }
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    workflowsScanned: files.length,
    mainChecks: [...mainChecks.keys()].sort(),
    prChecks: [...prChecks.keys()].sort(),
    config,
  };
}

function main() {
  const root = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    '../..',
  );
  const result = checkReleaseCi(root);
  if (!result.ok) {
    console.error(`Release CI contract check failed (${CONFIG_PATH}):`);
    for (const error of result.errors) {
      console.error(`- ${error}`);
    }
    process.exitCode = 1;
    return;
  }
  console.log(
    `Checked ${CONFIG_PATH}: ${result.config.mainRequired.length} mainRequired checks verified across ${result.workflowsScanned} workflows (${result.config.mainRequired.join(', ')}).`,
  );
}

if (
  process.argv[1] &&
  fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  main();
}
