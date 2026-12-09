import { LITE_NAME_PATTERN } from '@hiveio/lite-account';
import { z } from 'zod';

/** Shape checks only; semantics (signatures, hashes, ownership) are in relay/validate.ts. */
const l2OperationSchema = z.object({
  method: z.string().min(1).max(64),
  args: z.record(z.unknown())
});

export const l2TransactionSchema = z.object({
  app: z.string().min(1).max(32),
  version: z
    .number()
    .int()
    .refine((v): boolean => v === 1, 'unsupported L2 version'),
  operations: z.array(l2OperationSchema).min(1).max(4),
  expiration: z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/),
  nonce: z.string().max(128).optional(),
  signatures: z.array(z.string().regex(/^[0-9a-f]{130}$/)).max(4)
});

/**
 * POST /l2: a signed L2 transaction to relay as it is. The operation count is not capped here:
 * more than the relay's cap is `too_large` (relay/validate.ts), not a malformed request.
 */
export const l2RelayRequestSchema = z.object({
  tx: l2TransactionSchema.extend({ operations: z.array(l2OperationSchema).min(1) }),
  client_id: z.string().max(128).optional()
});

const permlinkSchema = z.string().regex(/^[a-z0-9-]{1,256}$/);
const accountSchema = z.string().regex(/^[a-z][a-z0-9.-]{2,15}$/);
const attesterSchema = z.string().regex(LITE_NAME_PATTERN);

/** A root post has parent_author '' and parent_permlink = community or first tag. */
export const commentContentSchema = z.object({
  parent_author: z.string().max(16),
  parent_permlink: z.string().min(1).max(256),
  title: z.string().max(256),
  body: z.string().min(1),
  tags: z.array(z.string().max(64)).max(10)
});

export const relayNewRequestSchema = z.object({
  attester: attesterSchema,
  comment: commentContentSchema,
  register_tx: l2TransactionSchema.optional(),
  attest_tx: l2TransactionSchema,
  client_id: z.string().max(128).optional(),
  captcha_token: z.string().max(4096).optional()
});

export const relayEditRequestSchema = z.object({
  attester: attesterSchema,
  l1_author: accountSchema,
  permlink: permlinkSchema,
  comment: commentContentSchema,
  attest_tx: l2TransactionSchema,
  client_id: z.string().max(128).optional()
});

export const relayDeleteRequestSchema = z.object({
  attester: attesterSchema,
  l1_author: accountSchema,
  permlink: permlinkSchema,
  retract_tx: l2TransactionSchema,
  /** attest_post over the tombstone content, used only if L1 refuses delete_comment. */
  tombstone_attest_tx: l2TransactionSchema.optional(),
  client_id: z.string().max(128).optional()
});

/** A public key in the chain's text form (prefix + base58); the prefix and checksum are checked at use. */
const publicKeySchema = z.string().regex(/^[A-Z]{3}[1-9A-HJ-NP-Za-km-z]{45,55}$/, 'expected a public key');

/** lite_account `link`'s args.keys: the public keys the graduated L1 account is created with. */
export const linkKeysSchema = z
  .object({ owner: publicKeySchema, active: publicKeySchema, posting: publicKeySchema, memo: publicKeySchema })
  .strict();

/**
 * POST /graduate: the lite account's signed link transaction, which carries the new account's
 * keys. Strict: keys beside the signed link are refused, never used.
 */
export const graduateRequestSchema = z
  .object({
    tx: l2RelayRequestSchema.shape.tx,
    client_id: z.string().max(128).optional()
  })
  .strict("the new account's keys belong in the signed link (tx.operations[0].args.keys), not beside it");

export type RelayNewRequest = z.infer<typeof relayNewRequestSchema>;
export type RelayEditRequest = z.infer<typeof relayEditRequestSchema>;
export type RelayDeleteRequest = z.infer<typeof relayDeleteRequestSchema>;
export type L2TransactionInput = z.infer<typeof l2TransactionSchema>;
export type L2RelayRequest = z.infer<typeof l2RelayRequestSchema>;
export type GraduateRequest = z.infer<typeof graduateRequestSchema>;
export type LinkKeys = z.infer<typeof linkKeysSchema>;
