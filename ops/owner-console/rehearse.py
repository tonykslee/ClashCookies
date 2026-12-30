#!/usr/bin/env python3
"""REHEARSAL ONLY (never in the package): run the packaged setup.py against rehearse.sh's stand-in host.

Usage: rehearse.py <unpacked package> <work folder> <setup.py arguments...>
Every override lives here, so setup.py itself has no test switch. REHEARSE_FAULT breaks one stage.
"""
import importlib.util
import json
import os
import signal
import socket
import ssl
import sys
from pathlib import Path

package, work, arguments = Path(sys.argv[1]), Path(sys.argv[2]), sys.argv[3:]
if not (work / "REHEARSAL").is_file():
    sys.exit("refusing: not a rehearsal work folder")
spec = importlib.util.spec_from_file_location("setup_under_test", package / "setup.py")
setup = importlib.util.module_from_spec(spec)
spec.loader.exec_module(setup)

setup.SETTINGS = work / "etc/owner-console.env"
setup.HOME = work / "opt"
setup.BACKUPS = work / "backups"
setup.LOCK = work / "lock"
setup.PUBLIC_WAIT = 25
setup.lookup = lambda name, family: ["192.0.2.10"] if family == socket.AF_INET else []


class Connection(setup.http.client.HTTPSConnection):
    """https://<name> answered by the stand-in web server, trusting its internal test authority."""

    def connect(self):
        ip = setup.run("docker", "inspect", "-f",
                       "{{(index .NetworkSettings.Networks \"clashcookies-prod_default\").IPAddress}}",
                       "dusk-ingress-caddy").strip()
        raw = socket.create_connection((ip, 443), self.timeout)
        context = ssl.create_default_context(cafile=str(work / "root.crt"))
        self.sock = context.wrap_socket(raw, server_hostname=self.host)


setup.open_connection = lambda host: Connection(host, timeout=5)

real_run = setup.run


def recorded_run(*args, **kwargs):
    with open(work / "commands.log", "a") as log:  # every process argument, for the secret scan
        log.write(json.dumps(args) + "\n")
    return real_run(*args, **kwargs)


setup.run = recorded_run

fault = os.environ.get("REHEARSE_FAULT", "")
if fault.endswith("+killed"):  # as if the process died: nothing is undone
    fault = fault[: -len("+killed")]
    setup.unwind = lambda undo: None
if fault == "database":  # a real psql error after the role script has run
    setup.password_sql = lambda password: "SELECT no_such_function();"
elif fault == "console":
    real_arguments = setup.run_arguments
    setup.run_arguments = lambda *a: real_arguments(*a)[:-1] + ["/app/dist/Missing.js"]
elif fault == "validation":  # Caddy itself rejects the candidate
    real_with_block = setup.with_block
    setup.with_block = lambda text, block: real_with_block(
        text, block and block.replace("max_size 32KB", "no_such_directive"))
elif fault == "restart":  # the config is written, then the restart fails once
    real_write = setup.write_config
    failed = []

    def write_config(caddy, config):
        if failed:
            return real_write(caddy, config)
        failed.append(True)
        setup.host_path(caddy, setup.CADDYFILE).write_text(config)
        raise setup.Stop("rehearsal: restart failed")

    setup.write_config = write_config
elif fault in ("public", "ctrl-c", "hangup"):
    real_problems = setup.public_problems

    def public_problems(page, before):
        problems = real_problems(page, before)
        if fault == "public":
            return problems + ["rehearsal: forced public failure"]
        if problems:
            return problems
        os.kill(os.getpid(), signal.SIGINT if fault == "ctrl-c" else signal.SIGHUP)
        return ["signal was not delivered"]

    setup.public_problems = public_problems

sys.exit(setup.main(arguments))
