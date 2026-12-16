import difflib
import os
import re
import stat
import tempfile
from contextlib import ExitStack, contextmanager
from pathlib import Path, PureWindowsPath

MAX_FILE = 256 * 1024
_SECRET_NAME = re.compile(
    r"^(?:\.env(?:\..*)?|\.git|\.ssh|\.aws|\.codex|\.claude|\.gemini|"
    r"credentials(?:\..*)?|secrets?(?:\..*)?|id_(?:rsa|ed25519)(?:\..*)?)$"
    r"|\.(?:pem|key|pfx|p12|kdbx)$", re.I
)
_SECRET_VALUE = re.compile(
    r"(?im)-----BEGIN [^\n]*PRIVATE KEY-----[\s\S]*?(?:-----END [^\n]*PRIVATE KEY-----|\Z)"
    r"|\b(?:sk-(?:proj-|ant-)?[\w-]{10,}|gh[pousr]_[\w]{10,}|github_pat_[\w]+|"
    r"AKIA[A-Z0-9]{16}|AIza[\w-]{20,})\b"
    r"|(?<=\bBearer )[\w.+/=-]{8,}"
    r"|\b(?:[\w-]*api[_-]?key|[\w-]*token|password|[\w-]*secret|authorization)"
    r"""["']?\s*[:=]\s*["']?[^\s,"'}]{3,}"""
)


def redact(text):
    return _SECRET_VALUE.sub("[REDACTED]", text)


def clean_text(text):
    if not isinstance(text, str) or len(text) > MAX_FILE:
        raise ValueError("Expected text of at most 256 KiB")
    if len(text.encode("utf-8")) > MAX_FILE or "\0" in text:
        raise ValueError("Only UTF-8 text files up to 256 KiB are supported")
    if redact(text) != text:
        raise ValueError("Content matches a credential pattern")
    return text


def parts(path):
    if not isinstance(path, str) or not path or len(path) > 512 or "\\" in path:
        raise ValueError("Use a portable relative path with / separators")
    names = path.split("/")
    for name in names:
        if (name in ("", ".", "..") or name.endswith((".", " "))
                or re.search(r'[\x00-\x1f<>:"|?*]', name)
                or PureWindowsPath(name).is_reserved() or _SECRET_NAME.search(name)):
            raise ValueError("Path contains an unsafe or protected component")
    return names


def safe_stat(info, directory):
    expected = stat.S_ISDIR if directory else stat.S_ISREG
    if (not expected(info.st_mode) or getattr(info, "st_file_attributes", 0) & 0x400
            or (not directory and info.st_nlink != 1)):
        raise ValueError("Links, reparse points and special files are not permitted")
    return info


def approve(path):
    root = Path(path)
    if not root.is_absolute() or ".." in root.parts:
        raise ValueError("Choose an existing absolute folder")
    for current in [*reversed(root.parents), root]:
        safe_stat(current.lstat(), True)
    root = root.resolve(strict=True)
    if root.parent == root:
        raise ValueError("Approve a project folder instead of an entire drive")
    return root


@contextmanager
def windows_directory(path):
    import ctypes
    from ctypes import wintypes

    kernel = ctypes.WinDLL("kernel32", use_last_error=True)
    open_file = kernel.CreateFileW
    open_file.argtypes = (wintypes.LPCWSTR, wintypes.DWORD, wintypes.DWORD,
                          wintypes.LPVOID, wintypes.DWORD, wintypes.DWORD, wintypes.HANDLE)
    open_file.restype = wintypes.HANDLE
    kernel.CloseHandle.argtypes = (wintypes.HANDLE,)
    handle = open_file(str(path), 0, 3, None, 3, 0x02200000, None)
    if handle == ctypes.c_void_p(-1).value:
        raise ctypes.WinError(ctypes.get_last_error())
    try:
        safe_stat(path.lstat(), True)
        yield
    finally:
        kernel.CloseHandle(handle)


@contextmanager
def parent_folder(root, relative):
    *directories, name = parts(relative)
    root = Path(root)
    with ExitStack() as stack:
        if os.name == "nt":
            for current in [*reversed(root.parents), root]:
                stack.enter_context(windows_directory(current))
            for component in directories:
                root /= component
                stack.enter_context(windows_directory(root))
            yield str(root / name), None
        else:
            flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
            folder = os.open(root.anchor, flags)
            stack.callback(os.close, folder)
            for component in [*root.parts[1:], *directories]:
                folder = os.open(component, flags, dir_fd=folder)
                stack.callback(os.close, folder)
            yield name, folder


def read_file(resource, path, missing=False):
    try:
        with parent_folder(resource["root"], path) as (name, folder):
            if os.name == "nt":
                fd = windows_read(name)
            else:
                fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=folder)
            with os.fdopen(fd, "rb") as file:
                safe_stat(os.fstat(file.fileno()), False)
                data = file.read(MAX_FILE + 1)
                if len(data) > MAX_FILE:
                    raise ValueError("File exceeds the 256 KiB limit")
                return clean_text(data.decode("utf-8"))
    except FileNotFoundError:
        if missing:
            return None
        raise


def windows_read(name):
    import ctypes
    import msvcrt
    from ctypes import wintypes

    kernel = ctypes.WinDLL("kernel32", use_last_error=True)
    open_file = kernel.CreateFileW
    open_file.argtypes = (wintypes.LPCWSTR, wintypes.DWORD, wintypes.DWORD,
                          wintypes.LPVOID, wintypes.DWORD, wintypes.DWORD, wintypes.HANDLE)
    open_file.restype = wintypes.HANDLE
    kernel.CloseHandle.argtypes = (wintypes.HANDLE,)
    handle = open_file(name, 0x80000000, 1, None, 3, 0x00200000, None)
    if handle == ctypes.c_void_p(-1).value:
        raise ctypes.WinError(ctypes.get_last_error())
    try:
        safe_stat(Path(name).lstat(), False)
        return msvcrt.open_osfhandle(handle, os.O_RDONLY | os.O_BINARY)
    except BaseException:
        kernel.CloseHandle(handle)
        raise


def write_file(resource, path, text, attempt_id):
    if not resource["write"]:
        raise ValueError("Folder approval is read-only")
    data = clean_text(text).encode("utf-8")
    with parent_folder(resource["root"], path) as (name, folder):
        try:
            previous = safe_stat(os.stat(name, dir_fd=folder, follow_symlinks=False), False)
        except FileNotFoundError:
            previous = None
        if folder is None:
            fd, temporary = tempfile.mkstemp(prefix=".agentrick-", dir=Path(name).parent)
        else:
            temporary = f".agentrick-{attempt_id}"
            fd = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600, dir_fd=folder)
        try:
            with os.fdopen(fd, "wb") as file:
                if previous is not None and folder is not None:
                    os.fchmod(file.fileno(), stat.S_IMODE(previous.st_mode) & 0o777)
                file.write(data)
                file.flush()
                os.fsync(file.fileno())
            os.replace(temporary, name, src_dir_fd=folder, dst_dir_fd=folder)
            if folder is not None:
                os.fsync(folder)
        finally:
            try:
                os.unlink(temporary, dir_fd=folder)
            except FileNotFoundError:
                pass


def change(path, before, after):
    return {
        "path": path, "change": "created" if before is None else "modified",
        "diff": "\n".join(difflib.unified_diff(
            (before or "").splitlines(), after.splitlines(),
            "/dev/null" if before is None else f"a/{path}", f"b/{path}", lineterm=""
        )),
    }
