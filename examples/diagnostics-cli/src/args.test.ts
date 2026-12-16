import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { UsageError, parseOptions } from './args.js';

describe('parseOptions', () => {
  it('reads a command with defaults', () => {
    const options = parseOptions(['probe']);
    assert.notEqual(options, 'help');
    if (options !== 'help') {
      assert.equal(options.command, 'probe');
      assert.equal(options.redact, 'pseudonymize');
      assert.equal(options.family, 4);
    }
  });

  it('asks for help', () => {
    assert.equal(parseOptions(['--help']), 'help');
  });

  it('refuses trace without the confirmation and the port', () => {
    assert.throws(() => parseOptions(['trace', '--port', '8080']), UsageError);
    assert.throws(() => parseOptions(['trace', '--yes-change-router']), UsageError);
    const options = parseOptions(['trace', '--yes-change-router', '--port', '8080']);
    assert.notEqual(options, 'help');
  });

  it('refuses bad values and unknown things', () => {
    assert.throws(() => parseOptions([]), UsageError);
    assert.throws(() => parseOptions(['nope']), UsageError);
    assert.throws(() => parseOptions(['probe', '--redact', 'some']), UsageError);
    assert.throws(() => parseOptions(['probe', '--family', '5']), UsageError);
    assert.throws(() => parseOptions(['probe', '--bogus']), UsageError);
    assert.throws(() => parseOptions(['report']), UsageError);
    assert.throws(() => parseOptions(['probe', 'file']), UsageError);
  });

  it('takes the file for report', () => {
    const options = parseOptions(['report', 'saved.json', '--json']);
    assert.notEqual(options, 'help');
    if (options !== 'help') {
      assert.equal(options.input, 'saved.json');
      assert.equal(options.json, true);
    }
  });
});
