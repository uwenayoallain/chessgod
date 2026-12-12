// stack_heal.sh against a stand-in `docker` that keeps its containers as files,
// so the rule can be checked without stopping anything real.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const SCRIPT = fileURLToPath(new URL('./stack_heal.sh', import.meta.url))

const FAKE_DOCKER = `#!/usr/bin/env bash
state="$FAKE_DOCKER_STATE"
echo "$*" >> "$state/calls"
case "$1" in
  ps) cat "$state/names" 2>/dev/null ;;
  inspect)
    name="$4"
    case "$3" in
      *Status*) cat "$state/$name.status" 2>/dev/null ;;
      *Error*) cat "$state/$name.error" 2>/dev/null ;;
    esac ;;
  start)
    name="$2"
    if [ -e "$state/orphan-$name" ]; then
      echo "Error response from daemon: failed to set up container networking: endpoint with name $name already exists in network chessgod_default" >&2
      exit 1
    fi
    if [ -e "$state/$name.broken" ]; then
      echo "Error response from daemon: failed to mount: no space left on device" >&2
      exit 1
    fi
    echo running > "$state/$name.status"
    : > "$state/$name.error"
    echo "$name" ;;
  rename)
    for part in status error broken; do
      [ -e "$state/$2.$part" ] && mv "$state/$2.$part" "$state/$3.$part"
    done
    sed -i "s/^$2\\$/$3/" "$state/names" ;;
  network)
    # network disconnect -f <network> <name>
    name="$5"
    if [ -e "$state/$name.status" ]; then
      echo "Error response from daemon: container is not connected to the network $4" >&2
      exit 1
    fi
    rm -f "$state/orphan-$name" ;;
esac
`

function stack(containers, { orphans = [] } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'stack-heal-'))
  const bin = join(dir, 'bin')
  const state = join(dir, 'state')
  spawnSync('mkdir', ['-p', bin, state])
  writeFileSync(join(bin, 'docker'), FAKE_DOCKER)
  chmodSync(join(bin, 'docker'), 0o755)
  writeFileSync(join(state, 'names'), Object.keys(containers).map(name => `${name}\n`).join(''))
  writeFileSync(join(state, 'calls'), '')
  for (const [name, { status, error = '', broken = false }] of Object.entries(containers)) {
    writeFileSync(join(state, `${name}.status`), `${status}\n`)
    writeFileSync(join(state, `${name}.error`), error ? `${error}\n` : '')
    if (broken) writeFileSync(join(state, `${name}.broken`), '')
  }
  for (const name of orphans) writeFileSync(join(state, `orphan-${name}`), '')

  const result = spawnSync('bash', [SCRIPT], {
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, FAKE_DOCKER_STATE: state },
    encoding: 'utf8',
  })
  const calls = readFileSync(join(state, 'calls'), 'utf8').trim().split('\n').filter(Boolean)
  const read = file => (existsSync(join(state, file)) ? readFileSync(join(state, file), 'utf8').trim() : null)
  const snapshot = {
    code: result.status,
    output: result.stdout + result.stderr,
    calls,
    started: calls.filter(call => call.startsWith('start ')).map(call => call.slice(6)),
    names: read('names').split('\n').filter(Boolean),
    status: Object.fromEntries(Object.keys(containers).map(name => [name, read(`${name}.status`)])),
    orphans: orphans.filter(name => existsSync(join(state, `orphan-${name}`))),
  }
  rmSync(dir, { recursive: true, force: true })
  return snapshot
}

const NO_SPACE = 'failed to mount : mkdir /var/lib/docker/rootfs/overlayfs/7607: no space left on device'

test('a container Docker gave up on is started', () => {
  const run = stack({ 'chessgod-postgres-1': { status: 'exited', error: NO_SPACE } })
  assert.equal(run.code, 0)
  assert.deepEqual(run.started, ['chessgod-postgres-1'])
  assert.equal(run.status['chessgod-postgres-1'], 'running')
  assert.match(run.output, /started chessgod-postgres-1, which Docker had given up on/)
})

test('a container stopped by hand stays stopped, and a running one is not touched', () => {
  const run = stack({
    'chessgod-backend-1': { status: 'running' },
    'chessgod-crawl-1': { status: 'exited' },
  })
  assert.equal(run.code, 0)
  assert.deepEqual(run.started, [])
  assert.equal(run.output, '')
})

test('a stack that was taken down is left down', () => {
  const run = stack({})
  assert.equal(run.code, 0)
  assert.deepEqual(run.started, [])
})

test('the endpoint a dead container left in the network is cleared, then it starts', () => {
  const run = stack(
    { 'chessgod-postgres-1': { status: 'exited', error: NO_SPACE } },
    { orphans: ['chessgod-postgres-1'] },
  )
  assert.equal(run.code, 0)
  assert.equal(run.status['chessgod-postgres-1'], 'running')
  assert.deepEqual(run.orphans, [])
  // Back under its own name: compose and the backup script find it by it.
  assert.deepEqual(run.names, ['chessgod-postgres-1'])
  assert.deepEqual(run.calls.filter(call => !call.startsWith('inspect') && !call.startsWith('ps')), [
    'start chessgod-postgres-1',
    'rename chessgod-postgres-1 chessgod-postgres-1-healing',
    'network disconnect -f chessgod_default chessgod-postgres-1',
    'rename chessgod-postgres-1-healing chessgod-postgres-1',
    'start chessgod-postgres-1',
  ])
  assert.match(run.output, /after clearing its stale endpoint in chessgod_default/)
})

test('a start that still fails is reported, and the run fails so the timer records it', () => {
  const run = stack({ 'chessgod-postgres-1': { status: 'exited', error: NO_SPACE, broken: true } })
  assert.equal(run.code, 1)
  assert.equal(run.status['chessgod-postgres-1'], 'exited')
  assert.match(run.output, /could not start chessgod-postgres-1: .*no space left on device/)
})

test('the database is started before the services that need it', () => {
  const run = stack({
    'chessgod-backend-1': { status: 'exited', error: NO_SPACE },
    'chessgod-frontend-1': { status: 'exited', error: NO_SPACE },
    'chessgod-redis-1': { status: 'exited', error: NO_SPACE },
    'chessgod-postgres-1': { status: 'exited', error: NO_SPACE },
  })
  assert.equal(run.code, 0)
  assert.deepEqual(run.started, [
    'chessgod-redis-1', 'chessgod-postgres-1', 'chessgod-backend-1', 'chessgod-frontend-1',
  ])
})
