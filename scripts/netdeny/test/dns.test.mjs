#!/usr/bin/env node
// Acceptance for scripts/netdeny/dns.mjs: an exit code of 0 must mean the positive-control lookup
// reached the resolver, so an empty or unrelated capture can never pass as evidence. Spawns the
// real script on loopback with a stub upstream; nothing leaves the machine.
//
// Runs in the fast gate as part of canary.test.mjs; by hand from the repo root:
//
//   node scripts/netdeny/test/dns.test.mjs
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import dgram from 'node:dgram';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const script = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'dns.mjs');
const TIMEOUT_MS = 10_000;

function within(promise, what) {
  let timer;
  const expired = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out waiting for ${what}`)), TIMEOUT_MS);
  });
  return Promise.race([promise, expired]).finally(() => clearTimeout(timer));
}

/** A query for `name` (type A) with the given id. */
function query(name, id) {
  const header = Buffer.alloc(12);
  header.writeUInt16BE(id, 0);
  header.writeUInt16BE(0x0100, 2);
  header.writeUInt16BE(1, 4);
  const labels = name.split('.').map((label) => Buffer.concat([Buffer.from([label.length]), Buffer.from(label, 'latin1')]));
  return Buffer.concat([header, ...labels, Buffer.from([0, 0, 1, 0, 1])]);
}

function bound() {
  const socket = dgram.createSocket('udp4');
  return new Promise((resolve) => socket.bind(0, '127.0.0.1', () => resolve(socket)));
}

/** An upstream that answers every query with its own bytes and the response bit set. */
async function stubUpstream() {
  const socket = await bound();
  socket.on('message', (packet, client) => {
    const reply = Buffer.from(packet);
    reply.writeUInt16BE(0x8180, 2);
    socket.send(reply, client.port, client.address);
  });
  return socket;
}

async function startResolver(extraArgs) {
  const child = spawn(process.execPath, [script, '--bind', '127.0.0.1', ...extraArgs], { stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  child.stdout.on('data', (chunk) => (output += chunk));
  child.stderr.on('data', (chunk) => (output += chunk));
  const exited = new Promise((resolve) => child.on('close', resolve));
  const ready = new Promise((resolve, reject) => {
    child.stdout.on('data', () => {
      const match = /listening udp=127\.0\.0\.1:(\d+) control=(\S+)/.exec(output);
      if (match) resolve({ port: Number(match[1]), control: match[2] });
    });
    child.on('close', () => reject(new Error(`the resolver exited before listening:\n${output}`)));
  });
  return { child, ready, exited: () => within(exited, 'the resolver to exit'), output: () => output };
}

/** A resolver on an ephemeral port with a stub upstream, and a client to ask it things. */
async function withResolver(body) {
  const upstream = await stubUpstream();
  const client = await bound();
  const resolver = await startResolver(['--port', '0', '--upstream', `127.0.0.1:${upstream.address().port}`]);
  try {
    const { port, control } = await within(resolver.ready, 'the ready line');
    let id = 0;
    const ask = async (name) => {
      const sent = ++id;
      const reply = within(new Promise((resolve) => client.once('message', resolve)), `the answer for ${name}`);
      client.send(query(name, sent), port, '127.0.0.1');
      const answer = await reply;
      assert.equal(answer.readUInt16BE(0), sent, 'the answer carries the query id');
      return answer.readUInt16BE(2) % 16; // the response code
    };
    const stop = async () => {
      resolver.child.kill('SIGINT');
      return { code: await resolver.exited(), output: resolver.output() };
    };
    await body({ ask, control, stop });
  } finally {
    resolver.child.kill('SIGKILL');
    client.close();
    upstream.close();
  }
}

let pass = 0;
async function test(name, fn) {
  try {
    await fn();
    pass += 1;
    console.log(`  ok  ${name}`);
  } catch (error) {
    console.error(`  FAIL ${name}\n`, error);
    process.exit(1);
  }
}

await test('dns: with the control looked up it exits 0, listing the canary names; .test is NXDOMAIN and the rest forwarded', () =>
  withResolver(async ({ ask, control, stop }) => {
    assert.equal(await ask(control), 3, 'the control is NXDOMAIN');
    assert.equal(await ask('WND-abc.whim-netdeny.test'), 3, 'a canary name is NXDOMAIN');
    assert.equal(await ask('example.com'), 0, "any other name gets the upstream's answer");
    const { code, output } = await stop();
    assert.equal(code, 0, output);
    assert.match(output, /query example\.com type=1 from=127\.0\.0\.1/);
    assert.match(output, /3 query\(ies\); canary names looked up: wnd-abc\.whim-netdeny\.test\n/);
    assert.ok(!output.includes('NO CONTROL'), output);
  }));

await test('dns: a capture that never saw the control exits 1, whatever else it saw', () =>
  withResolver(async ({ ask, control, stop }) => {
    await ask('example.com');
    await ask('control-00000000.whim-netdeny.test');
    const { code, output } = await stop();
    assert.equal(code, 1, output);
    assert.ok(output.includes(`NO CONTROL: ${control} was never looked up`), output);
  }));

await test('dns: an empty capture that runs out its time exits 1', async () => {
  const resolver = await startResolver(['--port', '0', '--seconds', '0']);
  assert.equal(await resolver.exited(), 1, resolver.output());
  assert.match(resolver.output(), /0 query\(ies\)[\s\S]*NO CONTROL/);
});

await test('dns: a port it cannot have, or an argument it does not know, exits 2', async () => {
  const taken = await bound();
  try {
    for (const args of [['--port', String(taken.address().port)], ['--expect', 'zero'], ['--seconds', 'soon']]) {
      const resolver = await startResolver(args);
      resolver.ready.catch(() => undefined);
      assert.equal(await resolver.exited(), 2, `${args.join(' ')}:\n${resolver.output()}`);
    }
  } finally {
    taken.close();
  }
});

console.log(`${pass} netdeny dns case(s) passed`);
