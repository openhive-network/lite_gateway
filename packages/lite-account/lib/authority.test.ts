import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  addDevice,
  enrollRoot,
  removeDevice,
  renewDevice,
  UPDATE_AUTHORITY_METHOD,
  type LiteAuthorityView
} from './authority.js';
import type { JcsValue } from './jcs.js';
import type { L2SignedFields } from './ops.js';
import { LiteRelayError, readAuthority } from './relay.js';
import recorded from './__fixtures__/authority-view.json' with { type: 'json' };

function isAuthorityView(value: unknown): value is LiteAuthorityView {
  return typeof value === 'object' && value !== null && 'roles' in value && 'name' in value;
}

if (!isAuthorityView(recorded)) throw new Error('the recorded authority answer has no roles');
const current = recorded;
const NAME = 'brave-otter-4823';
const OWNER = 'STM6LLegbAgLAy28EHrffBVuANFWcFgmqRMW13wBmTExqFE9SCkg4';
const POSTING = 'STM7j1orEPpWp4bU2SuH46eYXuXkFKEMeJkuXkZVJSaru2zFDGaEH';
const LAPTOP = 'STM5KKVdDK1TYAcj1g44Zjt69PXqtF2nz2e83irAzxKVGthnMzyb4';
const OLD_PHONE = 'STM7qSGfZsdr1Hu1YpWEwX49RG8BQrRe8ZjFTwVNbXYh6wMGBadEq';
const NEW_KEY = 'STM5TaG52URkX97ZJtH1yRkyNRpgo12Pihmwp8XpjFBud2ghvDJH8';
const SIGNER = 'https://signer.hive.blog';
const TX = { app: 'lite_account_test', expiration: '2026-10-23T12:10:00' };

/** The posting key members exactly as the recorded answer restates them. */
const POSTING_KEYS = [
  { member: { type: 'secp256k1', value: POSTING }, weight: 1 },
  {
    member: { type: 'secp256k1', value: LAPTOP },
    weight: 1,
    expires: '2026-11-20T12:00:00',
    meta: { kind: 'device', signer: SIGNER, label: 'Chrome on Mac' }
  },
  {
    member: { type: 'secp256k1', value: OLD_PHONE },
    weight: 1,
    expires: '2026-10-20T12:00:00',
    meta: { kind: 'device', signer: SIGNER, label: 'Old phone' }
  }
];
const POSTING_ACCOUNTS = [{ member: 'did:hive:alice', weight: 1 }];

function updateOf(fields: L2SignedFields): Record<'name' | 'role' | 'authority', JcsValue | undefined> {
  expect(fields).to.include({ app: TX.app, version: 1, expiration: TX.expiration });
  expect(fields.operations).to.have.length(1);
  const [op] = fields.operations;
  expect(op?.method).to.equal(UPDATE_AUTHORITY_METHOD);
  const args = op?.args ?? {};
  return { name: args.name, role: args.role, authority: args.authority };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('authority builders over a recorded GET /names/{name}/authority', () => {
  it('enrollRoot restates owner as the root key and a backup key, each carrying its meta', () => {
    const update = updateOf(
      enrollRoot({
        name: NAME,
        current,
        rootKey: { key: NEW_KEY, signer: SIGNER, label: 'passkey' },
        backupKey: { key: OWNER, signer: 'offline' },
        ...TX
      })
    );
    expect(update).to.deep.equal({
      name: NAME,
      role: 'owner',
      authority: {
        weight_threshold: 1,
        key_auths: [
          {
            member: { type: 'secp256k1', value: NEW_KEY },
            weight: 1,
            meta: { kind: 'passkey', signer: SIGNER, label: 'passkey' }
          },
          { member: { type: 'secp256k1', value: OWNER }, weight: 1, meta: { kind: 'backup', signer: 'offline' } }
        ],
        account_auths: []
      }
    });
  });

  it('addDevice appends the key with its expires and meta to the current posting members', () => {
    const meta = { kind: 'device', signer: SIGNER, label: 'Tablet' };
    const update = updateOf(
      addDevice({ name: NAME, current, deviceKey: NEW_KEY, expires: '2026-12-01T00:00:00', meta, ...TX })
    );
    expect(update.role).to.equal('posting');
    expect(update.authority).to.deep.equal({
      weight_threshold: 1,
      key_auths: [
        ...POSTING_KEYS,
        { member: { type: 'secp256k1', value: NEW_KEY }, weight: 1, expires: '2026-12-01T00:00:00', meta }
      ],
      account_auths: POSTING_ACCOUNTS
    });
    expect(() => addDevice({ name: NAME, current, deviceKey: LAPTOP, expires: '2026-12-01T00:00:00' })).to.throw(
      /already a posting key/
    );
  });

  it("renewDevice changes only that member's expires", () => {
    const update = updateOf(
      renewDevice({ name: NAME, current, deviceKey: LAPTOP, expires: '2027-01-01T00:00:00', ...TX })
    );
    const [posting, laptop, oldPhone] = POSTING_KEYS;
    expect(update.authority).to.deep.equal({
      weight_threshold: 1,
      key_auths: [posting, { ...laptop, expires: '2027-01-01T00:00:00' }, oldPhone],
      account_auths: POSTING_ACCOUNTS
    });
  });

  it('removeDevice produces exactly the current member set minus the key (the self-removal shape)', () => {
    const update = updateOf(removeDevice({ name: NAME, current, deviceKey: LAPTOP, ...TX }));
    expect(update).to.deep.equal({
      name: NAME,
      role: 'posting',
      authority: {
        weight_threshold: 1,
        key_auths: POSTING_KEYS.filter((m) => m.member.value !== LAPTOP),
        account_auths: POSTING_ACCOUNTS
      }
    });
  });

  it('refuses a key that is not a member, or a read of another account', () => {
    expect(() => removeDevice({ name: NAME, current, deviceKey: NEW_KEY })).to.throw(/not a posting key/);
    expect(() => renewDevice({ name: NAME, current, deviceKey: OWNER, expires: '2027-01-01T00:00:00' })).to.throw(
      /not a posting key/
    );
    expect(() => removeDevice({ name: 'other-name', current, deviceKey: LAPTOP })).to.throw(/brave-otter-4823's/);
  });
});

/** `current` with one member appended to `role`'s members. */
function withMember(role: 'owner' | 'posting', member: unknown): LiteAuthorityView {
  const roleView = current.roles[role];
  if (!roleView) throw new Error(`the recorded answer has no ${role} role`);
  const crafted: unknown = {
    ...current,
    roles: { ...current.roles, [role]: { ...roleView, members: [...roleView.members, member] } }
  };
  if (!isAuthorityView(crafted)) throw new Error('the crafted authority answer has no roles');
  return crafted;
}

describe('authority builders refuse a member that is not exactly a key or an account member', () => {
  const malformed: [string, unknown, RegExp][] = [
    [
      'an account member that also carries type and value',
      { account: 'x', type: 'secp256k1', value: NEW_KEY, weight: 1, effective_until: null, active: true },
      /member 4 is neither/
    ],
    ['an account member that also carries value', { account: 'x', value: NEW_KEY, weight: 1 }, /member 4 is neither/],
    ['a non-string account', { account: 42, weight: 1 }, /member 4 is neither/],
    ['a key member of another type', { type: 'ed25519', value: NEW_KEY, weight: 1 }, /member 4 is neither/],
    [
      'a key member without a value',
      { type: 'secp256k1', weight: 1, expires: null, meta: null },
      /member 4 is neither/
    ],
    ['a member with neither account nor type', { value: NEW_KEY, weight: 1 }, /member 4 is neither/],
    [
      'a key member of weight 0',
      { type: 'secp256k1', value: NEW_KEY, weight: 0, expires: null, meta: null },
      /member 4 has no positive integer weight/
    ],
    [
      'an account member of fractional weight',
      { account: 'did:hive:bob', weight: 0.5 },
      /member 4 has no positive integer weight/
    ]
  ];

  it.each(malformed)('addDevice, renewDevice and removeDevice refuse %s in posting', (_, member, message) => {
    const crafted = withMember('posting', member);
    const posting = new RegExp(`posting ${message.source}`);
    expect(() =>
      addDevice({ name: NAME, current: crafted, deviceKey: NEW_KEY, expires: '2027-01-01T00:00:00' })
    ).to.throw(posting);
    expect(() =>
      renewDevice({ name: NAME, current: crafted, deviceKey: LAPTOP, expires: '2027-01-01T00:00:00' })
    ).to.throw(posting);
    expect(() => removeDevice({ name: NAME, current: crafted, deviceKey: LAPTOP })).to.throw(posting);
  });

  it.each(malformed)('enrollRoot refuses %s in owner', (_, member, message) => {
    const crafted = withMember('owner', member);
    const owner = new RegExp(`owner ${message.source.replace('member 4', 'member 1')}`);
    expect(() => enrollRoot({ name: NAME, current: crafted, rootKey: { key: NEW_KEY, signer: SIGNER } })).to.throw(
      owner
    );
  });
});

describe('readAuthority', () => {
  it("GETs the gateway's /names/{name}/authority, or rejects with not_found", async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json(current));
    expect(await readAuthority('https://gw.example/', NAME)).to.deep.equal(current);
    expect(fetchSpy).toHaveBeenCalledWith(`https://gw.example/names/${NAME}/authority`, undefined);
    fetchSpy.mockResolvedValue(
      Response.json({ ok: false, code: 'not_found', message: 'no lite account' }, { status: 404 })
    );
    const error = await readAuthority('https://gw.example', 'nobody-here').catch((e: unknown) => e);
    expect(error).to.be.instanceOf(LiteRelayError);
    expect(error).to.include({ code: 'not_found' });
  });
});
