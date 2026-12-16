"""Windows Credential Manager storage for an optional remote worker token."""

import os


def credential(target, value=None):
    if os.name != "nt":
        return None
    import ctypes
    from ctypes import wintypes

    class Credential(ctypes.Structure):
        _fields_ = [
            ("flags", wintypes.DWORD), ("type", wintypes.DWORD), ("target", wintypes.LPWSTR),
            ("comment", wintypes.LPWSTR), ("last_written", wintypes.FILETIME),
            ("size", wintypes.DWORD), ("blob", ctypes.POINTER(ctypes.c_ubyte)),
            ("persist", wintypes.DWORD), ("attribute_count", wintypes.DWORD),
            ("attributes", ctypes.c_void_p), ("alias", wintypes.LPWSTR), ("user", wintypes.LPWSTR),
        ]

    vault = ctypes.WinDLL("advapi32", use_last_error=True)
    vault.CredReadW.argtypes = (wintypes.LPCWSTR, wintypes.DWORD, wintypes.DWORD,
                                ctypes.POINTER(ctypes.POINTER(Credential)))
    vault.CredWriteW.argtypes = (ctypes.POINTER(Credential), wintypes.DWORD)
    vault.CredFree.argtypes = (ctypes.c_void_p,)
    name = f"Agentrick/Worker/{target}"
    if value is None:
        saved = ctypes.POINTER(Credential)()
        if not vault.CredReadW(name, 1, 0, ctypes.byref(saved)):
            if ctypes.get_last_error() == 1168:
                return None
            raise ctypes.WinError(ctypes.get_last_error())
        try:
            return ctypes.string_at(saved.contents.blob, saved.contents.size).decode("utf-8")
        finally:
            vault.CredFree(saved)
    blob = value.encode("utf-8")
    backing = (ctypes.c_ubyte * len(blob)).from_buffer_copy(blob)
    item = Credential(type=1, target=name, size=len(blob), blob=backing, persist=2, user="Agentrick")
    if not vault.CredWriteW(ctypes.byref(item), 0):
        raise ctypes.WinError(ctypes.get_last_error())
    return None
