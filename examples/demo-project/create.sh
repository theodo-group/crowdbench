#!/usr/bin/env bash
# Creates a demo CrowdBench project: a tiny JS library as a git repo with two commits
# (task start, reference solution) and a case for the add-string-helper eval.
#   usage: create.sh <dir> [contributor]
set -euo pipefail
DIR="$1"; CONTRIBUTOR="${2:-demo}"
rm -rf "$DIR"; mkdir -p "$DIR/src" "$DIR/test"; cd "$DIR"
export GIT_AUTHOR_NAME=demo GIT_AUTHOR_EMAIL=demo@example.com GIT_COMMITTER_NAME=demo GIT_COMMITTER_EMAIL=demo@example.com

cat > package.json <<'JSON'
{ "name": "demo-strings", "version": "1.0.0", "type": "module", "scripts": { "test": "node --test" } }
JSON
cat > src/strings.js <<'JS'
/**
 * Uppercases the first character of a string.
 * @param {string} text - The input string.
 * @returns {string} The string with its first character uppercased.
 */
export function capitalize(text) {
  return text.charAt(0).toUpperCase() + text.slice(1);
}
JS
cat > test/capitalize.test.js <<'JS'
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { capitalize } from '../src/strings.js';

test('capitalize', () => {
  assert.equal(capitalize('hello'), 'Hello');
  assert.equal(capitalize(''), '');
});
JS
printf 'node_modules/\n.crowdbench/local/\n' > .gitignore
git init -q -b main && git add -A && git commit -q -m "initial"
INITIAL=$(git rev-parse HEAD)

cat >> src/strings.js <<'JS'

/**
 * Converts a string to a URL slug.
 * @param {string} text - The input string.
 * @returns {string} Lowercase words joined by single dashes.
 */
export function slugify(text) {
  return text
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}
JS
git add -A && git commit -q -m "add slugify"
SOLUTION=$(git rev-parse HEAD)

mkdir -p .crowdbench/cases .crowdbench/checks/slugify
cat > .crowdbench/config.yaml <<YAML
contributor: $CONTRIBUTOR
maxEgress: judgment
YAML
# The check is visible and editable here; CrowdBench copies it into the workspace only after the agent stops.
cat > .crowdbench/checks/slugify/slugify.test.js <<'JS'
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { slugify } from '../../../src/strings.js';

test('slugify', () => {
  assert.equal(slugify('Hello World'), 'hello-world');
  assert.equal(slugify('  Déjà vu -- again!  '), 'd-j-vu-again');
  assert.equal(slugify('already-a-slug'), 'already-a-slug');
  assert.equal(slugify('---'), '');
});
JS
cat > .crowdbench/cases/slugify.yaml <<YAML
id: slugify
eval: add-string-helper
initialState: $INITIAL
vars:
  fn: slugify
  file: src/strings.js
  behavior: >-
    convert a string to a URL slug — lowercase, trim, replace every run of characters
    other than a-z and 0-9 with a single dash, and strip leading/trailing dashes
test: node --test .crowdbench/checks/slugify/slugify.test.js
endState:
  ref: $SOLUTION
egress: judgment
YAML
git add -A && git commit -q -m "crowdbench case"
echo "demo project created in $DIR (initial $INITIAL, solution $SOLUTION)"
