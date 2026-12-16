"""Agentrick desktop and worker."""

from importlib.resources import files

__version__ = files(__name__).joinpath("VERSION").read_text(encoding="ascii").strip()
