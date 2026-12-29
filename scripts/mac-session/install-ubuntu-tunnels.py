"""Install independent, loopback-only Ubuntu forwards for the current Mac user."""
import os
import plistlib
import subprocess
from pathlib import Path

domain = f"gui/{os.getuid()}"
# LaunchAgents cannot rely on Desktop folder access.
runtime = Path.home() / "Library/Application Support/mcagent"
runtime.mkdir(parents=True, exist_ok=True, mode=0o700)
script = runtime / "ubuntu-ssh.py"
script.with_suffix(".tmp").write_bytes(Path(__file__).with_name(script.name).read_bytes())
script.with_suffix(".tmp").replace(script)
logs = Path.home() / "Library/Logs/mcagent"
logs.mkdir(parents=True, exist_ok=True)
for mode, suffix in (("monitor", ""), ("worker", ".worker")):
    label = "local.mcagent.tunnel" + suffix
    path = Path.home() / "Library/LaunchAgents" / (label + ".plist")
    data = plistlib.dumps(dict(Label=label, RunAtLoad=True, KeepAlive=True,
        ProgramArguments=["/usr/bin/python3", str(script), mode],
        StandardErrorPath=str(logs / ("tunnel" + suffix + ".err")), ThrottleInterval=5))
    if path.exists() and not path.with_suffix(".plist.before-split").exists():
        path.with_suffix(".plist.before-split").write_bytes(path.read_bytes())
    path.with_suffix(".tmp").write_bytes(data)
    path.with_suffix(".tmp").replace(path)
    if subprocess.run(["launchctl", "print", domain + "/" + label], capture_output=True).returncode == 0:
        subprocess.run(["launchctl", "bootout", domain + "/" + label], check=True)
    subprocess.run(["launchctl", "bootstrap", domain, str(path)], check=True)
