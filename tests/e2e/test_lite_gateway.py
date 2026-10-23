"""End-to-end test for the lite gateway under the HAF test-tools harness.

Runs inside a testnet HAF container (scripts/run_e2e_test.sh): an init node (hived) and a
HAF node, the three apps installed (l2_framework `l2`, lite_account, lite_posts), the
gateway's own schema installed, and the gateway itself running as a child process against
that hived + that HAF database with ONE gate account in its pool. The client side is the
bundled `client.mjs` (the same @hiveio/lite-account calls a browser makes).

Scenarios:
  startup       : the gateway broadcasts register_gate for its pool account at startup
                  (signed by the account's own posting key) -> lite_posts.bridge_gates.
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
                  current_hash and the attestation stays current.
  delete        : /delete of a root post without replies or votes -> L1 delete_comment
                  (mode l1_delete) -> deleted_block and retracted_block.
  tombstone     : /delete of a reply that has a reply -> hived refuses delete_comment, the
                  gateway blank-edits it to the attested tombstone (mode tombstone) ->
                  retracted_block, current_hash = tombstone digest, attestation current.
  availability  : /names/<n>/availability reports lite-taken and L1-taken names.
  l2 relay      : alice relays a lite_social `follow` through /l2 -> ONE custom_json with id =
                  the deployed social namespace, required_posting_auths = [gate1] and json = the
                  signed tx as sent; the same tx again is relayed again (replay is the app's
                  business); another key -> auth_failed, a did:hive actor -> wrong_signer, an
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
  sync-status   : the uniform haf_api_node probe follows the lite_posts context.

Env (set by run_e2e_test.sh):
  LITE_GATEWAY_APP_DIR  the deployed gateway tree (dist/, db/, node_modules/)
  L2_FRAMEWORK_DIR, LITE_ACCOUNT_DIR, LITE_POSTS_DIR  app checkouts (installers)
  LITE_ACCOUNT_APP_ID, LITE_POSTS_APP_ID  optional custom_json ids (on-chain namespace)
"""
from __future__ import annotations

import hashlib
import json
import os
import socket
import subprocess
import tempfile
import time
import urllib.error
import urllib.request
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
LA_SCHEMA, LP_SCHEMA = "lite_account", "lite_posts"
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


# --------------------------------------------------------------------------- #
# HAF apps
# --------------------------------------------------------------------------- #
def install_apps(url: str) -> None:
    for d, app_id in ((L2_FRAMEWORK_DIR, None), (LITE_ACCOUNT_DIR, LA), (LITE_POSTS_DIR, LP)):
        args = [str(d / "scripts" / "install_app.sh"), f"--postgres-url={url}"]
        if app_id is not None:
            # the lite apps start at HAF's current head (a deployment on an already-synced
            # node does the same: no lite op can predate it); the framework syncs from genesis
            args += [f"--app-id={app_id}", "--start-block=head"]
        subprocess.run(args, check=True)


def _run_loop(url: str, schema: str, head: int) -> None:
    with tempfile.NamedTemporaryFile("w", suffix=".sql", delete=False) as f:
        f.write(f"SET search_path TO {schema}, hive, hafd, public;\n")
        f.write(f"CALL main('{schema}'::hive.context_name, {head});\n")
        path = f.name
    subprocess.run(["psql", url, "-v", "ON_ERROR_STOP=on", "-f", path], check=True)


def settle(init_node, haf_node, blocks: int = 3) -> int:
    """Wait for the broadcast transactions to be in blocks, then drive the three app loops."""
    init_node.wait_number_of_blocks(blocks)
    head = init_node.get_last_block_number()
    haf_node.wait_for_block_with_number(head)
    for schema in ("l2", LA_SCHEMA, LP_SCHEMA):
        _run_loop(haf_node.database_url, schema, head)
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
    hive_api = str(init_node.http_endpoint)
    if not hive_api.startswith("http"):
        hive_api = f"http://{hive_api}"
    hive_api = hive_api.replace("0.0.0.0", "127.0.0.1")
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
    }
    gw = Gateway(tmp_path, env, tmp_path / "gateway.log")
    try:
        _run(gw, init_node, haf_node, session, tmp_path, chain_id)
    except Exception:
        print("---- gateway log ----")
        print((tmp_path / "gateway.log").read_text())
        raise
    finally:
        gw.stop()


def _run(gw: Gateway, init_node, haf_node, session, tmp_path: Path, chain_id: str) -> None:
    health = gw.wait_ready()
    assert health["apps"] == {"lite_account": True, "lite_posts": True}, health
    assert health["gateways"] == 1, health

    # ---- startup: register_gate was broadcast by the gateway ----
    head = settle(init_node, haf_node)
    assert scalar(session, "SELECT 1 FROM lite_posts.bridge_gates WHERE account_name=:a", a=GATE) == 1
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
    rc, r2 = gw.client("reply", "--identity", str(alice), "--name", "alice", "--parent", "initminer/base",
                       "--body", "second reply")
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
    rc, e1 = gw.client("edit", "--identity", str(alice), "--name", "alice", "--l1-author", GATE,
                       "--permlink", r1["permlink"], "--parent-author", "initminer", "--parent-permlink", "base",
                       "--body", "hello again, edited", "--tags", "test")
    assert rc == 0 and e1["ok"] is True and e1["permlink"] == r1["permlink"], e1
    settle(init_node, haf_node)
    after = bridge_post(session, GATE, r1["permlink"])
    assert after["current_hash"] != before["current_hash"], (before, after)
    assert after["is_current"] is True, after

    # ---- delete the root post p1 (no replies, no votes): hived deletes it ----
    rc, d1 = gw.client("delete", "--identity", str(alice), "--name", "alice", "--l1-author", GATE,
                       "--permlink", p1["permlink"], "--parent-permlink", "test")
    assert rc == 0 and d1["ok"] is True and d1["mode"] == "l1_delete", d1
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

    # ---- /l2: alice relays lite_social ops signed with her posting key ----
    _, info = gw.client("info")
    assert LS in info["limits"]["l2"]["apps"] and "follow" in info["limits"]["l2"]["apps"][LS], info
    assert info["limits"]["l2"]["rate"] == {"max": L2_RATE_MAX, "window_s": 600}, info
    follow = ("l2", "--identity", str(alice), "--name", "alice", "--method", "follow")
    sent = tmp_path / "follow-tx.json"
    rc, f1 = gw.client(*follow, "--args", json.dumps({"following": "did:lite:bob"}), "--save-tx", str(sent))
    assert rc == 0 and f1 == {"ok": True, "trx_id": f1["trx_id"], "gate": GATE, "app": LS}, f1
    # the same signed tx again: the gateway relays it; the app's receipt refuses the duplicate
    rc, f2 = gw.client("l2", "--tx", str(sent))
    assert rc == 0 and f2["ok"] is True and f2["trx_id"] != f1["trx_id"], f2
    rc, wrong_key = gw.client(*follow, "--args", json.dumps({"following": "did:lite:carol"}), "--other-key")
    assert rc == 1 and wrong_key["code"] == "auth_failed", wrong_key
    rc, hive_actor = gw.client(*follow, "--args", json.dumps({"following": "did:lite:bob"}),
                               "--actor", "did:hive:initminer")
    assert rc == 1 and hive_actor["code"] == "wrong_signer", hive_actor
    rc, unlisted = gw.client("l2", "--identity", str(alice), "--name", "alice", "--method", "community_set_role",
                             "--args", json.dumps({"community": "hive-1", "account": "did:lite:bob", "role": "mod"}))
    assert rc == 1 and unlisted["code"] == "method_not_relayed", unlisted
    for i in range(L2_RATE_MAX - 2):
        rc, more = gw.client(*follow, "--args", json.dumps({"following": f"did:lite:friend{i}"}))
        assert rc == 0 and more["ok"] is True, more
    rc, limited = gw.client(*follow, "--args", json.dumps({"following": "did:lite:dave"}))
    assert rc == 1 and limited["code"] == "rate_limited", limited
    settle(init_node, haf_node)
    on_chain = relayed_custom_jsons(session, LS)
    assert len(on_chain) == L2_RATE_MAX, on_chain  # the refused relays broadcast nothing
    assert all(op["auths"] == [GATE] for op in on_chain), on_chain
    assert on_chain[0]["json"] == sent.read_text() and on_chain[1]["json"] == sent.read_text(), on_chain
    assert scalar(session, "SELECT count(*) FROM lite_gateway.l2_relays WHERE did='did:lite:alice' "
                           "AND app=:a AND methods = ARRAY['follow'] AND trx_id IS NOT NULL", a=LS) == L2_RATE_MAX

    # ---- authority edits through /l2: erin enrols a root key, adds devices, signs one out ----
    _, info = gw.client("info")
    assert info["limits"]["l2"]["apps"][LA] == ["update_authority"], info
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
