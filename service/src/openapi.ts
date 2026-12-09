/**
 * The OpenAPI document, served at `/` and `/openapi.json` (haf_api_node's Swagger UI loads
 * the labelled URL's root, exactly as it does for PostgREST apps). Hand-maintained next to
 * schema.ts; openapi.test.ts keeps the two in step.
 */
const l2Transaction = {
  type: 'object',
  description: 'An L2 transaction envelope (l2_framework): signed fields + Hive-format recoverable signatures.',
  required: ['app', 'version', 'operations', 'expiration', 'signatures'],
  properties: {
    app: {
      type: 'string',
      maxLength: 32,
      description: "custom_json id of the target app (= this gateway's namespace)"
    },
    version: { type: 'integer', enum: [1] },
    operations: {
      type: 'array',
      minItems: 1,
      maxItems: 4,
      items: {
        type: 'object',
        required: ['method', 'args'],
        properties: { method: { type: 'string' }, args: { type: 'object' } }
      }
    },
    expiration: {
      type: 'string',
      example: '2026-10-15T12:00:00',
      description: 'ISO-8601 seconds, UTC, no zone suffix'
    },
    nonce: { type: 'string', maxLength: 128 },
    signatures: { type: 'array', maxItems: 4, items: { type: 'string', pattern: '^[0-9a-f]{130}$' } }
  }
};

const commentContent = {
  type: 'object',
  description: 'The exact comment content the attestation commits to; posted byte-for-byte.',
  required: ['parent_author', 'parent_permlink', 'title', 'body', 'tags'],
  properties: {
    parent_author: { type: 'string', maxLength: 16, description: "'' for a root post" },
    parent_permlink: {
      type: 'string',
      maxLength: 256,
      description: 'parent permlink, or the community / first tag of a root post'
    },
    title: { type: 'string', maxLength: 256 },
    body: { type: 'string' },
    tags: { type: 'array', maxItems: 10, items: { type: 'string', maxLength: 64 } }
  }
};

const kindReadiness = {
  type: 'object',
  required: ['ready', 'available_in_s'],
  properties: {
    ready: { type: 'boolean', description: 'a gate of the pool takes this kind of post now' },
    available_in_s: { type: ['integer', 'null'], description: 'until the next gate frees; null: no usable gate' }
  }
};

const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });

const relayOk = {
  type: 'object',
  required: ['ok', 'trx_id', 'l1_author', 'permlink'],
  properties: {
    ok: { type: 'boolean', enum: [true] },
    trx_id: { type: 'string' },
    l1_author: { type: 'string', description: 'the gate account that posted on L1' },
    permlink: { type: 'string' }
  }
};

const relayDeleted = {
  ...relayOk,
  required: [...relayOk.required, 'mode'],
  properties: {
    ...relayOk.properties,
    mode: {
      type: 'string',
      enum: ['l1_delete', 'tombstone'],
      description:
        "l1_delete: the gate's delete_comment landed. tombstone: L1 refused it, so the gate re-posted the comment as the tombstone content"
    }
  }
};

const relayError = {
  type: 'object',
  required: ['ok', 'code', 'message'],
  properties: {
    ok: { type: 'boolean', enum: [false] },
    code: {
      type: 'string',
      enum: [
        'invalid_request',
        'content_mismatch',
        'bad_signature',
        'rate_limited',
        'permlink_taken',
        'replayed',
        'broadcast_failed',
        'relay_unavailable',
        'pool_busy',
        'quota_exceeded',
        'banned',
        'wrong_gateway',
        'not_owner',
        'not_found',
        'name_taken',
        'captcha_required',
        'captcha_failed',
        'edits_disabled',
        'queue_not_ready',
        'queue_resign_required',
        'queue_expired',
        'too_large',
        'app_not_relayed',
        'method_not_relayed',
        'mixed_actors',
        'wrong_signer',
        'auth_failed',
        'not_eligible',
        'name_invalid',
        'graduation_disabled',
        'daily_cap',
        'creator_balance'
      ]
    },
    message: { type: 'string' },
    retry_after_s: {
      type: 'integer',
      description:
        "present with pool_busy (seconds until the account's slot frees), a per-DID rate_limited of /l2 or /graduate, and daily_cap"
    },
    account: {
      type: 'string',
      description:
        'present with a /graduate not_eligible for a DID this gateway already created an account for: that account'
    }
  }
};

const relayQueued = {
  type: 'object',
  description: 'The root post is queued: the gate slot was taken. Poll GET /queue/{queue_id}.',
  required: ['ok', 'code', 'message', 'queue_id', 'due_at', 'retry_after_s'],
  properties: {
    ok: { type: 'boolean', enum: [false] },
    code: { type: 'string', enum: ['queued'] },
    message: { type: 'string' },
    queue_id: {
      type: 'string',
      format: 'uuid',
      description: 'the ticket: whoever holds it can post or cancel the entry; keep it private'
    },
    due_at: { type: 'string', format: 'date-time', description: 'estimate of when a gate is reserved for it' },
    retry_after_s: { type: 'integer', description: 'seconds until due_at' }
  }
};

const l2Relayed = {
  type: 'object',
  required: ['ok', 'trx_id', 'gate', 'app'],
  properties: {
    ok: { type: 'boolean', enum: [true] },
    trx_id: { type: 'string', description: 'the L1 transaction carrying the custom_json' },
    gate: { type: 'string', description: 'the gate account that signed it (required_posting_auths)' },
    app: { type: 'string', description: 'the custom_json id (= tx.app)' }
  }
};

const queueEntry = {
  type: 'object',
  required: ['ok', 'id', 'state', 'due_at'],
  properties: {
    ok: { type: 'boolean', enum: [true] },
    id: { type: 'string', format: 'uuid' },
    state: {
      type: 'string',
      enum: ['queued', 'ready', 'done', 'expired', 'cancelled'],
      description:
        'queued: waiting (FIFO per pool). ready: gate_account is reserved until ready_until; sign attest_post for it and POST /queue/{id}/post. done: posted. expired / cancelled: see reason'
    },
    due_at: { type: 'string', format: 'date-time', description: 'estimate, refreshed on every poll while queued' },
    position: { type: 'integer', description: 'queued: 1 = next in line' },
    retry_after_s: { type: 'integer', description: 'queued: seconds until due_at' },
    gate_account: { type: 'string', description: 'ready: the reserved gate account' },
    ready_until: { type: 'string', format: 'date-time', description: 'ready: end of the sign window' },
    trx_id: { type: 'string', description: 'done' },
    l1_author: { type: 'string', description: 'done' },
    permlink: { type: 'string', description: 'done' },
    reason: {
      type: 'string',
      enum: ['sign_window_elapsed', 'wait_exceeded', 'cancelled'],
      description: 'expired / cancelled'
    }
  }
};

const graduationStatus = {
  type: 'object',
  required: ['ok', 'name', 'eligible', 'reason', 'policy', 'rewards_hbd', 'threshold_hbd', 'linked_account'],
  properties: {
    ok: { type: 'boolean', enum: [true] },
    name: { type: 'string' },
    eligible: { type: 'boolean' },
    reason: {
      type: 'string',
      description:
        'rewards policy: rewards_reached / below_threshold; allowlist policy: allowlisted / not_allowlisted; already_linked once the account graduated'
    },
    policy: { type: 'string', enum: ['rewards', 'allowlist'] },
    rewards_hbd: {
      type: 'number',
      description: "the lite account's author payouts (lite_posts.reward_totals) through this gateway's pool accounts"
    },
    threshold_hbd: { type: ['number', 'null'], description: 'rewards policy: the amount to reach; allowlist: null' },
    linked_account: { type: ['string', 'null'], description: 'lite_account.linked_account(name)' }
  }
};

const publicKey = { type: 'string', description: "a public key in the chain's format (STM... on mainnet)" };

const linkKeys = {
  type: 'object',
  additionalProperties: false,
  required: ['owner', 'active', 'posting', 'memo'],
  properties: { owner: publicKey, active: publicKey, posting: publicKey, memo: publicKey }
};

const graduateRequest = {
  type: 'object',
  additionalProperties: false,
  required: ['tx'],
  properties: {
    tx: {
      ...l2Transaction,
      description:
        "exactly one lite_account link { name, account, keys: { owner, active, posting, memo } } under this gateway's account app id, signed by the lite account's owner authority; the account is created with exactly these keys"
    },
    client_id: { type: 'string', maxLength: 128 }
  }
};

const graduated = {
  type: 'object',
  required: ['ok', 'account', 'create_trx_id', 'link_trx_id', 'path', 'keys'],
  properties: {
    ok: { type: 'boolean', enum: [true] },
    account: { type: 'string' },
    keys: {
      ...linkKeys,
      description:
        'the keys the account was created with; compare them with the signed link and read the account back (database_api.find_accounts) before reporting success'
    },
    create_trx_id: { type: 'string' },
    link_trx_id: {
      type: ['string', 'null'],
      description: 'null: the link broadcast failed after the account was created; relay the same tx through POST /l2'
    },
    path: {
      type: 'string',
      enum: ['claimed', 'paid'],
      description: "claimed: create_claimed_account from the creator's credit; paid: account_create at the median fee"
    }
  }
};

const treasuryHealth = {
  type: 'object',
  description:
    "The treasury pass keeping the creator account funded; amounts as of the last pass (null before the first). buffer_fees = the creator's liquid HIVE in median account creation fees",
  required: [
    'enabled',
    'buffer_fees',
    'target_fees',
    'low_water',
    'hive_in_flight',
    'hbd_converting',
    'vests_withdrawing',
    'last_pass_at',
    'alert'
  ],
  properties: {
    enabled: { type: 'boolean' },
    buffer_fees: { type: ['number', 'null'] },
    target_fees: { type: 'integer' },
    low_water: { type: 'integer' },
    hive_in_flight: {
      type: ['number', 'null'],
      description: 'HIVE expected from the pool accounts’ conversions and power-downs'
    },
    hbd_converting: { type: ['number', 'null'] },
    vests_withdrawing: { type: ['number', 'null'] },
    last_pass_at: { type: ['string', 'null'], format: 'date-time' },
    alert: { type: 'boolean', description: 'buffer_fees below low_water: the operator should top the creator up' }
  }
};

const errorResponses = {
  '400': {
    description: 'malformed or unverifiable request',
    content: { 'application/json': { schema: ref('RelayError') } }
  },
  '403': {
    description:
      "auth_failed (the signatures do not satisfy the lite account's authority), banned identity or not the post owner",
    content: { 'application/json': { schema: ref('RelayError') } }
  },
  '404': {
    description: 'unknown lite account or post',
    content: { 'application/json': { schema: ref('RelayError') } }
  },
  '409': {
    description: 'wrong gateway account, name or permlink taken, or replayed (the L2 transaction was relayed before)',
    content: { 'application/json': { schema: ref('RelayError') } }
  },
  '429': {
    description: 'rate limited or daily quota reached',
    content: { 'application/json': { schema: ref('RelayError') } }
  },
  '502': { description: 'the L1 broadcast failed', content: { 'application/json': { schema: ref('RelayError') } } },
  '503': {
    description: 'gateway slot busy (retry_after_s) or service unavailable',
    content: { 'application/json': { schema: ref('RelayError') } }
  }
};

const queueErrors = {
  '404': {
    description: 'unknown queue id',
    content: { 'application/json': { schema: ref('RelayError') } }
  },
  '409': {
    description: 'queue_not_ready: the entry is not in a state for this (the message names it)',
    content: { 'application/json': { schema: ref('RelayError') } }
  }
};

const relayResponses = {
  '200': { description: 'broadcast', content: { 'application/json': { schema: ref('RelayOk') } } },
  ...errorResponses
};

const jsonBody = (schema: string) => ({ required: true, content: { 'application/json': { schema: ref(schema) } } });

/** How every relay route treats a lite-signed transaction it relayed before. */
const REPLAY_RULE =
  'A signed L2 transaction is relayed once: one whose digest (what its signatures cover) this gateway relayed before ' +
  'is refused with 409 replayed until its expiration, before anything is counted or broadcast; the nonce does not ' +
  'protect against replay, it only makes two otherwise identical transactions differ. A relay that did not go out ' +
  '(a failed broadcast) does not count, so the same transaction may be sent again.';

/** How every relay route decides that signatures satisfy a lite account's authority. */
const AUTHORITY_RULE =
  "An authority is checked as the chain apps check it (l2_framework's l2.resolve_authority as of lite_account's head " +
  'block): the weights of the signing key members against the threshold, key members whose expires has passed not ' +
  'counting, an account member counting when its own authority of the same role is satisfied (at most 4 levels deep). ' +
  'Every shortfall is auth_failed, checked before anything is broadcast or counted. ' +
  REPLAY_RULE;

const NEW_POST_DESCRIPTION =
  'Validates the L2 transactions (attest_post signed by the lite posting key over the exact content; an unsigned ' +
  "register_account on the first post), checks that an existing account's attest_post signers satisfy its posting " +
  'authority (auth_failed) and answers relay_unavailable + retry_after_s for an account registered moments ago that ' +
  'lite_account has not indexed yet. The permlink must be free: one this gateway booked (live, whoever owns it -- the ' +
  'owner edits through /edit -- or deleted) or any comment of the gate account on chain is permlink_taken (hived ' +
  'would apply the comment as an edit). Then the replay store, the CAPTCHA of a first post, ban and registration ' +
  "policy (the first step that writes: the identity row), the identity's daily quota and the gate account's posting interval; " +
  'then broadcasts comment + custom_jsons as one L1 transaction signed by the gate account named in attest_post.l1_author. ' +
  "That account must be one of this gateway's (GET /gates/next tells the client which to sign for). " +
  AUTHORITY_RULE;

export function buildOpenApi(publicUrl: string): Record<string, unknown> {
  return {
    openapi: '3.1.0',
    info: {
      title: 'Lite Gateway API',
      version: '0.1.0',
      description:
        'Relays bridged comments for Hive lite accounts (L2-native accounts, hive/haf#214) through a pool of L1 ' +
        'gate accounts that pay the resource credits. Clients build and sign L2 transactions with @hiveio/lite-account.'
    },
    servers: [{ url: publicUrl, description: 'this gateway' }],
    tags: [{ name: 'info' }, { name: 'relay' }, { name: 'queue' }, { name: 'graduation' }, { name: 'health' }],
    paths: {
      '/info': {
        get: {
          tags: ['info'],
          summary: 'What this gateway serves',
          description:
            'Chain id, app namespace, pools, CAPTCHA policy and limits. gate_account is the account to sign a reply for right now; ' +
            'gate_accounts are every pool account of this gateway (the L1 authors of the posts it can edit and delete).',
          responses: { '200': { description: 'ok', content: { 'application/json': { schema: ref('Info') } } } }
        }
      },
      '/gates': {
        get: {
          tags: ['info'],
          summary: 'Pool accounts and their slot state',
          responses: { '200': { description: 'ok', content: { 'application/json': { schema: ref('Gates') } } } }
        }
      },
      '/gates/next': {
        get: {
          tags: ['info'],
          summary: 'Which account to sign for next',
          description:
            'The pool account whose slot for the given kind frees soonest. Sign attest_post.l1_author with it.',
          parameters: [
            { name: 'kind', in: 'query', schema: { type: 'string', enum: ['reply', 'root'], default: 'reply' } },
            { name: 'pool', in: 'query', schema: { type: 'string', default: 'default' } }
          ],
          responses: {
            '200': { description: 'ok', content: { 'application/json': { schema: ref('NextGate') } } },
            '404': {
              description: 'no enabled account in that pool',
              content: { 'application/json': { schema: ref('RelayError') } }
            }
          }
        }
      },
      '/names/{name}/availability': {
        get: {
          tags: ['info'],
          summary: 'Can this lite name be registered here?',
          description:
            'Checks the name grammar (the lite grammar is the L1 grammar, so a lite name can graduate), the lite registry and L1 accounts.',
          parameters: [{ name: 'name', in: 'path', required: true, schema: { type: 'string' } }],
          responses: {
            '200': { description: 'ok', content: { 'application/json': { schema: ref('NameAvailability') } } }
          }
        }
      },
      '/names/{name}/authority': {
        get: {
          tags: ['info'],
          summary: "A lite account's current authority",
          description:
            "From lite_account.authority_view: every role's current version, its threshold and members. A member that expired but was not rotated out yet is listed with active: false; effective_until is its expires. Cacheable for a few seconds.",
          parameters: [{ name: 'name', in: 'path', required: true, schema: { type: 'string' } }],
          responses: {
            '200': { description: 'ok', content: { 'application/json': { schema: ref('LiteAuthority') } } },
            '404': {
              description: 'not_found: no such lite account',
              content: { 'application/json': { schema: ref('RelayError') } }
            }
          }
        }
      },
      '/reply': {
        post: {
          tags: ['relay'],
          summary: 'Relay a reply',
          description: NEW_POST_DESCRIPTION,
          requestBody: jsonBody('RelayNewRequest'),
          responses: relayResponses
        }
      },
      '/post': {
        post: {
          tags: ['relay'],
          summary: 'Relay a root post',
          description:
            NEW_POST_DESCRIPTION +
            " When that account's root slot is taken the post is queued (202, unless the pool's queue is full, the estimated wait exceeds the limit or the queue is off: then 503 pool_busy); see /queue/{id}.",
          requestBody: jsonBody('RelayNewRequest'),
          responses: {
            ...relayResponses,
            '202': { description: 'queued', content: { 'application/json': { schema: ref('RelayQueued') } } }
          }
        }
      },
      '/queue/{id}': {
        get: {
          tags: ['queue'],
          summary: 'State of a queued root post',
          description:
            "Each poll runs the scheduler for the entry's pool: when a gate frees, the oldest queued entry is reserved it for the sign window (state ready).",
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }],
          responses: {
            '200': { description: 'ok', content: { 'application/json': { schema: ref('QueueEntry') } } },
            '404': queueErrors['404']
          }
        },
        delete: {
          tags: ['queue'],
          summary: 'Cancel a queued root post',
          description: 'From queued or ready: releases a reservation and refunds the quota.',
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }],
          responses: {
            '200': { description: 'cancelled', content: { 'application/json': { schema: ref('QueueEntry') } } },
            ...queueErrors
          }
        }
      },
      '/queue/{id}/post': {
        post: {
          tags: ['queue'],
          summary: 'Post a ready queued root post',
          description:
            'Body: the request re-signed for the reserved gate_account (same attester, exactly the same comment; register_tx if the identity is still unregistered), or {} to reuse the queued request, which works only if its attest_post names gate_account and expires more than 30 s from now (queue_resign_required otherwise). A failed broadcast keeps the entry ready until ready_until, so the client may retry.',
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }],
          requestBody: {
            required: true,
            content: {
              'application/json': { schema: { oneOf: [ref('RelayNewRequest'), { type: 'object', maxProperties: 0 }] } }
            }
          },
          responses: {
            ...relayResponses,
            '409': {
              description: 'queue_not_ready (the message names the state) or queue_resign_required',
              content: { 'application/json': { schema: ref('RelayError') } }
            },
            '410': {
              description: 'queue_expired: the sign window or the wait ran out',
              content: { 'application/json': { schema: ref('RelayError') } }
            }
          }
        }
      },
      '/edit': {
        post: {
          tags: ['relay'],
          summary: 'Relay an edit of a bridged post',
          description:
            "Re-posts the comment with new content and a new attestation, from the same gate account (L1 identifies a comment by author + permlink). lite_posts treats it as a new version, current once attested. attest_post must be signed by keys satisfying the attester's posting authority (auth_failed), not necessarily the key that attested the post; the post must be that attester's (not_owner). 501 when the operator turned edits off (LITE_GATEWAY_ENABLE_EDITS=false). " +
            AUTHORITY_RULE,
          requestBody: jsonBody('RelayEditRequest'),
          responses: {
            ...relayResponses,
            '501': {
              description: 'edits disabled on this gateway',
              content: { 'application/json': { schema: ref('RelayError') } }
            }
          }
        }
      },
      '/delete': {
        post: {
          tags: ['relay'],
          summary: 'Relay a delete of a bridged post',
          description:
            "delete_comment by the gate plus the lite account's signed retract_post. hived refuses to delete a comment with replies, with net-positive votes, or after payout; then the gateway falls back to ONE transaction that blank-edits the comment to the tombstone content (title '', body '[deleted]', tags [], same parent; the json_metadata marker says deleted: true) carrying the same retract_post and, if sent, tombstone_attest_tx, so the tombstone is the lite account's attested version. Without tombstone_attest_tx the tombstone lands unattested. `mode` says which path was taken. retract_tx and tombstone_attest_tx must each be signed by keys satisfying the owner's posting authority (auth_failed); they may be different keys. 501 when the operator turned deletes off (LITE_GATEWAY_ENABLE_EDITS=false). " +
            AUTHORITY_RULE,
          requestBody: jsonBody('RelayDeleteRequest'),
          responses: {
            ...relayResponses,
            '200': { description: 'broadcast', content: { 'application/json': { schema: ref('RelayDeleted') } } },
            '501': {
              description: 'deletes disabled on this gateway',
              content: { 'application/json': { schema: ref('RelayError') } }
            }
          }
        }
      },
      '/l2': {
        post: {
          tags: ['relay'],
          summary: 'Relay a lite-signed L2 transaction (e.g. lite_social ops)',
          description:
            "Broadcasts ONE custom_json with id = tx.app, required_posting_auths = [a gate account of the default pool] and json = the received tx re-serialised (JSON.stringify of the parsed object: same fields, same key order; the L2 signatures cover the JCS form of the signed fields, so re-serialisation does not change the digest). Only apps and methods in limits.l2.apps of GET /info are relayed (app_not_relayed / method_not_relayed). Every operation's args.actor must be the same did:lite DID (for lite_account.update_authority and link the actor is did:lite:<args.name>; mixed_actors; a did:hive actor is wrong_signer: L1 accounts broadcast their own custom_json), and the signatures must satisfy, per operation, an authority of that lite account (auth_failed): posting for a social operation, owner for a link; for update_authority the edited role's editor roles (owner for owner and posting, the declared editors for an app-defined role), and for role posting also posting itself (lite_account then applies only a self-removal). All of this is checked before anything is broadcast. At most 16 KiB and 10 operations (too_large). Rate limited per client (the relay brake) and per actor DID: update_authority transactions against limits.l2.authority_rate, all others against limits.l2.rate (rate_limited + retry_after_s). The same tx sent again is replayed (409), checked before the per-DID windows, which it does not count against. " +
            AUTHORITY_RULE,
          requestBody: jsonBody('L2RelayRequest'),
          responses: {
            '202': { description: 'broadcast', content: { 'application/json': { schema: ref('L2Relayed') } } },
            ...errorResponses,
            '403': {
              description: 'app_not_relayed, method_not_relayed, auth_failed or banned identity',
              content: { 'application/json': { schema: ref('RelayError') } }
            },
            '413': {
              description: 'too_large: more than 16 KiB or 10 operations',
              content: { 'application/json': { schema: ref('RelayError') } }
            }
          }
        }
      },
      '/names/{name}/graduation': {
        get: {
          tags: ['graduation'],
          summary: 'May this lite account graduate to an L1 account here?',
          description:
            "The gateway's graduation policy on the lite account (rewards: its author payouts through this deployment's pool accounts against threshold_hbd; allowlist: the operator's list), and the L1 account it is linked to. A linked account is not eligible (already_linked).",
          parameters: [{ name: 'name', in: 'path', required: true, schema: { type: 'string' } }],
          responses: {
            '200': { description: 'ok', content: { 'application/json': { schema: ref('GraduationStatus') } } },
            '404': {
              description: 'not_found: no such lite account',
              content: { 'application/json': { schema: ref('RelayError') } }
            }
          }
        }
      },
      '/graduate': {
        post: {
          tags: ['graduation'],
          summary: 'Create the L1 account a lite account graduates to, and relay its link',
          description:
            "Validates tx as POST /l2 does (link is the only method, carrying the new account's keys; the owner authority of args.name must sign, a posting signature is auth_failed), then checks the policy and the DID's single creation (not_eligible; a DID this gateway already created an account for gets its name in `account`: relay the link through POST /l2), the new name (name_invalid; name_taken: an L1 account or another lite account's name), one attempt per DID per hour (rate_limited), the daily cap (daily_cap) and the kill switch (graduation_disabled). The creator account then creates the account with the link's keys: create_claimed_account while it holds a claimed-account credit, else account_create at exactly the median fee (creator_balance when it holds less). Then it delegates RC to the new account and the link goes out as POST /l2 would relay it. Nothing is broadcast unless every check passed; a failed creation broadcasts nothing else (broadcast_failed).",
          requestBody: jsonBody('GraduateRequest'),
          responses: {
            '202': { description: 'created', content: { 'application/json': { schema: ref('Graduated') } } },
            ...errorResponses,
            '403': {
              description: 'not_eligible, auth_failed or banned identity',
              content: { 'application/json': { schema: ref('RelayError') } }
            },
            '429': {
              description: 'rate_limited (one attempt per DID per hour) or daily_cap',
              content: { 'application/json': { schema: ref('RelayError') } }
            },
            '503': {
              description:
                'graduation_disabled or creator_balance (below one account creation fee and no claimed credit)',
              content: { 'application/json': { schema: ref('RelayError') } }
            }
          }
        }
      },
      '/api/lite-reply': {
        get: {
          tags: ['info'],
          summary: 'v0 alias of GET /info',
          deprecated: true,
          responses: { '200': { description: 'ok', content: { 'application/json': { schema: ref('Info') } } } }
        },
        post: {
          tags: ['relay'],
          summary: 'v0 alias of POST /reply',
          deprecated: true,
          requestBody: jsonBody('RelayNewRequest'),
          responses: relayResponses
        }
      },
      '/health': {
        get: {
          tags: ['health'],
          summary: 'Process, database, app-schema and hived health, and per-pool posting readiness',
          responses: {
            '200': { description: 'healthy', content: { 'application/json': { schema: ref('Health') } } },
            '503': { description: 'unhealthy', content: { 'application/json': { schema: ref('Health') } } }
          }
        }
      },
      '/sync-status': {
        get: {
          tags: ['health'],
          summary: 'Uniform HAF-app sync status (of the lite_posts context this gateway reads)',
          responses: {
            '200': { description: 'ok', content: { 'application/json': { schema: ref('SyncStatus') } } },
            '503': {
              description: 'the lite_posts app is not installed',
              content: { 'application/json': { schema: ref('RelayError') } }
            }
          }
        }
      }
    },
    components: {
      schemas: {
        L2Transaction: l2Transaction,
        CommentContent: commentContent,
        RelayNewRequest: {
          type: 'object',
          required: ['attester', 'comment', 'attest_tx'],
          properties: {
            attester: { type: 'string', description: 'lite account name (without did:lite:)' },
            comment: ref('CommentContent'),
            register_tx: { ...ref('L2Transaction'), description: 'first post only: unsigned register_account' },
            attest_tx: { ...ref('L2Transaction'), description: 'one attest_post, signed by the lite posting key' },
            client_id: { type: 'string', maxLength: 128, description: 'opaque per-browser id, rate limiting only' },
            captcha_token: { type: 'string', description: 'required with register_tx when the gateway runs a CAPTCHA' }
          }
        },
        RelayEditRequest: {
          type: 'object',
          required: ['attester', 'l1_author', 'permlink', 'comment', 'attest_tx'],
          properties: {
            attester: { type: 'string' },
            l1_author: { type: 'string', description: 'the gate account that posted the original' },
            permlink: { type: 'string' },
            comment: ref('CommentContent'),
            attest_tx: {
              ...ref('L2Transaction'),
              description: 'attest_post over the NEW content, same l1_author/permlink'
            },
            client_id: { type: 'string', maxLength: 128 }
          }
        },
        RelayDeleteRequest: {
          type: 'object',
          required: ['attester', 'l1_author', 'permlink', 'retract_tx'],
          properties: {
            attester: { type: 'string' },
            l1_author: { type: 'string' },
            permlink: { type: 'string' },
            retract_tx: {
              ...ref('L2Transaction'),
              description: 'one retract_post { author, l1_author, permlink }, signed by the lite posting key'
            },
            tombstone_attest_tx: {
              ...ref('L2Transaction'),
              description:
                'optional: one attest_post for the same l1_author/permlink over the tombstone content, signed by keys satisfying the posting authority (not necessarily the retract_tx key); used only if L1 refuses delete_comment'
            },
            client_id: { type: 'string', maxLength: 128 }
          }
        },
        L2RelayRequest: {
          type: 'object',
          required: ['tx'],
          properties: {
            tx: {
              ...l2Transaction,
              description:
                'the signed L2 transaction, relayed as received; every operation has args.actor = did:lite:<name>',
              properties: {
                ...l2Transaction.properties,
                operations: { ...l2Transaction.properties.operations, maxItems: 10 }
              }
            },
            client_id: { type: 'string', maxLength: 128, description: 'opaque per-browser id, rate limiting only' }
          }
        },
        L2Relayed: l2Relayed,
        GraduationStatus: graduationStatus,
        GraduateRequest: graduateRequest,
        Graduated: graduated,
        RelayOk: relayOk,
        RelayQueued: relayQueued,
        QueueEntry: queueEntry,
        RelayDeleted: relayDeleted,
        RelayError: relayError,
        Info: {
          type: 'object',
          required: [
            'enabled',
            'gate_account',
            'chain_id',
            'apps',
            'pools',
            'gate_accounts',
            'public_url',
            'captcha',
            'limits',
            'features'
          ],
          properties: {
            enabled: { type: 'boolean' },
            gate_account: { type: 'string', description: 'account to sign a reply for right now (v0 contract)' },
            chain_id: { type: 'string' },
            apps: { type: 'object', properties: { account: { type: 'string' }, posts: { type: 'string' } } },
            pools: { type: 'array', items: { type: 'string' } },
            gate_accounts: {
              type: 'array',
              items: { type: 'string' },
              description:
                'every configured pool account; only this gateway can edit or delete a post whose L1 author is one'
            },
            public_url: {
              type: 'string',
              description:
                'LITE_GATEWAY_PUBLIC_URL; when absolute, the gateway_url its gate accounts publish in register_gate'
            },
            captcha: { type: 'object', properties: { provider: { type: 'string' }, required: { type: 'boolean' } } },
            limits: {
              type: 'object',
              properties: {
                root_posts_per_day: { type: 'integer' },
                replies_per_day: { type: 'integer' },
                max_body_bytes: { type: 'integer' },
                max_expiration_minutes: { type: 'integer' },
                root_queue: {
                  type: 'object',
                  description: 'the root-post queue; depth 0 = this gateway never queues (pool_busy instead)',
                  properties: {
                    depth: { type: 'integer' },
                    max_wait_s: { type: 'integer' },
                    sign_window_s: { type: 'integer' }
                  }
                },
                l2: {
                  type: 'object',
                  description: 'what POST /l2 relays',
                  properties: {
                    apps: {
                      type: 'object',
                      description: 'relayable methods per app id (custom_json id)',
                      additionalProperties: { type: 'array', items: { type: 'string' } }
                    },
                    rate: {
                      type: 'object',
                      description: 'relays per actor DID within window_s',
                      properties: { max: { type: 'integer' }, window_s: { type: 'integer' } }
                    },
                    authority_rate: {
                      type: 'object',
                      description:
                        'lite_account.update_authority relays per actor DID within window_s (a separate window)',
                      properties: { max: { type: 'integer' }, window_s: { type: 'integer' } }
                    },
                    max_tx_bytes: { type: 'integer' },
                    max_operations: { type: 'integer' }
                  }
                }
              }
            },
            features: {
              type: 'object',
              properties: {
                edits: { type: 'boolean' },
                deletes: { type: 'boolean' },
                tombstone_deletes: {
                  type: 'boolean',
                  description: 'a delete L1 refuses falls back to the attested tombstone (tombstone_attest_tx)'
                },
                graduate_v2: {
                  type: 'boolean',
                  description:
                    'POST /graduate takes the owner-signed link with the new keys in args.keys as { tx } and answers keys in the 202. A protocol-shape flag, true whether or not graduation is enabled here: availability is graduation_disabled and GET /names/{name}/graduation'
                }
              },
              required: ['graduate_v2']
            }
          }
        },
        Gates: {
          type: 'object',
          properties: {
            gates: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  account: { type: 'string' },
                  pool: { type: 'string' },
                  enabled: { type: 'boolean' },
                  accepts_new: { type: 'boolean' },
                  last_root_post_at: { type: ['string', 'null'], format: 'date-time' },
                  last_reply_at: { type: ['string', 'null'], format: 'date-time' },
                  reserved_until: {
                    type: ['string', 'null'],
                    format: 'date-time',
                    description: 'the root-post queue has reserved this account for a queued post until then'
                  }
                }
              }
            }
          }
        },
        NextGate: {
          type: 'object',
          required: ['account', 'available_in_s'],
          properties: { account: { type: 'string' }, available_in_s: { type: 'integer' } }
        },
        NameAvailability: {
          type: 'object',
          required: ['name', 'available', 'lite_grammar_ok', 'l1_grammar_ok', 'lite_taken', 'l1_taken'],
          properties: {
            name: { type: 'string' },
            available: {
              type: 'boolean',
              description: 'registrable here: both grammars valid and taken in neither namespace'
            },
            lite_grammar_ok: { type: 'boolean' },
            l1_grammar_ok: { type: 'boolean' },
            lite_taken: { type: 'boolean' },
            l1_taken: { type: 'boolean' }
          }
        },
        LiteAuthority: {
          type: 'object',
          required: ['ok', 'name', 'roles', 'head_block_time'],
          properties: {
            ok: { type: 'boolean', const: true },
            name: { type: 'string' },
            roles: {
              type: 'object',
              additionalProperties: {
                type: 'object',
                required: ['weight_threshold', 'members'],
                properties: {
                  weight_threshold: { type: 'integer' },
                  members: {
                    type: 'array',
                    items: {
                      type: 'object',
                      required: ['weight', 'effective_until', 'active'],
                      description: 'a key member (type, value, expires, meta) or an account member (account)',
                      properties: {
                        type: { type: 'string', description: 'key members: the proof type, e.g. secp256k1' },
                        value: { type: 'string', description: 'key members: the public key' },
                        account: { type: 'string', description: 'account members: the delegated-to DID or L1 name' },
                        weight: { type: 'integer' },
                        expires: { type: ['string', 'null'], description: 'key members: UTC, seconds, no zone' },
                        meta: {
                          type: ['object', 'null'],
                          description: 'key members: provenance (kind, signer, label)'
                        },
                        effective_until: { type: ['string', 'null'] },
                        active: { type: 'boolean', description: 'counts at head_block_time' }
                      }
                    }
                  }
                }
              }
            },
            head_block_time: { type: ['string', 'null'], description: "lite_account's head block time" }
          }
        },
        Health: {
          type: 'object',
          properties: {
            status: { type: 'string', enum: ['ok', 'degraded', 'down'] },
            database: { type: 'boolean' },
            apps: {
              type: 'object',
              properties: { lite_account: { type: 'boolean' }, lite_posts: { type: 'boolean' } }
            },
            gateways: { type: 'integer' },
            hived: {
              type: 'object',
              description: 'The hived API the relay broadcasts through, probed at most every 15 s (cached)',
              required: ['ok', 'head_block_age_s'],
              properties: {
                ok: { type: 'boolean' },
                head_block_age_s: { type: ['integer', 'null'], description: 'at the last probe' },
                stale: { type: 'boolean', description: 'head older than 60 s; reported, does not degrade status' },
                error: { type: 'string' }
              }
            },
            graduation: {
              type: 'object',
              required: ['enabled', 'created'],
              properties: {
                enabled: { type: 'boolean', description: 'POST /graduate creates accounts' },
                created: {
                  type: 'object',
                  description: 'accounts this process created, per path',
                  properties: { claimed: { type: 'integer' }, paid: { type: 'integer' } }
                }
              }
            },
            treasury: treasuryHealth,
            pools: {
              type: 'object',
              description: 'Posting readiness of each configured pool',
              additionalProperties: {
                type: 'object',
                required: ['reply', 'root'],
                properties: {
                  reply: kindReadiness,
                  root: {
                    ...kindReadiness,
                    required: [...kindReadiness.required, 'queue_len', 'queue_depth', 'can_queue', 'queue_wait_s'],
                    properties: {
                      ...kindReadiness.properties,
                      queue_len: { type: 'integer', description: 'queued + ready entries of the root queue' },
                      queue_depth: { type: 'integer', description: '0: this gateway never queues' },
                      can_queue: { type: 'boolean', description: 'the root queue would take a new post now' },
                      queue_wait_s: { type: ['integer', 'null'], description: 'estimated wait of a newly queued post' }
                    }
                  }
                }
              }
            }
          }
        },
        SyncStatus: {
          type: 'object',
          properties: { last_block_num: { type: 'integer' }, last_block_time: { type: ['string', 'null'] } }
        }
      }
    }
  };
}
