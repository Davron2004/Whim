#!/usr/bin/env node
/**
 * The DNS half of the network-deny evidence: a logging resolver for the device under test. The
 * canary (`run.mjs`) sees connections; a mini-app that only got a name looked up shows here.
 *
 *   node scripts/netdeny/dns.mjs [--bind 0.0.0.0] [--port 53] [--upstream 8.8.8.8] [--seconds 180]
 *
 * It logs every query, answers NXDOMAIN under `.test` and forwards the rest to `--upstream`. It ends
 * after `--seconds` or on Ctrl-C, listing the canary names (`*.whim-netdeny.test`) that were looked
 * up, and exits 1 when its positive-control name was never looked up: a capture the device's queries
 * don't reach is empty, which proves nothing.
 *
 * Android emulator (its `-tcpdump` does not see the guest's Wi-Fi path, so a packet capture can be
 * silently empty):
 *   1. start this first; no sudo is needed on macOS for port 53 on 0.0.0.0
 *   2. boot the emulator with `-dns-server <this machine's LAN IP>`
 *   3. `adb shell svc wifi disable`
 *   4. look the control name up from the device, BEFORE the run: `adb shell ping -c 1 <control>`
 *      (the failure it prints is the NXDOMAIN answer)
 *   5. drive the mini-app, then stop this and read the summary
 *
 * While it runs, anything that can reach `--bind` can use it as a resolver.
 */
import dgram from 'node:dgram';
import { randomBytes } from 'node:crypto';

const CANARY_SUFFIX = '.whim-netdeny.test';
const UPSTREAM_TIMEOUT_MS = 3000;
const HEADER_BYTES = 12;

const EXIT_CONTROL_SEEN = 0;
const EXIT_NO_CONTROL = 1;
const EXIT_ERROR = 2;

function fail(message) {
  process.stderr.write(`netdeny dns: ${message}\n`);
  process.exit(EXIT_ERROR);
}

function parseArgs(argv) {
  // eslint-disable-next-line sonarjs/no-hardcoded-ip -- a public resolver as the default upstream; --upstream names another
  const args = { bind: '0.0.0.0', port: '53', upstream: '8.8.8.8', seconds: '180' };
  for (let i = 0; i < argv.length; i += 2) {
    const key = argv[i].replace(/^--/, '');
    if (!argv[i].startsWith('--') || !Object.hasOwn(args, key) || argv[i + 1] === undefined) {
      fail(`unknown argument "${argv[i]}" (usage: dns.mjs [--bind <ip>] [--port <n>] [--upstream <ip[:port]>] [--seconds <n>])`);
    }
    args[key] = argv[i + 1];
  }
  const [host, upstreamPort = '53'] = args.upstream.split(':');
  const numbers = { port: Number(args.port), seconds: Number(args.seconds), upstreamPort: Number(upstreamPort) };
  if (Object.values(numbers).some((n) => !Number.isInteger(n) || n < 0)) fail('--port, --seconds and the upstream port must be whole numbers');
  return { bind: args.bind, upstreamHost: host, ...numbers };
}

/** The first question of a DNS query: its name, type and where the question ends, or null when the
 *  packet is not a readable query. */
function question(packet) {
  const labels = [];
  let at = HEADER_BYTES;
  while (at < packet.length && packet[at] !== 0) {
    const length = packet[at];
    if (length > 63 || at + 1 + length > packet.length) return null;
    labels.push(packet.toString('latin1', at + 1, at + 1 + length));
    at += 1 + length;
  }
  const end = at + 5; // the root label, the type and the class
  if (labels.length === 0 || end > packet.length) return null;
  return { name: labels.join('.').toLowerCase(), type: packet.readUInt16BE(at + 1), end };
}

/** The query's id and question, answered "no such name". */
function nxdomain(packet, end) {
  const reply = Buffer.from(packet.subarray(0, end));
  reply.writeUInt16BE(0x8183, 2); // response, recursion desired and available, NXDOMAIN
  reply.fill(0, 6, HEADER_BYTES); // no answer, authority or additional records
  return reply;
}

const options = parseArgs(process.argv.slice(2));
const control = `control-${randomBytes(4).toString('hex')}${CANARY_SUFFIX}`;
const server = dgram.createSocket('udp4');
const canaryNames = new Set();
let queries = 0;
let controlSeen = false;

function forward(packet, client) {
  const upstream = dgram.createSocket('udp4');
  const done = () => {
    clearTimeout(timer);
    upstream.close();
  };
  const timer = setTimeout(done, UPSTREAM_TIMEOUT_MS);
  upstream.once('message', (reply) => {
    done();
    server.send(reply, client.port, client.address);
  });
  upstream.once('error', (err) => {
    done();
    console.log(`netdeny dns: upstream failed: ${err.message}`);
  });
  upstream.send(packet, options.upstreamPort, options.upstreamHost);
}

server.on('message', (packet, client) => {
  const asked = question(packet);
  if (!asked) {
    console.log(`netdeny dns: unreadable query from=${client.address}`);
    return;
  }
  queries++;
  console.log(`${new Date().toISOString()} query ${asked.name} type=${asked.type} from=${client.address}`);
  if (asked.name === control) controlSeen = true;
  else if (asked.name.endsWith(CANARY_SUFFIX)) canaryNames.add(asked.name);
  if (asked.name.endsWith('.test')) server.send(nxdomain(packet, asked.end), client.port, client.address);
  else forward(packet, client);
});

function finish() {
  console.log(`netdeny dns: ${queries} query(ies); canary names looked up: ${[...canaryNames].join(', ') || 'none'}`);
  if (!controlSeen) console.log(`netdeny dns: NO CONTROL: ${control} was never looked up, so this capture proves nothing`);
  process.exit(controlSeen ? EXIT_CONTROL_SEEN : EXIT_NO_CONTROL);
}

server.on('error', (err) => fail(err.message));
server.bind(options.port, options.bind, () => {
  console.log(`netdeny dns: listening udp=${options.bind}:${server.address().port} control=${control}`);
  process.on('SIGINT', finish);
  process.on('SIGTERM', finish);
  setTimeout(finish, options.seconds * 1000);
});
