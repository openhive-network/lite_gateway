/**
 * lite-gateway-client: a minimal command-line client for smoke-testing a gateway deployment
 * and for the e2e test. It does exactly what a browser does with @hiveio/lite-account:
 * holds a device identity (JSON file), builds a signed reply/post/edit/delete request, and POSTs it.
 *
 *   node dist/client.mjs info          --gateway URL
 *   node dist/client.mjs availability  --gateway URL --name NAME
 *   node dist/client.mjs health        --gateway URL
 *   node dist/client.mjs reply         --gateway URL --identity FILE --name NAME --parent AUTHOR/PERMLINK --body TEXT
 *                                      [--title T] [--tags a,b] [--pool P] [--sign-with FILE] [--save-request FILE]
 *   node dist/client.mjs post          --gateway URL --identity FILE --name NAME --category CAT --title T --body TEXT
 *                                      [--tags a,b] [--pool P] [--expiration-min M] [--no-wait] [--sign-with FILE]
 *   node dist/client.mjs queue-status  --gateway URL --id QUEUE_ID
 *   node dist/client.mjs queue-cancel  --gateway URL --id QUEUE_ID
 *   node dist/client.mjs edit          --gateway URL --identity FILE --name NAME --l1-author A --permlink P
 *                                      --parent-permlink Y [--parent-author X] --body TEXT [--title T] [--tags a,b]
 *                                      [--sign-with FILE] [--save-request FILE]
 *   node dist/client.mjs delete        --gateway URL --identity FILE --name NAME --l1-author A --permlink P
 *                                      --parent-permlink Y [--parent-author X] [--sign-with FILE]
 *                                      [--tombstone-sign-with FILE] [--save-request FILE]
 *   node dist/client.mjs l2            --gateway URL --identity FILE --name NAME --method M --args JSON
 *                                      [--app APP] [--actor DID] [--other-key | --sign-with FILE] [--save-tx FILE]
 *   node dist/client.mjs l2            --gateway URL --tx FILE
 *   node dist/client.mjs authority     --gateway URL --name NAME
 *   node dist/client.mjs authority-edit --gateway URL --identity FILE --name NAME
 *                                      --action enroll-root|add-device|renew-device|remove-device --key FILE
 *                                      [--sign-with owner|posting|FILE] [--expires-in-s S] [--label L]
 *   node dist/client.mjs authority-edit --gateway URL --identity FILE --name NAME
 *                                      --action set --role ROLE --authority JSON [--sign-with owner|posting|FILE]
 *   node dist/client.mjs graduation    --gateway URL --name NAME
 *   node dist/client.mjs graduate      --gateway URL --identity FILE --name NAME --keys FILE
 *                                      [--account ACCOUNT] [--key-prefix STM] [--save-tx FILE] [--expiration-min M]
 *                                      [--sign-with owner|posting|FILE]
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
 * reply/post/edit/delete sign with the identity's posting key, or with the key in a
 * { publicKey, wif } FILE (--sign-with: another key of the account's posting authority, or
 * none of it); delete's --tombstone-sign-with signs the tombstone attestation with another key.
 * reply/edit/delete --save-request writes the request body sent to FILE (to send it again).
 *
 * `l2` signs ONE operation `M` with `args.actor` = did:lite:NAME (or --actor) plus the --args
 * JSON with the identity's posting key (--other-key: a fresh key instead; --sign-with: the key
 * in a FILE) under the gateway's first relayed app (GET /info limits.l2.apps, or --app) and
 * relays it through POST /l2;
 * --save-tx writes the signed transaction to FILE, and `--tx FILE` relays such a file again.
 *
 * `authority` prints GET /names/NAME/authority. `authority-edit` reads it and builds the
 * lite_account.update_authority edit of --action for the key in --key (a { publicKey, wif } file,
 * created on first use): the root key for enroll-root, a device's posting key otherwise
 * (add-device/renew-device: expires in --expires-in-s, default 86400). It signs with the
 * identity's owner or posting key or the key in a FILE (--sign-with; default: owner, and the
 * --key itself for remove-device, the sign-out) and relays it through POST /l2. `--action set`
 * replaces --role's authority with the --authority JSON ({ weight_threshold, key_auths,
 * account_auths }) as given.
 *
 * `graduation` prints GET /names/NAME/graduation. `graduate` signs lite_account `link` { NAME,
 * --account (default NAME), keys } with the identity's owner key (--sign-with: its posting key
 * or a FILE's instead) and POSTs it to /graduate; keys are the public keys of --keys, a
 * { owner, active, posting, memo } file of { publicKey, wif } pairs created on first use with
 * --key-prefix (the chain's public-key prefix, STM on mainnet).
 * --save-tx writes the signed link, which `l2 --tx` relays again when link_trx_id is null.
 *
 * `health` prints GET /health (also its 503 body) and exits 1 unless `status` is `ok`.
 *
 * Output is one JSON document on stdout; a failed relay call prints the gateway's error
 * body and exits 1. The identity file is created on first use (mode 0600) and marked
 * registered after the first accepted post.
 */
import {
  addDevice,
  buildLiteDeleteRequest,
  buildLiteEditRequest,
  buildLiteReplyRequest,
  cancelLiteQueued,
  createLiteIdentity,
  enrollRoot,
  getLiteQueueEntry,
  generateKeyPair,
  graduate as postGraduate,
  l2Expiration,
  l2SignedFields,
  linkOp,
  LiteRelayError,
  readGraduation,
  postLiteRootPost,
  readAuthority,
  removeDevice,
  renewDevice,
  signL2Operations,
  signL2Transaction,
  updateAuthorityOp,
  waitForLiteQueue,
  type CommentContent,
  type JcsValue,
  type L2SignedFields,
  type LiteIdentity
} from '@hiveio/lite-account';
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { z } from 'zod';

type Args = { command: string; opts: Map<string, string> };

/** Options that take no value; present means 'true'. */
const FLAGS = new Set(['no-wait', 'other-key']);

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

/** The identity as it signs posts: its posting key, or the key file named by `option` instead. */
function signingAs(identity: LiteIdentity, opts: Map<string, string>, option = 'sign-with'): LiteIdentity {
  const file = opts.get(option);
  if (file === undefined) return identity;
  const key = loadKey(file);
  return { ...identity, postingPublicKey: key.publicKey, postingWif: key.wif };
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
const l2RelayedSchema = z.object({ ok: z.literal(true), trx_id: z.string(), gate: z.string(), app: z.string() });
const l2InfoSchema = z.object({
  chain_id: z.string(),
  limits: z.object({ l2: z.object({ apps: z.record(z.array(z.string())) }) })
});
const jcsValueSchema: z.ZodType<JcsValue> = z.lazy(() =>
  z.union([z.string(), z.number(), z.boolean(), z.null(), z.array(jcsValueSchema), z.record(jcsValueSchema)])
);
const jcsObjectSchema = z.record(jcsValueSchema);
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
      identity: signingAs(identity, opts),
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

/** --save-request: the request body as sent, for a caller that sends it again. */
function saveRequest(opts: Map<string, string>, request: unknown): void {
  const saveTo = opts.get('save-request');
  if (saveTo !== undefined) writeFileSync(saveTo, JSON.stringify(request));
}

async function reply(gateway: string, opts: Map<string, string>): Promise<Relayed> {
  const post = await newPost('reply', gateway, opts);
  const request = post.sign(post.gateAccount);
  saveRequest(opts, request);
  const result = await postJson(`${gateway}/reply`, request, relayOkSchema);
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
    identity: signingAs(identity, opts),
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
  saveRequest(opts, built.request);
  return postJson(`${gateway}/edit`, built.request, relayOkSchema);
}

async function remove(gateway: string, opts: Map<string, string>) {
  const post = await existingPost(gateway, opts);
  const { request } = buildLiteDeleteRequest(post);
  if (opts.has('tombstone-sign-with')) {
    const identity = signingAs(post.identity, opts, 'tombstone-sign-with');
    request.tombstone_attest_tx = buildLiteDeleteRequest({ ...post, identity }).request.tombstone_attest_tx;
  }
  saveRequest(opts, request);
  return postJson(`${gateway}/delete`, request, relayDeletedSchema);
}

/** Sign one operation as the identity (or --other-key, --sign-with) and relay it, or relay a saved tx (--tx). */
async function l2(gateway: string, opts: Map<string, string>) {
  const saved = opts.get('tx');
  if (saved !== undefined) {
    const tx: unknown = JSON.parse(readFileSync(saved, 'utf8'));
    return postJson(`${gateway}/l2`, { tx }, l2RelayedSchema);
  }
  const identity = loadIdentity(need(opts, 'identity'), need(opts, 'name'));
  const info = l2InfoSchema.parse(await getJson(`${gateway}/info`));
  const app = opts.get('app') ?? Object.keys(info.limits.l2.apps)[0];
  if (app === undefined) throw new Error('the gateway relays no L2 app');
  const args = jcsObjectSchema.parse(JSON.parse(opts.get('args') ?? '{}'));
  const op = {
    method: need(opts, 'method'),
    args: { ...args, actor: opts.get('actor') ?? `did:lite:${identity.name}` }
  };
  const wif = opts.has('other-key') ? generateKeyPair().wif : signingAs(identity, opts).postingWif;
  const tx = signL2Operations([op], wif, app, l2Expiration(10), info.chain_id);
  const saveTo = opts.get('save-tx');
  if (saveTo !== undefined) writeFileSync(saveTo, JSON.stringify(tx));
  return postJson(`${gateway}/l2`, { tx, client_id: `cli:${identity.postingPublicKey}` }, l2RelayedSchema);
}

const keyFileSchema = z.object({ publicKey: z.string(), wif: z.string() });
type KeyFile = z.infer<typeof keyFileSchema>;

/** A { publicKey, wif } file, created with a fresh key pair on first use (mode 0600). */
function loadKey(file: string): KeyFile {
  if (existsSync(file)) return keyFileSchema.parse(JSON.parse(readFileSync(file, 'utf8')));
  const key = generateKeyPair();
  writeFileSync(file, JSON.stringify({ publicKey: key.publicKey, wif: key.wif }, null, 2));
  chmodSync(file, 0o600);
  return { publicKey: key.publicKey, wif: key.wif };
}

const CLI_SIGNER = 'lite-gateway-client';

const authoritySchema = z.object({
  weight_threshold: z.number(),
  key_auths: z.array(
    z.object({ member: z.object({ type: z.literal('secp256k1'), value: z.string() }), weight: z.number() })
  ),
  account_auths: z.array(jcsValueSchema)
});

/** GET /names/NAME/authority; the gateway's error body (e.g. not_found) on failure. */
async function authority(gateway: string, name: string) {
  try {
    return await readAuthority(gateway, name);
  } catch (error) {
    return relayErrorBody(error);
  }
}

/** --sign-with owner|posting|FILE: the identity's owner or posting key, or the key in FILE. */
function identityWif(identity: LiteIdentity, signWith: string): string {
  return signWith === 'owner'
    ? identity.ownerWif
    : signWith === 'posting'
      ? identity.postingWif
      : loadKey(signWith).wif;
}

/** Build --action's update_authority from the current authority, sign it (--sign-with) and relay it. */
async function authorityEdit(gateway: string, opts: Map<string, string>) {
  const identity = loadIdentity(need(opts, 'identity'), need(opts, 'name'));
  const info = infoSchema.parse(await getJson(`${gateway}/info`));
  const current = await readAuthority(gateway, identity.name);
  const action = need(opts, 'action');
  const tx = { app: info.apps.account, expiration: l2Expiration(10) };
  const signWith = opts.get('sign-with') ?? (action === 'remove-device' ? need(opts, 'key') : 'owner');
  const wif = identityWif(identity, signWith);
  const relay = (fields: L2SignedFields) =>
    postJson(
      `${gateway}/l2`,
      { tx: signL2Transaction(fields, info.chain_id, [wif]), client_id: `cli:${identity.postingPublicKey}` },
      l2RelayedSchema
    );
  if (action === 'set') {
    const authority = authoritySchema.parse(JSON.parse(need(opts, 'authority')));
    return relay(
      l2SignedFields(tx.app, [updateAuthorityOp(identity.name, need(opts, 'role'), authority)], tx.expiration)
    );
  }
  const key = loadKey(need(opts, 'key'));
  const base = { name: identity.name, current, ...tx };
  const expires = l2Expiration(Number(opts.get('expires-in-s') ?? '86400') / 60);
  const label = opts.get('label');
  let fields: L2SignedFields;
  if (action === 'enroll-root') {
    fields = enrollRoot({ ...base, rootKey: { key: key.publicKey, signer: CLI_SIGNER } });
  } else if (action === 'add-device') {
    const meta = { kind: 'device', signer: CLI_SIGNER, ...(label === undefined ? {} : { label }) };
    fields = addDevice({ ...base, deviceKey: key.publicKey, expires, meta });
  } else if (action === 'renew-device') {
    fields = renewDevice({ ...base, deviceKey: key.publicKey, expires });
  } else if (action === 'remove-device') {
    fields = removeDevice({ ...base, deviceKey: key.publicKey });
  } else {
    throw new Error(`unknown --action ${action}`);
  }
  return relay(fields);
}

const accountKeysSchema = z.object({
  owner: keyFileSchema,
  active: keyFileSchema,
  posting: keyFileSchema,
  memo: keyFileSchema
});

/** The new L1 account's key pairs: a { owner, active, posting, memo } file, created on first use (mode 0600). */
function loadAccountKeys(file: string, prefix: string): z.infer<typeof accountKeysSchema> {
  if (existsSync(file)) return accountKeysSchema.parse(JSON.parse(readFileSync(file, 'utf8')));
  const pair = () => {
    const key = generateKeyPair(prefix);
    return { publicKey: key.publicKey, wif: key.wif };
  };
  const keys = { owner: pair(), active: pair(), posting: pair(), memo: pair() };
  writeFileSync(file, JSON.stringify(keys, null, 2));
  chmodSync(file, 0o600);
  return keys;
}

/** GET /names/NAME/graduation; the gateway's error body (e.g. not_found) on failure. */
async function graduation(gateway: string, name: string) {
  try {
    return await readGraduation(gateway, name);
  } catch (error) {
    return relayErrorBody(error);
  }
}

/** Sign the identity's link to --account with the --keys public keys (--sign-with) and POST /graduate. */
async function graduateCommand(gateway: string, opts: Map<string, string>) {
  const identity = loadIdentity(need(opts, 'identity'), need(opts, 'name'));
  const info = infoSchema.parse(await getJson(`${gateway}/info`));
  const keys = loadAccountKeys(need(opts, 'keys'), opts.get('key-prefix') ?? 'STM');
  const account = opts.get('account') ?? identity.name;
  const publicKeys = {
    owner: keys.owner.publicKey,
    active: keys.active.publicKey,
    posting: keys.posting.publicKey,
    memo: keys.memo.publicKey
  };
  const tx = signL2Operations(
    [linkOp(identity.name, account, publicKeys)],
    identityWif(identity, opts.get('sign-with') ?? 'owner'),
    info.apps.account,
    l2Expiration(expirationMinutes(opts) ?? 10),
    info.chain_id
  );
  const saveTo = opts.get('save-tx');
  if (saveTo !== undefined) writeFileSync(saveTo, JSON.stringify(tx));
  try {
    return await postGraduate(gateway, { tx });
  } catch (error) {
    return relayErrorBody(error);
  }
}

async function main(argv: readonly string[]): Promise<number> {
  const { command, opts } = parseArgs(argv);
  if (command === 'help') {
    console.log(
      'commands: info | availability --name N | health | reply | post | edit | delete | l2 | authority | authority-edit | graduation | graduate | queue-status | queue-cancel ...  (see source header)'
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
    case 'authority':
    case 'graduation':
    case 'graduate': {
      const result =
        command === 'graduate'
          ? await graduateCommand(gateway, opts)
          : command === 'graduation'
            ? await graduation(gateway, need(opts, 'name'))
            : await authority(gateway, need(opts, 'name'));
      output = result;
      if (!result.ok) exitCode = 1;
      break;
    }
    case 'edit':
    case 'delete':
    case 'l2':
    case 'authority-edit': {
      const result =
        command === 'edit'
          ? await edit(gateway, opts)
          : command === 'delete'
            ? await remove(gateway, opts)
            : command === 'l2'
              ? await l2(gateway, opts)
              : await authorityEdit(gateway, opts);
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
