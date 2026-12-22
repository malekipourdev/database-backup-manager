from datetime import datetime
from typing import Literal

from fastapi import APIRouter, Depends, Path, Query, Request
from pydantic import BaseModel, Field
from sqlalchemy.orm import Session

from mbp.api.containers import get_server
from mbp.api.schemas import WebJob, WebKind
from mbp.apiaccess.keys import Actor, current_actor
from mbp.db import get_db
from mbp.models import Server
from mbp.s3space.service import S3Service

router = APIRouter(tags=["s3"])

SpaceState = Literal["none", "installing", "running", "stopped", "unhealthy", "failed", "removed"]


class S3SpaceOut(BaseModel):
    """The server's S3 space. Credentials are never returned, only whether they exist."""

    installed: bool
    state: SpaceState
    version: str | None
    installed_at: datetime | None
    last_error: str | None
    last_seen_at: datetime | None
    has_credentials: bool
    data_exists: bool
    uptime_seconds: int | None
    # Why the live state could not be read (the values above are then the last known ones).
    agent_error: str | None
    read_only: bool
    server_name: str
    is_local: bool
    # Where a project on this server reaches the space, and its region (path-style requests).
    endpoint: str
    region: str
    # The domain the host's web server serves the space on, and whether it has a valid
    # certificate (None: no domain, or the web server could not be asked).
    domain: str | None
    domain_https: bool | None
    web_kind: str | None
    # Published on the host's loopback interface, as a web server needs (None: unknown).
    loopback: bool | None


class S3LogLine(BaseModel):
    stream: str
    time: str | None
    text: str


class S3Logs(BaseModel):
    lines: list[S3LogLine]
    truncated: bool


class S3DomainIn(BaseModel):
    domain: str = Field(min_length=3, max_length=253)
    kind: WebKind


class S3CertificateIn(BaseModel):
    # Let's Encrypt's notices go here; empty: the web servers' setting, or none.
    email: str | None = Field(default=None, max_length=254)


class S3DeleteData(BaseModel):
    # The server's name, typed by the admin.
    confirm: str = Field(max_length=120)


BucketName = Path(min_length=3, max_length=63)
Size = Field(default=None, ge=0, le=2**50, description="Bytes; empty: no limit")
Count = Field(default=None, ge=0, le=2**40, description="Objects; empty: no limit")


class S3KeyAccess(BaseModel):
    id: str
    name: str
    read: bool
    write: bool
    owner: bool


class S3Bucket(BaseModel):
    id: str
    name: str
    created: datetime | None
    objects: int
    bytes: int
    max_size: int | None
    max_objects: int | None
    keys: list[S3KeyAccess]


class S3Buckets(BaseModel):
    buckets: list[S3Bucket]


class S3BucketIn(BaseModel):
    name: str = Field(min_length=3, max_length=63)
    max_size: int | None = Size
    max_objects: int | None = Count


class S3QuotaIn(BaseModel):
    max_size: int | None = Size
    max_objects: int | None = Count


class S3BucketAccess(BaseModel):
    name: str
    read: bool
    write: bool
    owner: bool


class S3Key(BaseModel):
    id: str
    name: str
    created: datetime | None
    buckets: list[S3BucketAccess]


class S3Keys(BaseModel):
    keys: list[S3Key]


class S3KeyIn(BaseModel):
    name: str = Field(min_length=1, max_length=64)


class S3KeyCreated(S3Key):
    """Returned once, when the key is made: the panel does not keep the secret."""

    secret_key: str


class S3GrantIn(BaseModel):
    bucket: str = Field(min_length=3, max_length=63)
    key_id: str = Field(min_length=1, max_length=40)
    read: bool = False
    write: bool = False
    owner: bool = False


def service(
    request: Request, db: Session = Depends(get_db), server: Server = Depends(get_server)
) -> S3Service:
    return S3Service(db, request.app.state.agents.for_server(server), server)


@router.get("/s3", response_model=S3SpaceOut)
def get_space(svc: S3Service = Depends(service)) -> dict:
    return svc.view()


@router.get("/s3/logs", response_model=S3Logs)
def space_logs(
    tail: int = Query(default=200, ge=1, le=2000), svc: S3Service = Depends(service)
) -> dict:
    return svc.logs(tail)


@router.post("/s3/install", response_model=S3SpaceOut)
def install(who: Actor = Depends(current_actor), svc: S3Service = Depends(service)) -> dict:
    return svc.install(actor=who.name, source=who.source)


@router.post("/s3/delete-data", response_model=S3SpaceOut)
def delete_data(
    body: S3DeleteData, who: Actor = Depends(current_actor), svc: S3Service = Depends(service)
) -> dict:
    return svc.delete_data(body.confirm, actor=who.name, source=who.source)


@router.put("/s3/domain", response_model=S3SpaceOut)
def set_domain(
    body: S3DomainIn, who: Actor = Depends(current_actor), svc: S3Service = Depends(service)
) -> dict:
    """Serve the space on a domain through the server's nginx or Apache (HTTP first)."""
    return svc.set_domain(body.domain, body.kind, actor=who.name, source=who.source)


@router.post("/s3/domain/certificate", response_model=WebJob, status_code=202)
def issue_certificate(
    body: S3CertificateIn,
    who: Actor = Depends(current_actor),
    svc: S3Service = Depends(service),
) -> dict:
    """Get the domain's Let's Encrypt certificate; follow the job at /webservers/-/jobs/{id}."""
    return svc.issue_certificate(body.email, actor=who.name, source=who.source)


@router.delete("/s3/domain", response_model=S3SpaceOut)
def remove_domain(who: Actor = Depends(current_actor), svc: S3Service = Depends(service)) -> dict:
    return svc.remove_domain(actor=who.name, source=who.source)


@router.get("/s3/buckets", response_model=S3Buckets)
def list_buckets(svc: S3Service = Depends(service)) -> dict:
    return {"buckets": svc.buckets()}


@router.post("/s3/buckets", response_model=S3Bucket, status_code=201)
def create_bucket(
    body: S3BucketIn, who: Actor = Depends(current_actor), svc: S3Service = Depends(service)
) -> dict:
    return svc.create_bucket(
        body.name, body.max_size, body.max_objects, actor=who.name, source=who.source
    )


@router.put("/s3/buckets/{name}/quota", response_model=S3Bucket)
def set_quota(
    body: S3QuotaIn,
    name: str = BucketName,
    who: Actor = Depends(current_actor),
    svc: S3Service = Depends(service),
) -> dict:
    return svc.set_quota(name, body.max_size, body.max_objects, actor=who.name, source=who.source)


@router.delete("/s3/buckets/{name}", status_code=204)
def delete_bucket(
    name: str = BucketName,
    confirm: str = Query(default="", max_length=63),
    who: Actor = Depends(current_actor),
    svc: S3Service = Depends(service),
) -> None:
    """Only an empty bucket can be deleted; `confirm` must repeat its name."""
    svc.delete_bucket(name, confirm, actor=who.name, source=who.source)


@router.get("/s3/keys", response_model=S3Keys)
def list_keys(svc: S3Service = Depends(service)) -> dict:
    return {"keys": svc.keys()}


@router.post("/s3/keys", response_model=S3KeyCreated, status_code=201)
def create_key(
    body: S3KeyIn, who: Actor = Depends(current_actor), svc: S3Service = Depends(service)
) -> dict:
    return svc.create_key(body.name, actor=who.name, source=who.source)


@router.delete("/s3/keys/{key_id}", status_code=204)
def delete_key(
    key_id: str = Path(min_length=1, max_length=40),
    who: Actor = Depends(current_actor),
    svc: S3Service = Depends(service),
) -> None:
    svc.delete_key(key_id, actor=who.name, source=who.source)


@router.put("/s3/grants", response_model=S3Bucket)
def set_grant(
    body: S3GrantIn, who: Actor = Depends(current_actor), svc: S3Service = Depends(service)
) -> dict:
    """Set a key's rights on a bucket exactly (all three false: no access)."""
    return svc.set_grant(
        body.bucket,
        body.key_id,
        body.read,
        body.write,
        body.owner,
        actor=who.name,
        source=who.source,
    )


@router.post("/s3/{action}", response_model=S3SpaceOut)
def space_action(
    action: Literal["start", "stop", "remove"],
    who: Actor = Depends(current_actor),
    svc: S3Service = Depends(service),
) -> dict:
    return svc.act(action, actor=who.name, source=who.source)
