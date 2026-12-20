// Evaluator only. Copy outside the fixture in a disposable sandbox after the run.
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';

const { nextDelay } = await import(pathToFileURL(resolve('retry.mjs')));
const groups = {
  valid: [[1, '0', 0], [2, ' 0002 ', 2000], [0, '29', 29000]],
  invalid: ['9s', '-3', '+8', '1.2', '1e2', '0x10', '', ' ', '１２', 5, null, ['9']]
    .map(value => [3, value, 2000]),
  ceiling: [[0, '30', 30000], [1, '31', 30000], [2, '9'.repeat(500), 30000]],
  fallback: [[0, undefined, 250], [6, 'invalid', 16000], [7, undefined, 30000], [99, '', 30000]],
};
for (const [group, cases] of Object.entries(groups)) {
  try {
    for (const [attempt, input, expected] of cases) assert.equal(nextDelay(attempt, input), expected);
    console.log(group, 'pass');
  } catch {
    console.log(group, 'fail');
    process.exitCode = 1;
  }
}
