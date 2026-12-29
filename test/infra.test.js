import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (file) => fs.readFileSync(path.join(repo, file), 'utf8');

test('installed launchers choose a stable home but preserve an explicit override', () => {
  const windows = read('scripts/install.ps1');
  assert.match(windows, /if not defined SOVEREIGN_HOME set "SOVEREIGN_HOME=\$dest"/);
  assert.match(windows, /Refreshing existing archive install/);
  assert.match(windows, /Copy-Item -Destination \$dest -Recurse -Force/);

  const unix = read('scripts/install.sh');
  assert.match(unix, /if \[ -z "\\\$\{SOVEREIGN_HOME:-\}" \]; then/);
  assert.match(unix, /export SOVEREIGN_HOME="\$DEST"/);
  assert.match(unix, /elif \[ -d "\$DEST" \]; then[\s\S]*install_archive/);
});

test('CI and release workflows use the bounded package suite and explicit artifacts', () => {
  assert.match(read('.github/workflows/ci.yml'), /run: npm test/);
  const release = read('.github/workflows/release.yml');
  assert.match(release, /run: npm test/);
  assert.match(release, /--out "\$RUNNER_TEMP\/sovereignai-/);
  assert.doesNotMatch(release, /integrations\/browser\/sovereignai-browser-\*\.zip/);
});

// The text of one job in the release workflow: from its two-space-indented
// key to the next one. There is no way to run the workflow here, so these
// tests pin what a reader of the file relies on.
function releaseJob(name) {
  const release = read('.github/workflows/release.yml').replace(/\r\n/g, '\n');
  const start = release.indexOf(`\n  ${name}:\n`);
  assert.notEqual(start, -1, `release workflow must have a ${name} job`);
  const next = release.slice(start + 1).search(/\n  [a-z][a-z-]*:\n/);
  return next === -1 ? release.slice(start) : release.slice(start, start + 1 + next);
}

test('every job that publishes a release file attests it first, with only the permissions that needs', () => {
  const release = read('.github/workflows/release.yml').replace(/\r\n/g, '\n');
  // A release that claims provenance and lacks it is worse than a late one:
  // no attestation step (or any other) may be allowed to fail quietly.
  assert.doesNotMatch(release, /^\s*continue-on-error:/m);
  // The signing permissions are granted per job, never to the whole workflow
  // (the test job runs the suite and has no business minting an identity).
  const workflowLevel = release.slice(release.indexOf('\npermissions:\n'), release.indexOf('\njobs:\n'));
  assert.doesNotMatch(workflowLevel, /id-token|attestations/);
  assert.doesNotMatch(releaseJob('test'), /id-token|attestations|actions\/attest/);

  const publishes = {
    artifacts: ['gh release create', /subject-path: \|\n\s+\$\{\{ runner\.temp \}\}\/sovereignai-\*\.vsix\n\s+\$\{\{ runner\.temp \}\}\/sovereignai-browser-\*\.zip\n\s+integrations\/jetbrains\/build\/distributions\/\*\.zip\n/],
    binaries: ['gh release upload', /subject-path: 'dist\/sovereign-v\*'\n/],
    checksums: ['gh release upload', /subject-path: \|\n\s+SHA256SUMS\.txt\n\s+SHA256SUMS\.txt\.minisig\*\n/],
  };
  for (const [name, [publishCommand, subjects]] of Object.entries(publishes)) {
    const job = releaseJob(name);
    assert.match(job, /\n    permissions:\n      contents: write\n      id-token: write\n      attestations: write\n    steps:\n/, `${name} lists exactly the permissions it uses`);
    assert.match(job, subjects, `${name} attests the files it uploads`);
    const attest = job.indexOf('uses: actions/attest@v4');
    assert.notEqual(attest, -1, `${name} must attest`);
    assert.ok(attest < job.indexOf(publishCommand), `${name} must attest before it publishes, so a failed attestation publishes nothing`);
  }
});

test('the container image is attested by the digest the build pushed, and the registry carries the attestation', () => {
  const job = releaseJob('docker');
  assert.match(job, /\n    permissions:\n      contents: read\n      packages: write\n      id-token: write\n      attestations: write\n    steps:\n/);
  // The existing build line is unchanged apart from recording what it pushed.
  assert.match(job, /docker buildx build --platform linux\/amd64,linux\/arm64 \\\n\s+-t "\$IMAGE:\$\{GITHUB_REF_NAME#v\}" -t "\$IMAGE:latest" --push \\\n\s+--metadata-file "\$RUNNER_TEMP\/image-metadata\.json" \./);
  assert.match(job, /id: push\n/);
  // The attested digest must be the one the version tag serves, or the
  // documented `gh attestation verify oci://…:<version>` would check a
  // different image than the one attested.
  assert.match(job, /\[ "\$DIGEST" != "\$SERVED" \]; then\n\s+echo "::error::[^\n]+\n\s+exit 1\n/);
  const attest = job.indexOf('uses: actions/attest@v4');
  assert.ok(attest > job.indexOf('--push'), 'an image is attested by digest, which exists only after the push');
  assert.match(job.slice(attest), /subject-name: \$\{\{ steps\.push\.outputs\.image \}\}\n\s+subject-digest: \$\{\{ steps\.push\.outputs\.digest \}\}\n\s+push-to-registry: true\n/);
});

test('the operations guide gives the provenance checks and does not promise them for releases that have none', () => {
  const ops = read('docs/OPERATIONS.md').replace(/\r\n/g, '\n');
  const section = ops.slice(ops.indexOf('## Verifying release downloads'));
  assert.match(section, /gh attestation verify sovereign-v<version>-linux-x64 --repo mlmrx\/SovereignAI/);
  assert.match(section, /gh attestation verify oci:\/\/ghcr\.io\/mlmrx\/sovereignai:<version> --repo mlmrx\/SovereignAI/);
  assert.match(section, /--signer-workflow mlmrx\/SovereignAI\/\.github\/workflows\/release\.yml/);
  assert.match(section, /v0\.6\.0 and earlier have none/);
  assert.match(section, /does not prove the code is safe/);
  assert.match(section, /not offline/, 'the guide must say this check talks to GitHub');
});

test('release integration source versions align with the SovereignAI release', () => {
  // The version the binaries, the CLI, the MCP server, and /api/status report
  // lives in src/config.js; the first v0.6.0 build shipped 0.5.0 binaries because
  // it had drifted from package.json. Pinned together here.
  assert.equal(JSON.parse(read('package.json')).version, '0.6.0');
  assert.match(read('src/config.js'), /export const VERSION = '0.6.0';/);
  assert.equal(JSON.parse(read('integrations/browser/manifest.json')).version, '0.6.0');
  assert.equal(JSON.parse(read('integrations/vscode/package.json')).version, '0.6.0');
  assert.match(read('integrations/jetbrains/build.gradle.kts'), /version = "0.6.0"/);
  assert.match(read('integrations/chatgpt/openapi.yaml'), /version: 0.6.0/);
});

test('Docker uses one durable state root and retains the prior database volume', () => {
  const dockerfile = read('Dockerfile');
  assert.match(dockerfile, /SOVEREIGN_HOME=\/state/);
  assert.match(dockerfile, /VOLUME \/state/);
  assert.match(dockerfile, /Authorization: Bearer \$\{SOVEREIGN_TOKEN\}/);

  const compose = read('docker-compose.yml');
  assert.match(compose, /SOVEREIGN_HOME: \/state/);
  assert.match(compose, /sovereign-state:\/state/);
  assert.match(compose, /sovereign-data:\/state\/data/);
  assert.match(compose, /OLLAMA_BASE_URL: \$\{OLLAMA_BASE_URL:-http:\/\/ollama:11434\}/);
  assert.match(compose, /OLLAMA_BASE_URL=http:\/\/host\.docker\.internal:11434/);

  const dockerignore = read('.dockerignore');
  for (const secretPattern of ['.env', '.env.*', '*.pem', '*.key', 'sovereign.config.*.json']) {
    assert.ok(dockerignore.split(/\r?\n/).includes(secretPattern), `Docker build context must ignore ${secretPattern}`);
  }
});

const dockerCompose = spawnSync('docker', ['compose', 'version'], { encoding: 'utf8' });
test('Compose profile resolves Ollama service and host override contracts', { skip: dockerCompose.status !== 0 }, () => {
  const baseEnv = { ...process.env, SOVEREIGN_TOKEN: 'compose-test-token' };
  delete baseEnv.OLLAMA_BASE_URL;
  const profiled = spawnSync('docker', ['compose', '--profile', 'ollama', 'config'], {
    cwd: repo,
    env: baseEnv,
    encoding: 'utf8',
    timeout: 20_000,
  });
  assert.equal(profiled.status, 0, profiled.stderr);
  assert.match(profiled.stdout, /OLLAMA_BASE_URL: http:\/\/ollama:11434/);
  assert.match(profiled.stdout, /source: sovereign-state[\s\S]*target: \/state/);
  assert.match(profiled.stdout, /source: sovereign-data[\s\S]*target: \/state\/data/);

  const host = spawnSync('docker', ['compose', 'config'], {
    cwd: repo,
    env: { ...baseEnv, OLLAMA_BASE_URL: 'http://host.docker.internal:11434' },
    encoding: 'utf8',
    timeout: 20_000,
  });
  assert.equal(host.status, 0, host.stderr);
  assert.match(host.stdout, /OLLAMA_BASE_URL: http:\/\/host\.docker\.internal:11434/);

  // The GPU is an explicit overlay, never the default: a devices reservation
  // on a host without the NVIDIA Container Toolkit fails `up` outright rather
  // than falling back to the CPU, so the base file must stay startable
  // anywhere and the overlay must actually carry the reservation.
  assert.doesNotMatch(profiled.stdout, /driver: nvidia/, 'the default Compose path must start on a machine with no GPU toolkit');
  const gpu = spawnSync('docker', ['compose', '-f', 'docker-compose.yml', '-f', 'docker-compose.gpu.yml', '--profile', 'ollama', 'config'], {
    cwd: repo,
    env: baseEnv,
    encoding: 'utf8',
    timeout: 20_000,
  });
  assert.equal(gpu.status, 0, gpu.stderr);
  const ollamaService = gpu.stdout.slice(gpu.stdout.indexOf('  ollama:'));
  assert.match(ollamaService, /driver: nvidia/, 'the overlay reserves an NVIDIA device');
  assert.match(ollamaService, /- gpu/, 'with the gpu capability');
  // Compose normalizes `count: all` to -1.
  assert.match(ollamaService, /count: -1/, 'every GPU on the host, not a fixed number');
});

test('the Compose files document the GPU path and keep the CPU default honest', () => {
  const base = read('docker-compose.yml');
  const overlay = read('docker-compose.gpu.yml');
  assert.match(base, /docker-compose\.gpu\.yml/, 'the base file must point at the overlay, or nobody finds it');
  assert.match(base, /runs on the CPU/, 'the base file must say the containerized engine is CPU-only as written');
  assert.match(overlay, /NVIDIA Container Toolkit/, 'the overlay must name its host requirement');
  assert.match(overlay, /nvidia-smi/, 'and how to confirm the container actually sees the GPU');
  const ops = read('docs/OPERATIONS.md');
  assert.match(ops, /docker-compose\.gpu\.yml/, 'the operations guide must carry the GPU path too');
});
