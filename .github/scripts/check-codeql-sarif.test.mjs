import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { evaluateCodeqlSarif } from './check-codeql-sarif.mjs';

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codeql-gate-test-'));
  try {
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function writeSarif(dir, name, content) {
  const filePath = path.join(dir, name);
  fs.writeFileSync(filePath, JSON.stringify(content, null, 2), 'utf8');
  return filePath;
}

test('passes on clean SARIF with zero results', () => {
  withTempDir((dir) => {
    writeSarif(dir, 'javascript.sarif', {
      version: '2.1.0',
      runs: [{ tool: { driver: { name: 'CodeQL', rules: [] } }, results: [] }],
    });

    const report = evaluateCodeqlSarif(dir);
    assert.equal(report.passed, true);
    assert.equal(report.totalFindings, 0);
    assert.equal(report.blockingFindings.length, 0);
  });
});

test('passes on MEDIUM and LOW security-severity findings', () => {
  withTempDir((dir) => {
    writeSarif(dir, 'javascript.sarif', {
      version: '2.1.0',
      runs: [
        {
          tool: {
            driver: {
              name: 'CodeQL',
              rules: [
                { id: 'js/medium-issue', properties: { 'security-severity': '5.3' } },
                { id: 'js/low-issue', properties: { 'security-severity': '2.1' } },
              ],
            },
          },
          results: [
            { ruleId: 'js/medium-issue', level: 'warning', message: { text: 'Medium' } },
            { ruleId: 'js/low-issue', level: 'note', message: { text: 'Low' } },
          ],
        },
      ],
    });

    const report = evaluateCodeqlSarif(dir);
    assert.equal(report.passed, true);
    assert.equal(report.counts.MEDIUM, 1);
    assert.equal(report.counts.LOW, 1);
    assert.equal(report.blockingFindings.length, 0);
  });
});

test('blocks HIGH findings defined in tool.extensions rules', () => {
  withTempDir((dir) => {
    writeSarif(dir, 'javascript.sarif', {
      version: '2.1.0',
      runs: [
        {
          tool: {
            driver: { name: 'CodeQL', rules: [] },
            extensions: [
              {
                name: 'codeql/javascript-queries',
                rules: [
                  {
                    id: 'js/sql-injection',
                    properties: { 'security-severity': '8.8' },
                  },
                ],
              },
            ],
          },
          results: [
            {
              ruleId: 'js/sql-injection',
              level: 'error',
              rule: { id: 'js/sql-injection', index: 0, toolComponent: { index: 0 } },
              locations: [
                {
                  physicalLocation: {
                    artifactLocation: { uri: 'src/example.ts' },
                    region: { startLine: 42 },
                  },
                },
              ],
              message: { text: 'Database query depends on a user-provided value.' },
            },
          ],
        },
      ],
    });

    const report = evaluateCodeqlSarif(dir);
    assert.equal(report.passed, false);
    assert.equal(report.counts.HIGH, 1);
    assert.equal(report.blockingFindings.length, 1);
    assert.equal(report.blockingFindings[0].ruleId, 'js/sql-injection');
    assert.equal(report.blockingFindings[0].location, 'src/example.ts:42');
  });
});

test('blocks CRITICAL findings with security-severity >= 9.0', () => {
  withTempDir((dir) => {
    writeSarif(dir, 'javascript.sarif', {
      version: '2.1.0',
      runs: [
        {
          tool: {
            driver: {
              name: 'CodeQL',
              rules: [{ id: 'js/command-line-injection', properties: { 'security-severity': '9.8' } }],
            },
          },
          results: [
            {
              ruleId: 'js/command-line-injection',
              level: 'error',
              message: { text: 'Command injection.' },
            },
          ],
        },
      ],
    });

    const report = evaluateCodeqlSarif(dir);
    assert.equal(report.passed, false);
    assert.equal(report.counts.CRITICAL, 1);
    assert.equal(report.blockingFindings[0].severity, 'CRITICAL');
  });
});

test('blocks error-level finding when security-severity metadata is absent', () => {
  withTempDir((dir) => {
    writeSarif(dir, 'javascript.sarif', {
      version: '2.1.0',
      runs: [
        {
          tool: { driver: { name: 'CodeQL', rules: [{ id: 'js/custom-error' }] } },
          results: [{ ruleId: 'js/custom-error', level: 'error', message: { text: 'Critical error' } }],
        },
      ],
    });

    const report = evaluateCodeqlSarif(dir);
    assert.equal(report.passed, false);
    assert.equal(report.counts.HIGH, 1);
  });
});

test('fails closed when SARIF directory is empty, missing, or malformed', () => {
  withTempDir((dir) => {
    assert.throws(() => evaluateCodeqlSarif(path.join(dir, 'missing')), /does not exist/);
    assert.throws(() => evaluateCodeqlSarif(dir), /No \.sarif files found/);

    const badFile = path.join(dir, 'broken.sarif');
    fs.writeFileSync(badFile, '{not-json', 'utf8');
    assert.throws(() => evaluateCodeqlSarif(badFile), /Invalid JSON/);

    writeSarif(dir, 'empty-runs.sarif', { version: '2.1.0', runs: [] });
    assert.throws(() => evaluateCodeqlSarif(path.join(dir, 'empty-runs.sarif')), /no runs/);
  });
});
