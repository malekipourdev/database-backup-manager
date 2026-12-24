"""The managed S3 space against the real Docker Engine and the real Garage image."""

import json
import os
import secrets
import subprocess

import pytest

from mbp.agent.docker import DockerClient, DockerError
from mbp.agent.s3 import CONTAINER, DATA_VOLUME, META_VOLUME, S3Manager

SOCKET = "/var/run/docker.sock"

pytestmark = [
    pytest.mark.integration,
    pytest.mark.skipif(not os.path.exists(SOCKET), reason="no Docker socket"),
]


def docker(*args: str) -> str:
    return subprocess.run(
        ["docker", *args], check=True, capture_output=True, text=True, timeout=240
    ).stdout.strip()


@pytest.fixture
def space():
    client = DockerClient()
    # The fixed names belong to a real space: never run over one.
    if client.volume_exists(DATA_VOLUME) or client.volume_exists(META_VOLUME):
        pytest.skip("this machine already has an S3 space")
    manager = S3Manager(client, remote=True)
    yield manager
    subprocess.run(["docker", "rm", "-f", CONTAINER], capture_output=True, check=False)
    for volume in (DATA_VOLUME, META_VOLUME):
        subprocess.run(["docker", "volume", "rm", volume], capture_output=True, check=False)


def test_whole_lifecycle(space):
    admin_token = secrets.token_urlsafe(32)
    rpc_secret = secrets.token_hex(32)

    assert space.status()["installed"] is False

    result = space.install(admin_token, rpc_secret)
    assert result["state"] == "running"
    assert result["version"] == "v2.6.0"
    assert result["data_exists"] is True

    # A second installation is refused and changes nothing.
    with pytest.raises(DockerError) as refused:
        space.install(admin_token, rpc_secret)
    assert refused.value.code == "s3_exists"

    # The secrets are in files, never in the environment or the command line.
    inspect = json.loads(docker("inspect", CONTAINER))[0]
    config = inspect["Config"]
    assert not any(admin_token in item or rpc_secret in item for item in config["Env"] or [])
    assert not any(admin_token in item for item in config["Cmd"] or [])
    assert docker("exec", CONTAINER, "/garage", "--version").startswith("garage")

    # Published on the loopback interface only.
    bindings = inspect["HostConfig"]["PortBindings"]
    assert {b["HostIp"] for items in bindings.values() for b in items} == {"127.0.0.1"}

    # The cluster is usable: the layout was applied.
    status = space._admin(admin_token, "GET", "/v2/GetClusterStatus")
    assert status["nodes"][0]["role"] is not None

    assert any("S3 API server listening" in line["text"] for line in space.logs(200)["lines"])
    assert admin_token not in json.dumps(space.logs(200))

    assert space.act("stop")["state"] == "stopped"
    assert space.act("start")["state"] in ("running", "unhealthy")

    # Deleting data while the container exists is refused.
    with pytest.raises(DockerError) as running:
        space.act("delete-data")
    assert running.value.code == "s3_running"

    # Remove keeps the data; installing again finds the layout (and any objects) in place.
    removed = space.act("remove")
    assert removed["installed"] is False
    assert removed["data_exists"] is True
    again = space.install(secrets.token_urlsafe(32), secrets.token_hex(32))
    assert again["state"] == "running"

    space.act("remove")
    gone = space.act("delete-data")
    assert gone["data_exists"] is False


def _client(key: dict, region: str = "garage"):
    import boto3
    from botocore.config import Config

    return boto3.client(
        "s3",
        endpoint_url="http://127.0.0.1:3900",
        aws_access_key_id=key["id"],
        aws_secret_access_key=key["secret_key"],
        region_name=region,
        config=Config(s3={"addressing_style": "path"}, retries={"max_attempts": 1}),
    )


def test_buckets_keys_and_what_each_key_may_do(space):
    from botocore.exceptions import ClientError

    token = secrets.token_urlsafe(32)
    space.install(token, secrets.token_hex(32))

    bucket = space.create_bucket(token, "app-one", 1_000_000, None)
    assert space.bucket_info(token, "app-one")["id"] == bucket["id"]
    assert (bucket["name"], bucket["max_size"], bucket["keys"]) == ("app-one", 1_000_000, [])
    with pytest.raises(DockerError) as twice:
        space.create_bucket(token, "app-one", None, None)
    assert twice.value.code == "s3_conflict"
    with pytest.raises(DockerError) as bad:
        space.create_bucket(token, "Bad_Name", None, None)
    assert bad.value.code == "invalid_bucket_name"

    writer = space.create_key(token, "project-a")
    reader = space.create_key(token, "project-b")
    assert len(writer["secret_key"]) == 64
    # The secret is returned once: listing never shows it.
    assert writer["secret_key"] not in json.dumps(space.list_keys(token))
    assert writer["secret_key"] not in json.dumps(space.list_buckets(token))

    # No rights yet: the key cannot even see the bucket's content.
    with pytest.raises(ClientError):
        _client(writer).put_object(Bucket="app-one", Key="a.txt", Body=b"hi")

    space.set_grant(token, "app-one", writer["id"], True, True, False)
    granted = space.set_grant(token, "app-one", reader["id"], True, False, False)
    assert {k["name"]: (k["read"], k["write"]) for k in granted["keys"]} == {
        "project-a": (True, True),
        "project-b": (True, False),
    }

    _client(writer).put_object(Bucket="app-one", Key="a.txt", Body=b"hello")
    assert _client(reader).get_object(Bucket="app-one", Key="a.txt")["Body"].read() == b"hello"
    with pytest.raises(ClientError):
        _client(reader).put_object(Bucket="app-one", Key="b.txt", Body=b"no")

    # The quota is enforced by the service.
    with pytest.raises(ClientError):
        _client(writer).put_object(Bucket="app-one", Key="big", Body=b"x" * 2_000_000)

    stats = {b["name"]: b for b in space.list_buckets(token)}["app-one"]
    assert stats["objects"] == 1

    # A bucket that holds objects cannot be deleted.
    with pytest.raises(DockerError) as full:
        space.delete_bucket(token, "app-one")
    assert full.value.code in ("s3_conflict", "s3_invalid")

    # Taking the rights away is immediate.
    space.set_grant(token, "app-one", reader["id"], False, False, False)
    with pytest.raises(ClientError):
        _client(reader).get_object(Bucket="app-one", Key="a.txt")

    # Deleting a key stops it working; an emptied bucket can then be deleted.
    space.delete_key(token, writer["id"])
    with pytest.raises(ClientError):
        _client(writer).get_object(Bucket="app-one", Key="a.txt")
    assert {k["id"] for k in space.list_keys(token)} == {reader["id"]}

    space.set_grant(token, "app-one", reader["id"], True, True, True)
    _client(reader).delete_object(Bucket="app-one", Key="a.txt")
    space.set_quota(token, "app-one", None, None)
    space.delete_bucket(token, "app-one")
    assert space.list_buckets(token) == []


def test_the_site_made_for_a_domain_serves_the_space_through_a_real_nginx(space, tmp_path):
    """The generated nginx site: configuration test passes, signed requests and big uploads work."""
    import time

    from mbp.agent.webmanage import NGINX, render_site

    token = secrets.token_urlsafe(32)
    space.install(token, secrets.token_hex(32))
    space.create_bucket(token, "site", None, None)
    key = space.create_key(token, "via-nginx")
    space.set_grant(token, "site", key["id"], True, True, False)

    # The same site the panel would create, on a free port instead of 80.
    _, content, _ = render_site(NGINX, {"template": "s3", "domains": ["s3.example.com"]}, False)
    content = content.replace("listen 80;", "listen 18480;")
    (tmp_path / "s3.conf").write_text(content)
    name = "mbp-test-nginx"
    subprocess.run(["docker", "rm", "-f", name], capture_output=True, check=False)
    run = [
        "docker", "run", "-d", "--name", name, "--network", "host",
        "-v", f"{tmp_path / 's3.conf'}:/etc/nginx/conf.d/s3.conf:ro", "nginx:alpine",
    ]  # fmt: skip
    try:
        subprocess.run(run, check=True, capture_output=True)
        assert (
            subprocess.run(["docker", "exec", name, "nginx", "-t"], capture_output=True).returncode
            == 0
        )
        time.sleep(1)
        import boto3
        from botocore.config import Config

        client = boto3.client(
            "s3",
            endpoint_url="http://127.0.0.1:18480",
            aws_access_key_id=key["id"],
            aws_secret_access_key=key["secret_key"],
            region_name="garage",
            config=Config(s3={"addressing_style": "path"}, retries={"max_attempts": 1}),
        )
        client.put_object(Bucket="site", Key="small.txt", Body=b"through nginx")
        assert client.get_object(Bucket="site", Key="small.txt")["Body"].read() == b"through nginx"
        # Bigger than nginx's default 1 MB limit: the site must not cap uploads.
        big = b"x" * (20 * 1024 * 1024)
        client.put_object(Bucket="site", Key="big.bin", Body=big)
        assert client.get_object(Bucket="site", Key="big.bin")["ContentLength"] == len(big)
        # Keys with characters that must stay encoded.
        client.put_object(Bucket="site", Key="a b/c%2Fd.txt", Body=b"1")
        assert client.get_object(Bucket="site", Key="a b/c%2Fd.txt")["Body"].read() == b"1"
        # The admin API is never reachable through the domain.
        import httpx

        assert httpx.get("http://127.0.0.1:18480/v2/GetClusterStatus").status_code in (
            400,
            403,
            404,
        )
    finally:
        subprocess.run(["docker", "rm", "-f", name], capture_output=True, check=False)


def test_the_panels_remote_storage_can_use_the_space_as_its_backup_destination(space, tmp_path):
    """The panel's own S3 client (Remote storage settings) works against the managed space."""
    import hashlib

    from mbp.backups.remote import S3Config, S3RemoteStorage

    token = secrets.token_urlsafe(32)
    space.install(token, secrets.token_hex(32))
    space.create_bucket(token, "panel-backups", None, None)
    key = space.create_key(token, "panel")
    space.set_grant(token, "panel-backups", key["id"], True, True, False)

    storage = S3RemoteStorage(
        S3Config(
            bucket="panel-backups",
            access_key_id=key["id"],
            secret_access_key=key["secret_key"],
            endpoint_url="http://127.0.0.1:3900",
            region="garage",
            prefix="mysql-backup",
            force_path_style=True,
        )
    )
    storage.check()
    dump = tmp_path / "db.sql.gz"
    dump.write_bytes(b"backup" * 100_000)
    remote_key = "mysql-backup/prod/db.sql.gz"
    storage.upload(dump, remote_key, hashlib.sha256(dump.read_bytes()).hexdigest())
    assert storage.size(remote_key) == dump.stat().st_size
    assert b"".join(storage.open_stream(remote_key)) == dump.read_bytes()
    storage.delete(remote_key)


def test_the_panels_file_operations_against_a_real_space(space):
    """Folders, small and multipart uploads, listing, download, share links, deletion, quota."""
    import asyncio
    import hashlib

    import httpx

    from mbp.agent.docker import DockerError
    from mbp.agent.s3_objects import S3Objects

    token = secrets.token_urlsafe(32)
    space.install(token, secrets.token_hex(32))
    space.create_bucket(token, "files", None, None)
    key = space.create_key(token, "panel")
    space.set_grant(token, "files", key["id"], True, True, False)
    files = S3Objects(space.data_url)
    creds = (key["id"], key["secret_key"], "files")

    async def chunked(data: bytes, size: int):
        for start in range(0, len(data), size):
            yield data[start : start + size]

    # A key without rights is refused with the panel's own code.
    other = space.create_key(token, "other")
    with pytest.raises(DockerError) as denied:
        files.list(other["id"], other["secret_key"], "files", "", None, 10)
    assert denied.value.code == "s3_object_denied"

    files.make_folder(*creds, "photos/")
    files.make_folder(*creds, "photos/2026/")
    assert asyncio.run(files.upload(*creds, "photos/small.txt", chunked(b"tiny", 2))) == 4
    # Bigger than a part: goes up as a multipart upload, in odd-sized chunks.
    big = secrets.token_bytes(21 * 1024 * 1024 + 123)
    assert asyncio.run(files.upload(*creds, "photos/2026/big.bin", chunked(big, 1_000_003))) == len(
        big
    )
    assert asyncio.run(files.upload(*creds, "top level.txt", chunked(b"", 10))) == 0

    top = files.list(*creds, "", None, 100)
    assert top["folders"] == ["photos/"]
    assert [f["key"] for f in top["files"]] == ["top level.txt"]
    inner = files.list(*creds, "photos/", None, 100)
    assert inner["folders"] == ["photos/2026/"]
    assert [(f["key"], f["size"]) for f in inner["files"]] == [("photos/small.txt", 4)]
    # The folder's own marker is not listed as a file.
    assert files.list(*creds, "photos/2026/", None, 100)["files"][0]["key"] == "photos/2026/big.bin"

    paged = files.list(*creds, "", None, 1)
    assert (len(paged["folders"]) + len(paged["files"])) >= 1

    info = files.head(*creds, "photos/2026/big.bin")
    assert info["size"] == len(big)
    meta, chunks = files.open_download(*creds, "photos/2026/big.bin")
    body = b"".join(chunks)
    assert meta["size"] == len(big)
    assert hashlib.sha256(body).digest() == hashlib.sha256(big).digest()

    # A share link works without any key, until it is deleted.
    link = files.presign(*creds[:2], space.data_url, "files", "photos/small.txt", 120)
    assert httpx.get(link).content == b"tiny"

    with pytest.raises(DockerError) as gone:
        files.head(*creds, "missing.txt")
    assert gone.value.code == "s3_object_not_found"

    assert files.delete_prefix(*creds, "photos/") == 4  # two markers and two files
    assert files.list(*creds, "photos/", None, 100) == {
        "folders": [],
        "files": [],
        "next_token": None,
    }
    assert httpx.get(link).status_code in (403, 404)
    files.delete(*creds, "top level.txt")
    assert files.list(*creds, "", None, 100)["files"] == []

    # A full bucket refuses more, and a failed multipart upload leaves nothing behind.
    space.set_quota(token, "files", 1024 * 1024, None)
    with pytest.raises(DockerError):
        asyncio.run(
            files.upload(
                *creds, "toolarge.bin", chunked(secrets.token_bytes(12 * 1024 * 1024), 1_000_000)
            )
        )
    assert files.list(*creds, "", None, 100)["files"] == []
