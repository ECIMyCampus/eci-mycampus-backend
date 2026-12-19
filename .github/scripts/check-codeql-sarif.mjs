import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export const HIGH_SECURITY_SEVERITY = 7.0;
export const CRITICAL_SECURITY_SEVERITY = 9.0;

/**
 * Resolve all `.sarif` files from either a single file path or a directory path.
 */
export function collectSarifFiles(targetPath) {
  if (!targetPath || !fs.existsSync(targetPath)) {
    throw new Error(`CodeQL SARIF path does not exist: ${targetPath ?? '(empty)'}`);
  }

  const stat = fs.statSync(targetPath);
  if (stat.isFile()) {
    return [targetPath];
  }

  const files = [];
  for (const entry of fs.readdirSync(targetPath, { withFileTypes: true })) {
    const fullPath = path.join(targetPath, entry.name);
    if (entry.isDirectory()) {
      files.push(...collectSarifFiles(fullPath));
    } else if (entry.isFile() && entry.name.endsWith('.sarif')) {
      files.push(fullPath);
    }
  }
  return files.sort();
}

function parseSecuritySeverity(value) {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number.parseFloat(value);
    if (Number.isFinite(parsed)) {
      return parsed;
    }
  }
  return null;
}

function buildRuleLookup(run) {
  const rulesById = new Map();
  const driverRules = Array.isArray(run?.tool?.driver?.rules) ? run.tool.driver.rules : [];
  const extensions = Array.isArray(run?.tool?.extensions) ? run.tool.extensions : [];

  for (const rule of driverRules) {
    if (rule?.id) {
      rulesById.set(rule.id, rule);
    }
  }

  for (const extension of extensions) {
    const extRules = Array.isArray(extension?.rules) ? extension.rules : [];
    for (const rule of extRules) {
      if (rule?.id && !rulesById.has(rule.id)) {
        rulesById.set(rule.id, rule);
      }
    }
  }

  return { rulesById, driverRules, extensions };
}

function resolveRule(result, lookup) {
  const ruleId = result?.ruleId ?? result?.rule?.id ?? null;

  const toolComponentIndex = result?.rule?.toolComponent?.index;
  const ruleIndex = result?.rule?.index ?? result?.ruleIndex;
  if (Number.isInteger(toolComponentIndex) && Number.isInteger(ruleIndex)) {
    const ext = lookup.extensions[toolComponentIndex];
    const extRule = ext?.rules?.[ruleIndex];
    if (extRule) {
      return extRule;
    }
  }

  if (Number.isInteger(ruleIndex) && lookup.driverRules[ruleIndex]) {
    return lookup.driverRules[ruleIndex];
  }

  if (ruleId && lookup.rulesById.has(ruleId)) {
    return lookup.rulesById.get(ruleId);
  }

  return null;
}

function classifyFinding(result, rule, minSecuritySeverity) {
  const securitySeverity =
    parseSecuritySeverity(result?.properties?.['security-severity']) ??
    parseSecuritySeverity(rule?.properties?.['security-severity']);

  const level = (result?.level ?? rule?.defaultConfiguration?.level ?? '').toLowerCase();
  const problemSeverity = (rule?.properties?.['problem.severity'] ?? '').toLowerCase();

  if (securitySeverity !== null) {
    if (securitySeverity >= CRITICAL_SECURITY_SEVERITY) {
      return {
        severity: 'CRITICAL',
        score: securitySeverity,
        blocking: securitySeverity >= minSecuritySeverity,
      };
    }
    if (securitySeverity >= HIGH_SECURITY_SEVERITY) {
      return {
        severity: 'HIGH',
        score: securitySeverity,
        blocking: securitySeverity >= minSecuritySeverity,
      };
    }
    if (securitySeverity >= 4.0) {
      return { severity: 'MEDIUM', score: securitySeverity, blocking: false };
    }
    return { severity: 'LOW', score: securitySeverity, blocking: false };
  }

  if (level === 'error' || problemSeverity === 'error') {
    return { severity: 'HIGH (error-level fallback)', score: null, blocking: true };
  }
  if (level === 'warning' || problemSeverity === 'warning') {
    return { severity: 'MEDIUM (warning-level fallback)', score: null, blocking: false };
  }
  return { severity: 'LOW', score: null, blocking: false };
}

function extractLocation(result) {
  const loc = result?.locations?.[0]?.physicalLocation;
  const uri = loc?.artifactLocation?.uri ?? 'unknown';
  const line = loc?.region?.startLine;
  return Number.isInteger(line) ? `${uri}:${line}` : uri;
}

function sanitizeMessage(text) {
  return String(text ?? 'No message provided')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 200);
}

/**
 * Evaluate CodeQL SARIF documents and classify blocking HIGH/CRITICAL findings.
 * Fails closed when files are missing, unreadable, malformed, or contain no runs.
 */
export function evaluateCodeqlSarif(targetPath, options = {}) {
  const minSecuritySeverity = options.minSecuritySeverity ?? HIGH_SECURITY_SEVERITY;
  const files = collectSarifFiles(targetPath);
  if (files.length === 0) {
    throw new Error(`No .sarif files found at: ${targetPath}`);
  }

  let totalRuns = 0;
  let totalFindings = 0;
  const counts = { CRITICAL: 0, HIGH: 0, MEDIUM: 0, LOW: 0 };
  const blockingFindings = [];

  for (const filePath of files) {
    const raw = fs.readFileSync(filePath, 'utf8');
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch (error) {
      throw new Error(`Invalid JSON in CodeQL SARIF file ${filePath}: ${error.message}`);
    }

    if (!Array.isArray(parsed?.runs) || parsed.runs.length === 0) {
      throw new Error(`CodeQL SARIF file contains no runs: ${filePath}`);
    }

    for (const run of parsed.runs) {
      totalRuns += 1;
      const lookup = buildRuleLookup(run);
      const results = Array.isArray(run?.results) ? run.results : [];

      for (const result of results) {
        totalFindings += 1;
        const rule = resolveRule(result, lookup);
        const ruleId = result?.ruleId ?? result?.rule?.id ?? rule?.id ?? 'unknown-rule';
        const classification = classifyFinding(result, rule, minSecuritySeverity);

        if (classification.severity.startsWith('CRITICAL')) counts.CRITICAL += 1;
        else if (classification.severity.startsWith('HIGH')) counts.HIGH += 1;
        else if (classification.severity.startsWith('MEDIUM')) counts.MEDIUM += 1;
        else counts.LOW += 1;

        if (classification.blocking) {
          blockingFindings.push({
            file: path.basename(filePath),
            ruleId,
            severity: classification.severity,
            score: classification.score,
            location: extractLocation(result),
            message: sanitizeMessage(result?.message?.text),
          });
        }
      }
    }
  }

  return {
    filesScanned: files.length,
    totalRuns,
    totalFindings,
    counts,
    blockingFindings,
    passed: blockingFindings.length === 0,
  };
}

function main() {
  const targetPath = process.argv[2];
  try {
    const report = evaluateCodeqlSarif(targetPath);
    console.log(
      `CodeQL SARIF gate summary: files=${report.filesScanned}, runs=${report.totalRuns}, total=${report.totalFindings}, CRITICAL=${report.counts.CRITICAL}, HIGH=${report.counts.HIGH}, MEDIUM=${report.counts.MEDIUM}, LOW=${report.counts.LOW}`
    );

    if (!report.passed) {
      console.error(
        `CodeQL blocking gate FAILED: detected ${report.blockingFindings.length} HIGH/CRITICAL finding(s):`
      );
      for (const finding of report.blockingFindings) {
        const scoreLabel = finding.score !== null ? ` (security-severity=${finding.score})` : '';
        console.error(
          `  - [${finding.severity}]${scoreLabel} ${finding.ruleId} at ${finding.location}: ${finding.message}`
        );
      }
      process.exitCode = 1;
      return;
    }

    console.log('CodeQL blocking gate PASSED: 0 HIGH/CRITICAL findings.');
  } catch (error) {
    console.error(`CodeQL blocking gate ERROR (fail-closed): ${error.message}`);
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main();
}
