import fs from 'node:fs';
import path from 'node:path';
import { parseJsonc, parseToml } from './parsers.js';

const CONFIG_CANDIDATES = ['wrangler.jsonc', 'wrangler.json', 'wrangler.toml'];
const SOURCE_EXTENSIONS = new Set(['.js', '.mjs', '.cjs', '.ts', '.mts', '.cts', '.jsx', '.tsx', '.wasm']);
const TEXT_SOURCE_EXTENSIONS = new Set(['.js', '.mjs', '.cjs', '.ts', '.mts', '.cts', '.jsx', '.tsx']);
const IGNORED_SCAN_DIRS = new Set(['node_modules', '.git', '.wrangler', 'dist', 'coverage', 'test', 'tests', '__tests__']);

const NODE_COMPAT_BASELINE = '2024-09-23';
const SIZE_WARN_BYTES = 3 * 1024 * 1024; // 3 MiB Free plan bundle threshold
const SIZE_ERROR_BYTES = 10 * 1024 * 1024; // 10 MiB Workers standard bundle threshold

const MONTH_NAMES = {
  JAN: 1, FEB: 2, MAR: 3, APR: 4, MAY: 5, JUN: 6,
  JUL: 7, AUG: 8, SEP: 9, OCT: 10, NOV: 11, DEC: 12,
};

const DOW_NAMES = {
  SUN: 0, MON: 1, TUE: 2, WED: 3, THU: 4, FRI: 5, SAT: 6,
};

const MAX_DAYS_PER_MONTH = [0, 31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

const INHERITABLE_KEYS = [
  'main',
  'pages_build_output_dir',
  'assets',
  'compatibility_date',
  'compatibility_flags',
  'triggers',
];

const NON_INHERITABLE_BINDING_SECTIONS = new Set([
  'kv_namespaces',
  'd1_databases',
  'r2_buckets',
  'queues',
  'durable_objects',
  'services',
  'ai',
  'vars',
]);

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isPlaceholderValue(value) {
  if (typeof value !== 'string') return true;
  const trimmed = value.trim();
  if (trimmed.length === 0) return true;
  if (/todo|fixme|changeme|replace[-_]?me|placeholder|^your[-_]|^example[-_]?id$/i.test(trimmed)) {
    return true;
  }
  if (/<[^>]+>/.test(trimmed)) return true;
  if (/x{4,}/i.test(trimmed)) return true;
  if (/^[0-]+$/.test(trimmed) && trimmed.replace(/-/g, '').length >= 4) return true;
  return false;
}

function isValidIsoDate(dateStr) {
  if (typeof dateStr !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) {
    return false;
  }
  const [y, m, d] = dateStr.split('-').map(Number);
  if (m < 1 || m > 12 || d < 1 || d > 31) return false;
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

function parseCronAtom(token, min, max, aliasMap) {
  const upper = token.toUpperCase();
  if (aliasMap && Object.prototype.hasOwnProperty.call(aliasMap, upper)) {
    return aliasMap[upper];
  }
  if (!/^\d+$/.test(token)) return null;
  const num = Number.parseInt(token, 10);
  if (max === 6 && num === 7) return 0; // Allow 7 for Sunday in day-of-week
  if (num < min || num > max) return null;
  return num;
}

function validateCronField(field, min, max, aliasMap, kind) {
  if (!field || field.trim() !== field) return false;
  const parts = field.split(',');
  for (const part of parts) {
    if (!part) return false;

    const upper = part.toUpperCase();
    if (upper === '?') {
      if ((kind !== 'dom' && kind !== 'dow') || parts.length > 1) return false;
      continue;
    }

    if (
      kind === 'dom' &&
      (upper === 'L' ||
        upper === 'LW' ||
        /^L-(?:[1-9]|[12]\d|30)$/.test(upper) ||
        /^([1-9]|[12]\d|3[01])W$/.test(upper))
    ) {
      continue;
    }
    if (
      kind === 'dow' &&
      (upper === 'L' ||
        /^(?:[0-7]|SUN|MON|TUE|WED|THU|FRI|SAT)L$/.test(upper) ||
        /^(?:[0-7]|SUN|MON|TUE|WED|THU|FRI|SAT)#[1-5]$/.test(upper))
    ) {
      continue;
    }

    const slashSplit = part.split('/');
    if (slashSplit.length > 2) return false;

    const base = slashSplit[0];
    if (slashSplit.length === 2) {
      const stepStr = slashSplit[1];
      if (!/^\d+$/.test(stepStr)) return false;
      const step = Number.parseInt(stepStr, 10);
      if (step <= 0 || step > max - min + 1) return false;
    }

    if (base === '*') continue;

    const dashSplit = base.split('-');
    if (dashSplit.length === 1) {
      const v = parseCronAtom(dashSplit[0], min, max, aliasMap);
      if (v === null) return false;
    } else if (dashSplit.length === 2) {
      const start = parseCronAtom(dashSplit[0], min, max, aliasMap);
      const end = parseCronAtom(dashSplit[1], min, max, aliasMap);
      if (start === null || end === null) return false;
      const dowEndIsSunday =
        kind === 'dow' && (dashSplit[1] === '7' || dashSplit[1].toUpperCase() === 'SUN');
      if (start > end && !dowEndIsSunday) return false;
    } else {
      return false;
    }
  }
  return true;
}

function expandSimpleCronValues(field, min, max, aliasMap) {
  const values = new Set();
  const parts = field.split(',');
  for (const part of parts) {
    if (part.includes('*') || part.includes('?') || /[LW#]/i.test(part)) {
      return null;
    }
    const [base, stepStr] = part.split('/');
    const step = stepStr ? Number.parseInt(stepStr, 10) : 1;
    const dashSplit = base.split('-');
    if (dashSplit.length === 1) {
      const start = parseCronAtom(dashSplit[0], min, max, aliasMap);
      if (start === null) return null;
      if (stepStr) {
        for (let v = start; v <= max; v += step) values.add(v);
      } else {
        values.add(start);
      }
    } else if (dashSplit.length === 2) {
      const start = parseCronAtom(dashSplit[0], min, max, aliasMap);
      const end = parseCronAtom(dashSplit[1], min, max, aliasMap);
      if (start === null || end === null || start > end) return null;
      for (let v = start; v <= end; v += step) values.add(v);
    } else {
      return null;
    }
  }
  return values.size > 0 ? [...values] : null;
}

export function validateCronExpression(expr) {
  if (typeof expr !== 'string') return { valid: false, reason: 'Cron expression must be a string' };
  const trimmed = expr.trim();
  if (!trimmed) return { valid: false, reason: 'Cron expression cannot be empty' };
  const fields = trimmed.split(/\s+/);
  if (fields.length !== 5) {
    return {
      valid: false,
      reason: `Expected 5 cron fields (minute hour day-of-month month day-of-week), got ${fields.length}`,
    };
  }
  const [minute, hour, dom, month, dow] = fields;
  if (!validateCronField(minute, 0, 59, null, 'min')) {
    return { valid: false, reason: `Invalid minute field "${minute}" (expected 0-59)` };
  }
  if (!validateCronField(hour, 0, 23, null, 'hour')) {
    return { valid: false, reason: `Invalid hour field "${hour}" (expected 0-23)` };
  }
  if (!validateCronField(dom, 1, 31, null, 'dom')) {
    return { valid: false, reason: `Invalid day-of-month field "${dom}" (expected 1-31)` };
  }
  if (!validateCronField(month, 1, 12, MONTH_NAMES, 'month')) {
    return { valid: false, reason: `Invalid month field "${month}" (expected 1-12 or JAN-DEC)` };
  }
  if (!validateCronField(dow, 0, 6, DOW_NAMES, 'dow')) {
    return { valid: false, reason: `Invalid day-of-week field "${dow}" (expected 0-7 or SUN-SAT)` };
  }
  if (dom === '?' && dow === '?') {
    return {
      valid: false,
      reason: 'Day-of-month and day-of-week cannot both be "?"',
    };
  }
  const domValues = expandSimpleCronValues(dom, 1, 31, null);
  const monthValues = expandSimpleCronValues(month, 1, 12, MONTH_NAMES);
  if (domValues && monthValues) {
    const minDom = Math.min(...domValues);
    const maxMonthDays = Math.max(...monthValues.map((m) => MAX_DAYS_PER_MONTH[m]));
    if (minDom > maxMonthDays) {
      return {
        valid: false,
        reason: `Impossible calendar date: day-of-month "${dom}" does not exist in month "${month}"`,
      };
    }
  }
  return { valid: true };
}

function collectSourceFiles(rootDir, explicitEntryPath) {
  const collected = new Map();

  function addFile(fullPath) {
    try {
      const st = fs.statSync(fullPath);
      if (st.isFile()) {
        collected.set(path.resolve(fullPath), st.size);
      }
    } catch {
      // Ignore unreadable files
    }
  }

  if (explicitEntryPath && fs.existsSync(explicitEntryPath)) {
    addFile(explicitEntryPath);
  }

  function walk(dir) {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (IGNORED_SCAN_DIRS.has(entry.name) || entry.name.startsWith('.')) continue;
        walk(path.join(dir, entry.name));
      } else if (entry.isFile()) {
        const ext = path.extname(entry.name).toLowerCase();
        if (SOURCE_EXTENSIONS.has(ext)) {
          addFile(path.join(dir, entry.name));
        }
      }
    }
  }

  walk(rootDir);
  return collected;
}

function scanSourceUsage(sourceFilesMap) {
  const nodeBuiltins = new Set();
  const referencedEnvKeys = new Set();

  const nodeImportRe =
    /(?:from\s+['"]node:([a-zA-Z0-9_/-]+)['"]|import\s*\(\s*['"]node:([a-zA-Z0-9_/-]+)['"]\s*\)|require\s*\(\s*['"]node:([a-zA-Z0-9_/-]+)['"]\s*\)|import\s+['"]node:([a-zA-Z0-9_/-]+)['"])/g;
  const envAccessRe = /(?<!process\.|meta\.)\benv\.([A-Z][A-Z0-9_]*)\b/g;

  for (const filePath of sourceFilesMap.keys()) {
    const ext = path.extname(filePath).toLowerCase();
    if (!TEXT_SOURCE_EXTENSIONS.has(ext)) continue;
    let content;
    try {
      content = fs.readFileSync(filePath, 'utf8');
    } catch {
      continue;
    }

    // Strip simple JS comments before regex scan to avoid false positives in commented code
    const stripped = content
      .replace(/\/\*[\s\S]*?\*\//g, ' ')
      .replace(/(^|[^:\\])\/\/.*$/gm, '$1 ');

    for (const match of stripped.matchAll(nodeImportRe)) {
      const mod = match[1] || match[2] || match[3] || match[4];
      if (mod) nodeBuiltins.add(`node:${mod}`);
    }

    for (const match of stripped.matchAll(envAccessRe)) {
      if (match[1]) referencedEnvKeys.add(match[1]);
    }
  }

  return {
    nodeBuiltins: [...nodeBuiltins].sort(),
    referencedEnvKeys: [...referencedEnvKeys].sort(),
  };
}

export function parseEnvKeysOnly(content) {
  const keys = new Set();
  const lines = content.replace(/\r\n/g, '\n').split('\n');
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const m = trimmed.match(/^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/);
    if (m) {
      keys.add(m[1]);
    }
  }
  return [...keys];
}

function globRuleToRegex(pattern) {
  let pat = pattern;
  const dirOnly = pat.endsWith('/');
  if (dirOnly) pat = pat.slice(0, -1);
  const anchored = pat.startsWith('/');
  if (anchored) pat = pat.slice(1);

  let escaped = '';
  for (let i = 0; i < pat.length; i += 1) {
    const ch = pat[i];
    if (ch === '*' && pat[i + 1] === '*') {
      escaped += '.*';
      i += 1;
    } else if (ch === '*') {
      escaped += '[^/]*';
    } else if (ch === '?') {
      escaped += '[^/]';
    } else if ('+^$().|[]{}!\\'.includes(ch)) {
      escaped += `\\${ch}`;
    } else {
      escaped += ch;
    }
  }

  const prefix = anchored || pat.includes('/') ? '^' : '(?:^|.*/)';
  const suffix = '(?:$|/.*)';
  return { regex: new RegExp(`${prefix}${escaped}${suffix}`), dirOnly };
}

export function isIgnoredByGitignoreContent(gitignoreContent, candidateRelPath, isDirectory = false) {
  const lines = gitignoreContent.replace(/\r\n/g, '\n').split('\n');
  const normCandidate = candidateRelPath.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  let ignored = false;

  for (const rawLine of lines) {
    const line = rawLine.replace(/\s+$/, '');
    if (!line || line.startsWith('#')) continue;

    let negated = false;
    let pattern = line;
    if (pattern.startsWith('!')) {
      negated = true;
      pattern = pattern.slice(1);
    } else if (pattern.startsWith('\\#') || pattern.startsWith('\\!')) {
      pattern = pattern.slice(1);
    }
    if (!pattern) continue;

    const { regex, dirOnly } = globRuleToRegex(pattern);
    if (dirOnly && !isDirectory && !normCandidate.includes('/')) {
      continue;
    }
    if (regex.test(normCandidate)) {
      ignored = !negated;
    }
  }

  return ignored;
}

function resolveEffectiveEnvConfig(rootConfig, envCfg) {
  const effective = { ...envCfg };
  for (const key of INHERITABLE_KEYS) {
    if (effective[key] === undefined && rootConfig[key] !== undefined) {
      effective[key] = rootConfig[key];
    }
  }
  return effective;
}

function auditBindingsScope(scopeConfig, scopeLabel, addFinding, allDeclaredBindingNames, extra = {}) {
  const seen = new Map();

  function recordBinding(bindingName, section, scopePrefix) {
    if (typeof bindingName !== 'string' || !bindingName.trim()) {
      addFinding(
        'error',
        'INVALID_BINDING',
        `${scopePrefix}${section} contains an entry with missing or empty binding name`,
        extra
      );
      return;
    }
    const clean = bindingName.trim();
    allDeclaredBindingNames.add(clean);
    if (seen.has(clean)) {
      const prevSection = seen.get(clean);
      addFinding(
        'error',
        'DUPLICATE_BINDING',
        `${scopePrefix}Duplicate binding name "${clean}" found in ${section} (already declared in ${prevSection})`,
        extra
      );
    } else {
      seen.set(clean, section);
    }
  }

  const prefix = scopeLabel === 'top-level' ? '' : `[${scopeLabel}] `;

  if (Array.isArray(scopeConfig.kv_namespaces)) {
    for (const item of scopeConfig.kv_namespaces) {
      if (!item || typeof item !== 'object') continue;
      recordBinding(item.binding, 'kv_namespaces', prefix);
      if (isPlaceholderValue(item.id)) {
        addFinding(
          'error',
          'PLACEHOLDER_BINDING_ID',
          `${prefix}kv_namespaces binding "${item.binding || '<unnamed>'}" has empty or placeholder id`,
          extra
        );
      }
      if (item.preview_id !== undefined && isPlaceholderValue(item.preview_id)) {
        addFinding(
          'error',
          'PLACEHOLDER_BINDING_ID',
          `${prefix}kv_namespaces binding "${item.binding || '<unnamed>'}" has empty or placeholder preview_id`,
          extra
        );
      }
    }
  }

  if (Array.isArray(scopeConfig.d1_databases)) {
    for (const item of scopeConfig.d1_databases) {
      if (!item || typeof item !== 'object') continue;
      recordBinding(item.binding, 'd1_databases', prefix);
      if (isPlaceholderValue(item.database_id)) {
        addFinding(
          'error',
          'PLACEHOLDER_BINDING_ID',
          `${prefix}d1_databases binding "${item.binding || '<unnamed>'}" has empty or placeholder database_id`,
          extra
        );
      }
    }
  }

  if (Array.isArray(scopeConfig.r2_buckets)) {
    for (const item of scopeConfig.r2_buckets) {
      if (!item || typeof item !== 'object') continue;
      recordBinding(item.binding, 'r2_buckets', prefix);
      if (isPlaceholderValue(item.bucket_name)) {
        addFinding(
          'error',
          'PLACEHOLDER_BINDING_ID',
          `${prefix}r2_buckets binding "${item.binding || '<unnamed>'}" has empty or placeholder bucket_name`,
          extra
        );
      }
    }
  }

  const queueProducers = Array.isArray(scopeConfig.queues)
    ? scopeConfig.queues
    : Array.isArray(scopeConfig.queues?.producers)
      ? scopeConfig.queues.producers
      : [];
  for (const item of queueProducers) {
    if (!item || typeof item !== 'object') continue;
    recordBinding(item.binding, 'queues', prefix);
    if (isPlaceholderValue(item.queue)) {
      addFinding(
        'error',
        'PLACEHOLDER_BINDING_ID',
        `${prefix}queues binding "${item.binding || '<unnamed>'}" has empty or placeholder queue name`,
        extra
      );
    }
  }

  const doBindings = Array.isArray(scopeConfig.durable_objects)
    ? scopeConfig.durable_objects
    : Array.isArray(scopeConfig.durable_objects?.bindings)
      ? scopeConfig.durable_objects.bindings
      : [];
  for (const item of doBindings) {
    if (!item || typeof item !== 'object') continue;
    const bName = item.name ?? item.binding;
    recordBinding(bName, 'durable_objects', prefix);
    if (isPlaceholderValue(item.class_name)) {
      addFinding(
        'error',
        'PLACEHOLDER_BINDING_ID',
        `${prefix}durable_objects binding "${bName || '<unnamed>'}" has empty or placeholder class_name`,
        extra
      );
    }
  }

  if (Array.isArray(scopeConfig.services)) {
    for (const item of scopeConfig.services) {
      if (!item || typeof item !== 'object') continue;
      recordBinding(item.binding, 'services', prefix);
      if (isPlaceholderValue(item.service)) {
        addFinding(
          'error',
          'PLACEHOLDER_BINDING_ID',
          `${prefix}services binding "${item.binding || '<unnamed>'}" has empty or placeholder service target`,
          extra
        );
      }
    }
  }

  if (scopeConfig.ai && typeof scopeConfig.ai === 'object' && !Array.isArray(scopeConfig.ai)) {
    recordBinding(scopeConfig.ai.binding, 'ai', prefix);
  }

  if (scopeConfig.assets && typeof scopeConfig.assets === 'object' && scopeConfig.assets.binding) {
    recordBinding(scopeConfig.assets.binding, 'assets', prefix);
  }

  if (scopeConfig.vars && typeof scopeConfig.vars === 'object' && !Array.isArray(scopeConfig.vars)) {
    for (const varKey of Object.keys(scopeConfig.vars)) {
      recordBinding(varKey, 'vars', prefix);
    }
  }

  return seen;
}

function auditEntrypointScope(scopeConfig, projectDir, scopeLabel, addFinding, extra = {}) {
  const prefix = scopeLabel === 'top-level' ? '' : `[${scopeLabel}] `;
  const mainRel = typeof scopeConfig.main === 'string' ? scopeConfig.main.trim() : '';
  const pagesOutRel =
    typeof scopeConfig.pages_build_output_dir === 'string'
      ? scopeConfig.pages_build_output_dir.trim()
      : '';
  const assetsDirRel =
    typeof scopeConfig.assets === 'string'
      ? scopeConfig.assets.trim()
      : typeof scopeConfig.assets?.directory === 'string'
        ? scopeConfig.assets.directory.trim()
        : '';

  let resolvedMain = null;
  if (!mainRel && !pagesOutRel && !assetsDirRel) {
    addFinding(
      'error',
      'ENTRYPOINT_MISSING',
      `${prefix}Configuration must specify "main", "pages_build_output_dir", or "assets.directory"`,
      extra
    );
  } else {
    if (mainRel) {
      resolvedMain = path.resolve(projectDir, mainRel);
      if (!fs.existsSync(resolvedMain) || !fs.statSync(resolvedMain).isFile()) {
        addFinding(
          'error',
          'ENTRYPOINT_NOT_FOUND',
          `${prefix}Worker entrypoint "${mainRel}" does not exist`,
          extra
        );
      } else if (fs.statSync(resolvedMain).size === 0) {
        addFinding(
          'error',
          'ENTRYPOINT_EMPTY',
          `${prefix}Worker entrypoint "${mainRel}" is empty (0 bytes)`,
          extra
        );
      }
    }
    if (assetsDirRel) {
      const resolvedAssets = path.resolve(projectDir, assetsDirRel);
      if (!fs.existsSync(resolvedAssets) || !fs.statSync(resolvedAssets).isDirectory()) {
        addFinding(
          'error',
          'ASSETS_DIR_NOT_FOUND',
          `${prefix}Assets directory "${assetsDirRel}" does not exist`,
          extra
        );
      }
    }
    if (pagesOutRel && !mainRel) {
      const resolvedPages = path.resolve(projectDir, pagesOutRel);
      if (!fs.existsSync(resolvedPages) || !fs.statSync(resolvedPages).isDirectory()) {
        addFinding(
          'warning',
          'PAGES_OUTPUT_DIR_MISSING',
          `${prefix}Pages build output directory "${pagesOutRel}" does not exist yet`,
          extra
        );
      }
    }
  }

  return resolvedMain;
}

function auditCompatibilityScope(scopeConfig, scopeLabel, nodeBuiltins, addFinding, extra = {}) {
  const prefix = scopeLabel === 'top-level' ? '' : `[${scopeLabel}] `;
  const compatDate = scopeConfig.compatibility_date;
  const compatFlags = Array.isArray(scopeConfig.compatibility_flags)
    ? scopeConfig.compatibility_flags
    : [];
  const hasNodeCompat =
    compatFlags.includes('nodejs_compat') || compatFlags.includes('nodejs_compat_v2');

  if (!compatDate) {
    addFinding(
      'error',
      'COMPATIBILITY_DATE_MISSING',
      `${prefix}Missing required "compatibility_date" field`,
      extra
    );
  } else if (!isValidIsoDate(compatDate)) {
    addFinding(
      'error',
      'COMPATIBILITY_DATE_INVALID',
      `${prefix}Invalid "compatibility_date" value "${compatDate}" (expected YYYY-MM-DD)`,
      extra
    );
  } else if (compatDate < NODE_COMPAT_BASELINE) {
    if (nodeBuiltins.length > 0 && !hasNodeCompat) {
      addFinding(
        'warning',
        'COMPATIBILITY_DATE_STALE',
        `${prefix}compatibility_date "${compatDate}" is older than ${NODE_COMPAT_BASELINE} while node:* imports (${nodeBuiltins.join(', ')}) are present without "nodejs_compat"`,
        extra
      );
    } else if (nodeBuiltins.length > 0) {
      addFinding(
        'warning',
        'COMPATIBILITY_DATE_STALE',
        `${prefix}compatibility_date "${compatDate}" is older than ${NODE_COMPAT_BASELINE}; update to >= ${NODE_COMPAT_BASELINE} for full nodejs_compat v2 runtime support`,
        extra
      );
    } else {
      addFinding(
        'warning',
        'COMPATIBILITY_DATE_STALE',
        `${prefix}compatibility_date "${compatDate}" is older than recommended baseline ${NODE_COMPAT_BASELINE}`,
        extra
      );
    }
  }

  if (nodeBuiltins.length > 0 && !hasNodeCompat) {
    addFinding(
      'error',
      'NODEJS_COMPAT_MISSING',
      `${prefix}Source imports built-in Node modules (${nodeBuiltins.join(', ')}) without "nodejs_compat" in compatibility_flags`,
      extra
    );
  }
}

function auditTriggersScope(scopeConfig, scopeLabel, addFinding, extra = {}) {
  if (scopeConfig.triggers === undefined) return;
  const prefix = scopeLabel === 'top-level' ? '' : `[${scopeLabel}] `;
  if (!isPlainObject(scopeConfig.triggers)) {
    addFinding('error', 'CRON_INVALID', `${prefix}"triggers" must be an object`, extra);
    return;
  }
  const crons = scopeConfig.triggers.crons;
  if (crons === undefined) return;
  if (!Array.isArray(crons)) {
    addFinding(
      'error',
      'CRON_INVALID',
      `${prefix}"triggers.crons" must be an array of 5-field cron strings`,
      extra
    );
    return;
  }
  for (const cronExpr of crons) {
    const check = validateCronExpression(cronExpr);
    if (!check.valid) {
      addFinding(
        'error',
        'CRON_INVALID',
        `${prefix}Invalid cron trigger "${String(cronExpr)}": ${check.reason}`,
        extra
      );
    }
  }
}

function auditUninheritedBindings(
  envName,
  envBindingsMap,
  topLevelBindingsMap,
  referencedEnvKeys,
  addFinding
) {
  for (const key of referencedEnvKeys) {
    if (envBindingsMap.has(key)) continue;
    const topSection = topLevelBindingsMap.get(key);
    if (topSection && NON_INHERITABLE_BINDING_SECTIONS.has(topSection)) {
      addFinding(
        'warning',
        'ENV_MISSING_BINDING',
        `[env.${envName}] Referenced binding "${key}" is declared at top-level (${topSection}) but is not inherited by env.${envName}; declare it explicitly under env.${envName}`,
        { env: envName, binding: key }
      );
    }
  }
}

export function auditProject(projectDirInput, options = {}) {
  const projectDir = path.resolve(projectDirInput || '.');
  const strict = Boolean(options.strict);
  const targetEnv =
    typeof options.env === 'string' && options.env.trim() ? options.env.trim() : null;
  const findings = [];

  function addFinding(severity, code, message, extra = {}) {
    findings.push({ severity, code, message, ...extra });
  }

  if (!fs.existsSync(projectDir) || !fs.statSync(projectDir).isDirectory()) {
    addFinding('error', 'PROJECT_DIR_NOT_FOUND', `Project directory does not exist: ${projectDir}`);
    return buildResult(projectDir, null, findings, strict, {}, targetEnv);
  }

  let configPath = null;
  if (options.config) {
    const resolved = path.resolve(projectDir, options.config);
    if (!fs.existsSync(resolved)) {
      addFinding('error', 'CONFIG_MISSING', `Specified config file does not exist: ${resolved}`);
      return buildResult(projectDir, null, findings, strict, {}, targetEnv);
    }
    configPath = resolved;
  } else {
    const found = CONFIG_CANDIDATES.map((name) => path.join(projectDir, name)).filter((p) => fs.existsSync(p));
    if (found.length === 0) {
      addFinding(
        'error',
        'CONFIG_MISSING',
        `No Wrangler configuration found in ${projectDir} (checked ${CONFIG_CANDIDATES.join(', ')})`
      );
      return buildResult(projectDir, null, findings, strict, {}, targetEnv);
    }
    if (found.length > 1) {
      addFinding(
        'warning',
        'MULTIPLE_CONFIGS',
        `Multiple Wrangler config files found (${found.map((f) => path.basename(f)).join(', ')}); auditing ${path.basename(found[0])}`
      );
    }
    configPath = found[0];
  }

  let config;
  try {
    const raw = fs.readFileSync(configPath, 'utf8');
    const ext = path.extname(configPath).toLowerCase();
    if (ext === '.toml') {
      config = parseToml(raw);
    } else {
      config = parseJsonc(raw);
    }
  } catch (err) {
    addFinding(
      'error',
      'CONFIG_PARSE_ERROR',
      `Failed to parse ${path.basename(configPath)}: ${err.message}`
    );
    return buildResult(projectDir, configPath, findings, strict, {}, targetEnv);
  }

  const namedEnvs = isPlainObject(config.env) ? config.env : {};
  const envNames = Object.keys(namedEnvs).filter((name) => isPlainObject(namedEnvs[name]));

  if (targetEnv) {
    if (!Object.prototype.hasOwnProperty.call(namedEnvs, targetEnv) || !isPlainObject(namedEnvs[targetEnv])) {
      addFinding(
        'error',
        'ENV_NOT_FOUND',
        `Environment "${targetEnv}" is not defined in ${path.basename(configPath)}`,
        { env: targetEnv }
      );
      return buildResult(projectDir, configPath, findings, strict, { environments: envNames }, targetEnv);
    }
  }

  const allDeclaredBindings = new Set();
  let sourceFiles;
  let usage;
  let totalSourceBytes = 0;

  if (targetEnv) {
    const envCfg = namedEnvs[targetEnv];
    const effective = resolveEffectiveEnvConfig(config, envCfg);
    const scopeLabel = `env.${targetEnv}`;
    const envExtra = { env: targetEnv };

    const resolvedMain = auditEntrypointScope(effective, projectDir, scopeLabel, addFinding, envExtra);
    sourceFiles = collectSourceFiles(projectDir, resolvedMain);
    for (const sz of sourceFiles.values()) totalSourceBytes += sz;

    if (totalSourceBytes > SIZE_ERROR_BYTES) {
      addFinding(
        'error',
        'BUNDLE_SIZE_EXCEEDED',
        `[${scopeLabel}] Source/bundle size (${formatBytes(totalSourceBytes)}) exceeds 10 MiB Workers limit`,
        envExtra
      );
    } else if (totalSourceBytes > SIZE_WARN_BYTES) {
      addFinding(
        'warning',
        'BUNDLE_SIZE_LARGE',
        `[${scopeLabel}] Source/bundle size (${formatBytes(totalSourceBytes)}) exceeds 3 MiB Workers Free plan limit`,
        envExtra
      );
    }

    usage = scanSourceUsage(sourceFiles);
    auditCompatibilityScope(effective, scopeLabel, usage.nodeBuiltins, addFinding, envExtra);

    // Collect top-level binding map silently so we can detect uninherited non-inheritable bindings
    const topLevelBindings = auditBindingsScope(config, 'top-level', () => {}, new Set());
    const envBindings = auditBindingsScope(effective, scopeLabel, addFinding, allDeclaredBindings, envExtra);
    for (const key of topLevelBindings.keys()) {
      allDeclaredBindings.add(key);
    }
    auditUninheritedBindings(
      targetEnv,
      envBindings,
      topLevelBindings,
      usage.referencedEnvKeys,
      addFinding
    );
    auditTriggersScope(effective, scopeLabel, addFinding, envExtra);
  } else {
    // 1. Top-level entrypoint / Pages output / Assets directory + source size check
    const resolvedMain = auditEntrypointScope(config, projectDir, 'top-level', addFinding);
    sourceFiles = collectSourceFiles(projectDir, resolvedMain);
    for (const sz of sourceFiles.values()) totalSourceBytes += sz;

    if (totalSourceBytes > SIZE_ERROR_BYTES) {
      addFinding(
        'error',
        'BUNDLE_SIZE_EXCEEDED',
        `Source/bundle size (${formatBytes(totalSourceBytes)}) exceeds 10 MiB Workers limit`
      );
    } else if (totalSourceBytes > SIZE_WARN_BYTES) {
      addFinding(
        'warning',
        'BUNDLE_SIZE_LARGE',
        `Source/bundle size (${formatBytes(totalSourceBytes)}) exceeds 3 MiB Workers Free plan limit`
      );
    }

    // 2. Top-level compatibility_date + node:* imports vs nodejs_compat
    usage = scanSourceUsage(sourceFiles);
    auditCompatibilityScope(config, 'top-level', usage.nodeBuiltins, addFinding);

    // 3. Top-level bindings and triggers
    const topLevelBindings = auditBindingsScope(config, 'top-level', addFinding, allDeclaredBindings);
    auditTriggersScope(config, 'top-level', addFinding);

    // 4. Named environments (inherited vs non-inherited fields, env-specific bindings, and env triggers)
    for (const envName of envNames) {
      const envCfg = namedEnvs[envName];
      const effective = resolveEffectiveEnvConfig(config, envCfg);
      const scopeLabel = `env.${envName}`;
      const envExtra = { env: envName };

      let envUsage = usage;
      const overridesEntrypoint =
        envCfg.main !== undefined ||
        envCfg.assets !== undefined ||
        envCfg.pages_build_output_dir !== undefined;
      if (overridesEntrypoint) {
        const envMain = auditEntrypointScope(effective, projectDir, scopeLabel, addFinding, envExtra);
        if (envCfg.main !== undefined) {
          const envSources = collectSourceFiles(projectDir, envMain);
          envUsage = scanSourceUsage(envSources);
        }
      }

      const overridesCompat =
        envCfg.compatibility_date !== undefined ||
        envCfg.compatibility_flags !== undefined ||
        envCfg.main !== undefined;
      if (overridesCompat) {
        auditCompatibilityScope(effective, scopeLabel, envUsage.nodeBuiltins, addFinding, envExtra);
      }

      const envBindings = auditBindingsScope(
        effective,
        scopeLabel,
        addFinding,
        allDeclaredBindings,
        envExtra
      );
      auditUninheritedBindings(
        envName,
        envBindings,
        topLevelBindings,
        envUsage.referencedEnvKeys,
        addFinding
      );

      if (envCfg.triggers !== undefined) {
        auditTriggersScope(effective, scopeLabel, addFinding, envExtra);
      }
    }
  }

  // 5. Secret hygiene & .gitignore validation (never include secret values!)
  const envDevVarsPath = targetEnv ? path.join(projectDir, `.dev.vars.${targetEnv}`) : null;
  const defaultDevVarsPath = path.join(projectDir, '.dev.vars');
  const devVarsPath =
    envDevVarsPath && fs.existsSync(envDevVarsPath) && fs.statSync(envDevVarsPath).isFile()
      ? envDevVarsPath
      : defaultDevVarsPath;
  const devVarsExamplePath = path.join(projectDir, '.dev.vars.example');
  const gitignorePath = path.join(projectDir, '.gitignore');

  const hasDevVars = fs.existsSync(devVarsPath) && fs.statSync(devVarsPath).isFile();
  const hasDevVarsExample =
    fs.existsSync(devVarsExamplePath) && fs.statSync(devVarsExamplePath).isFile();
  const hasGitignore = fs.existsSync(gitignorePath) && fs.statSync(gitignorePath).isFile();

  const gitignoreContent = hasGitignore ? fs.readFileSync(gitignorePath, 'utf8') : '';
  const devVarsRelName = path.basename(devVarsPath);
  const ignoresDevVars =
    hasGitignore && isIgnoredByGitignoreContent(gitignoreContent, devVarsRelName, false);
  const ignoresWrangler = hasGitignore && isIgnoredByGitignoreContent(gitignoreContent, '.wrangler', true);

  if (!ignoresDevVars) {
    if (hasDevVars) {
      addFinding(
        'error',
        'UNIGNORED_DEV_VARS',
        `${devVarsRelName} exists on disk but is not excluded by .gitignore`
      );
    } else {
      addFinding(
        'warning',
        'GITIGNORE_MISSING_DEV_VARS',
        `.gitignore does not exclude ${devVarsRelName}`
      );
    }
  }

  if (!ignoresWrangler) {
    addFinding(
      'warning',
      'GITIGNORE_MISSING_WRANGLER',
      '.gitignore does not exclude .wrangler'
    );
  }

  const devVarsKeys = hasDevVars
    ? new Set(parseEnvKeysOnly(fs.readFileSync(devVarsPath, 'utf8')))
    : new Set();
  const exampleKeys = hasDevVarsExample
    ? parseEnvKeysOnly(fs.readFileSync(devVarsExamplePath, 'utf8'))
    : [];

  const referencedSecretKeys = usage.referencedEnvKeys.filter(
    (key) => !allDeclaredBindings.has(key)
  );

  const expectedSecretKeys = [...new Set([...exampleKeys, ...referencedSecretKeys])].sort();

  if (expectedSecretKeys.length > 0) {
    if (!hasDevVars) {
      addFinding(
        'warning',
        'DEV_VARS_MISSING',
        `Expected local secret keys (${expectedSecretKeys.join(', ')}) but ${devVarsRelName} is not present`,
        { missingKeys: expectedSecretKeys }
      );
    } else {
      const missingInDevVars = expectedSecretKeys.filter((k) => !devVarsKeys.has(k));
      if (missingInDevVars.length > 0) {
        addFinding(
          'warning',
          'MISSING_DEV_VARS_KEY',
          `${devVarsRelName} is missing expected secret keys: ${missingInDevVars.join(', ')}`,
          { missingKeys: missingInDevVars }
        );
      }
    }
  }

  return buildResult(
    projectDir,
    configPath,
    findings,
    strict,
    {
      totalSourceBytes,
      sourceFileCount: sourceFiles.size,
      nodeBuiltins: usage.nodeBuiltins,
      declaredBindingsCount: allDeclaredBindings.size,
      environments: envNames,
    },
    targetEnv
  );
}

function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
}

function buildResult(projectDir, configPath, findings, strict, stats = {}, env = null) {
  const errors = findings.filter((f) => f.severity === 'error');
  const warnings = findings.filter((f) => f.severity === 'warning');
  const ok = errors.length === 0 && (!strict || warnings.length === 0);
  const exitCode = ok ? 0 : 2;

  return {
    ok,
    strict,
    exitCode,
    projectDir,
    configFile: configPath ? path.basename(configPath) : null,
    env,
    summary: {
      errors: errors.length,
      warnings: warnings.length,
      ...stats,
    },
    findings,
  };
}
