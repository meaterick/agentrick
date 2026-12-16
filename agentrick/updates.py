"""Fetch a verified desktop package from this project's GitHub Releases."""

import hashlib
import json
import re
import shutil
import subprocess
import sys
import tempfile
import zlib
from dataclasses import dataclass
from importlib.resources import files
from pathlib import Path
from urllib.error import HTTPError, URLError
from urllib.parse import urlsplit
from urllib.request import HTTPRedirectHandler, Request, build_opener
from zipfile import BadZipFile, ZipFile, is_zipfile

from . import __version__

REPO = "https://github.com/meaterick/agentrick"
RELEASES = REPO + "/releases"
LATEST = "https://api.github.com/repos/meaterick/agentrick/releases/latest"
ASSET = "Agentrick.pyzw"
MAX_PACKAGE = 8 * 1024 * 1024
MAX_METADATA = 512 * 1024
VERSION = re.compile(r"(0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8})")
DOWNLOAD_HOSTS = {"github.com", "release-assets.githubusercontent.com", "objects.githubusercontent.com"}


@dataclass(frozen=True)
class Release:
    version: str
    size: int
    sha256: str

    @property
    def page(self):
        return f"{RELEASES}/tag/v{self.version}"

    @property
    def download_url(self):
        return f"{RELEASES}/download/v{self.version}/{ASSET}"


def version_parts(text):
    match = VERSION.fullmatch(text) if isinstance(text, str) else None
    if not match:
        raise ValueError("Expected a stable version in major.minor.patch format")
    return tuple(map(int, match.groups()))


def release_from_metadata(payload, installed=__version__):
    if not isinstance(payload, dict) or payload.get("draft") is not False or payload.get("prerelease") is not False:
        raise ValueError("The release is not a published stable version")
    tag = payload.get("tag_name")
    if not isinstance(tag, str) or not tag.startswith("v"):
        raise ValueError("The release has an invalid version tag")
    version = tag[1:]
    if version_parts(version) <= version_parts(installed):
        return None
    assets = payload.get("assets")
    if not isinstance(assets, list):
        raise ValueError("The release is missing its asset list")
    candidates = [asset for asset in assets if isinstance(asset, dict) and asset.get("name") == ASSET]
    if len(candidates) != 1:
        raise ValueError("The release needs exactly one Agentrick.pyzw package")
    asset = candidates[0]
    size, digest = asset.get("size"), asset.get("digest")
    if (asset.get("state") != "uploaded" or type(size) is not int or not 0 < size <= MAX_PACKAGE
            or not isinstance(digest, str) or not re.fullmatch(r"sha256:[0-9a-f]{64}", digest)):
        raise ValueError("The published package is missing a valid size or SHA-256 digest")
    release = Release(version, size, digest.removeprefix("sha256:"))
    if asset.get("browser_download_url") != release.download_url:
        raise ValueError("The release points to an unexpected package URL")
    return release


class ReleaseRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        origin = urlsplit(req.full_url)
        target = urlsplit(newurl)
        if (origin.hostname not in DOWNLOAD_HOSTS or target.scheme != "https"
                or target.hostname not in DOWNLOAD_HOSTS or target.port not in (None, 443)
                or target.username is not None or target.password is not None):
            raise ValueError("GitHub returned an unexpected redirect")
        return super().redirect_request(req, fp, code, msg, headers, newurl)


def open_release(url, accept):
    request = Request(url, headers={"Accept": accept, "User-Agent": f"Agentrick/{__version__}"})
    return build_opener(ReleaseRedirect()).open(request, timeout=15)


def check_for_update():
    try:
        with open_release(LATEST, "application/vnd.github+json") as response:
            metadata = response.read(MAX_METADATA + 1)
    except HTTPError as error:
        with error:
            if error.code == 404:
                return None
            raise ValueError(f"GitHub update check failed (HTTP {error.code})") from None
    except OSError as error:
        raise ValueError("Could not reach GitHub. Check your internet connection and try again.") from error
    if len(metadata) > MAX_METADATA:
        raise ValueError("GitHub release information exceeded the size limit")
    try:
        payload = json.loads(metadata)
    except (UnicodeError, ValueError) as error:
        raise ValueError("GitHub returned invalid release information") from error
    return release_from_metadata(payload)


def installed_archive():
    location = Path(sys.argv[0]).absolute()
    if location.suffix.lower() in {".pyzw", ".pyz"} and location.is_file() and is_zipfile(location):
        return location.resolve()
    return None


def validate_archive(path, expected):
    try:
        with ZipFile(path) as archive:
            entries = archive.infolist()
            names = {item.filename for item in entries}
            if (len(names) != len(entries) or len(entries) > 500
                    or sum(item.file_size for item in entries) > 16 * MAX_PACKAGE
                    or not {"__main__.py", "agentrick/__main__.py", "agentrick/VERSION"} <= names):
                raise ValueError("The download is not a valid Agentrick package")
            if (archive.getinfo("agentrick/VERSION").file_size > 32
                    or archive.read("agentrick/VERSION").decode("ascii").strip() != expected
                    or archive.testzip() is not None):
                raise ValueError("The downloaded package does not match the release version or is damaged")
    except (BadZipFile, UnicodeError, RuntimeError, NotImplementedError, EOFError, zlib.error) as error:
        raise ValueError("The downloaded Agentrick package is damaged") from error


def download_update(release, target):
    folder = Path(tempfile.mkdtemp(prefix=".agentrick-update-", dir=target.parent))
    package = folder / ASSET
    try:
        received = 0
        digest = hashlib.sha256()
        with open_release(release.download_url, "application/octet-stream") as response, package.open("xb") as file:
            while chunk := response.read(64 * 1024):
                received += len(chunk)
                if received > release.size:
                    raise ValueError("The download exceeded the published package size")
                digest.update(chunk)
                file.write(chunk)
        if received != release.size or digest.hexdigest() != release.sha256:
            raise ValueError("The download does not match GitHub's SHA-256 digest or package size")
        validate_archive(package, release.version)
        return folder
    except BaseException as error:
        shutil.rmtree(folder, ignore_errors=True)
        if isinstance(error, HTTPError):
            with error:
                raise ValueError(f"GitHub package download failed (HTTP {error.code})") from None
        if isinstance(error, URLError):
            raise ValueError("The package download was interrupted. Try again.") from error
        raise


def start_install(target, folder, release, data, slots):
    installer = files("agentrick").joinpath("update_install.py").read_text(encoding="utf-8")
    return subprocess.Popen(
        [sys.executable, "-c", installer, str(target), str(folder), release.sha256, __version__,
         "--data", str(data), "--slots", str(slots)],
        stdin=subprocess.PIPE,
        creationflags=subprocess.CREATE_NO_WINDOW if sys.platform == "win32" else 0,
        start_new_session=sys.platform != "win32",
    )


def confirm_startup(marker):
    archive = installed_archive()
    if (archive and marker.name == "ready" and marker.parent.name.startswith(".agentrick-update-")
            and marker.parent.parent == archive.parent):
        marker.touch(exist_ok=False)
