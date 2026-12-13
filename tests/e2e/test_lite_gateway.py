"""End-to-end test for the lite gateway under the HAF test-tools harness.

Runs inside a testnet HAF container (scripts/run_e2e_test.sh): an init node (hived) and a
HAF node, the four apps installed (l2_framework `l2`, lite_account, reputation_tracker
`reptracker_app`, lite_posts), the gateway's own schema installed, and the gateway itself
running as a child process against that hived + that HAF database with ONE gate account in
its pool. The client side is the bundled `client.mjs` (the same @hiveio/lite-account calls a
browser makes).

Scenarios:
  startup       : the gateway broadcasts register_gate for its pool account at startup
                  (signed by the account's own posting key), carrying LITE_GATEWAY_PUBLIC_URL as
                  gateway_url -> lite_posts.bridge_gates; /info lists gate_accounts and public_url.
  gateway url   : restarts: the same URL broadcasts nothing; a relative URL broadcasts nothing and
                  warns once; a new URL broadcasts ONE register_gate (url_updated) -> the row's
                  gateway_url changes, its registered_block does not.
  first reply   : a brand-new identity replies -> ONE L1 tx carrying the comment,
                  register_account and attest_post -> lite_account knows the name,
                  lite_posts indexes the comment and attests it under did:lite:<name>.
  second reply  : the registered identity replies again without register_tx.
  root post     : /post makes a root post (hived's root interval is shortened to 20 s here).
  root queue    : an immediate second root post is queued (202); the client waits, the gate
                  is reserved for it once its slot frees, the client re-signs (its 30 s
                  attestation is too short to reuse) and the post lands. A third is queued
                  (/health: replies ready, root not ready but queueable) and cancelled (quota
                  refunded); a fourth turns ready, is left unsigned and expires
                  (sign_window_elapsed).
  edit          : /edit re-posts a reply with new content + attestation -> lite_posts moves
                  current_hash and the attestation stays current; the same edit request again
                  -> 409 replayed.
  overwrite     : bert (another lite account) signs an attestation of alice's permlink for his
                  own name: /edit -> not_owner, the same attestation as a new /reply ->
                  permlink_taken, nothing broadcast, alice's comment unchanged and still hers.
  delete        : /delete of a root post without replies or votes -> L1 delete_comment
                  (mode l1_delete) -> deleted_block and retracted_block; the same delete
                  request again -> 409 replayed.
  tombstone     : /delete of a reply that has a reply -> hived refuses delete_comment, the
                  gateway blank-edits it to the attested tombstone (mode tombstone) ->
                  retracted_block, current_hash = tombstone digest, attestation current; the
                  deleted reply's original request again -> permlink_taken.
  availability  : /names/<n>/availability reports lite-taken and L1-taken names.
  l2 relay      : alice relays a lite_social `follow` through /l2 -> ONE custom_json with id =
                  the deployed social namespace, required_posting_auths = [gate1] and json = the
                  signed tx as sent; the same tx again -> 409 replayed, not broadcast nor
                  counted against the window; another key -> auth_failed, a did:hive actor -> wrong_signer, an
                  unlisted method -> method_not_relayed (none of them broadcast); the per-DID
                  limit (lowered to L2_RATE_MAX here) -> rate_limited.
  authority     : erin (a fresh lite account) reads /names/erin/authority, enrols a passkey root
                  key as owner through /l2 (a posting-signed owner edit -> auth_failed first),
                  adds a short-lived and a long-lived device posting key with the root key; a
                  posting-signed addition is relayed and refused on chain (auth_failed receipt);
                  once the short one expires the read shows it active: false and the gateway
                  refuses its signature; the long one signs itself out (applied, gone from the
                  read); the authority window (AUTHORITY_RATE_MAX) -> rate_limited while erin's
                  social ops are still relayed; an unknown name -> 404.
  post authority: posts, edits and deletes are checked against the lite account's authority
                  (l2.resolve_authority), not the key that attested the post. grace's second reply
                  before lite_account indexed her -> relay_unavailable; a reply and a root post
                  signed by a key outside her authority -> auth_failed, no comment on chain, no
                  quota taken; editing alice's post -> not_owner with grace's key, auth_failed with
                  a key in nobody's authority; a phone key added after her posts edits one and
                  retracts the other, its tombstone attested by the original key (two keys); henry
                  lists did:lite:grace as a posting account member, and grace's key relays henry's
                  /l2 follow, a new reply (attested as did:lite:henry on chain) and an edit.
  sync-status   : the uniform haf_api_node probe follows the lite_posts context.
  graduation    : without a creator key /graduate is graduation_disabled and the treasury off. A
                  creator account (claimed credit bought in setup), gate1 with the creator as its
                  active account-authority, votes on alice's, erin's and carol's bridged posts, then
                  both nodes restart 70 min ahead so they pay out (lite_posts.reward_totals). With
                  the threshold at the smallest total: frank (no rewards) is not eligible; invalid,
                  L1-taken and lite-taken names are refused; a posting-signed link is auth_failed on
                  /graduate and on /l2; alice graduates from the claimed credit with the keys of her
                  owner-signed link (create_claimed_account, RC delegation, link applied:
                  linked_account), a second graduation names her account (not_eligible), erin hits the
                  daily cap (1) and then, cap
                  raised, graduates paid (account_create: the creator lost exactly the fee); a
                  creator below one fee is creator_balance; the kill switch off and the treasury
                  off are graduation_disabled. None of the refusals broadcasts anything.
  treasury      : a gateway whose creator is below target runs one pass: gate1's rewards are
                  claimed, its HBD converted, its VESTS powered down, its liquid HIVE above the
                  working balance moved to the creator (treasury_log, chain, /health.treasury with
                  alert below the low-water mark); a gateway at target stops the power-down.

Env (set by run_e2e_test.sh):
  LITE_GATEWAY_APP_DIR  the deployed gateway tree (dist/, db/, node_modules/)
  L2_FRAMEWORK_DIR, LITE_ACCOUNT_DIR, REPUTATION_TRACKER_DIR, LITE_POSTS_DIR  app checkouts (installers)
  LITE_ACCOUNT_APP_ID, LITE_POSTS_APP_ID  optional custom_json ids (on-chain namespace)
"""
from __future__ import annotations

import hashlib
import json
import os
import shutil
import socket
import subprocess
import tempfile
import time
import urllib.error
import urllib.request
from typing import Any
from datetime import datetime
from pathlib import Path
from urllib.parse import urlsplit, urlunsplit

import test_tools as tt
from sqlalchemy.sql import text

from haf_local_tools.haf_node.monolithic_workaround import apply_block_log_type_to_monolithic_workaround
from haf_local_tools.system.haf import connect_nodes

GATEWAY_APP_DIR = Path(os.environ["LITE_GATEWAY_APP_DIR"])
L2_FRAMEWORK_DIR = Path(os.environ["L2_FRAMEWORK_DIR"])
LITE_ACCOUNT_DIR = Path(os.environ["LITE_ACCOUNT_DIR"])
LITE_POSTS_DIR = Path(os.environ["LITE_POSTS_DIR"])
REPUTATION_TRACKER_DIR = Path(os.environ["REPUTATION_TRACKER_DIR"])
LA_SCHEMA, LP_SCHEMA = "lite_account", "lite_posts"
RT_SCHEMA = "reptracker_app"  # reputation_tracker's schema / context (its install default, which lite_posts expects)
LA = os.getenv("LITE_ACCOUNT_APP_ID", LA_SCHEMA)
LP = os.getenv("LITE_POSTS_APP_ID", LP_SCHEMA)
# the gateway's default /l2 allow-list: lite_social under the posts app's namespace
LS = "lite_social" + LP.removeprefix(LP_SCHEMA) if LP.startswith(LP_SCHEMA) else "lite_social"
CUSTOM_JSON_OP = 18
GATE = "gate1"
# hived's min_root_comment_interval for this chain. The gateway's own interval is longer: hived
# measures from head-block time, which trails the gateway's clock by up to one block (3 s).
HIVED_ROOT_INTERVAL_S = 20
ROOT_INTERVAL_S = 25
SIGN_WINDOW_S = 15
# per-DID /l2 relays per window: small, so the limit is reached in a few relays
L2_RATE_MAX = 4
# per-DID authority edits per window (a separate window)
AUTHORITY_RATE_MAX = 5
# graduation: the creator account, the RC it delegates to each new account, and the L2
# expiration the clients sign with once the chain's clock runs 70 minutes ahead (payouts)
CREATOR = "creator"
RC_DELEGATION = 1_000_000_000
LATE_EXPIRATION_MIN = "100"
# the gateway's public URL on its first start, and the one it moves to
PUBLIC_URL = "https://gw-a.example/lite-gateway-api"
MOVED_URL = "https://gw-b.example/lite-gateway-api"


# --------------------------------------------------------------------------- #
# HAF apps
# --------------------------------------------------------------------------- #
def install_reptracker(url: str) -> None:
    """Install reputation_tracker from a staged copy of REPUTATION_TRACKER_DIR: its installer
    reads a version file that generate_version_sql.sh writes from git, which a read-only or
    .git-less checkout cannot give."""
    stage = Path(tempfile.mkdtemp()) / "reputation_tracker"
    shutil.copytree(REPUTATION_TRACKER_DIR, stage, ignore=shutil.ignore_patterns(".git"))
    version = stage / "scripts" / "set_version_in_sql.pgsql"
    if not version.exists():
        version.write_text("TRUNCATE TABLE version; INSERT INTO version(git_hash) VALUES ('e2e');\n")
    # it creates its schema as reptracker_owner, a HAF application owner: HAF's own database
    # grants that group CREATE, the harness's per-test database does not
    subprocess.run(["psql", url, "-v", "ON_ERROR_STOP=on", "-c",
                    "DO $$ BEGIN EXECUTE format('GRANT CREATE ON DATABASE %I TO hive_applications_owner_group',"
                    " current_database()); END $$"], check=True)
    subprocess.run([str(stage / "scripts" / "install_app.sh"), f"--postgres-url={url}"], check=True)


def install_apps(url: str) -> None:
    """l2_framework, lite_account, reputation_tracker (which lite_posts requires), then lite_posts."""
    def install(d: Path, app_id: str | None) -> None:
        args = [str(d / "scripts" / "install_app.sh"), f"--postgres-url={url}"]
        if app_id is not None:
            # the lite apps start at HAF's current head (a deployment on an already-synced
            # node does the same: no lite op can predate it); the framework and
            # reputation_tracker sync from genesis
            args += [f"--app-id={app_id}", "--start-block=head"]
        subprocess.run(args, check=True)

    install(L2_FRAMEWORK_DIR, None)
    install(LITE_ACCOUNT_DIR, LA)
    install_reptracker(url)
    install(LITE_POSTS_DIR, LP)


def _run_loop(url: str, schema: str, head: int, role: str | None = None) -> None:
    with tempfile.NamedTemporaryFile("w", suffix=".sql", delete=False) as f:
        if role is not None:
            f.write(f"SET ROLE {role};\n")
        f.write(f"SET search_path TO {schema}, hive, hafd, public;\n")
        f.write(f"CALL main('{schema}'::hive.context_name, {head});\n")
        path = f.name
    subprocess.run(["psql", url, "-v", "ON_ERROR_STOP=on", "-f", path], check=True)


def settle(init_node, haf_node, blocks: int = 3) -> int:
    """Wait for the broadcast transactions to be in blocks, then drive the four app loops."""
    init_node.wait_number_of_blocks(blocks)
    head = init_node.get_last_block_number()
    haf_node.wait_for_block_with_number(head)
    # dependency order; HAF never lets an app run ahead of its dependencies. reputation_tracker
    # runs as its own role, as its process_blocks.sh does.
    url = haf_node.database_url
    _run_loop(url, "l2", head)
    _run_loop(url, LA_SCHEMA, head)
    _run_loop(url, RT_SCHEMA, head, role="reptracker_owner")
    _run_loop(url, LP_SCHEMA, head)
    return head


# --------------------------------------------------------------------------- #
# gateway process + HTTP
# --------------------------------------------------------------------------- #
def free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def with_user(url: str, user: str) -> str:
    parts = urlsplit(url)
    host = parts.hostname or "127.0.0.1"
    netloc = f"{user}@{host}" + (f":{parts.port}" if parts.port else "")
    return urlunsplit((parts.scheme, netloc, parts.path, parts.query, parts.fragment))


def http_get(url: str) -> tuple[int, dict]:
    try:
        with urllib.request.urlopen(url, timeout=10) as r:
            return r.status, json.loads(r.read())
    except urllib.error.HTTPError as e:
        return e.code, json.loads(e.read() or b"{}")


def http_post(url: str, body: JsonDict) -> tuple[int, JsonDict]:
    """POST `body` as JSON, as a client re-sending a saved request does."""
    req = urllib.request.Request(url, data=json.dumps(body).encode(), headers={"content-type": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=30) as r:
            return r.status, json.loads(r.read())
    except urllib.error.HTTPError as e:
        return e.code, json.loads(e.read() or b"{}")


JsonDict = dict[str, Any]


def hive_api_of(init_node: Any) -> str:
    url = str(init_node.http_endpoint)
    if not url.startswith("http"):
        url = f"http://{url}"
    return url.replace("0.0.0.0", "127.0.0.1")


def rpc(hive_api: str, method: str, params: JsonDict) -> Any:
    """One hived JSON-RPC call (database_api / rc_api); the `result`."""
    body = json.dumps({"jsonrpc": "2.0", "id": 1, "method": method, "params": params}).encode()
    req = urllib.request.Request(hive_api, data=body, headers={"content-type": "application/json"})
    with urllib.request.urlopen(req, timeout=10) as r:
        answer = json.loads(r.read())
    assert "result" in answer, answer
    return answer["result"]


def l1_account(hive_api: str, name: str) -> JsonDict | None:
    accounts: list[JsonDict] = rpc(hive_api, "database_api.find_accounts", {"accounts": [name]})["accounts"]
    return accounts[0] if accounts else None


def l1_existing(hive_api: str, name: str) -> JsonDict:
    account = l1_account(hive_api, name)
    assert account is not None, f"no L1 account {name}"
    return account


def units(asset: JsonDict) -> int:
    return int(asset["amount"])


class Gateway:
    def __init__(self, workdir: Path, env: dict[str, str], log_path: Path) -> None:
        self.url = f"http://127.0.0.1:{env['LITE_GATEWAY_PORT']}"
        self.log_path = log_path
        self.log = open(log_path, "w")
        self.proc = subprocess.Popen(
            ["node", str(GATEWAY_APP_DIR / "dist" / "index.mjs")],
            env={**os.environ, **env}, cwd=workdir, stdout=self.log, stderr=subprocess.STDOUT,
        )

    def wait_ready(self, timeout: float = 60) -> dict:
        deadline = time.time() + timeout
        while time.time() < deadline:
            if self.proc.poll() is not None:
                raise RuntimeError(f"gateway exited early:\n{self.log_path.read_text()}")
            try:
                status, body = http_get(f"{self.url}/health")
                if status == 200 and body.get("status") == "ok":
                    return body
            except (urllib.error.URLError, ConnectionError, json.JSONDecodeError):
                pass
            time.sleep(0.5)
        raise RuntimeError(f"gateway not healthy in {timeout}s:\n{self.log_path.read_text()}")

    def client(self, *args: str) -> tuple[int, dict]:
        res = subprocess.run(
            ["node", str(GATEWAY_APP_DIR / "dist" / "cli" / "client.mjs"), *args, "--gateway", self.url],
            capture_output=True, text=True,
        )
        out = res.stdout.strip() or res.stderr.strip()
        try:
            return res.returncode, json.loads(out)
        except json.JSONDecodeError as e:
            raise RuntimeError(f"client output not JSON (rc={res.returncode}): {out}\n{res.stderr}") from e

    def start_client(self, *args: str) -> QueuedClient:
        return QueuedClient(subprocess.Popen(
            ["node", str(GATEWAY_APP_DIR / "dist" / "cli" / "client.mjs"), *args, "--gateway", self.url],
            stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
        ))

    def stop(self) -> None:
        if self.proc.poll() is None:
            self.proc.terminate()
            try:
                self.proc.wait(10)
            except subprocess.TimeoutExpired:
                self.proc.kill()
        self.log.close()


class QueuedClient:
    """A `post` that waits for its queue entry: the ticket and the client's events arrive as JSON
    lines on stderr while it waits, the result on stdout when it is done."""

    def __init__(self, proc: subprocess.Popen) -> None:
        self.proc = proc

    def event(self) -> dict:
        assert self.proc.stderr is not None
        line = self.proc.stderr.readline()
        if not line:
            out, err = self.proc.communicate(timeout=10)
            raise RuntimeError(f"client ended without an event (rc={self.proc.returncode}): {out}\n{err}")
        return json.loads(line)

    def result(self, timeout: float) -> tuple[int, dict, list[dict]]:
        out, err = self.proc.communicate(timeout=timeout)
        events = [json.loads(line) for line in err.splitlines() if line.startswith("{")]
        return self.proc.returncode, json.loads(out), events


def seconds_until(iso: str) -> float:
    return datetime.fromisoformat(iso.replace("Z", "+00:00")).timestamp() - time.time()


def wait_for_state(gw: Gateway, queue_id: str, state: str, timeout: float) -> dict:
    deadline = time.time() + timeout
    while True:
        rc, entry = gw.client("queue-status", "--id", queue_id)
        assert rc == 0, entry
        if entry["state"] == state or time.time() > deadline:
            return entry
        time.sleep(1)


# --------------------------------------------------------------------------- #
# queries
# --------------------------------------------------------------------------- #
def scalar(session, sql: str, **params):
    return session.execute(text(sql), params).scalar()


def bridge_post(session, l1_author: str, permlink: str):
    return session.execute(text(
        "SELECT encode(b.current_hash, 'hex') AS current_hash, b.deleted_block, b.retracted_block, a.is_current "
        "FROM lite_posts.bridge_posts b LEFT JOIN lite_posts.attested_posts a USING (l1_author, permlink) "
        "WHERE b.l1_author=:a AND b.permlink=:p"), {"a": l1_author, "p": permlink}).mappings().one()


def tombstone_digest(chain_id: str, parent_author: str, parent_permlink: str) -> str:
    """sha256(chain_id || JCS(tombstone content)); the content is ASCII strings only, so sorted
    compact JSON is its JCS form (packages/lite-account tombstoneContent / l2Digest)."""
    content = {"parent_author": parent_author, "parent_permlink": parent_permlink, "title": "",
               "body": "[deleted]", "tags": []}
    jcs = json.dumps(content, sort_keys=True, separators=(",", ":"), ensure_ascii=False)
    return hashlib.sha256(bytes.fromhex(chain_id) + jcs.encode()).hexdigest()


def relayed_custom_jsons(session, app_id: str) -> list[dict]:
    """The custom_json operations with id `app_id` on chain, oldest first."""
    return [dict(r) for r in session.execute(text(
        "SELECT body_value->>'json' AS json, body_value->'required_posting_auths' AS auths "
        "FROM hive.operations_view WHERE op_type_id = :t AND body_value->>'id' = :id ORDER BY id"),
        {"t": CUSTOM_JSON_OP, "id": app_id}).mappings().all()]


def register_gates(session: Any) -> list[JsonDict]:
    """The args of every register_gate op on chain, oldest first."""
    return [op["args"] for r in relayed_custom_jsons(session, LP) for op in json.loads(r["json"])["operations"]
            if op["method"] == "register_gate"]


def indexed_gateway_url(session: Any, account: str) -> str | None:
    """lite_posts' gateway_url for the gate: bridge_gates, and, where hivemind's endpoints are
    installed (not in this harness), lite.get_profile's `lite.gateway_url`, which reads the same row."""
    url: str | None = scalar(session, "SELECT gateway_url FROM lite_posts.bridge_gates WHERE account_name=:a",
                             a=account)
    if scalar(session, "SELECT to_regnamespace('hivemind_endpoints') IS NOT NULL"):
        profile = scalar(session, "SELECT lite_posts.get_profile(jsonb_build_object('account', CAST(:a AS text)))"
                         " #>> '{lite,gateway_url}'", a=account)
        assert profile == url, (profile, url)
    return url


def outcomes(gw: Gateway) -> list[str]:
    """The register_gate outcomes the gateway logged at startup."""
    lines = [json.loads(line) for line in gw.log_path.read_text().splitlines() if line.startswith("{")]
    return [line["outcome"] for line in lines if line.get("msg") == "gate registration checked"]


def receipt_status(session, schema: str, trx_id: str):
    """The app's receipt status for the custom_json of L1 transaction `trx_id`."""
    return scalar(session,
                  f"SELECT r.status FROM {schema}.l2_receipts r "
                  "JOIN hive.operations_view o ON o.id = r.l1_op_id "
                  "JOIN hive.transactions_view t ON t.block_num = o.block_num AND t.trx_in_block = o.trx_in_block "
                  "WHERE t.trx_hash = decode(:h, 'hex')", h=trx_id)


def key_of(path: Path) -> str:
    return json.loads(path.read_text())["publicKey"]


def members(authority: dict, role: str) -> dict[str, dict]:
    """The role's key members by public key."""
    return {m["value"]: m for m in authority["roles"][role]["members"] if "value" in m}


def posting_key_file(identity: Path, tmp_path: Path) -> Path:
    """The identity's own posting key as a { publicKey, wif } key file (for --sign-with)."""
    keys = json.loads(identity.read_text())
    path = tmp_path / f"{identity.stem}-posting-key.json"
    path.write_text(json.dumps({"publicKey": keys["postingPublicKey"], "wif": keys["postingWif"]}))
    return path


def attested_did(session, l1_author: str, permlink: str):
    return scalar(session, "SELECT lite_author_did FROM lite_posts.attested_posts WHERE l1_author=:a AND permlink=:p",
                  a=l1_author, p=permlink)


# --------------------------------------------------------------------------- #
# test
# --------------------------------------------------------------------------- #
def test_lite_gateway_e2e(haf_node, tmp_path: Path):
    # a short root interval, so a real queue cycle fits in the run
    chain_specs = tt.AlternateChainSpecs(
        genesis_time=int(tt.Time.now(serialize=False).timestamp()),
        hardfork_schedule=[tt.HardforkSchedule(hardfork=28, block_num=1)],
        min_root_comment_interval=HIVED_ROOT_INTERVAL_S,
    )
    init_node = tt.InitNode()
    apply_block_log_type_to_monolithic_workaround(init_node)
    init_node.run(alternate_chain_specs=chain_specs)
    connect_nodes(init_node, haf_node)
    haf_node.run(wait_for_live=True, alternate_chain_specs=chain_specs)
    session = haf_node.session
    install_apps(haf_node.database_url)

    # --- the gate account: an ordinary L1 account whose posting key the gateway holds ---
    wallet = tt.Wallet(attach_to=init_node)
    gate_owner = tt.Account(GATE, secret="owner")
    gate_post = tt.Account(GATE, secret="posting")
    wallet.api.create_account_with_keys("initminer", GATE, "{}", gate_owner.public_key, gate_owner.public_key,
                                        gate_post.public_key, gate_owner.public_key)
    wallet.api.transfer_to_vesting("initminer", GATE, tt.Asset.Test(100))   # RC for posting
    wallet.api.post_comment("initminer", "base", "", "test", "base", "body", "{}")  # the parent to reply to
    init_node.wait_number_of_blocks(1)

    # --- gateway schema + process ---
    subprocess.run([str(GATEWAY_APP_DIR / "db" / "install_app.sh"), f"--postgres-url={haf_node.database_url}"],
                   check=True)
    keys_file = tmp_path / "keys.json"
    keys_file.write_text(json.dumps({"accounts": [{"account": GATE, "posting_wif": gate_post.private_key,
                                                   "pool": "default"}]}))
    chain_id = init_node.api.database.get_version().chain_id
    hive_api = hive_api_of(init_node)
    env = {
        "LITE_GATEWAY_HOST": "127.0.0.1",
        "LITE_GATEWAY_PORT": str(free_port()),
        "LITE_GATEWAY_DB_URL": with_user(haf_node.database_url, "lite_gateway_owner"),
        "LITE_GATEWAY_HIVE_API": hive_api,
        "LITE_GATEWAY_CHAIN_ID": chain_id,
        "LITE_GATEWAY_ACCOUNT_APP": LA,
        "LITE_GATEWAY_POSTS_APP": LP,
        "LITE_GATEWAY_KEYS_FILE": str(keys_file),
        "LITE_GATEWAY_CAPTCHA": "none",
        # one client identity makes every relay call here; the default brake (5 per client per
        # 10 min) would answer rate_limited from the sixth call on
        "LITE_GATEWAY_RATE_LIMIT_IP": "1000",
        "LITE_GATEWAY_RATE_LIMIT_CLIENT": "1000",
        "LITE_GATEWAY_ROOT_INTERVAL_S": str(ROOT_INTERVAL_S),
        "LITE_GATEWAY_QUEUE_SIGN_WINDOW_S": str(SIGN_WINDOW_S),
        "LITE_GATEWAY_QUEUE_TICK_MS": "1000",
        "LITE_GATEWAY_L2_RATE": f"{L2_RATE_MAX}/600",
        "LITE_GATEWAY_AUTHORITY_RATE": f"{AUTHORITY_RATE_MAX}/3600",
        "LITE_GATEWAY_LOG_LEVEL": "debug",
        "LITE_GATEWAY_PUBLIC_URL": PUBLIC_URL,
    }
    gateways = [Gateway(tmp_path, env, tmp_path / "gateway.log")]
    try:
        _run(gateways[0], init_node, haf_node, session, tmp_path, chain_id)
        _gateway_url(gateways, env, init_node, haf_node, session, tmp_path)
        _graduation(gateways, env, init_node, haf_node, session, tmp_path)
    except Exception:
        for gw in gateways:
            print(f"---- {gw.log_path.name} ----")
            print(gw.log_path.read_text())
        raise
    finally:
        for gw in gateways:
            gw.stop()


def _run(gw: Gateway, init_node, haf_node, session, tmp_path: Path, chain_id: str) -> None:
    health = gw.wait_ready()
    assert health["apps"] == {"lite_account": True, "lite_posts": True}, health
    assert health["gateways"] == 1, health

    # ---- startup: register_gate was broadcast by the gateway ----
    head = settle(init_node, haf_node)
    assert scalar(session, "SELECT 1 FROM lite_posts.bridge_gates WHERE account_name=:a", a=GATE) == 1
    assert register_gates(session) == [{"account": GATE, "gateway_url": PUBLIC_URL}]
    assert indexed_gateway_url(session, GATE) == PUBLIC_URL
    status, info = http_get(f"{gw.url}/info")
    assert status == 200 and info["gate_accounts"] == [GATE] and info["public_url"] == PUBLIC_URL, info
    assert info["gate_account"] == GATE and info["pools"] == ["default"], info
    status, body = http_get(f"{gw.url}/sync-status")
    assert status == 200 and body["last_block_num"] == head, body
    assert body["last_block_time"], body

    # ---- first reply by a brand-new identity (register_account + comment + attest in one L1 tx) ----
    alice = tmp_path / "alice.json"
    rc, r1 = gw.client("reply", "--identity", str(alice), "--name", "alice", "--parent", "initminer/base",
                       "--body", "hello from a lite account", "--tags", "test")
    assert rc == 0 and r1["ok"] is True, r1
    assert r1["l1_author"] == GATE
    assert json.loads(alice.read_text())["registered"] is True
    head = settle(init_node, haf_node)
    assert scalar(session, "SELECT 1 FROM lite_account.lite_accounts WHERE name='alice'") == 1
    assert scalar(session, "SELECT 1 FROM lite_posts.bridge_posts WHERE l1_author=:a AND permlink=:p",
                  a=GATE, p=r1["permlink"]) == 1
    assert attested_did(session, GATE, r1["permlink"]) == "did:lite:alice"
    assert scalar(session, "SELECT kind FROM lite_gateway.posts WHERE l1_author=:a AND permlink=:p",
                  a=GATE, p=r1["permlink"]) == "reply"
    assert scalar(session, "SELECT tier FROM lite_gateway.identities WHERE did='did:lite:alice'") is not None

    # ---- second reply, already registered: no register_tx, waits out the 3s reply interval ----
    r2_request = tmp_path / "r2-request.json"
    rc, r2 = gw.client("reply", "--identity", str(alice), "--name", "alice", "--parent", "initminer/base",
                       "--body", "second reply", "--save-request", str(r2_request), "--expiration-min", "30")
    assert rc == 0 and r2["ok"] is True, r2
    assert r2["permlink"] != r1["permlink"]

    # ---- a root post through /post; an immediate second one goes through the queue ----
    _, info = gw.client("info")
    assert info["limits"]["root_queue"] == {"depth": 50, "max_wait_s": 3600, "sign_window_s": SIGN_WINDOW_S}, info
    rc, p1 = gw.client("post", "--identity", str(alice), "--name", "alice", "--category", "test",
                       "--title", "a lite root post", "--body", "root body", "--tags", "test,lite")
    assert rc == 0 and p1["ok"] is True, p1
    assert p1["permlink"].startswith("a-lite-root-post-"), p1
    assert r1["permlink"].startswith("re-") and r2["permlink"].startswith("re-"), (r1, r2)
    # a 30 s attestation: by the time gate1 frees it is too close to expiry for the gateway to
    # reuse, so the client re-signs for the reserved gate
    waiting = gw.start_client("post", "--identity", str(alice), "--name", "alice", "--category", "test",
                              "--title", "a queued root post", "--body", "root body 2", "--expiration-min", "0.5")
    ticket = waiting.event()
    assert ticket["code"] == "queued" and ticket["state"] == "queued" and ticket["position"] == 1, ticket
    assert 10 <= seconds_until(ticket["due_at"]) <= ROOT_INTERVAL_S + 2, ticket
    rc, status = gw.client("queue-status", "--id", ticket["queue_id"])
    assert rc == 0 and status["state"] == "queued" and status["position"] == 1, status
    rc, p2, events = waiting.result(timeout=ROOT_INTERVAL_S + SIGN_WINDOW_S + 30)
    assert rc == 0 and p2["ok"] is True and p2["l1_author"] == GATE, (p2, events)
    assert {"event": "resign", "gate_account": GATE} in events, events
    assert p2["permlink"].startswith("a-queued-root-post-"), p2
    rc, status = gw.client("queue-status", "--id", ticket["queue_id"])
    assert status["state"] == "done" and status["trx_id"] == p2["trx_id"], status

    # ---- a third root post is queued and cancelled: its quota comes back ----
    rc, t3 = gw.client("post", "--identity", str(alice), "--name", "alice", "--category", "test",
                       "--title", "cancelled root post", "--body", "root body 3", "--no-wait")
    assert rc == 0 and t3["code"] == "queued" and t3["position"] == 1, t3
    rc, status = gw.client("queue-status", "--id", t3["queue_id"])
    assert rc == 0 and status["state"] == "queued" and status["position"] == 1, status
    # the posting preflight: replies go out at once, a root post would queue behind this one
    rc, health = gw.client("health")
    assert rc == 0 and health["status"] == "ok", health
    assert health["hived"]["ok"] is True, health
    pool = health["pools"]["default"]
    assert pool["reply"]["ready"] is True, health
    assert pool["root"]["ready"] is False and pool["root"]["queue_len"] >= 1, health
    assert pool["root"]["can_queue"] is True and pool["root"]["queue_depth"] == 50, health
    rc, cancelled = gw.client("queue-cancel", "--id", t3["queue_id"])
    assert rc == 0 and cancelled["state"] == "cancelled" and cancelled["reason"] == "cancelled", cancelled
    assert scalar(session, "SELECT root_posts FROM lite_gateway.quota_ledger WHERE did='did:lite:alice' "
                           "ORDER BY day DESC LIMIT 1") == 2
    rc, again = gw.client("queue-cancel", "--id", t3["queue_id"])
    assert rc == 1 and again["code"] == "queue_not_ready", again

    # ---- a fourth turns ready on gate1, is never signed, and expires ----
    rc, t4 = gw.client("post", "--identity", str(alice), "--name", "alice", "--category", "test",
                       "--title", "abandoned root post", "--body", "root body 4", "--no-wait")
    assert rc == 0 and t4["code"] == "queued", t4
    ready = wait_for_state(gw, t4["queue_id"], "ready", timeout=ROOT_INTERVAL_S + 10)
    assert ready["state"] == "ready" and ready["gate_account"] == GATE, ready
    time.sleep(max(0.0, seconds_until(ready["ready_until"])) + 3)
    rc, expired = gw.client("queue-status", "--id", t4["queue_id"])
    assert expired["state"] == "expired" and expired["reason"] == "sign_window_elapsed", expired

    settle(init_node, haf_node)
    assert attested_did(session, GATE, r2["permlink"]) == "did:lite:alice"
    assert attested_did(session, GATE, p1["permlink"]) == "did:lite:alice"
    assert attested_did(session, GATE, p2["permlink"]) == "did:lite:alice"
    assert scalar(session, "SELECT 1 FROM lite_posts.bridge_posts WHERE l1_author=:a AND permlink=:p",
                  a=GATE, p=p2["permlink"]) == 1
    for post in (p1, p2):
        assert scalar(session, "SELECT kind FROM lite_gateway.posts WHERE l1_author=:a AND permlink=:p",
                      a=GATE, p=post["permlink"]) == "root"
    # p1 and p2; the cancelled and the expired post were refunded
    assert scalar(session, "SELECT root_posts FROM lite_gateway.quota_ledger WHERE did='did:lite:alice' "
                           "ORDER BY day DESC LIMIT 1") == 2
    assert scalar(session, "SELECT count(*) FROM lite_posts.l2_receipts WHERE status='applied'") >= 5  # gate + 4 attests

    # ---- a second identity cannot take a registered lite name or an L1 name ----
    rc, avail = gw.client("availability", "--name", "alice")
    assert avail["available"] is False and avail["lite_taken"] is True, avail
    rc, avail = gw.client("availability", "--name", "initminer")
    assert avail["available"] is False and avail["l1_taken"] is True, avail
    rc, avail = gw.client("availability", "--name", "carol")
    assert avail["available"] is True, avail
    # the lite grammar is hived's account-name grammar (graduation needs it): digit-first is out
    rc, avail = gw.client("availability", "--name", "4823-otter")
    assert avail["available"] is False and avail["l1_grammar_ok"] is False, avail
    mallory = tmp_path / "mallory.json"
    rc, taken = gw.client("reply", "--identity", str(mallory), "--name", "alice", "--parent", "initminer/base",
                          "--body", "impostor")
    assert rc == 1 and taken["code"] == "name_taken", taken
    rc, taken = gw.client("reply", "--identity", str(tmp_path / "m2.json"), "--name", "initminer",
                          "--parent", "initminer/base", "--body", "impostor")
    assert rc == 1 and taken["code"] == "name_taken", taken

    # ---- edit alice's first reply: a new version, attested again -> still current ----
    before = bridge_post(session, GATE, r1["permlink"])
    e1_request = tmp_path / "e1-request.json"
    rc, e1 = gw.client("edit", "--identity", str(alice), "--name", "alice", "--l1-author", GATE,
                       "--permlink", r1["permlink"], "--parent-author", "initminer", "--parent-permlink", "base",
                       "--body", "hello again, edited", "--tags", "test", "--save-request", str(e1_request))
    assert rc == 0 and e1["ok"] is True and e1["permlink"] == r1["permlink"], e1
    settle(init_node, haf_node)
    after = bridge_post(session, GATE, r1["permlink"])
    assert after["current_hash"] != before["current_hash"], (before, after)
    assert after["is_current"] is True, after
    # the same edit again (an attestation is public on chain): relayed once
    status, replayed = http_post(f"{gw.url}/edit", json.loads(e1_request.read_text()))
    assert status == 409 and replayed["code"] == "replayed", replayed
    assert scalar(session, "SELECT count(*) FROM lite_gateway.relayed_digests WHERE app=:a", a=LP) >= 1

    # ---- bert attests alice's permlink for his own name: not hers to edit, not his to post ----
    bert = tmp_path / "bert.json"
    rc, joined = gw.client("reply", "--identity", str(bert), "--name", "bert", "--parent", "initminer/base",
                           "--body", "bert joins")
    assert rc == 0 and joined["ok"] is True, joined
    settle(init_node, haf_node)
    hijack = tmp_path / "bert-hijack.json"
    rc, not_owner = gw.client("edit", "--identity", str(bert), "--name", "bert", "--l1-author", GATE,
                              "--permlink", r1["permlink"], "--parent-author", "initminer", "--parent-permlink", "base",
                              "--body", "bert was here", "--save-request", str(hijack))
    assert rc == 1 and not_owner["code"] == "not_owner", not_owner
    signed = json.loads(hijack.read_text())
    status, taken = http_post(f"{gw.url}/reply", {k: signed[k] for k in ("attester", "comment", "attest_tx")})
    assert status == 409 and taken["code"] == "permlink_taken", taken
    assert scalar(session, "SELECT replies FROM lite_gateway.quota_ledger WHERE did='did:lite:bert' "
                           "ORDER BY day DESC LIMIT 1") == 1
    settle(init_node, haf_node)
    unchanged = bridge_post(session, GATE, r1["permlink"])
    assert unchanged["current_hash"] == after["current_hash"] and unchanged["is_current"] is True, unchanged
    assert attested_did(session, GATE, r1["permlink"]) == "did:lite:alice"
    assert [op["body"] for op in chain_ops(session, "comment_operation", 0)
            if (op["author"], op["permlink"]) == (GATE, r1["permlink"])][-1] == "hello again, edited"

    # ---- delete the root post p1 (no replies, no votes): hived deletes it ----
    d1_request = tmp_path / "d1-request.json"
    rc, d1 = gw.client("delete", "--identity", str(alice), "--name", "alice", "--l1-author", GATE,
                       "--permlink", p1["permlink"], "--parent-permlink", "test", "--save-request", str(d1_request))
    assert rc == 0 and d1["ok"] is True and d1["mode"] == "l1_delete", d1
    status, replayed = http_post(f"{gw.url}/delete", json.loads(d1_request.read_text()))
    assert status == 409 and replayed["code"] == "replayed", replayed
    settle(init_node, haf_node)
    deleted = bridge_post(session, GATE, p1["permlink"])
    assert deleted["deleted_block"] is not None and deleted["retracted_block"] is not None, deleted
    assert scalar(session, "SELECT delete_mode FROM lite_gateway.posts WHERE l1_author=:a AND permlink=:p",
                  a=GATE, p=p1["permlink"]) == "l1_delete"

    # ---- reply to alice's second reply, then delete that parent: hived refuses -> tombstone ----
    rc, child = gw.client("reply", "--identity", str(alice), "--name", "alice", "--parent", f"{GATE}/{r2['permlink']}",
                          "--body", "a reply that keeps its parent alive")
    assert rc == 0 and child["ok"] is True, child
    settle(init_node, haf_node)
    rc, d2 = gw.client("delete", "--identity", str(alice), "--name", "alice", "--l1-author", GATE,
                       "--permlink", r2["permlink"], "--parent-author", "initminer", "--parent-permlink", "base")
    assert rc == 0 and d2["ok"] is True and d2["mode"] == "tombstone", d2
    settle(init_node, haf_node)
    tombstoned = bridge_post(session, GATE, r2["permlink"])
    assert tombstoned["retracted_block"] is not None, tombstoned
    assert tombstoned["deleted_block"] is None, tombstoned
    assert tombstoned["current_hash"] == tombstone_digest(chain_id, "initminer", "base"), tombstoned
    assert tombstoned["is_current"] is True, tombstoned
    assert scalar(session, "SELECT delete_mode FROM lite_gateway.posts WHERE l1_author=:a AND permlink=:p",
                  a=GATE, p=r2["permlink"]) == "tombstone"
    # the deleted reply's original request again cannot bring it back
    status, taken = http_post(f"{gw.url}/reply", json.loads(r2_request.read_text()))
    assert status == 409 and taken["code"] == "permlink_taken", taken
    settle(init_node, haf_node)
    assert bridge_post(session, GATE, r2["permlink"])["current_hash"] == tombstoned["current_hash"]

    # ---- /l2: alice relays lite_social ops signed with her posting key ----
    _, info = gw.client("info")
    assert LS in info["limits"]["l2"]["apps"] and "follow" in info["limits"]["l2"]["apps"][LS], info
    assert info["limits"]["l2"]["rate"] == {"max": L2_RATE_MAX, "window_s": 600}, info
    follow = ("l2", "--identity", str(alice), "--name", "alice", "--method", "follow")
    sent = tmp_path / "follow-tx.json"
    rc, f1 = gw.client(*follow, "--args", json.dumps({"following": "did:lite:bob"}), "--save-tx", str(sent))
    assert rc == 0 and f1 == {"ok": True, "trx_id": f1["trx_id"], "gate": GATE, "app": LS}, f1
    # the same signed tx again: relayed once, the replay neither broadcast nor counted
    rc, f2 = gw.client("l2", "--tx", str(sent))
    assert rc == 1 and f2["code"] == "replayed", f2
    rc, wrong_key = gw.client(*follow, "--args", json.dumps({"following": "did:lite:carol"}), "--other-key")
    assert rc == 1 and wrong_key["code"] == "auth_failed", wrong_key
    rc, hive_actor = gw.client(*follow, "--args", json.dumps({"following": "did:lite:bob"}),
                               "--actor", "did:hive:initminer")
    assert rc == 1 and hive_actor["code"] == "wrong_signer", hive_actor
    rc, unlisted = gw.client("l2", "--identity", str(alice), "--name", "alice", "--method", "community_set_role",
                             "--args", json.dumps({"community": "hive-1", "account": "did:lite:bob", "role": "mod"}))
    assert rc == 1 and unlisted["code"] == "method_not_relayed", unlisted
    for i in range(L2_RATE_MAX - 1):
        rc, more = gw.client(*follow, "--args", json.dumps({"following": f"did:lite:friend{i}"}))
        assert rc == 0 and more["ok"] is True, more
    rc, limited = gw.client(*follow, "--args", json.dumps({"following": "did:lite:dave"}))
    assert rc == 1 and limited["code"] == "rate_limited", limited
    settle(init_node, haf_node)
    on_chain = relayed_custom_jsons(session, LS)
    assert len(on_chain) == L2_RATE_MAX, on_chain  # the refused relays broadcast nothing
    assert all(op["auths"] == [GATE] for op in on_chain), on_chain
    assert [op["json"] for op in on_chain].count(sent.read_text()) == 1, on_chain
    assert scalar(session, "SELECT count(*) FROM lite_gateway.l2_relays WHERE did='did:lite:alice' "
                           "AND app=:a AND methods = ARRAY['follow'] AND trx_id IS NOT NULL", a=LS) == L2_RATE_MAX

    # ---- authority edits through /l2: erin enrols a root key, adds devices, signs one out ----
    _, info = gw.client("info")
    assert info["limits"]["l2"]["apps"][LA] == ["update_authority", "link"], info
    assert info["limits"]["l2"]["authority_rate"] == {"max": AUTHORITY_RATE_MAX, "window_s": 3600}, info
    erin = tmp_path / "erin.json"
    rc, joined = gw.client("reply", "--identity", str(erin), "--name", "erin", "--parent", "initminer/base",
                           "--body", "erin joins")
    assert rc == 0 and joined["ok"] is True, joined
    settle(init_node, haf_node)
    erin_keys = json.loads(erin.read_text())
    rc, auth = gw.client("authority", "--name", "erin")
    assert rc == 0 and auth["name"] == "erin" and auth["head_block_time"], auth
    assert list(members(auth, "owner")) == [erin_keys["ownerPublicKey"]], auth
    assert members(auth, "posting")[erin_keys["postingPublicKey"]]["active"] is True, auth
    rc, unknown = gw.client("authority", "--name", "nobody-here")
    assert rc == 1 and unknown["code"] == "not_found", unknown

    edit = ("authority-edit", "--identity", str(erin), "--name", "erin")
    root, short, long = tmp_path / "root.json", tmp_path / "device-short.json", tmp_path / "device-long.json"
    rc, refused = gw.client(*edit, "--action", "enroll-root", "--key", str(root), "--sign-with", "posting")
    assert rc == 1 and refused["code"] == "auth_failed", refused
    rc, enrolled = gw.client(*edit, "--action", "enroll-root", "--key", str(root))
    assert rc == 0 and enrolled == {"ok": True, "trx_id": enrolled["trx_id"], "gate": GATE, "app": LA}, enrolled
    settle(init_node, haf_node)
    assert receipt_status(session, LA_SCHEMA, enrolled["trx_id"]) == "applied"
    rc, auth = gw.client("authority", "--name", "erin")
    owner = members(auth, "owner")
    assert list(owner) == [key_of(root)], auth
    assert owner[key_of(root)]["meta"] == {"kind": "passkey", "signer": "lite-gateway-client"}, auth

    rc, added = gw.client(*edit, "--action", "add-device", "--key", str(short), "--sign-with", str(root),
                          "--expires-in-s", "45", "--label", "short-lived")
    assert rc == 0 and added["ok"] is True, added
    settle(init_node, haf_node)
    assert receipt_status(session, LA_SCHEMA, added["trx_id"]) == "applied"
    rc, added_long = gw.client(*edit, "--action", "add-device", "--key", str(long), "--sign-with", str(root))
    assert rc == 0 and added_long["ok"] is True, added_long
    settle(init_node, haf_node)
    assert receipt_status(session, LA_SCHEMA, added_long["trx_id"]) == "applied"
    rc, auth = gw.client("authority", "--name", "erin")
    device = members(auth, "posting")[key_of(short)]
    assert device["active"] is True and device["meta"]["label"] == "short-lived", auth
    assert device["expires"] and device["effective_until"] == device["expires"], auth
    assert members(auth, "posting")[key_of(long)]["active"] is True, auth

    # a posting key may only remove itself: an addition it signs is relayed, and refused on chain
    rc, sneaky = gw.client(*edit, "--action", "add-device", "--key", str(tmp_path / "device-x.json"),
                           "--sign-with", str(long))
    assert rc == 0 and sneaky["ok"] is True, sneaky
    settle(init_node, haf_node)
    assert receipt_status(session, LA_SCHEMA, sneaky["trx_id"]) == "auth_failed"

    # past the short key's expires (lite_account's head block time): listed inactive, not accepted
    while seconds_until(device["expires"] + "Z") > -6:
        init_node.wait_number_of_blocks(1)
    settle(init_node, haf_node)
    rc, auth = gw.client("authority", "--name", "erin")
    expired = members(auth, "posting")[key_of(short)]
    assert expired["active"] is False and expired["effective_until"] == device["expires"], auth
    rc, stale = gw.client(*edit, "--action", "remove-device", "--key", str(short))
    assert rc == 1 and stale["code"] == "auth_failed", stale

    # sign-out: the long-lived device removes itself with its own key
    rc, signed_out = gw.client(*edit, "--action", "remove-device", "--key", str(long))
    assert rc == 0 and signed_out["ok"] is True, signed_out
    settle(init_node, haf_node)
    assert receipt_status(session, LA_SCHEMA, signed_out["trx_id"]) == "applied"
    rc, auth = gw.client("authority", "--name", "erin")
    assert key_of(long) not in members(auth, "posting") and key_of(short) in members(auth, "posting"), auth

    # enrol, two additions, the refused addition and the sign-out filled the authority window
    rc, limited = gw.client(*edit, "--action", "renew-device", "--key", str(short), "--sign-with", str(root))
    assert rc == 1 and limited["code"] == "rate_limited", limited
    rc, social = gw.client("l2", "--identity", str(erin), "--name", "erin", "--method", "follow",
                           "--app", LS, "--args", json.dumps({"following": "did:lite:alice"}))
    assert rc == 0 and social["ok"] is True, social
    assert scalar(session, "SELECT count(*) FROM lite_gateway.l2_relays WHERE did='did:lite:erin' "
                           "AND budget='authority' AND trx_id IS NOT NULL") == AUTHORITY_RATE_MAX

    _post_authority(gw, init_node, haf_node, session, tmp_path)


def _post_authority(gw: Gateway, init_node: Any, haf_node: Any, session: Any, tmp_path: Path) -> None:
    """Posts, edits and deletes are checked against the lite account's authority, not a pinned key."""
    grace = tmp_path / "grace.json"
    rc, g1 = gw.client("reply", "--identity", str(grace), "--name", "grace", "--parent", "initminer/base",
                       "--body", "grace joins")
    assert rc == 0 and g1["ok"] is True, g1
    rc, g2 = gw.client("reply", "--identity", str(grace), "--name", "grace", "--parent", "initminer/base",
                       "--body", "grace replies again")
    assert rc == 1 and g2["code"] == "relay_unavailable", g2  # registered here, not indexed yet
    head = settle(init_node, haf_node)
    rc, g2 = gw.client("reply", "--identity", str(grace), "--name", "grace", "--parent", "initminer/base",
                       "--body", "grace replies again")
    assert rc == 0 and g2["ok"] is True, g2

    # a key outside grace's posting authority: refused before anything is broadcast or counted
    stranger = tmp_path / "stranger.json"
    rc, impostor = gw.client("reply", "--identity", str(grace), "--name", "grace", "--parent", "initminer/base",
                             "--body", "not grace at all", "--sign-with", str(stranger))
    assert rc == 1 and impostor["code"] == "auth_failed", impostor
    rc, root_impostor = gw.client("post", "--identity", str(grace), "--name", "grace", "--category", "test",
                                  "--title", "not grace either", "--body", "not grace's root post",
                                  "--sign-with", str(stranger))
    assert rc == 1 and root_impostor["code"] == "auth_failed", root_impostor
    settle(init_node, haf_node)
    bodies = [op["body"] for op in chain_ops(session, "comment_operation", head)]
    assert "not grace at all" not in bodies and "not grace's root post" not in bodies, bodies
    assert scalar(session, "SELECT replies FROM lite_gateway.quota_ledger WHERE did='did:lite:grace' "
                           "ORDER BY day DESC LIMIT 1") == 2
    assert scalar(session, "SELECT root_posts FROM lite_gateway.quota_ledger WHERE did='did:lite:grace' "
                           "ORDER BY day DESC LIMIT 1") == 0

    # someone else's post: not_owner with grace's own key, auth_failed with a key in nobody's authority
    edit_alices = ("edit", "--identity", str(grace), "--name", "grace", "--l1-author", GATE,
                   "--permlink", scalar(session, "SELECT permlink FROM lite_gateway.posts WHERE did='did:lite:alice' "
                                                 "AND kind='reply' AND deleted_at IS NULL ORDER BY created_at LIMIT 1"),
                   "--parent-author", "initminer", "--parent-permlink", "base", "--body", "hijacked")
    rc, not_owner = gw.client(*edit_alices)
    assert rc == 1 and not_owner["code"] == "not_owner", not_owner
    rc, nobody = gw.client(*edit_alices, "--sign-with", str(stranger))
    assert rc == 1 and nobody["code"] == "auth_failed", nobody

    # a phone key added to grace's posting authority after her posts edits and deletes them
    phone = tmp_path / "grace-phone.json"
    rc, added = gw.client("authority-edit", "--identity", str(grace), "--name", "grace", "--action", "add-device",
                          "--key", str(phone))
    assert rc == 0 and added["ok"] is True, added
    settle(init_node, haf_node)
    assert receipt_status(session, LA_SCHEMA, added["trx_id"]) == "applied"
    before = bridge_post(session, GATE, g1["permlink"])
    rc, edited = gw.client("edit", "--identity", str(grace), "--name", "grace", "--l1-author", GATE,
                           "--permlink", g1["permlink"], "--parent-author", "initminer", "--parent-permlink", "base",
                           "--body", "grace edits from her phone", "--sign-with", str(phone))
    assert rc == 0 and edited["ok"] is True, edited
    # two keys of the authority: the phone retracts, the original key attests the tombstone
    rc, deleted = gw.client("delete", "--identity", str(grace), "--name", "grace", "--l1-author", GATE,
                            "--permlink", g2["permlink"], "--parent-author", "initminer", "--parent-permlink", "base",
                            "--sign-with", str(phone), "--tombstone-sign-with", str(posting_key_file(grace, tmp_path)))
    assert rc == 0 and deleted["ok"] is True and deleted["mode"] == "l1_delete", deleted
    settle(init_node, haf_node)
    after = bridge_post(session, GATE, g1["permlink"])
    assert after["current_hash"] != before["current_hash"] and after["is_current"] is True, (before, after)
    assert bridge_post(session, GATE, g2["permlink"])["retracted_block"] is not None

    # henry lists grace as an account member of his posting authority: grace's key acts for henry
    henry = tmp_path / "henry.json"
    rc, h1 = gw.client("reply", "--identity", str(henry), "--name", "henry", "--parent", "initminer/base",
                       "--body", "henry joins")
    assert rc == 0 and h1["ok"] is True, h1
    settle(init_node, haf_node)
    henry_posting = json.loads(henry.read_text())["postingPublicKey"]
    delegated = {"weight_threshold": 1,
                 "key_auths": [{"member": {"type": "secp256k1", "value": henry_posting}, "weight": 1}],
                 "account_auths": [{"member": "did:lite:grace", "weight": 1}]}
    rc, set_posting = gw.client("authority-edit", "--identity", str(henry), "--name", "henry", "--action", "set",
                                "--role", "posting", "--authority", json.dumps(delegated))
    assert rc == 0 and set_posting["ok"] is True, set_posting
    settle(init_node, haf_node)
    assert receipt_status(session, LA_SCHEMA, set_posting["trx_id"]) == "applied"
    as_grace = ("--sign-with", str(posting_key_file(grace, tmp_path)))
    rc, follow = gw.client("l2", "--identity", str(henry), "--name", "henry", "--method", "follow",
                           "--app", LS, "--args", json.dumps({"following": "did:lite:alice"}), *as_grace)
    assert rc == 0 and follow["ok"] is True, follow
    rc, h2 = gw.client("reply", "--identity", str(henry), "--name", "henry", "--parent", "initminer/base",
                       "--body", "henry, by grace's key", *as_grace)
    assert rc == 0 and h2["ok"] is True, h2
    rc, h_edit = gw.client("edit", "--identity", str(henry), "--name", "henry", "--l1-author", GATE,
                           "--permlink", h1["permlink"], "--parent-author", "initminer", "--parent-permlink", "base",
                           "--body", "henry, edited by grace's key", *as_grace)
    assert rc == 0 and h_edit["ok"] is True, h_edit
    settle(init_node, haf_node)
    assert attested_did(session, GATE, h2["permlink"]) == "did:lite:henry"
    assert bridge_post(session, GATE, h1["permlink"])["is_current"] is True


# --------------------------------------------------------------------------- #
# graduation + treasury
# --------------------------------------------------------------------------- #
def _gateway_url(gateways: list[Gateway], env: dict[str, str], init_node: Any, haf_node: Any, session: Any,
                 tmp_path: Path) -> None:
    """Restarts against the registration of the first start; leaves the last gateway running
    (gateways[-1]) and `env` on the moved URL, so later starts broadcast nothing more."""
    block = scalar(session, "SELECT registered_block FROM lite_posts.bridge_gates WHERE account_name=:a", a=GATE)

    def start(label: str, url: str) -> Gateway:
        for running in gateways:
            running.stop()
        started = Gateway(tmp_path, {**env, "LITE_GATEWAY_PORT": str(free_port()), "LITE_GATEWAY_PUBLIC_URL": url},
                          tmp_path / f"gateway-url-{label}.log")
        gateways.append(started)
        started.wait_ready()
        settle(init_node, haf_node)
        return started

    # ---- the same URL: nothing to broadcast ----
    gw = start("same", PUBLIC_URL)
    assert outcomes(gw) == ["already_registered"], gw.log_path.read_text()
    assert len(register_gates(session)) == 1

    # ---- a relative URL: never published, nothing re-broadcast, one warning ----
    gw = start("relative", "/lite-gateway-api")
    assert outcomes(gw) == ["already_registered"], gw.log_path.read_text()
    assert gw.log_path.read_text().count("LITE_GATEWAY_PUBLIC_URL is not publishable") == 1
    assert len(register_gates(session)) == 1
    assert indexed_gateway_url(session, GATE) == PUBLIC_URL
    _, info = http_get(f"{gw.url}/info")
    assert info["public_url"] == "/lite-gateway-api", info

    # ---- a new URL: ONE register_gate with it; lite_posts moves the URL, not registered_block ----
    gw = start("moved", MOVED_URL)
    assert outcomes(gw) == ["url_updated"], gw.log_path.read_text()
    assert register_gates(session)[1:] == [{"account": GATE, "gateway_url": MOVED_URL}]
    assert indexed_gateway_url(session, GATE) == MOVED_URL
    assert scalar(session, "SELECT registered_block FROM lite_posts.bridge_gates WHERE account_name=:a",
                  a=GATE) == block
    _, info = http_get(f"{gw.url}/info")
    assert info["gate_accounts"] == [GATE] and info["public_url"] == MOVED_URL, info
    env["LITE_GATEWAY_PUBLIC_URL"] = MOVED_URL


def chain_ops(session: Any, op_name: str, after_block: int) -> list[JsonDict]:
    """The bodies of the operations of one type after a block, oldest first."""
    return [json.loads(body)["value"] for body, in session.execute(text(
        "SELECT o.body::text FROM hive.operations_view o JOIN hafd.operation_types t ON t.id = o.op_type_id "
        "WHERE t.name = :n AND o.block_num > :b ORDER BY o.id"), {"n": f"hive::protocol::{op_name}", "b": after_block})]


def wait_for_pass(gw: Gateway, timeout: float = 60) -> JsonDict:
    """The gateway's /health once its first treasury pass is recorded."""
    deadline = time.time() + timeout
    while True:
        _, health = http_get(f"{gw.url}/health")
        if health["treasury"]["last_pass_at"] is not None or time.time() > deadline:
            return health
        time.sleep(1)


def _graduation(gateways: list[Gateway], env: dict[str, str], init_node: Any, haf_node: Any, session: Any,
                tmp_path: Path) -> None:
    gw = gateways[-1]
    hive_api = env["LITE_GATEWAY_HIVE_API"]
    alice, erin, carol, frank = (tmp_path / f"{n}.json" for n in ("alice", "erin", "carol", "frank"))
    # _run enrolled root.json as erin's whole owner authority: her identity's own owner key no longer signs
    as_erin_owner = ("--sign-with", str(tmp_path / "root.json"))

    def graduate(gateway: Gateway, identity: Path, name: str, account: str, *extra: str) -> tuple[int, JsonDict]:
        return gateway.client("graduate", "--identity", str(identity), "--name", name, "--account", account,
                              "--keys", str(tmp_path / f"{name}-l1-keys.json"),
                              "--expiration-min", LATE_EXPIRATION_MIN, *extra)

    # ---- without a creator key: graduation and the treasury are off ----
    rc, off = graduate(gw, alice, "alice", "alice")
    assert rc == 1 and off["code"] == "graduation_disabled", off
    _, health = http_get(f"{gw.url}/health")
    assert health["treasury"]["enabled"] is False and health["graduation"]["enabled"] is False, health

    # ---- the creator, gate1's active account-authority, a fee and a price feed, a claimed credit ----
    wallet = tt.Wallet(attach_to=init_node)
    creator_keys = {role: tt.Account(CREATOR, secret=role) for role in ("owner", "active", "memo")}
    # delegate_rc is a posting operation: the creator's posting authority holds its active key
    wallet.api.create_account_with_keys("initminer", CREATOR, "{}", creator_keys["owner"].public_key,
                                        creator_keys["active"].public_key, creator_keys["active"].public_key,
                                        creator_keys["memo"].public_key)
    wallet.api.transfer("initminer", CREATOR, tt.Asset.Test(100), "fund")
    # RC to delegate, ~10x RC_DELEGATION: the VESTS (and RC) a vest buys swing by ~30% with the
    # testnet's early vesting price
    wallet.api.transfer_to_vesting("initminer", CREATOR, tt.Asset.Test(100_000))
    wallet.api.transfer("initminer", GATE, tt.Asset.Test(20), "liquid")             # moved by the treasury
    wallet.api.import_key(tt.Account(GATE, secret="owner").private_key)
    wallet.api.import_key(creator_keys["active"].private_key)
    wallet.api.update_account_auth_account(GATE, "active", CREATOR, 1)
    fee_asset = rpc(hive_api, "database_api.get_witness_schedule", {})["median_props"]["account_creation_fee"]
    if units(fee_asset) == 0:
        # a zero fee leaves nothing to pay or to buffer: make it 3 and wait for the next schedule
        wallet.api.update_witness("initminer", "http://initminer", tt.Account("initminer").public_key,
                                  {"account_creation_fee": tt.Asset.Test(3), "maximum_block_size": 65536,
                                   "hbd_interest_rate": 0})
        for _ in range(60):
            init_node.wait_number_of_blocks(1)
            fee_asset = rpc(hive_api, "database_api.get_witness_schedule", {})["median_props"]["account_creation_fee"]
            if units(fee_asset) > 0:
                break
    fee = units(fee_asset)
    assert fee > 0, fee_asset
    feed = rpc(hive_api, "database_api.get_feed_history", {})["current_median_history"]
    if units(feed["base"]) == 0:
        wallet.api.publish_feed("initminer", {"base": tt.Asset.Tbd(1), "quote": tt.Asset.Test(1)})
    wallet.api.claim_account_creation(CREATOR, tt.Asset.Test(fee / 1000))
    assert int(l1_existing(hive_api, CREATOR)["pending_claimed_accounts"]) == 1

    # ---- carol posts too; a voter votes every bridged post of alice, erin and carol ----
    rc, joined = gw.client("reply", "--identity", str(carol), "--name", "carol", "--parent", "initminer/base",
                           "--body", "carol joins")
    assert rc == 0 and joined["ok"] is True, joined
    settle(init_node, haf_node)
    wallet.api.create_account("initminer", "voter", "{}")
    wallet.api.transfer_to_vesting("initminer", "voter", tt.Asset.Test(1_000_000))
    voted = session.execute(text(
        "SELECT l1_author, permlink FROM lite_posts.bridge_posts "
        "WHERE attester IN ('alice', 'erin', 'carol') AND deleted_block IS NULL")).all()
    for author, permlink in voted:
        wallet.api.vote("voter", author, permlink, 100)
        init_node.wait_number_of_blocks(1)
    settle(init_node, haf_node)

    # ---- both nodes past the 1-hour cashout window: the next block pays the posts out ----
    gw.stop()
    jump = tt.OffsetTimeControl(offset="+70m")
    init_node.restart(time_control=jump)
    haf_node.restart(time_control=jump)
    head = settle(init_node, haf_node)
    hive_api = hive_api_of(init_node)
    totals = {a: t for a, t in session.execute(text(
        "SELECT attester, sum(hbd_total) FROM lite_posts.reward_totals WHERE gateway = :g GROUP BY attester"),
        {"g": GATE})}
    assert set(totals) == {"alice", "erin", "carol"} and all(t > 0 for t in totals.values()), totals
    threshold = min(totals.values())

    base = {
        **env,
        "LITE_GATEWAY_HIVE_API": hive_api,
        "LITE_GATEWAY_MAX_EXPIRATION_MIN": "120",
        "LITE_GATEWAY_CREATOR_ACCOUNT": CREATOR,
        "LITE_GATEWAY_CREATOR_ACTIVE_WIF": creator_keys["active"].private_key,
        "LITE_GATEWAY_GRADUATION_ENABLED": "true",
        "LITE_GATEWAY_GRADUATION_THRESHOLD_HBD": f"{threshold:.3f}",
        "LITE_GATEWAY_GRADUATION_RC_DELEGATION": str(RC_DELEGATION),
        # at target: the pass started with each gateway moves nothing
        "LITE_GATEWAY_TREASURY_BUFFER_FEES": "1",
        "LITE_GATEWAY_TREASURY_LOW_WATER_FEES": "0",
    }

    def start(label: str, **overrides: str) -> Gateway:
        for running in gateways:
            running.stop()
        cfg = {**base, "LITE_GATEWAY_PORT": str(free_port()), **overrides}
        started = Gateway(tmp_path, cfg, tmp_path / f"gateway-{label}.log")
        gateways.append(started)
        started.wait_ready()
        return started

    def attempts() -> int:
        return int(scalar(session, "SELECT count(*) FROM lite_gateway.graduations"))

    # ---- the kill switch off, then the treasury off: graduation_disabled ----
    for label, overrides in (("off", {"LITE_GATEWAY_GRADUATION_ENABLED": "false"}),
                             ("no-treasury", {"LITE_GATEWAY_TREASURY_INTERVAL_S": "0"})):
        gw = start(label, **overrides)
        rc, off = graduate(gw, alice, "alice", "alice")
        assert rc == 1 and off["code"] == "graduation_disabled", (label, off)
    _, health = http_get(f"{gw.url}/health")
    assert health["treasury"]["enabled"] is False, health

    # ---- eligibility and the refusals that cost nothing (daily cap 1) ----
    gw = start("cap1", LITE_GATEWAY_GRADUATION_DAILY_CAP="1")
    _, view = gw.client("graduation", "--name", "alice")
    assert view == {"ok": True, "name": "alice", "eligible": True, "reason": "rewards_reached", "policy": "rewards",
                    "rewards_hbd": float(totals["alice"]), "threshold_hbd": float(threshold),
                    "linked_account": None}, view
    rc, joined = gw.client("reply", "--identity", str(frank), "--name", "frank", "--parent", "initminer/base",
                           "--body", "frank joins", "--expiration-min", LATE_EXPIRATION_MIN)
    assert rc == 0 and joined["ok"] is True, joined
    settle(init_node, haf_node)
    _, view = gw.client("graduation", "--name", "frank")
    assert view["eligible"] is False and view["reason"] == "below_threshold" and view["rewards_hbd"] == 0, view
    rc, unknown = gw.client("graduation", "--name", "nobody-here")
    assert rc == 1 and unknown["code"] == "not_found", unknown
    for identity, name, account, code in ((frank, "frank", "frank", "not_eligible"),
                                          (alice, "alice", "ab", "name_invalid"),
                                          (alice, "alice", "initminer", "name_taken"),
                                          (alice, "alice", "erin", "name_taken")):
        rc, refused = graduate(gw, identity, name, account)
        assert rc == 1 and refused["code"] == code, (account, refused)
    # the link decides the new account's keys: the owner authority signs it, on /graduate and /l2
    posting_link = tmp_path / "alice-posting-link.json"
    rc, by_posting = graduate(gw, alice, "alice", "alice", "--sign-with", "posting", "--save-tx", str(posting_link))
    assert rc == 1 and by_posting["code"] == "auth_failed", by_posting
    rc, by_posting = gw.client("l2", "--tx", str(posting_link))
    assert rc == 1 and by_posting["code"] == "auth_failed", by_posting
    assert attempts() == 0

    # ---- alice graduates from the claimed credit ----
    link_tx = tmp_path / "alice-link.json"
    rc, done = graduate(gw, alice, "alice", "alice", "--save-tx", str(link_tx))
    assert rc == 0 and done["path"] == "claimed" and done["account"] == "alice", done
    assert done["link_trx_id"], done
    keys = json.loads((tmp_path / "alice-l1-keys.json").read_text())
    assert done["keys"] == {role: keys[role]["publicKey"] for role in ("owner", "active", "posting", "memo")}, done
    # one account per DID: the second graduation names the first (linked, or created and not yet linked)
    rc, again = graduate(gw, alice, "alice", "alice-two")
    assert rc == 1 and again["code"] == "not_eligible" and "already graduated to alice" in again["message"], again
    rc, capped = graduate(gw, erin, "erin", "erin", *as_erin_owner)
    assert rc == 1 and capped["code"] == "daily_cap", capped
    settle(init_node, haf_node)
    alice_l1 = l1_existing(hive_api, "alice")
    for role in ("owner", "active", "posting"):
        assert alice_l1[role]["key_auths"] == [[keys[role]["publicKey"], 1]], alice_l1
    assert alice_l1["memo_key"] == keys["memo"]["publicKey"], alice_l1
    claimed = chain_ops(session, "create_claimed_account_operation", head)
    assert [(op["creator"], op["new_account_name"]) for op in claimed] == [(CREATOR, "alice")], claimed
    assert json.loads(claimed[0]["json_metadata"]) == {"lite_graduation": {"did": "did:lite:alice"}}, claimed
    assert int(l1_existing(hive_api, CREATOR)["pending_claimed_accounts"]) == 0
    rc_alice = rpc(hive_api, "rc_api.find_rc_accounts", {"accounts": ["alice"]})["rc_accounts"][0]
    assert int(rc_alice["received_delegated_rc"]) == RC_DELEGATION, rc_alice
    assert receipt_status(session, LA_SCHEMA, done["link_trx_id"]) == "applied"
    assert scalar(session, "SELECT account FROM lite_account.linked_account('alice')") == "alice"
    _, view = gw.client("graduation", "--name", "alice")
    assert view["eligible"] is False and view["reason"] == "already_linked" and view["linked_account"] == "alice", view
    _, health = http_get(f"{gw.url}/health")
    assert health["graduation"] == {"enabled": True, "created": {"claimed": 1, "paid": 0}}, health

    # ---- erin graduates paid (cap raised): the creator pays exactly the fee ----
    gw = start("paid")
    before = units(l1_existing(hive_api, CREATOR)["balance"])
    rc, paid = graduate(gw, erin, "erin", "erin", *as_erin_owner)
    assert rc == 0 and paid["path"] == "paid" and paid["link_trx_id"], paid
    settle(init_node, haf_node)
    assert units(l1_existing(hive_api, CREATOR)["balance"]) == before - fee
    created = chain_ops(session, "account_create_operation", head)
    assert [(op["new_account_name"], units(op["fee"])) for op in created] == [("erin", fee)], created
    assert scalar(session, "SELECT account FROM lite_account.linked_account('erin')") == "erin"

    # ---- a creator below one fee, no credit: creator_balance, nothing broadcast ----
    spare = units(l1_existing(hive_api, CREATOR)["balance"]) - (fee - 1)
    wallet = tt.Wallet(attach_to=init_node)
    wallet.api.import_key(creator_keys["active"].private_key)
    wallet.api.transfer(CREATOR, "initminer", tt.Asset.Test(spare / 1000), "drain")
    init_node.wait_number_of_blocks(2)
    before_attempts = attempts()
    rc, poor = graduate(gw, carol, "carol", "carol")
    assert rc == 1 and poor["code"] == "creator_balance", poor
    assert attempts() == before_attempts and l1_account(hive_api, "carol") is None

    # ---- treasury below target: claim, convert, power down, move the liquid HIVE ----
    pending = l1_existing(hive_api, GATE)
    reward_hive, reward_hbd, reward_vests = (units(pending[f"reward_{k}_balance"]) for k in ("hive", "hbd", "vesting"))
    assert reward_hbd + reward_vests > 0, pending
    creator_before = units(l1_existing(hive_api, CREATOR)["balance"])
    gw = start("treasury", LITE_GATEWAY_TREASURY_BUFFER_FEES="1000", LITE_GATEWAY_TREASURY_LOW_WATER_FEES="1000")
    health = wait_for_pass(gw)
    log_rows = session.execute(text(
        "SELECT account, op, amount FROM lite_gateway.treasury_log ORDER BY id")).all()
    ops = [op for account, op, _ in log_rows if account == GATE]
    expected = ["claim_reward_balance"] + (["convert"] if reward_hbd > 0 else []) \
        + (["withdraw_vesting"] if reward_vests > 0 else []) + ["transfer"]
    assert ops == expected, log_rows
    moved = units(pending["balance"]) + reward_hive - 5_000
    assert log_rows[-1][2] == f"{moved / 1000:.3f} HIVE", log_rows
    treasury = health["treasury"]
    assert treasury["enabled"] is True and treasury["alert"] is True, treasury
    assert treasury["hbd_converting"] == reward_hbd / 1000, treasury
    assert treasury["vests_withdrawing"] >= reward_vests / 1e6 > 0, treasury
    assert treasury["hive_in_flight"] > 0, treasury
    settle(init_node, haf_node)
    after = l1_existing(hive_api, GATE)
    assert units(after["reward_vesting_balance"]) == 0 and units(after["reward_hbd_balance"]) == 0, after
    assert units(after["vesting_withdraw_rate"]) > 0, after
    assert units(l1_existing(hive_api, CREATOR)["balance"]) == creator_before + moved
    assert [op["account"] for op in chain_ops(session, "claim_reward_balance_operation", head)] == [GATE]

    # ---- at target: the running power-down is stopped ----
    gw = start("settled")
    health = wait_for_pass(gw)
    assert health["treasury"]["alert"] is False, health
    settle(init_node, haf_node)
    assert units(l1_existing(hive_api, GATE)["vesting_withdraw_rate"]) == 0
    assert scalar(session, "SELECT amount FROM lite_gateway.treasury_log ORDER BY id DESC LIMIT 1") \
        == "0.000000 VESTS"
