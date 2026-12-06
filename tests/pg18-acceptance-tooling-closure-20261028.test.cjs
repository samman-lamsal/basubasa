'use strict';
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const crypto = require('crypto');

const ROOT = path.resolve(__dirname, '..');
const HERE = path.join(ROOT, 'tools', 'backend-closure-pg18-20261027');

const { runPreflight, resolveManifestPath } = require(path.join(HERE, 'preflight_check.cjs'));

let passed = 0;
let failed = 0;

function test(description, fn) {
  try {
    fn();
    console.log(`✔ PASS: ${description}`);
    passed++;
  } catch (err) {
    console.error(`✖ FAIL: ${description}`);
    console.error(`  ${err.message}`);
    failed++;
  }
}

async function asyncTest(description, fn) {
  try {
    await fn();
    console.log(`✔ PASS: ${description}`);
    passed++;
  } catch (err) {
    console.error(`✖ FAIL: ${description}`);
    console.error(`  ${err.message}`);
    failed++;
  }
}

async function main() {
  console.log('================================================================');
  console.log('Basubasa PG18 Acceptance Tooling & Security Offline Tests');
  console.log('================================================================\n');

  // --- 1. Manifest Selection in preflight_check.cjs ---
  test('resolveManifestPath resolves historical to manifest.json', () => {
    const resolved = resolveManifestPath('historical');
    assert.strictEqual(path.basename(resolved), 'manifest.json');
    assert.strictEqual(fs.existsSync(resolved), true);
  });

  test('resolveManifestPath rejects path traversal via ../', () => {
    assert.throws(() => {
      resolveManifestPath('../manifest.json');
    }, /MANIFEST_FILENAME_REJECTED/);
  });

  test('resolveManifestPath rejects path traversal via ..\\', () => {
    assert.throws(() => {
      resolveManifestPath('..\\manifest.json');
    }, /MANIFEST_FILENAME_REJECTED/);
  });

  test('resolveManifestPath rejects filenames not starting with manifest', () => {
    assert.throws(() => {
      resolveManifestPath('other.json');
    }, /MANIFEST_FILENAME_REJECTED/);
  });

  test('resolveManifestPath rejects filenames not ending with .json', () => {
    assert.throws(() => {
      resolveManifestPath('manifest.txt');
    }, /MANIFEST_FILENAME_REJECTED/);
  });

  test('resolveManifestPath rejects embedded null bytes', () => {
    assert.throws(() => {
      resolveManifestPath('manifest\0.json');
    }, /MANIFEST_FILENAME_REJECTED/);
  });

  test('resolveManifestPath rejects non-existent manifest file', () => {
    assert.throws(() => {
      resolveManifestPath('manifest.nonexistent_20261028.json');
    }, /MANIFEST_FILE_NOT_FOUND/);
  });

  // --- 2. Preflight Fail-Closed Behavior ---
  test('preflight fails closed when source files are modified against manifest', () => {
    assert.throws(() => {
      // Historical manifest has 9 modified files relative to current disk
      runPreflight({ manifestVersion: 'historical', checkBinaries: false });
    }, /PREFLIGHT_FAIL:.*modified/);
  });

  test('preflight fails closed on binary failure when checkBinaries is true', () => {
    // Test that if checkBinaries is true on non-existent binary path, it fails closed
    const dummyManifestName = 'manifest.test_dummy.json';
    const dummyPath = path.join(HERE, dummyManifestName);
    const validManifest = JSON.parse(fs.readFileSync(path.join(HERE, 'manifest.json'), 'utf8'));
    const dummyManifest = JSON.parse(JSON.stringify(validManifest));
    dummyManifest.binaries = {
      '/nonexistent/path/to/fake_binary': '0000000000000000000000000000000000000000000000000000000000000000'
    };
    try {
      fs.writeFileSync(dummyPath, JSON.stringify(dummyManifest, null, 2));
      assert.throws(() => {
        runPreflight({ manifestVersion: dummyManifestName, checkBinaries: true });
      }, /PREFLIGHT_FAIL:.*binary failures/);
    } finally {
      if (fs.existsSync(dummyPath)) fs.unlinkSync(dummyPath);
    }
  });

  test('preflight fails closed on missing source files', () => {
    const dummyManifestName = 'manifest.test_missing.json';
    const dummyPath = path.join(HERE, dummyManifestName);
    const validManifest = JSON.parse(fs.readFileSync(path.join(HERE, 'manifest.json'), 'utf8'));
    const dummyManifest = JSON.parse(JSON.stringify(validManifest));
    dummyManifest.sources['nonexistent/path/missing_file.js'] = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
    try {
      fs.writeFileSync(dummyPath, JSON.stringify(dummyManifest, null, 2));
      assert.throws(() => {
        runPreflight({ manifestVersion: dummyManifestName, checkBinaries: false });
      }, /PREFLIGHT_FAIL:.*missing/);
    } finally {
      if (fs.existsSync(dummyPath)) fs.unlinkSync(dummyPath);
    }
  });

  // --- 3. Email-Role Privileges (email-roles.sql) ---
  test('email-roles.sql does NOT grant UPDATE(id)', () => {
    const sql = fs.readFileSync(path.join(HERE, 'email-roles.sql'), 'utf8');
    assert.strictEqual(sql.includes('UPDATE(id'), false, 'Must not grant UPDATE(id)');
    assert.strictEqual(sql.includes('UPDATE(id,'), false, 'Must not grant UPDATE(id,)');
    assert.strictEqual(sql.includes(',id,'), false, 'Must not grant id column in update');
  });

  test('email-roles.sql grants only necessary columns on accounts', () => {
    const sql = fs.readFileSync(path.join(HERE, 'email-roles.sql'), 'utf8');
    assert.strictEqual(sql.includes('UPDATE(email,email_verified_at,auth_version,updated_at) ON accounts TO closure_email'), true);
    assert.strictEqual(sql.includes('SELECT(id,email,password_hash,auth_version,email_verified_at,status)'), true);
  });

  test('email-roles.sql has strict isolation flags', () => {
    const sql = fs.readFileSync(path.join(HERE, 'email-roles.sql'), 'utf8');
    assert.strictEqual(sql.includes('NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS'), true);
    assert.strictEqual(sql.includes('ALL PRIVILEGES'), false);
    assert.strictEqual(sql.includes('ALL TABLES'), false);
  });

  // --- 4. Negative test assertions in email.cjs ---
  test('email.cjs asserts negative privilege denial on UPDATE accounts SET id and password_hash', () => {
    const cjs = fs.readFileSync(path.join(HERE, 'email.cjs'), 'utf8');
    assert.strictEqual(cjs.includes("UPDATE accounts SET id='00000000-0000-0000-0000-000000000000'"), true);
    assert.strictEqual(cjs.includes("UPDATE accounts SET password_hash='synthetic'"), true);
    assert.strictEqual(cjs.includes("e.code==='42501'"), true);
  });

  test('email.cjs maintains exact 8 case definitions', () => {
    const cjs = fs.readFileSync(path.join(HERE, 'email.cjs'), 'utf8');
    const manifest = JSON.parse(fs.readFileSync(path.join(HERE, 'manifest.json'), 'utf8'));
    const emailSuite = manifest.suites.find(s => s.id === 'email');
    assert.strictEqual(emailSuite.expected_cases, 8);
    for (const name of emailSuite.expected_case_names) {
      assert.strictEqual(cjs.includes(name), true, `Case name must exist in email.cjs: ${name}`);
    }
  });

  // --- 5. run.py manifest selection and security contract ---
  test('run.py manifest selection implementation is safe and complete', () => {
    const py = fs.readFileSync(path.join(HERE, 'run.py'), 'utf8');
    // Function definition
    assert.strictEqual(py.includes('def resolve_manifest(manifest_version):'), true);
    assert.strictEqual(py.includes("ALLOWED_VERSIONS = {'historical': 'manifest.json', 'current': 'manifest.current.json'}"), true);
    // Traversal and pattern protection
    assert.strictEqual(py.includes("'/' in filename or '\\\\' in filename or '..' in filename"), true);
    assert.strictEqual(py.includes("not filename.startswith('manifest') or not filename.endswith('.json')"), true);
    assert.strictEqual(py.includes("resolved.parent != HERE.resolve() or target.is_symlink()"), true);
    // Argument parser
    assert.strictEqual(py.includes("'--manifest-version'"), true);
    assert.strictEqual(py.includes("manifest_path=resolve_manifest(args.manifest_version)"), true);
    // All 3 verify calls pass manifest_path
    const matches = py.match(/verify\(manifest,\s*args\.approved_manifest_sha256,\s*manifest_path\)/g);
    assert.strictEqual(matches !== null && matches.length === 3, true, 'All 3 verify calls must pass manifest_path');
    // PG18 isolation: Unix socket only, no TCP
    assert.strictEqual(py.includes("listen_addresses=''"), true);
    assert.strictEqual(py.includes("EXECUTION_AUTHORIZED = False"), true);
    assert.strictEqual(py.includes("shutil.rmtree.avoids_symlink_attacks"), true);
  });

  // --- 6. Total case counts and suite inventory ---
  test('manifest structure has 5 suites and 106 expected cases', () => {
    const manifest = JSON.parse(fs.readFileSync(path.join(HERE, 'manifest.json'), 'utf8'));
    assert.strictEqual(manifest.expected_cases, 106);
    assert.strictEqual(manifest.suites.length, 5);
    const suiteCases = manifest.suites.map(s => s.expected_cases);
    assert.deepStrictEqual(suiteCases, [17, 21, 8, 25, 35]);
    assert.strictEqual(suiteCases.reduce((a, b) => a + b, 0), 106);
  });

  console.log('\n----------------------------------------------------------------');
  console.log(`RESULTS: ${passed} passed, ${failed} failed`);
  console.log('----------------------------------------------------------------\n');

  if (failed > 0) {
    process.exit(1);
  }
}

main().catch(err => {
  console.error('Fatal test runner error:', err);
  process.exit(1);
});

