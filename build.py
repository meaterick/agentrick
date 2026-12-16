"""Build a self-contained application archive using the Python standard library."""
from pathlib import Path
from tempfile import TemporaryDirectory
from shutil import copytree, ignore_patterns
from zipapp import create_archive

ROOT = Path(__file__).resolve().parent
target = ROOT / "dist" / "Agentrick.pyzw"
target.parent.mkdir(exist_ok=True)
with TemporaryDirectory(dir=ROOT) as source:
    copytree(ROOT / "agentrick", Path(source) / "agentrick", ignore=ignore_patterns("__pycache__"))
    create_archive(source, target, main="agentrick.__main__:main", compressed=True)
print(target)
