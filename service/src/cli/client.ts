/**
 * lite-gateway-client: a minimal command-line client for smoke-testing a gateway deployment
 * and for the e2e test. It does exactly what a browser does with @hiveio/lite-account:
 * holds a device identity (JSON file), builds a signed reply/post/edit/delete request, and POSTs it.
 *
 *   node dist/client.mjs info          --gateway URL
 *   node dist/client.mjs availability  --gateway URL --name NAME
 *   node dist/client.mjs health        --gateway URL
 *   node dist/client.mjs reply         --gateway URL --identity FILE --name NAME --parent AUTHOR/PERMLINK --body TEXT
 *                                      [--title T] [--tags a,b] [--pool P]
 *   node dist/client.mjs post          --gateway URL --identity FILE --name NAME --category CAT --title T --body TEXT
 *                                      [--tags a,b] [--pool P] [--expiration-min M] [--no-wait]
 *   node dist/client.mjs queue-status  --gateway URL --id QUEUE_ID
 *   node dist/client.mjs queue-cancel  --gateway URL --id QUEUE_ID
 *   node dist/client.mjs edit          --gateway URL --identity FILE --name NAME --l1-author A --permlink P
 *                                      --parent-permlink Y [--parent-author X] --body TEXT [--title T] [--tags a,b]
 *   node dist/client.mjs delete        --gateway URL --identity FILE --name NAME --l1-author A --permlink P
 *                                      --parent-permlink Y [--parent-author X]
 *
 * A root post whose gate slot is taken is queued by the gateway: `post` then prints the ticket
 * ({ code: 'queued', queue_id, due_at, state, position }) as one JSON line on stderr and waits
 * for the entry, re-signing the same content for the gate reserved for it when the gateway asks
 * (a { event: 'resign', gate_account } line on stderr). `--expiration-min` (default 10) is the
 * attestation's validity: the gateway reuses the original one while it is still good for the
 * reserved gate. With `--no-wait` it prints the ticket on stdout and exits 0.
 *
 * edit/delete name the post's parent as it was posted: --parent-author is omitted for a root
 * post, whose --parent-permlink is its category. delete also signs the tombstone attestation,
 * and its output's `mode` says whether L1 deleted the comment or the gateway tombstoned it.
 *
 * `health` prints GET /health (also its 503 body) and exits 1 unless `status` is `ok`.
 *
 * Output is one JSON document on stdout; a failed relay call prints the gateway's error
 * body and exits 1. The identity file is created on first use (mode 0600) and marked
 * registered after the first accepted post.
 */
import {
  buildLiteDeleteRequest,
  buildLiteEditRequest,
  buildLiteReplyRequest,
  cancelLiteQueued,
  createLiteIdentity,
  getLiteQueueEntry,
  LiteRelayError,
  postLiteRootPost,
  waitForLiteQueue,
  type CommentContent,
  type LiteIdentity
} from '@hiveio/lite-account';
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { z } from 'zod';

type Args = { command: string; opts: Map<string, string> };

/** Options that take no value; present means 'true'. */
const FLAGS = new Set(['no-wait']);

function parseArgs(argv: readonly string[]): Args {
  const [command = 'help', ...rest] = argv;
  const opts = new Map<string, string>();
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i];
    if (arg === undefined || !arg.startsWith('--')) throw new Error(`unexpected argument: ${String(arg)}`);
    const eq = arg.indexOf('=');
    if (FLAGS.has(arg.slice(2))) {
      opts.set(arg.slice(2), 'true');
    } else if (eq > 0) {
      opts.set(arg.slice(2, eq), arg.slice(eq + 1));
    } else {
      const value = rest[i + 1];
      if (value === undefined) throw new Error(`--${arg.slice(2)} needs a value`);
      opts.set(arg.slice(2), value);
      i += 1;
    }
  }
  return { command, opts };
}

function need(opts: Map<string, string>, key: string): string {
  const value = opts.get(key);
  if (value === undefined || value === '') throw new Error(`--${key} is required`);
  return value;
}

const identitySchema = z.object({
  name: z.string(),
  ownerPublicKey: z.string(),
  postingPublicKey: z.string(),
  ownerWif: z.string(),
  postingWif: z.string(),
  registered: z.boolean(),
  createdAt: z.string()
});

function loadIdentity(file: string, name: string): LiteIdentity {
  if (existsSync(file)) {
    const identity = identitySchema.parse(JSON.parse(readFileSync(file, 'utf8')));
    if (identity.name !== name) throw new Error(`identity file ${file} is for ${identity.name}, not ${name}`);
    return identity;
  }
  const identity = createLiteIdentity(name);
  saveIdentity(file, identity);
  return identity;
}

function saveIdentity(file: string, identity: LiteIdentity): void {
  writeFileSync(file, JSON.stringify(identity, null, 2));
  chmodSync(file, 0o600);
}

const infoSchema = z.object({
  chain_id: z.string(),
  apps: z.object({ account: z.string(), posts: z.string() })
});
const nextGateSchema = z.object({ account: z.string(), available_in_s: z.number() });
const relayOkSchema = z.object({
  ok: z.literal(true),
  trx_id: z.string(),
  l1_author: z.string(),
  permlink: z.string()
});
const relayDeletedSchema = relayOkSchema.extend({ mode: z.enum(['l1_delete', 'tombstone']) });
const relayErrorSchema = z.object({ ok: z.literal(false), code: z.string(), message: z.string() });

const healthSchema = z.object({ status: z.string() }).passthrough();

/** GET /health; a 503 (database down) is an answer too, not a client error. */
async function health(gateway: string) {
  const response = await fetch(`${gateway}/health`);
  if (!response.ok && response.status !== 503) throw new Error(`GET ${gateway}/health -> HTTP ${response.status}`);
  return healthSchema.parse(await response.json());
}

async function getJson(url: string): Promise<unknown> {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`GET ${url} -> HTTP ${response.status}`);
  return response.json();
}

type RelayFailed = z.infer<typeof relayErrorSchema> & { status: number };
type Relayed = z.infer<typeof relayOkSchema> | RelayFailed;

async function postJson<T>(url: string, body: unknown, okSchema: z.ZodType<T>): Promise<T | RelayFailed> {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body)
  });
  const payload: unknown = await response.json();
  const ok = okSchema.safeParse(payload);
  if (ok.success) return ok.data;
  const failed = relayErrorSchema.safeParse(payload);
  if (failed.success) return { ...failed.data, status: response.status };
  throw new Error(`unexpected response from ${url} (HTTP ${response.status}): ${JSON.stringify(payload)}`);
}

function tagsOf(opts: Map<string, string>): string[] {
  const raw = opts.get('tags');
  return raw === undefined || raw === '' ? [] : raw.split(',').map((t) => t.trim());
}

function expirationMinutes(opts: Map<string, string>): number | undefined {
  const raw = opts.get('expiration-min');
  if (raw === undefined) return undefined;
  const minutes = Number(raw);
  if (!Number.isFinite(minutes) || minutes <= 0) throw new Error('--expiration-min must be a positive number');
  return minutes;
}

/** A new post, ready to sign for any gate account: the identity, the content and the gateway's signing context. */
async function newPost(kind: 'reply' | 'root', gateway: string, opts: Map<string, string>) {
  const name = need(opts, 'name');
  const identityFile = need(opts, 'identity');
  const identity = loadIdentity(identityFile, name);
  const info = infoSchema.parse(await getJson(`${gateway}/info`));
  const pool = opts.get('pool') ?? 'default';
  const next = nextGateSchema.parse(await getJson(`${gateway}/gates/next?kind=${kind}&pool=${pool}`));

  let comment: CommentContent;
  if (kind === 'reply') {
    const parent = need(opts, 'parent');
    const slash = parent.indexOf('/');
    if (slash <= 0) throw new Error('--parent must be AUTHOR/PERMLINK');
    comment = {
      parent_author: parent.slice(0, slash),
      parent_permlink: parent.slice(slash + 1),
      title: opts.get('title') ?? '',
      body: need(opts, 'body'),
      tags: tagsOf(opts)
    };
  } else {
    comment = {
      parent_author: '',
      parent_permlink: need(opts, 'category'),
      title: need(opts, 'title'),
      body: need(opts, 'body'),
      tags: tagsOf(opts)
    };
  }

  const expiration = expirationMinutes(opts);
  const sign = (gateAccount: string) =>
    buildLiteReplyRequest({
      identity,
      gateAccount,
      chainId: info.chain_id,
      comment,
      apps: info.apps,
      clientId: `cli:${identity.postingPublicKey}`, // per device identity, like a browser's id
      ...(expiration === undefined ? {} : { expirationMinutes: expiration })
    }).request;
  const posted = (result: { ok: boolean }) => {
    if (result.ok && !identity.registered) saveIdentity(identityFile, { ...identity, registered: true });
  };
  return { sign, gateAccount: next.account, posted };
}

async function reply(gateway: string, opts: Map<string, string>): Promise<Relayed> {
  const post = await newPost('reply', gateway, opts);
  const result = await postJson(`${gateway}/reply`, post.sign(post.gateAccount), relayOkSchema);
  post.posted(result);
  return result;
}

/** The relay's answer as the CLI prints it: a LiteRelayError becomes the gateway's error body. */
function relayErrorBody(error: unknown) {
  if (!(error instanceof LiteRelayError)) throw error;
  return { ok: false, code: error.code, message: error.message, ...(error.reason ? { reason: error.reason } : {}) };
}

/** A root post; a queued one is followed to its end (re-signing for the reserved gate) unless --no-wait. */
async function rootPost(gateway: string, opts: Map<string, string>): Promise<{ ok: boolean; code?: string }> {
  const post = await newPost('root', gateway, opts);
  try {
    const result = await postLiteRootPost(`${gateway}/post`, post.sign(post.gateAccount));
    if (result.ok) {
      post.posted(result);
      return result;
    }
    const entry = await getLiteQueueEntry(gateway, result.queue_id);
    const ticket = { ...result, state: entry.state, ...(entry.state === 'queued' ? { position: entry.position } : {}) };
    if (opts.has('no-wait')) return ticket;
    console.error(JSON.stringify(ticket));
    const resign = (gateAccount: string) => {
      console.error(JSON.stringify({ event: 'resign', gate_account: gateAccount }));
      return post.sign(gateAccount);
    };
    const done = await waitForLiteQueue(gateway, result, { resign });
    post.posted(done);
    return done;
  } catch (error) {
    return relayErrorBody(error);
  }
}

async function queueCommand(command: 'queue-status' | 'queue-cancel', gateway: string, opts: Map<string, string>) {
  const id = need(opts, 'id');
  try {
    return await (command === 'queue-status' ? getLiteQueueEntry(gateway, id) : cancelLiteQueued(gateway, id));
  } catch (error) {
    return relayErrorBody(error);
  }
}

/** An existing post of this identity: where it is on L1, the parent it was posted under, the signing context. */
async function existingPost(gateway: string, opts: Map<string, string>) {
  const identity = loadIdentity(need(opts, 'identity'), need(opts, 'name'));
  const info = infoSchema.parse(await getJson(`${gateway}/info`));
  return {
    identity,
    l1Author: need(opts, 'l1-author'),
    permlink: need(opts, 'permlink'),
    parentAuthor: opts.get('parent-author') ?? '',
    parentPermlink: need(opts, 'parent-permlink'),
    chainId: info.chain_id,
    apps: info.apps,
    clientId: `cli:${identity.postingPublicKey}`
  };
}

async function edit(gateway: string, opts: Map<string, string>): Promise<Relayed> {
  const post = await existingPost(gateway, opts);
  const built = buildLiteEditRequest({
    ...post,
    content: {
      parent_author: post.parentAuthor,
      parent_permlink: post.parentPermlink,
      title: opts.get('title') ?? '',
      body: need(opts, 'body'),
      tags: tagsOf(opts)
    }
  });
  return postJson(`${gateway}/edit`, built.request, relayOkSchema);
}

async function remove(gateway: string, opts: Map<string, string>) {
  const built = buildLiteDeleteRequest(await existingPost(gateway, opts));
  return postJson(`${gateway}/delete`, built.request, relayDeletedSchema);
}

async function main(argv: readonly string[]): Promise<number> {
  const { command, opts } = parseArgs(argv);
  if (command === 'help') {
    console.log(
      'commands: info | availability --name N | health | reply | post | edit | delete | queue-status | queue-cancel ...  (see source header)'
    );
    return 0;
  }
  const gateway = need(opts, 'gateway').replace(/\/+$/, '');
  let output: unknown;
  let exitCode = 0;
  switch (command) {
    case 'info':
      output = await getJson(`${gateway}/info`);
      break;
    case 'availability':
      output = await getJson(`${gateway}/names/${encodeURIComponent(need(opts, 'name'))}/availability`);
      break;
    case 'health': {
      const result = await health(gateway);
      output = result;
      if (result.status !== 'ok') exitCode = 1;
      break;
    }
    case 'reply':
    case 'post':
    case 'queue-status':
    case 'queue-cancel': {
      const result =
        command === 'reply'
          ? await reply(gateway, opts)
          : command === 'post'
            ? await rootPost(gateway, opts)
            : await queueCommand(command, gateway, opts);
      output = result;
      // a ticket printed with --no-wait is not a failure: the gateway took the post
      if (!result.ok && !('code' in result && result.code === 'queued')) exitCode = 1;
      break;
    }
    case 'edit':
    case 'delete': {
      const result = command === 'edit' ? await edit(gateway, opts) : await remove(gateway, opts);
      output = result;
      if (!result.ok) exitCode = 1;
      break;
    }
    default:
      throw new Error(`unknown command: ${command}`);
  }
  console.log(JSON.stringify(output, null, 2));
  return exitCode;
}

main(process.argv.slice(2)).then(
  (code) => process.exit(code),
  (error: unknown) => {
    console.error(JSON.stringify({ ok: false, code: 'client_error', message: String(error) }));
    process.exit(2);
  }
);
