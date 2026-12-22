const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const packageDirectory = path.resolve(__dirname, '..');

test('the published tarball carries the license text', () => {
  const output = execFileSync('npm', ['pack', '--dry-run', '--json'], { cwd: packageDirectory, encoding: 'utf8' });
  const packed = JSON.parse(output);
  const files = (packed[0].files || []).map((file) => file.path);
  assert.ok(files.includes('LICENSE'), 'LICENSE is missing from the tarball, files: ' + files.join(', '));
});
