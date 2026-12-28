import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync, mkdirSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ReviewCommentStore } from './reviewComments';

/**
 * Ticket #469 — the Core retention of review comments.
 *
 * The store is the seam: a reader creates and rereads comments through it,
 * after reopening included, and every comment stays attached to the target it
 * annotates inside its own Tour Workspace. These tests drive the store exactly
 * as a reader does — through its public create/list/get — never through the
 * file it persists to, except where the persistence shape itself is the
 * behavior under test.
 */

// The canonical workspace is the native real path (ADR 0037), so the fixture
// roots are resolved once, as the other suites that compare absolute paths do.
const root = (prefix: string): string => realpathSync.native(mkdtempSync(join(tmpdir(), prefix)));

/** A store whose file lives under each workspace, as the readers wire it. */
function storeAt(directory: string, ids: string[] = []): ReviewCommentStore {
  let counter = 0;
  return new ReviewCommentStore({
    storagePath: workspace => join(workspace, '.git', 'codetour', 'review-comments.json'),
    newId: () => ids[counter++] ?? `id-${counter}`,
    now: () => '2026-12-28T10:00:00.000Z'
  });
}

const TARGET = { tourId: 'file:///architecture.tour', stepIndex: 0, file: 'src/pipeline.ts', line: 70 };

test('a created comment is reread after reopening, attached to its target', () => {
  const workspace = root('codetour-review-reopen-');
  try {
    const store = storeAt(workspace, ['c1', 'c2']);
    const created = store.add(workspace, { target: TARGET, body: '  This loop looks quadratic.  ' });
    assert.equal(created.id, 'c1');
    assert.equal(created.body, 'This loop looks quadratic.', 'the body is stored trimmed');
    assert.equal(created.createdAt, '2026-12-28T10:00:00.000Z');
    assert.deepEqual(created.target, TARGET);

    store.add(workspace, {
      target: { tourId: TARGET.tourId, stepIndex: 1, file: 'src/pipeline.ts', line: 120 },
      body: 'Should this be a separate function?'
    });

    // Reopening: a fresh store over the same workspace rereads what the
    // previous one wrote — retention does not live in process memory.
    const reopened = storeAt(workspace);
    const all = reopened.list(workspace);
    assert.equal(all.length, 2, 'both comments survive the reopening');
    assert.deepEqual(all.map(comment => comment.id), ['c1', 'c2'], 'oldest first');
    assert.equal(all[0].body, 'This loop looks quadratic.');
    assert.equal(reopened.get(workspace, 'c2')?.body, 'Should this be a separate function?');
    assert.equal(reopened.get(workspace, 'never-written'), undefined);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test('comments attach to the exact target: a Tour Step filter never returns another Step\'s', () => {
  const workspace = root('codetour-review-target-');
  try {
    const store = storeAt(workspace, ['c1', 'c2', 'c3']);
    store.add(workspace, { target: TARGET, body: 'On the first step.' });
    // The same file, another step of the same Tour: a different target.
    store.add(workspace, {
      target: { tourId: TARGET.tourId, stepIndex: 1, file: 'src/pipeline.ts', line: 120 },
      body: 'On the second step.'
    });
    // Another Tour entirely.
    store.add(workspace, {
      target: { tourId: 'file:///other.tour', stepIndex: 0, file: 'src/pipeline.ts', line: 70 },
      body: 'On another Tour.'
    });

    const first = store.list(workspace, { tourId: TARGET.tourId, stepIndex: 0 });
    assert.deepEqual(first.map(comment => comment.body), ['On the first step.']);
    const second = store.list(workspace, { tourId: TARGET.tourId, stepIndex: 1 });
    assert.deepEqual(second.map(comment => comment.body), ['On the second step.']);
    assert.deepEqual(
      store.list(workspace, { tourId: 'file:///other.tour', stepIndex: 0 }).map(comment => comment.body),
      ['On another Tour.']
    );
    assert.deepEqual(store.list(workspace, { tourId: TARGET.tourId, stepIndex: 7 }), []);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test('two workspaces with identical Tour ids keep their comments apart, and one workspace answers under every spelling', () => {
  const parent = root('codetour-review-isolation-');
  const workspaceA = join(parent, 'a');
  const workspaceB = join(parent, 'b');
  mkdirSync(workspaceA);
  mkdirSync(workspaceB);
  const link = join(parent, 'linked');
  symlinkSync(workspaceA, link, 'dir');
  try {
    const store = storeAt(parent, ['c1', 'c2']);
    store.add(workspaceA, { target: TARGET, body: 'Workspace A comment.' });
    store.add(workspaceB, { target: TARGET, body: 'Workspace B comment.' });

    assert.deepEqual(
      store.list(workspaceA).map(comment => comment.body),
      ['Workspace A comment.'],
      'workspace A holds only its own comment, under an identical Tour id'
    );
    assert.deepEqual(store.list(workspaceB).map(comment => comment.body), ['Workspace B comment.']);

    // One workspace, two spellings: the canonical spelling (ADR 0037) decides
    // where the comments live, so a symlinked root rereads the same comments.
    assert.deepEqual(
      store.list(link).map(comment => comment.body),
      ['Workspace A comment.'],
      'a symlinked spelling of workspace A rereads its comments'
    );
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

test('the store hands the canonical workspace spelling to its storage path', () => {
  const parent = root('codetour-review-canonical-');
  const workspace = join(parent, 'repo');
  mkdirSync(join(parent, 'a'));
  mkdirSync(workspace);
  const seen: string[] = [];
  try {
    const store = new ReviewCommentStore({
      storagePath: root_ => {
        seen.push(root_);
        return join(root_, 'comments.json');
      },
      newId: () => 'c1',
      now: () => '2026-12-28T10:00:00.000Z'
    });
    store.add(join(parent, 'a', '..', 'repo') + '/', { target: TARGET, body: 'Canonical.' });
    assert.ok(seen.length > 0, 'the storage path was consulted');
    assert.ok(
      seen.every(spelling => spelling === workspace),
      `every storage path consultation received the canonical spelling (ADR 0037), got: ${seen.join(', ')}`
    );
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

test('a comment that cannot attach to a real target is refused, and nothing is written', () => {
  const workspace = root('codetour-review-refusal-');
  try {
    const store = storeAt(workspace);
    const refusals: Array<() => unknown> = [
      () => store.add(workspace, { target: TARGET, body: '   ' }),
      () => store.add(workspace, { target: { ...TARGET, tourId: '' }, body: 'No Tour.' }),
      () => store.add(workspace, { target: { ...TARGET, stepIndex: -1 }, body: 'Negative step.' }),
      () => store.add(workspace, { target: { ...TARGET, stepIndex: 1.5 }, body: 'Fractional step.' }),
      () => store.add(workspace, { target: { ...TARGET, file: '/etc/passwd' }, body: 'Absolute path.' }),
      () => store.add(workspace, { target: { ...TARGET, file: 'C:outside.ts' }, body: 'Drive-relative path.' }),
      () => store.add(workspace, { target: { ...TARGET, file: '../outside.ts' }, body: 'Escaping path.' }),
      () => store.add(workspace, { target: { ...TARGET, file: 'src/../../outside.ts' }, body: 'Escaping nested path.' }),
      () => store.add(workspace, { target: { ...TARGET, line: 0 }, body: 'Line zero.' }),
      () => store.add(workspace, { target: { ...TARGET, line: 3.5 }, body: 'Fractional line.' }),
      () => store.add(workspace, { target: { ...TARGET, line: 10, endLine: 5 }, body: 'Inverted range.' }),
      () =>
        store.add(workspace, {
          target: {
            ...TARGET,
            comparison: { baseFile: 'src/pipeline.ts', baseRef: 'not-a-sha', file: 'src/pipeline.ts', ref: 'also-not' }
          },
          body: 'Bad comparison.'
        })
    ];
    for (const refuse of refusals) {
      assert.throws(refuse, /./, 'an unattachable comment is refused');
    }
    assert.deepEqual(store.list(workspace), [], 'no refusal wrote a comment');
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test('a diff-step comment keeps the comparison it annotates', () => {
  const workspace = root('codetour-review-diff-');
  const baseRef = 'a'.repeat(40);
  const ref = 'b'.repeat(40);
  try {
    const store = storeAt(workspace, ['c1']);
    store.add(workspace, {
      target: {
        tourId: TARGET.tourId,
        stepIndex: 2,
        file: 'src/pipeline.ts',
        comparison: { baseFile: 'src/pipeline.ts', baseRef, file: 'src/pipeline.ts', ref }
      },
      body: 'This hunk drops the error handling.'
    });
    const reread = storeAt(workspace).list(workspace, { tourId: TARGET.tourId, stepIndex: 2 });
    assert.equal(reread.length, 1);
    assert.deepEqual(reread[0].target.comparison, {
      baseFile: 'src/pipeline.ts',
      baseRef,
      file: 'src/pipeline.ts',
      ref
    });
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test('the persistence shape is one versioned JSON document, written without leftover fragments', () => {
  const workspace = root('codetour-review-shape-');
  try {
    const store = storeAt(workspace, ['c1']);
    store.add(workspace, { target: TARGET, body: 'Persisted.' });
    const file = join(workspace, '.git', 'codetour', 'review-comments.json');
    const document = JSON.parse(readFileSync(file, 'utf8')) as { version?: number; comments?: unknown[] };
    assert.equal(document.version, 1);
    assert.equal(document.comments?.length, 1);
    assert.deepEqual(
      readdirSync(join(workspace, '.git', 'codetour')).sort(),
      ['review-comments.json'],
      'an atomic write leaves no temporary fragment behind'
    );
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test('a semantically malformed store is refused without being overwritten', () => {
  const workspace = root('codetour-review-malformed-');
  try {
    const directory = join(workspace, '.git', 'codetour');
    const file = join(directory, 'review-comments.json');
    mkdirSync(directory, { recursive: true });
    const valid = {
      id: 'c1',
      body: 'A retained comment.',
      createdAt: '2026-12-28T10:00:00.000Z',
      target: TARGET
    };
    const malformed: unknown[] = [
      { ...valid, id: '' },
      { ...valid, body: '   ' },
      { ...valid, createdAt: 'not-a-date' },
      { ...valid, target: { ...TARGET, file: '/etc/passwd' } },
      { ...valid, target: { ...TARGET, stepIndex: -1 } }
    ];
    const store = storeAt(workspace);
    for (const comment of malformed) {
      const raw = JSON.stringify({ version: 1, comments: [comment] });
      writeFileSync(file, raw);
      assert.throws(() => store.list(workspace), /unreadable/i, `accepted malformed comment: ${raw}`);
      assert.throws(
        () => store.add(workspace, { target: TARGET, body: 'Would overwrite.' }),
        /unreadable/i,
        `overwrote malformed comment: ${raw}`
      );
      assert.equal(readFileSync(file, 'utf8'), raw, 'the malformed document is left untouched');
    }
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test('an unreadable store is reported, never silently emptied or overwritten', () => {
  const workspace = root('codetour-review-corrupt-');
  try {
    const directory = join(workspace, '.git', 'codetour');
    mkdirSync(directory, { recursive: true });
    writeFileSync(join(directory, 'review-comments.json'), '{ not json');
    const store = storeAt(workspace);
    assert.throws(() => store.list(workspace), /review comments/i);
    assert.throws(() => store.add(workspace, { target: TARGET, body: 'Would overwrite.' }), /review comments/i);
    assert.equal(
      readFileSync(join(directory, 'review-comments.json'), 'utf8'),
      '{ not json',
      'the unreadable file is left untouched'
    );
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});
