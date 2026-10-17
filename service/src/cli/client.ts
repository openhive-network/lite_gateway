/**
 * lite-gateway-client: a minimal command-line client for smoke-testing a gateway deployment
 * and for the e2e test. It does exactly what a browser does with @hiveio/lite-account:
 * holds a device identity (JSON file), builds a signed reply/post/edit/delete request, and POSTs it.
 *
 *   node dist/client.mjs info          --gateway URL
 *   node dist/client.mjs availability  --gateway URL --name NAME
 *   node dist/client.mjs reply         --gateway URL --identity FILE --name NAME --parent AUTHOR/PERMLINK --body TEXT
 *                                      [--title T] [--tags a,b] [--pool P]
 *   node dist/client.mjs post          --gateway URL --identity FILE --name NAME --category CAT --title T --body TEXT
 *                                      [--tags a,b] [--pool P]
 *   node dist/client.mjs edit          --gateway URL --identity FILE --name NAME --l1-author A --permlink P
 *                                      --parent-permlink Y [--parent-author X] --body TEXT [--title T] [--tags a,b]
 *   node dist/client.mjs delete        --gateway URL --identity FILE --name NAME --l1-author A --permlink P
 *                                      --parent-permlink Y [--parent-author X]
 *
 * edit/delete name the post's parent as it was posted: --parent-author is omitted for a root
 * post, whose --parent-permlink is its category. delete also signs the tombstone attestation,
 * and its output's `mode` says whether L1 deleted the comment or the gateway tombstoned it.
 *
 * Output is one JSON document on stdout; a failed relay call prints the gateway's error
 * body and exits 1. The identity file is created on first use (mode 0600) and marked
 * registered after the first accepted post.
 */
import {
  buildLiteDeleteRequest,
  buildLiteEditRequest,
  buildLiteReplyRequest,
  createLiteIdentity,
  type CommentContent,
  type LiteIdentity
} from '@hiveio/lite-account';
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { z } from 'zod';

type Args = { command: string; opts: Map<string, string> };

function parseArgs(argv: readonly string[]): Args {
  const [command = 'help', ...rest] = argv;
  const opts = new Map<string, string>();
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i];
    if (arg === undefined || !arg.startsWith('--')) throw new Error(`unexpected argument: ${String(arg)}`);
    const eq = arg.indexOf('=');
    if (eq > 0) {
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

async function relay(kind: 'reply' | 'root', gateway: string, opts: Map<string, string>): Promise<Relayed> {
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

  const built = buildLiteReplyRequest({
    identity,
    gateAccount: next.account,
    chainId: info.chain_id,
    comment,
    apps: info.apps,
    clientId: `cli:${identity.postingPublicKey}` // per device identity, like a browser's id
  });
  const result = await postJson(`${gateway}/${kind === 'reply' ? 'reply' : 'post'}`, built.request, relayOkSchema);
  if (result.ok && !identity.registered) saveIdentity(identityFile, { ...identity, registered: true });
  return result;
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
    console.log('commands: info | availability --name N | reply | post | edit | delete ...  (see source header)');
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
    case 'reply':
    case 'post': {
      const result = await relay(command === 'reply' ? 'reply' : 'root', gateway, opts);
      output = result;
      if (!result.ok) exitCode = 1;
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
