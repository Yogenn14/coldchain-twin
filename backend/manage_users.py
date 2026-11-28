#!/usr/bin/env python3
"""
manage_users.py – create and maintain dashboard login accounts (SQLite `users` table).

    python manage_users.py add admin01 --role admin --name "System Admin"   (prompts for password)
    python manage_users.py list
    python manage_users.py passwd admin01
    python manage_users.py disable operator02      /  enable operator02
    python manage_users.py unlock operator02

Roles: operator (monitor + acknowledge), engineer and admin (also actuator override).
"""
from __future__ import annotations

import argparse
import getpass
import sqlite3
import sys
import time

from coldchain import db
from coldchain.settings import settings

MIN_PASSWORD_LEN = 8


def prompt_password() -> str:
    while True:
        pw = getpass.getpass("Password: ")
        if len(pw) < MIN_PASSWORD_LEN:
            print(f"  password must be at least {MIN_PASSWORD_LEN} characters")
            continue
        if pw != getpass.getpass("Repeat password: "):
            print("  passwords do not match")
            continue
        return pw


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = ap.add_subparsers(dest="cmd", required=True)
    add = sub.add_parser("add", help="create a user")
    add.add_argument("username")
    add.add_argument("--role", choices=db.ROLES, default="operator")
    add.add_argument("--name", help="full name shown in the dashboard")
    sub.add_parser("list", help="list users")
    for name in ("passwd", "disable", "enable", "unlock"):
        sub.add_parser(name).add_argument("username")
    args = ap.parse_args()

    conn = db.connect(settings.db_path)
    try:
        if args.cmd == "add":
            try:
                db.create_user(conn, args.username, prompt_password(), args.role, args.name)
            except sqlite3.IntegrityError:
                print(f"user '{args.username}' already exists", file=sys.stderr)
                return 1
            print(f"created {args.role} '{args.username}'")
        elif args.cmd == "list":
            rows = conn.execute("SELECT username, full_name, role, active, locked_until, last_login_ts "
                                "FROM users ORDER BY id").fetchall()
            if not rows:
                print("no users – create one with: python manage_users.py add <username> --role admin")
            for r in rows:
                last = time.strftime("%Y-%m-%d %H:%M", time.localtime(r["last_login_ts"])) if r["last_login_ts"] else "never"
                state = "disabled" if not r["active"] else "locked" if (r["locked_until"] or 0) > time.time() else "active"
                print(f"{r['username']:<16} {r['role']:<9} {state:<9} last login {last:<17} {r['full_name'] or ''}")
        elif args.cmd == "passwd":
            if not db.set_password(conn, args.username, prompt_password()):
                print(f"no such user '{args.username}'", file=sys.stderr)
                return 1
            print("password changed; existing sessions signed out")
        else:
            sql = {
                "disable": "UPDATE users SET active=0 WHERE username=?",
                "enable": "UPDATE users SET active=1 WHERE username=?",
                "unlock": "UPDATE users SET failed_logins=0, locked_until=NULL WHERE username=?",
            }[args.cmd]
            with conn:
                n = conn.execute(sql, (args.username,)).rowcount
                if args.cmd == "disable":
                    conn.execute("DELETE FROM sessions WHERE user_id = (SELECT id FROM users WHERE username=?)",
                                 (args.username,))
            if not n:
                print(f"no such user '{args.username}'", file=sys.stderr)
                return 1
            print(f"{args.cmd}{'ed' if args.cmd == 'unlock' else 'd'} '{args.username}'")
    finally:
        conn.close()
    return 0


if __name__ == "__main__":
    sys.exit(main())
