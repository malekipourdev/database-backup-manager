"""Files inside the managed S3 space: list, folders, upload, download, delete, share links.

The panel sends an access key with every call (the agent keeps none), made for the panel's
own use. The endpoint is fixed here, never taken from the panel.
"""

import contextlib
import re
from collections.abc import Iterator

import boto3
from botocore.config import Config
from botocore.exceptions import BotoCoreError, ClientError
from fastapi.concurrency import run_in_threadpool

from mbp.agent.docker import DockerError

REGION = "garage"
PART_SIZE = 8 * 1024 * 1024
MAX_KEYS = 200
DELETE_BATCH = 1000
MAX_EXPIRES = 7 * 24 * 3600
KEY_ID_RE = re.compile(r"GK[0-9a-f]{24}")
SECRET_RE = re.compile(r"[0-9a-f]{64}")


def _error(exc: Exception) -> DockerError:
    """An S3 refusal as an agent error; the messages hold no secrets."""
    if isinstance(exc, ClientError):
        error = exc.response.get("Error", {})
        code = str(error.get("Code", ""))
        status = exc.response.get("ResponseMetadata", {}).get("HTTPStatusCode")
        if code in ("NoSuchKey", "NoSuchBucket", "404") or status == 404:
            return DockerError("s3_object_not_found", 404)
        if code in ("AccessDenied", "InvalidAccessKeyId", "SignatureDoesNotMatch") or status == 403:
            return DockerError("s3_object_denied", 403)
        if code == "EntityTooLarge" or code == "QuotaExceeded" or "quota" in str(exc).lower():
            return DockerError("s3_quota_exceeded", 409)
        return DockerError("s3_object_error", 502, f"{code}: {error.get('Message', '')}"[:300])
    return DockerError("s3_unreachable", 502)


class S3Objects:
    def __init__(self, endpoint: str) -> None:
        self.endpoint = endpoint

    def _client(self, key_id: str, secret: str, endpoint: str | None = None):
        if not KEY_ID_RE.fullmatch(key_id) or not SECRET_RE.fullmatch(secret):
            raise DockerError("invalid_s3_secret", 422)
        return boto3.client(
            "s3",
            endpoint_url=endpoint or self.endpoint,
            aws_access_key_id=key_id,
            aws_secret_access_key=secret,
            region_name=REGION,
            config=Config(
                s3={"addressing_style": "path"},
                retries={"max_attempts": 2, "mode": "standard"},
                connect_timeout=10,
                read_timeout=120,
                request_checksum_calculation="when_required",
                response_checksum_validation="when_required",
            ),
        )

    def list(
        self, key_id: str, secret: str, bucket: str, prefix: str, token: str | None, limit: int
    ) -> dict:
        client = self._client(key_id, secret)
        args = {
            "Bucket": bucket,
            "Prefix": prefix,
            "Delimiter": "/",
            "MaxKeys": min(limit, MAX_KEYS),
        }
        if token:
            args["ContinuationToken"] = token
        try:
            page = client.list_objects_v2(**args)
        except (ClientError, BotoCoreError) as exc:
            raise _error(exc) from exc
        files = [
            {
                "key": item["Key"],
                "size": item["Size"],
                "modified": item["LastModified"].isoformat(),
            }
            for item in page.get("Contents", [])
            # The marker object that stands for the folder itself.
            if item["Key"] != prefix
        ]
        return {
            "folders": [p["Prefix"] for p in page.get("CommonPrefixes", [])],
            "files": files,
            "next_token": page.get("NextContinuationToken") if page.get("IsTruncated") else None,
        }

    def make_folder(self, key_id: str, secret: str, bucket: str, key: str) -> None:
        try:
            self._client(key_id, secret).put_object(Bucket=bucket, Key=key, Body=b"")
        except (ClientError, BotoCoreError) as exc:
            raise _error(exc) from exc

    def head(self, key_id: str, secret: str, bucket: str, key: str) -> dict:
        try:
            head = self._client(key_id, secret).head_object(Bucket=bucket, Key=key)
        except (ClientError, BotoCoreError) as exc:
            raise _error(exc) from exc
        return {
            "size": head["ContentLength"],
            "type": head.get("ContentType", "application/octet-stream"),
            "modified": head["LastModified"].isoformat(),
            "etag": str(head.get("ETag", "")).strip('"'),
        }

    def delete(self, key_id: str, secret: str, bucket: str, key: str) -> None:
        try:
            self._client(key_id, secret).delete_object(Bucket=bucket, Key=key)
        except (ClientError, BotoCoreError) as exc:
            raise _error(exc) from exc

    def delete_prefix(self, key_id: str, secret: str, bucket: str, prefix: str) -> int:
        """Everything under a folder; returns how many objects went."""
        client = self._client(key_id, secret)
        deleted = 0
        try:
            paginator = client.get_paginator("list_objects_v2")
            for page in paginator.paginate(Bucket=bucket, Prefix=prefix):
                keys = [{"Key": item["Key"]} for item in page.get("Contents", [])]
                for start in range(0, len(keys), DELETE_BATCH):
                    batch = keys[start : start + DELETE_BATCH]
                    result = client.delete_objects(
                        Bucket=bucket, Delete={"Objects": batch, "Quiet": True}
                    )
                    if result.get("Errors"):
                        raise DockerError("s3_object_error", 502, "delete failed")
                    deleted += len(batch)
        except (ClientError, BotoCoreError) as exc:
            raise _error(exc) from exc
        return deleted

    def open_download(
        self, key_id: str, secret: str, bucket: str, key: str
    ) -> tuple[dict, Iterator[bytes]]:
        """The object's headers and a stream of its bytes."""
        try:
            got = self._client(key_id, secret).get_object(Bucket=bucket, Key=key)
        except (ClientError, BotoCoreError) as exc:
            raise _error(exc) from exc
        body = got["Body"]
        info = {
            "size": got["ContentLength"],
            "type": got.get("ContentType", "application/octet-stream"),
        }

        def chunks() -> Iterator[bytes]:
            try:
                yield from body.iter_chunks(1024 * 1024)
            finally:
                body.close()

        return info, chunks()

    async def upload(self, key_id: str, secret: str, bucket: str, key: str, stream) -> int:
        """Stores the request body; big bodies go up as a multipart upload, part by part."""
        client = self._client(key_id, secret)
        total = 0
        buffer = bytearray()
        upload_id: str | None = None
        parts: list[dict] = []

        async def send_part() -> None:
            nonlocal upload_id
            if upload_id is None:
                upload_id = (
                    await run_in_threadpool(client.create_multipart_upload, Bucket=bucket, Key=key)
                )["UploadId"]
            number = len(parts) + 1
            body = bytes(buffer)
            result = await run_in_threadpool(
                client.upload_part,
                Bucket=bucket,
                Key=key,
                UploadId=upload_id,
                PartNumber=number,
                Body=body,
            )
            parts.append({"ETag": result["ETag"], "PartNumber": number})
            buffer.clear()

        async def abort() -> None:
            if upload_id is not None:
                with contextlib.suppress(ClientError, BotoCoreError):
                    await run_in_threadpool(
                        client.abort_multipart_upload, Bucket=bucket, Key=key, UploadId=upload_id
                    )

        try:
            async for chunk in stream:
                total += len(chunk)
                buffer.extend(chunk)
                while len(buffer) >= PART_SIZE:
                    rest = bytes(buffer[PART_SIZE:])
                    del buffer[PART_SIZE:]
                    await send_part()
                    buffer.extend(rest)
            if upload_id is None:
                await run_in_threadpool(
                    client.put_object, Bucket=bucket, Key=key, Body=bytes(buffer)
                )
            else:
                if buffer:
                    await send_part()
                await run_in_threadpool(
                    client.complete_multipart_upload,
                    Bucket=bucket,
                    Key=key,
                    UploadId=upload_id,
                    MultipartUpload={"Parts": parts},
                )
        except (ClientError, BotoCoreError) as exc:
            await abort()
            raise _error(exc) from exc
        except BaseException:
            # The browser went away halfway: do not leave the parts behind.
            await abort()
            raise
        return total

    def presign(
        self, key_id: str, secret: str, endpoint: str, bucket: str, key: str, expires: int
    ) -> str:
        """A link anybody can download the object with, until it expires (signed for `endpoint`)."""
        client = self._client(key_id, secret, endpoint)
        return client.generate_presigned_url(
            "get_object",
            Params={"Bucket": bucket, "Key": key},
            ExpiresIn=min(max(expires, 60), MAX_EXPIRES),
        )
