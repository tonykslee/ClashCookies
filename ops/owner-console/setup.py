#!/usr/bin/env python3
"""Put the Dusk owner console live at https://admin.duskhq.xyz on the production server.

Run from the unpacked package folder (docs/runbooks/owner-console.md):
  sudo python3 setup.py check --owner-id=<your Discord user ID>   changes nothing; says what apply would do
  sudo python3 setup.py apply --owner-id=<your Discord user ID>   installs or updates; undoes itself on failure
  sudo python3 setup.py rollback                                  takes the console off the internet again

The bot, its database server, Grafana, networks, volumes and firewall are never restarted or changed.
The only other container restarted is the Caddy web server, and only when its console block changes.
"""
import base64
import getpass
import hashlib
import hmac
import http.client
import json
import os
import re
import secrets
import shutil
import signal
import socket
import ssl
import subprocess
import sys
import tempfile
import time
from pathlib import Path
from urllib.parse import parse_qs, unquote, urlsplit

SITE = "admin.duskhq.xyz"
ORIGIN = "https://" + SITE
API_HOST = "api.duskhq.xyz"
REDIRECT = ORIGIN + "/auth/discord/callback"
NEIGHBOURS = ["https://duskhq.xyz/", "https://api.duskhq.xyz/docs", "https://logs.duskhq.xyz/",
              "https://weightlab.duskhq.xyz/"]
BOT = "clashcookies-app"
CONSOLE = "dusk-owner-console"
PREVIOUS = CONSOLE + "-previous"
PORT = 8084
ROLE = "dusk_owner_console"
USER = "65534:65534"  # nobody
OWNED = "dusk.owner-console"  # label on containers this script made
HOME = Path("/opt/dusk-owner-console")
SETTINGS = Path("/etc/clashcookies/owner-console.env")
BACKUPS = Path("/var/backups/dusk-owner-console")
LOCK = Path("/run/dusk-owner-console.lock")
PACKAGE = Path(__file__).resolve().parent
FILES = ["setup.py", "database-role.sql", "admin-site.caddy"]
BEGIN_MARK = "# >>> dusk-owner-console"
END_MARK = "# <<< dusk-owner-console"
CADDYFILE = "/etc/caddy/Caddyfile"
SPARE_BYTES = 500_000_000
PUBLIC_WAIT = 150  # seconds, enough for a first certificate
SETTING_NAMES = [
    "DUSK_OWNER_CONSOLE_ENABLED", "DUSK_OWNER_CONSOLE_ORIGIN", "DUSK_OWNER_CONSOLE_SESSION_SECRET",
    "DUSK_OWNER_CONSOLE_DATABASE_URL", "DUSK_OWNER_CONSOLE_HOST", "DUSK_OWNER_CONSOLE_PORT",
    "DUSK_PLATFORM_OWNER_ID", "DISCORD_OAUTH_CLIENT_ID", "DISCORD_OAUTH_CLIENT_SECRET",
]

# Run inside the console container: what a visitor and the restricted database login can do.
PROBE = """
const http = require("http");
const get = (path, host) => new Promise((ok, no) => {
  const r = http.get({ host: "%(console)s", port: %(port)d, path, headers: { host } }, (res) => {
    res.resume(); res.on("end", () => ok(res.statusCode)); });
  r.on("error", no); r.setTimeout(5000, () => r.destroy(new Error("timeout")));
});
(async () => {
  const out = { page: await get("/", "%(site)s"), api: await get("/api/policy", "%(site)s"),
                wrongHost: await get("/", "wrong.invalid") };
  const { PrismaClient } = require("/app/node_modules/@prisma/client");
  const db = new PrismaClient({ datasources: { db: { url: process.env.DUSK_OWNER_CONSOLE_DATABASE_URL } } });
  const read = (table) => db.$queryRawUnsafe(`SELECT 1 FROM public."${table}" LIMIT 1`)
    .then(() => "readable", (e) => String((e.meta && e.meta.code) || "error"));
  out.policy = await read("PlatformPolicyState");
  out.botSetting = await read("BotSetting");
  await db.$disconnect();
  console.log(JSON.stringify(out));
})().catch(() => process.exit(1));
""" % {"console": CONSOLE, "port": PORT, "site": SITE}


class Stop(Exception):
    """A plain reason to stop, safe to show."""


_secrets = set()


def hide(value):
    """Never let this value reach the screen."""
    if value and len(value) >= 6:
        _secrets.add(value)
    return value


def hide_environment(env):
    """Hide the bot's credentials, including the password inside DATABASE_URL."""
    for name, value in env.items():
        if re.search(r"TOKEN|SECRET|PASSWORD|_KEY|DATABASE_URL", name):
            hide(value)
    try:
        hide(urlsplit(env.get("DATABASE_URL", "")).password)
    except ValueError:
        pass


def redact(text):
    for value in sorted(_secrets, key=len, reverse=True):
        text = text.replace(value, "[hidden]")
    return text


def say(message=""):
    try:
        print(redact(message), flush=True)
    except OSError:  # a dropped SSH session must not stop an undo
        pass


def run(*args, stdin=None, timeout=300):
    """Run a command; its output is returned, and shown only (redacted) when it fails."""
    try:
        # A new session keeps Ctrl+C from reaching the command while this script cleans up.
        result = subprocess.run(args, input=stdin, capture_output=True, text=True, timeout=timeout,
                                start_new_session=True)
    except FileNotFoundError:
        raise Stop(f"the program '{args[0]}' is not installed")
    except subprocess.TimeoutExpired:
        raise Stop(f"'{' '.join(args[:3])}' did not finish in {timeout} seconds")
    if result.returncode:
        raise Stop(redact(f"'{' '.join(args[:3])}' failed: {result.stderr.strip()}")[-1500:])
    return result.stdout


def inspect(name):
    """docker inspect of one container, or None when there is no such container."""
    if name not in run("docker", "ps", "-a", "--format", "{{.Names}}").split():
        return None
    return json.loads(run("docker", "container", "inspect", name))[0]


def containers_now(*options):
    """docker inspect of every running container, or with "-a" of every container."""
    ids = run("docker", "ps", "-q", *options).split()
    return json.loads(run("docker", "container", "inspect", *ids)) if ids else []


# ---------------------------------------------------------------- settings

def parse_env(lines):
    return dict(line.split("=", 1) for line in lines or [] if "=" in line)


def parse_database_url(url):
    """User, host, port and database name. The password is never taken."""
    try:
        parts = urlsplit(url)
        port = parts.port or 5432
        name = unquote(parts.path.lstrip("/"))
        schema = parse_qs(parts.query).get("schema", ["public"])
    except ValueError:
        parts = name = None
    if (not parts or parts.scheme not in ("postgresql", "postgres") or not parts.hostname or not parts.username
            or not re.fullmatch(r"[A-Za-z0-9_-]+", name) or schema != ["public"]):
        raise Stop("the bot's DATABASE_URL is missing or not in the expected postgresql://user@host/database form")
    return unquote(parts.username), parts.hostname, port, name


def resolve_owner(bot_env, flag, stored):
    """The one account that may sign in. Disagreements stop without showing any ID."""
    ids = [value.strip() for value in (flag, bot_env.get("DUSK_PLATFORM_OWNER_ID"), stored) if value and value.strip()]
    if not ids:
        raise Stop("add --owner-id=<your Discord user ID>")
    if not all(re.fullmatch(r"[1-9][0-9]{16,19}", value) for value in ids):
        raise Stop("a Discord user ID is 17 to 20 digits (Discord: Developer Mode, then Copy User ID)")
    if len(set(ids)) > 1:
        raise Stop("--owner-id differs from the owner ID already set for the bot or the console; "
                   "check the number you typed")
    return ids[0]


def new_settings(bot_env, owner_id, client_id, client_secret):
    _, host, port, name = parse_database_url(bot_env.get("DATABASE_URL", ""))
    session = secrets.token_urlsafe(48)
    while session == bot_env.get("DUSK_WEB_SESSION_SECRET", "").strip():
        session = secrets.token_urlsafe(48)
    password = secrets.token_urlsafe(36)
    values = [
        "true", ORIGIN, hide(session), f"postgresql://{ROLE}:{hide(password)}@{host}:{port}/{name}",
        "0.0.0.0", str(PORT), owner_id, client_id, hide(client_secret),
    ]
    if any(re.search(r"\s", value) for value in values):
        raise Stop("a setting contains a space or line break; check the Discord client ID and secret")
    return "".join(f"{key}={value}\n" for key, value in zip(SETTING_NAMES, values))


def read_settings(bot_env):
    """The settings kept from an earlier apply, or None. Checked against the bot, never rewritten."""
    if not SETTINGS.exists():
        return None
    values = parse_env(SETTINGS.read_text().splitlines())
    for name in ("DUSK_OWNER_CONSOLE_SESSION_SECRET", "DISCORD_OAUTH_CLIENT_SECRET",
                 "DUSK_OWNER_CONSOLE_DATABASE_URL"):
        hide(values.get(name))
    if set(SETTING_NAMES) - set(values) or "DISCORD_TOKEN" in values:
        raise Stop(f"{SETTINGS} is incomplete or not a console settings file; move it away and run again")
    url = urlsplit(values["DUSK_OWNER_CONSOLE_DATABASE_URL"])
    hide(url.password)
    _, host, port, name = parse_database_url(bot_env.get("DATABASE_URL", ""))
    if (url.username, url.hostname, url.port, url.path.lstrip("/")) != (ROLE, host, port, name) or not url.password:
        raise Stop(f"{SETTINGS} points at a different database than the bot; move it away and run again")
    if values["DUSK_OWNER_CONSOLE_SESSION_SECRET"] == bot_env.get("DUSK_WEB_SESSION_SECRET", "").strip():
        raise Stop(f"{SETTINGS} reuses the bot's web session secret; move it away and run again")
    return values


def before_first_save(bot_env):
    def ids(name):
        found = [v.strip() for v in bot_env.get(name, "").split(",") if re.fullmatch(r"[1-9][0-9]{16,19}", v.strip())]
        return ", ".join(found) or "none"

    lines = ["Before your first save in the console (a saved policy replaces these bot settings):",
             "  add these servers as test servers:",
             f"    DISCORD_TEST_COMMAND_GUILD_IDS: {ids('DISCORD_TEST_COMMAND_GUILD_IDS')}",
             f"    BASE_CONTEST_TEST_GUILD_ID: {ids('BASE_CONTEST_TEST_GUILD_ID')}",
             "  set each personal feature to what it is today:"]
    for name in ("DUSK_PERSONAL_TODO_ENABLED", "DUSK_PERSONAL_POTION_CALC_ENABLED"):
        on = bot_env.get(name, "").strip().lower() in ("1", "true", "yes", "on", "enabled")
        lines.append(f"    {name} is {'on' if on else 'off'}")
    return lines


# ---------------------------------------------------------------- web server config

def our_block(text):
    """Our marked block, or None. Stops if the markers are broken or someone else configured the name."""
    begins = [m.start() for m in re.finditer(rf"^{re.escape(BEGIN_MARK)}", text, re.M)]
    ends = [m.end() for m in re.finditer(rf"^{re.escape(END_MARK)}[^\n]*\n?", text, re.M)]
    if not begins and not ends:
        block, rest = None, text
    elif len(begins) == 1 and len(ends) == 1 and begins[0] < ends[0]:
        block, rest = text[begins[0]:ends[0]], text[:begins[0]] + text[ends[0]:]
    else:
        raise Stop("the console markers in the web server config are damaged; it needs a person to look at it")
    if any(SITE in line.split("#")[0] for line in rest.splitlines()):
        raise Stop(f"the web server config already mentions {SITE} outside this script's block; it was not touched")
    return block


def with_block(text, block):
    """The config with our block added, replaced, or (None) removed; every other byte stays."""
    old = our_block(text)
    if old is not None:
        if block is not None:
            return text.replace(old, block)
        start = text.index(old)
        before = text[:start]
        if before.endswith("\n\n"):
            before = before[:-1]  # the blank line added with the block
        return before + text[start + len(old):]
    if block is None:
        return text
    return text + ("" if text.endswith("\n") else "\n") + "\n" + block


def host_path(info, inside):
    """Translate a path inside a container to the host path of the mount that holds it."""
    best = None
    for mount in info.get("Mounts") or []:
        target = mount["Destination"].rstrip("/")
        if inside == target or inside.startswith(target + "/"):
            if best is None or len(target) > len(best["Destination"].rstrip("/")):
                best = mount
    return best and Path(best["Source"] + inside[len(best["Destination"].rstrip("/")):])


def find_caddy(network):
    found = [info for info in containers_now()
             if network in info["NetworkSettings"]["Networks"] and host_path(info, CADDYFILE)]
    if len(found) != 1:
        raise Stop(f"expected one web server container on {network}, found {len(found)}")
    return found[0]


def caddy_with_block(containers):
    """For rollback: the web server (running or not) whose live file holds our block, or None."""
    found, seen = [], 0
    for info in containers:
        live = host_path(info, CADDYFILE)
        if live and live.is_file():
            seen += 1
            if BEGIN_MARK in live.read_text() or END_MARK in live.read_text():
                found.append(info)
    if not seen:
        raise Stop("no web server container was found, so its config could not be checked")
    if len(found) > 1:
        raise Stop(f"{len(found)} web server containers have the console block; it needs a person to look")
    return found[0] if found else None


def validate(caddy, config):
    """Check a candidate config with the live container's image, mounts and environment, without network."""
    with tempfile.TemporaryDirectory() as tmp:
        candidate, env = Path(tmp) / "Caddyfile", Path(tmp) / "env"
        candidate.write_text(config)
        env.write_text("\n".join(caddy["Config"]["Env"] or []) + "\n")
        os.chmod(tmp, 0o755)
        os.chmod(candidate, 0o644)
        os.chmod(env, 0o600)
        try:
            run("docker", "run", "--rm", "--pull=never", "--network", "none", "--volumes-from", caddy["Id"] + ":ro",
                "--env-file", str(env), "-v", f"{candidate}:/tmp/Caddyfile.candidate:ro", "--entrypoint", "caddy",
                caddy["Image"], "validate", "--config", "/tmp/Caddyfile.candidate", "--adapter", "caddyfile")
        except Stop as error:
            raise Stop(f"the web server rejects the new config, so it was not used. {error}")


def write_config(caddy, config):
    """Write in place (the file is mounted on its own, so its inode must stay) and restart the web server."""
    host_path(caddy, CADDYFILE).write_text(config)
    run("docker", "restart", caddy["Id"])


# ---------------------------------------------------------------- runtime copy

def inspect_runtime(root):
    """Check a released runtime and return (content id, size in bytes)."""
    root = Path(root)
    for needed in ("dist/OwnerConsole.js", "dist/owner-console/index.html"):
        if not (root / needed).is_file():
            raise Stop(f"the bot's current release does not contain {needed}; release a build with the console first")
    digest, size = hashlib.sha256(), 0
    for folder, dirs, files in os.walk(root):
        dirs.sort()
        relative = Path(folder).relative_to(root)
        for name in sorted(files + [d for d in dirs if os.path.islink(os.path.join(folder, d))]):
            path, short = Path(folder) / name, (relative / name).as_posix()
            if name == ".env" or (name.startswith(".env.") and "node_modules" not in relative.parts):
                raise Stop(f"the release holds an environment file ({short}); it was not copied")
            if path.is_symlink():
                kind, content = "link", os.readlink(path)
            elif path.is_file():
                one = hashlib.sha256()
                with path.open("rb") as handle:
                    for chunk in iter(lambda: handle.read(1 << 20), b""):
                        one.update(chunk)
                        size += len(chunk)
                kind, content = "file", one.hexdigest()
            else:
                raise Stop(f"the release holds something that is not a file ({short})")
            digest.update(f"{kind}\0{short}\0{content}\n".encode("utf-8", "surrogateescape"))
    return digest.hexdigest()[:16], size


def copy_runtime(source, target, release_id):
    partial = target.with_name(target.name + ".partial")
    shutil.rmtree(partial, ignore_errors=True)
    shutil.copytree(source, partial, symlinks=True)
    run("chmod", "-R", "u=rwX,go=rX", str(partial))
    if inspect_runtime(partial)[0] != release_id:
        raise Stop("the copy of the bot's release does not match the original (was a release running?)")
    partial.rename(target)


def prune_releases(keep):
    """Keep the runtime in use and one previous copy; unfinished copies always go."""
    folder = HOME / "releases"
    for path in folder.glob("*.partial"):
        shutil.rmtree(path, ignore_errors=True)
    others = sorted((p for p in folder.iterdir() if p.name not in keep), key=lambda p: p.stat().st_mtime, reverse=True)
    for path in others[max(0, 2 - len(keep)):]:
        shutil.rmtree(path, ignore_errors=True)


# ---------------------------------------------------------------- database

def scram_verifier(password, salt=None, iterations=4096):
    """PostgreSQL's stored form of a password, so the plain password never reaches the server or its logs."""
    salt = salt or secrets.token_bytes(16)
    salted = hashlib.pbkdf2_hmac("sha256", password.encode(), salt, iterations)
    client = hmac.new(salted, b"Client Key", "sha256").digest()
    server = hmac.new(salted, b"Server Key", "sha256").digest()
    text = lambda raw: base64.b64encode(raw).decode()
    return (f"SCRAM-SHA-256${iterations}:{text(salt)}$"
            f"{text(hashlib.sha256(client).digest())}:{text(server)}")


def password_sql(password):
    return f"ALTER ROLE {ROLE} PASSWORD '{scram_verifier(password)}';\n"


def find_database(host, network):
    found = []
    for info in containers_now():
        attached = info["NetworkSettings"]["Networks"].get(network)
        if attached is None:
            continue
        names = [info["Name"].lstrip("/"), attached.get("IPAddress")]
        names += (attached.get("Aliases") or []) + (attached.get("DNSNames") or [])
        if host in names:
            found.append(info)
    if len(found) != 1:
        raise Stop(f"expected one database container called '{host}' on {network}, found {len(found)}")
    return found[0]


def psql(database, user, name, sql):
    return run("docker", "exec", "-i", database["Id"], "psql", "-X", "-w", "-q", "-t", "-A",
               "-v", "ON_ERROR_STOP=1", "-U", user, "-d", name, stdin=sql).strip()


def role_state(query):
    """'absent', 'login' or 'nologin'."""
    return query(f"SELECT COALESCE((SELECT CASE WHEN rolcanlogin THEN 'login' ELSE 'nologin' END "
                 f"FROM pg_roles WHERE rolname = '{ROLE}'), 'absent');")


def check_database(query, role_sql):
    """Read only: can the bot's database user do what apply needs?"""
    version = query("SHOW server_version;")
    if query("SELECT rolsuper OR rolcreaterole FROM pg_roles WHERE rolname = current_user;") != "t":
        raise Stop("the bot's database user may not create roles")
    tables = sorted(set(re.findall(r'public\."([A-Za-z0-9_]+)"', role_sql)) | {"BotSetting"})
    values = ", ".join(f"('{table}')" for table in tables)
    missing = query(f"SELECT COALESCE(string_agg(t, ', '), '') FROM (VALUES {values}) AS wanted(t) "
                    "WHERE to_regclass(format('public.%I', t)) IS NULL;")
    if missing:
        raise Stop(f"these tables do not exist yet: {missing}. Release the current bot (with its migrations) first")
    refused = query(f"SELECT COALESCE(string_agg(t, ', '), '') FROM (VALUES {values}) AS wanted(t) "
                    "WHERE NOT has_table_privilege(format('public.%I', t), 'SELECT WITH GRANT OPTION');")
    if refused:
        raise Stop(f"the bot's database user may not grant access to: {refused}")
    public_create = query("SELECT EXISTS (SELECT 1 FROM pg_namespace n, "
                          "aclexplode(COALESCE(n.nspacl, acldefault('n', n.nspowner))) a "
                          "WHERE n.nspname = 'public' AND a.grantee = 0 AND a.privilege_type = 'CREATE');") == "t"
    return version, public_create


# ---------------------------------------------------------------- console container

def run_arguments(image, network, release, settings):
    """No published port, and nothing the deploy checks take for a bot runtime (labels, name, image, command)."""
    return ["run", "--detach", "--pull=never", "--name", CONSOLE, "--label", f"{OWNED}=1",
            "--restart", "unless-stopped", "--init", "--read-only", "--cap-drop", "ALL",
            "--security-opt", "no-new-privileges", "--user", USER, "--memory", "256m", "--memory-swap", "256m",
            "--cpus", "0.5", "--pids-limit", "128", "--tmpfs", "/tmp:rw,noexec,nosuid,nodev,size=16m",
            "--log-driver", "json-file", "--log-opt", "max-size=10m", "--log-opt", "max-file=3",
            "--network", network, "--env-file", str(settings), "--volume", f"{release}:/app:ro",
            "--workdir", "/app", "--entrypoint", "", image, "node", "/app/dist/OwnerConsole.js"]


def our_container(name):
    info = inspect(name)
    if info and (info["Config"].get("Labels") or {}).get(OWNED) != "1":
        raise Stop(f"a container named {name} exists that this script did not make; it was not touched")
    return info


def remove_container(name):
    if our_container(name):
        run("docker", "rm", "-f", name)


def restore_previous():
    """Put the earlier console back under its name and start it."""
    if our_container(PREVIOUS):
        remove_container(CONSOLE)
        run("docker", "rename", PREVIOUS, CONSOLE)
    if our_container(CONSOLE):
        run("docker", "start", CONSOLE)


def prove_console():
    deadline = time.time() + 40
    while "event=listening" not in run("docker", "logs", "--tail", "50", CONSOLE):
        if time.time() > deadline:
            raise Stop("the console did not start. Last lines: " + run("docker", "logs", "--tail", "10", CONSOLE))
        time.sleep(1)
    result = json.loads(run("docker", "exec", CONSOLE, "node", "-e", PROBE, timeout=60).strip().splitlines()[-1])
    wanted = {"page": 200, "api": 401, "wrongHost": 421, "policy": "readable", "botSetting": "42501"}
    if result != wanted:
        raise Stop(f"the console did not pass its own test: expected {wanted}, got {result}")
    say("console: starts, serves its page, refuses signed-out and wrong-host requests; "
        "its database login reads the policy and cannot read the bot's settings")


# ---------------------------------------------------------------- network

def lookup(name, family):
    try:
        return sorted({item[4][0] for item in socket.getaddrinfo(name, 443, family, socket.SOCK_STREAM)})
    except socket.gaierror as error:
        if error.errno in (socket.EAI_NONAME, getattr(socket, "EAI_NODATA", socket.EAI_NONAME),
                           getattr(socket, "EAI_ADDRFAMILY", socket.EAI_NONAME)):
            return []
        raise Stop(f"the name {name} could not be looked up right now; try again")


def check_dns(api_v4, admin_v4, admin_v6):
    if not api_v4:
        raise Stop(f"{API_HOST} has no IPv4 address, so the right address for {SITE} is unknown")
    if admin_v4 == api_v4 and not admin_v6:
        return
    raise Stop(f"{SITE} must point only to this server. Create one DNS record: type A, name admin, "
               f"value {api_v4[0]} (zone duskhq.xyz), and remove any other A, AAAA or CNAME record for admin. "
               f"Now: A {admin_v4 or 'none'}, AAAA {admin_v6 or 'none'}. DNS changes can take a few minutes")


def open_connection(host):
    return http.client.HTTPSConnection(host, timeout=10, context=ssl.create_default_context())


def fetch(url):
    """(status, headers, body); status 0 means no answer."""
    parts = urlsplit(url)
    try:
        connection = open_connection(parts.hostname)
        try:
            connection.request("GET", parts.path or "/", headers={"User-Agent": "dusk-owner-console-setup"})
            response = connection.getresponse()
            return response.status, {k.lower(): v for k, v in response.getheaders()}, response.read()
        finally:
            connection.close()
    except (OSError, http.client.HTTPException):
        return 0, {}, b""


def public_problems(page, before):
    bad = []
    status, _, body = fetch(ORIGIN + "/")
    if status != 200 or body != page:
        bad.append(f"{ORIGIN}/ did not serve the console page (status {status})")
    status = fetch(ORIGIN + "/api/policy")[0]
    if status != 401:
        bad.append(f"{ORIGIN}/api/policy answered {status}, not 401")
    status, headers, _ = fetch(ORIGIN + "/auth/discord/login")
    target = urlsplit(headers.get("location", ""))
    if status != 302 or target.hostname != "discord.com" or parse_qs(target.query).get("redirect_uri") != [REDIRECT]:
        bad.append(f"sign-in does not send you to Discord with the return address {REDIRECT}")
    for url, code in before.items():
        now = fetch(url)[0]
        if now != code:
            bad.append(f"{url} answered {code} before and {now} now (0 means no answer)")
    return bad


def bot_fingerprint():
    info = inspect(BOT) or {}
    return info.get("Id"), (info.get("State") or {}).get("StartedAt"), info.get("RestartCount")


# ---------------------------------------------------------------- commands

def verify_package(folder):
    listed = {}
    try:
        for line in (folder / "SHA256SUMS").read_text().splitlines():
            digest, name = line.split(maxsplit=1)
            listed[name.lstrip("*")] = digest
        good = set(listed) == set(FILES) and all(
            hashlib.sha256((folder / name).read_bytes()).hexdigest() == listed[name] for name in FILES)
    except (OSError, ValueError):
        good = False
    if not good:
        raise Stop("the package files are incomplete or changed; copy the package to the server again and unpack it "
                   "into an empty folder")


def preflight(flag):
    """Everything that can be checked without changing anything."""
    verify_package(PACKAGE)
    plan = {"block": (PACKAGE / "admin-site.caddy").read_text(), "role_sql": (PACKAGE / "database-role.sql").read_text()}
    bot = inspect(BOT)
    if not bot or not bot["State"]["Running"]:
        raise Stop(f"the bot container {BOT} is not running")
    env = plan["env"] = parse_env(bot["Config"]["Env"])
    hide_environment(env)
    networks = list(bot["NetworkSettings"]["Networks"])
    if len(networks) != 1:
        raise Stop(f"the bot is on {len(networks)} networks; expected one")
    plan["network"], plan["image"] = networks[0], bot["Image"]
    app = next((m for m in bot["Mounts"] if m["Destination"] == "/app"), None)
    if not app or app.get("Type") != "bind" or app.get("RW") is not False:
        raise Stop("the bot does not run from a read-only released folder at /app")
    plan["source"] = Path(app["Source"])

    stored = read_settings(env)
    plan["owner"] = resolve_owner(env, flag, stored and stored["DUSK_PLATFORM_OWNER_ID"])
    plan["settings"] = stored
    plan["oauth"] = (env.get("DISCORD_OAUTH_CLIENT_ID", "").strip(), env.get("DISCORD_OAUTH_CLIENT_SECRET", "").strip())

    say("checking the bot's current release (this reads every file once)...")
    plan["release_id"], size = inspect_runtime(plan["source"])
    release = plan["release"] = HOME / "releases" / plan["release_id"]
    if release.exists():
        if inspect_runtime(release)[0] != plan["release_id"]:
            raise Stop(f"{release} exists but is incomplete or changed; delete that folder and run again")
    else:
        disk = next(p for p in [HOME, *HOME.parents] if p.exists())
        free = shutil.disk_usage(disk).free
        if free < size + SPARE_BYTES:
            raise Stop(f"not enough free disk: the copy needs {size // 10**6} MB plus {SPARE_BYTES // 10**6} MB spare, "
                       f"{free // 10**6} MB is free")

    user, host, _, name = parse_database_url(env.get("DATABASE_URL", ""))
    database = plan["database"] = find_database(host, plan["network"])
    query = plan["query"] = lambda sql: psql(database, user, name, sql)
    version, public_create = check_database(query, plan["role_sql"])
    plan["role"] = role_state(query)
    restart = database["HostConfig"]["RestartPolicy"]["Name"] or "no"

    plan["console"], previous = our_container(CONSOLE), our_container(PREVIOUS)
    if previous and not plan["console"]:
        plan["console"] = previous  # an interrupted update; apply puts it back first

    caddy = plan["caddy"] = find_caddy(plan["network"])
    live = plan["live"] = host_path(caddy, CADDYFILE)
    plan["current"] = live.read_text()
    if run("docker", "exec", caddy["Id"], "cat", CADDYFILE) != plan["current"]:
        raise Stop(f"the web server is not seeing the same config as {live}; restart it by hand, then run again")
    plan["old_block"] = our_block(plan["current"])
    plan["config"] = with_block(plan["current"], plan["block"])
    validate(caddy, plan["config"])

    check_dns(lookup(API_HOST, socket.AF_INET), lookup(SITE, socket.AF_INET), lookup(SITE, socket.AF_INET6))
    plan["before"] = {url: fetch(url)[0] for url in NEIGHBOURS}

    say(f"bot: {BOT} is running on {plan['network']} (it is not touched)")
    say(f"console files: {'already copied' if release.exists() else f'copy {size // 10**6} MB'} to {release}")
    say(f"settings: {'keep ' + str(SETTINGS) if stored else 'create ' + str(SETTINGS) + ' (readable by root only)'}")
    say(f"database: PostgreSQL {version} in {database['Name'].lstrip('/')} (restarts: {restart}); login role {ROLE} "
        f"{'will be created' if plan['role'] == 'absent' else 'exists; its grants and password are set again'}")
    if public_create:
        say("  note: every database login may create tables in the public schema (see the runbook, Database role)")
    say(f"console: {'replace the running' if plan['console'] else 'create the'} container {CONSOLE}, no public port")
    change = "no change" if plan["config"] == plan["current"] else \
        f"{'update' if plan['old_block'] else 'add'} the {SITE} block, back up the file, restart the web server"
    say(f"web server: {caddy['Name'].lstrip('/')}, {live}: {change}")
    say(f"DNS: {SITE} points to this server")
    say("other sites now (status codes, 0 = no answer): "
        + ", ".join(f"{urlsplit(url).hostname} {code}" for url, code in plan["before"].items()))
    if not stored and not all(plan["oauth"]):
        say("Discord sign-in: the bot has no OAuth client ID/secret, so apply will ask you to paste them")
    say(f"Discord: the application needs this redirect URL: {REDIRECT}")
    return plan


def ask_oauth(client_id, client_secret):
    say("Paste the values from the Discord Developer Portal, your application, OAuth2. Nothing is shown as you type.")
    client_id = client_id or getpass.getpass("Client ID: ").strip()
    client_secret = client_secret or getpass.getpass("Client secret: ").strip()
    if not client_id or not client_secret:
        raise Stop("the Discord client ID and secret are both needed")
    return client_id, hide(client_secret)


def install(plan, undo):
    """Each step records how to undo it before it acts."""
    release, caddy = plan["release"], plan["caddy"]
    if not plan["settings"]:
        oauth = plan["oauth"] if all(plan["oauth"]) else ask_oauth(*plan["oauth"])
        text = new_settings(plan["env"], plan["owner"], *oauth)

    release.parent.mkdir(parents=True, exist_ok=True)
    if not release.exists():
        undo.append(("remove the copied files", lambda: (shutil.rmtree(release, ignore_errors=True),
                     shutil.rmtree(release.with_name(release.name + ".partial"), ignore_errors=True))))
        say("copying the bot's release...")
        copy_runtime(plan["source"], release, plan["release_id"])

    if not plan["settings"]:
        SETTINGS.parent.mkdir(parents=True, exist_ok=True)
        undo.append(("remove the new settings file", lambda: SETTINGS.unlink() if SETTINGS.exists() else None))
        handle = os.open(SETTINGS, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        with os.fdopen(handle, "w") as out:
            out.write(text)
        plan["settings"] = read_settings(plan["env"])

    query = plan["query"]
    state = plan["role"]

    def undo_role():
        if role_state(query) == "absent":
            return
        if state == "absent":
            query(f"DROP OWNED BY {ROLE}; DROP ROLE {ROLE};")
        elif state == "nologin":
            query(f"ALTER ROLE {ROLE} NOLOGIN;")

    undo.append(("undo the database role change", undo_role))
    say("database: applying the role...")
    query(plan["role_sql"])
    query(password_sql(urlsplit(plan["settings"]["DUSK_OWNER_CONSOLE_DATABASE_URL"]).password))

    if our_container(PREVIOUS):  # left by an interrupted run
        restore_previous()
    old = our_container(CONSOLE)
    if old:
        undo.append(("start the previous console again", restore_previous))
        run("docker", "stop", CONSOLE)
        run("docker", "rename", CONSOLE, PREVIOUS)
    undo.append(("remove the new console container", lambda: remove_container(CONSOLE)))
    say("console: starting...")
    run("docker", *run_arguments(plan["image"], plan["network"], release, SETTINGS))
    prove_console()

    if plan["config"] != plan["current"]:
        BACKUPS.mkdir(parents=True, exist_ok=True, mode=0o700)
        backup = BACKUPS / f"Caddyfile.{time.strftime('%Y%m%d-%H%M%S')}"
        shutil.copy2(plan["live"], backup)
        if plan["live"].read_text() != plan["current"]:
            raise Stop("the web server config changed while this was running; it was not touched")

        def undo_config():
            now = plan["live"].read_text()
            # A half-written file is replaced by the original; otherwise only our block goes back.
            config = plan["current"] if plan["config"].startswith(now) else with_block(now, plan["old_block"])
            validate(caddy, config)
            write_config(caddy, config)

        undo.append((f"restore the web server config (backup: {backup})", undo_config))
        say(f"web server: writing the config (backup: {backup}) and restarting...")
        write_config(caddy, plan["config"])


def verify_public(plan, fingerprint):
    say(f"checking {ORIGIN} and the other sites (a first certificate can take 2 minutes)...")
    page = (plan["release"] / "dist/owner-console/index.html").read_bytes()
    deadline = time.time() + PUBLIC_WAIT
    while True:
        problems = public_problems(page, plan["before"])
        if not problems:
            break
        if time.time() > deadline:
            raise Stop("the public check failed: " + "; ".join(problems))
        time.sleep(5)
    if bot_fingerprint() != fingerprint:
        raise Stop("the bot container was restarted or replaced while this ran (a release?); run apply again")


def unwind(undo):
    for signum in (signal.SIGINT, signal.SIGTERM, signal.SIGHUP):
        signal.signal(signum, signal.SIG_IGN)
    say("\nSomething failed, undoing. Please wait.")
    failed = []
    for label, action in reversed(undo):
        try:
            action()
            say(f"  undone: {label}")
        except Exception as error:
            failed.append(label)
            say(f"  COULD NOT {label}: {error}")
    say("Undo finished." if not failed else
        "Undo was NOT complete. Run: sudo python3 setup.py rollback, and keep the output above.")


def apply(flag):
    fingerprint = bot_fingerprint()
    plan = preflight(flag)
    undo = []
    try:
        install(plan, undo)
        verify_public(plan, fingerprint)
    except BaseException:
        unwind(undo)
        raise
    remove_container(PREVIOUS)
    old = plan["console"] and next((m["Source"] for m in plan["console"]["Mounts"] if m["Destination"] == "/app"), None)
    prune_releases({plan["release"].name} | ({Path(old).name} if old else set()))
    say()
    for line in before_first_save(plan["env"]):
        say(line)
    say(f"\nCONSOLE IS UP: {ORIGIN}\nSign in with your Discord account. Keep two-factor or a passkey on that account.")


def check(flag):
    plan = preflight(flag)
    say()
    for line in before_first_save(plan["env"]):
        say(line)
    say("\nCHECK PASSED. Nothing was changed.")


def rollback():
    """Take the console off the internet. Settings, database data and other web server changes stay."""
    failed = []

    def step(label, action):
        try:
            say(f"{label}: {action()}")
        except Exception as error:
            failed.append(label)
            say(f"{label}: FAILED: {error}")

    bot = inspect(BOT)
    env = parse_env(bot["Config"]["Env"]) if bot else {}
    hide_environment(env)

    def web_server():
        caddy = caddy_with_block(containers_now("-a"))
        if not caddy:
            return "no console block, nothing to do"
        config = with_block(host_path(caddy, CADDYFILE).read_text(), None)
        validate(caddy, config)
        write_config(caddy, config)
        return "console block removed and web server restarted"

    def console():
        remove_container(CONSOLE)
        remove_container(PREVIOUS)
        return "stopped and removed"

    def role():
        if not bot:
            raise Stop(f"the {BOT} container does not exist, so the database cannot be found; run rollback again later")
        user, host, _, name = parse_database_url(env.get("DATABASE_URL", ""))
        database = find_database(host, next(iter(bot["NetworkSettings"]["Networks"])))
        query = lambda sql: psql(database, user, name, sql)
        if role_state(query) == "absent":
            return "no console role, nothing to do"
        query(f"ALTER ROLE {ROLE} NOLOGIN;")
        return "set to NOLOGIN"

    step("web server", web_server)
    step("console container", console)
    step("database role", role)
    if failed:
        raise Stop(f"rollback is not complete: {', '.join(failed)}")
    say(f"\nROLLED BACK. {SETTINGS} and {HOME} were kept, so apply can bring the console back.")


def interrupted(signum, frame):
    raise KeyboardInterrupt


def main(argv):
    usage = "use: sudo python3 setup.py check|apply --owner-id=<Discord user ID>, or sudo python3 setup.py rollback"
    command, rest = (argv[0], argv[1:]) if argv else (None, [])
    flag = None
    if len(rest) == 1 and rest[0].startswith("--owner-id="):
        flag, rest = rest[0].split("=", 1)[1], []
    if command not in ("check", "apply", "rollback") or rest or (command == "rollback" and flag):
        print(__doc__ + "\n" + usage)
        return 2
    lock = None
    try:
        if os.geteuid():
            raise Stop("run it with sudo")
        import fcntl
        lock = open(LOCK, "w")
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError:
            raise Stop("this script is already running in another window")
        os.umask(0o022)
        for signum in (signal.SIGTERM, signal.SIGHUP):
            signal.signal(signum, interrupted)
        rollback() if command == "rollback" else (apply if command == "apply" else check)(flag)
        return 0
    except Stop as error:
        say(f"\nSTOPPED: {error}")
    except KeyboardInterrupt:
        say("\nSTOPPED: interrupted")
    except Exception as error:
        say(f"\nSTOPPED: unexpected problem ({type(error).__name__}: {error})")
    finally:
        if lock:
            lock.close()
    return 1


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
